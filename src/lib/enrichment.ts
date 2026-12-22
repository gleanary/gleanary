import 'server-only';
import { and, eq, inArray, lt, ne, sql, type SQL } from 'drizzle-orm';
import { db } from '@/db';
import { articles, sources } from '@/db/schema';
import { logger } from '@/lib/logger';
import { callClaudeTool, requireAnthropicApiKey } from '@/lib/ai';
import { getConfig, getNumberConfig } from '@/lib/settings';
import { getArticleTagVocabulary } from '@/lib/db-helpers';
import { globalSingleton } from '@/lib/global-state';
import { ConflictError, ExternalServiceError, NotFoundError, ValidationError } from '@/lib/errors';
import { parseAiTags } from '@/lib/text-utils';
import {
  ENRICH_MAX_ATTEMPTS,
  ENRICH_WINDOW_DAYS,
  enrichmentResultSchema,
  filterEnrichTags,
  formatIndexText,
  formatSummaryMarkdown,
  hasSummary,
  prepareEnrichRequest,
  resolveEnrichMode,
  resolveEnrichModel,
  selectEnrichContent,
  sourceTypesWithMode,
} from '@/lib/enrichment-core';
import type {
  Article,
  EnrichMode,
  EnrichResult,
  EnrichStatus,
  EnrichedArticleView,
  SourceType,
  ToolCallResult,
} from '@/types';

/** Workers of the live queue that may call Claude at the same time (§2.5). */
export const ENRICH_CONCURRENCY = 2;

/** Ids per `IN (...)` list, well under SQLite's bound-parameter limit. */
const ID_CHUNK_SIZE = 500;

/** Runs in flight and the live queue are process-wide (see `global-state.ts`). */
const IN_FLIGHT_KEY = Symbol.for('gleanary.enrich.inFlight');
const QUEUE_KEY = Symbol.for('gleanary.enrich.queue');

interface EnrichQueueState {
  /** Article ids waiting for a worker, in arrival order. */
  waiting: number[];
  /** Workers currently running. */
  running: number;
  /** `drainEnrichQueue` callers, resolved when no id waits and no worker runs. */
  idleWaiters: Array<() => void>;
}

function inFlightRuns(): Map<number, Promise<EnrichResult>> {
  return globalSingleton(IN_FLIGHT_KEY, () => new Map());
}

function queueState(): EnrichQueueState {
  return globalSingleton(QUEUE_KEY, () => ({ waiting: [], running: 0, idleWaiters: [] }));
}

/** One `UPDATE … WHERE id IN (…)` per chunk of ids. */
function updateEnrichByIds(
  ids: number[],
  values: Partial<Pick<Article, 'enrichStatus' | 'enrichBatchId'>>,
) {
  for (let i = 0; i < ids.length; i += ID_CHUNK_SIZE) {
    db.update(articles)
      .set(values)
      .where(inArray(articles.id, ids.slice(i, i + ID_CHUNK_SIZE)))
      .run();
  }
}

/**
 * `WHERE` on `articles`: saved in the last `ENRICH_WINDOW_DAYS` days.
 * @returns The predicate
 */
export function savedInEnrichWindow(): SQL {
  return sql`${articles.savedAt} >= datetime('now', ${`-${ENRICH_WINDOW_DAYS} days`})`;
}

/**
 * `WHERE` on `articles`: the article has a summary (a non-blank `ai_summary`). Blank means only
 * spaces, tabs, LF and CR, so it agrees with JS `trim()` on those (JS also strips NBSP, `\v`,
 * `\f`: accepted). Mirrors `hasSummary()` in `enrichment-core.ts`; the two must change together.
 * @returns The predicate
 */
export function hasSummarySql(): SQL {
  return sql`${articles.aiSummary} is not null and trim(${articles.aiSummary}, char(32, 9, 10, 13)) != ''`;
}

/**
 * True when the attempt about to be counted is the last one allowed under
 * `ENRICH_MAX_ATTEMPTS`. Reads `enrich_attempts` before the + 1, so in an `UPDATE` that also
 * increments it, SET must evaluate it against the old row.
 * @returns The predicate
 */
export function lastAttemptSql(): SQL {
  return sql`${articles.enrichAttempts} + 1 >= ${ENRICH_MAX_ATTEMPTS}`;
}

/**
 * The articles the background paths may pick up: in one of `statuses`, under the attempt cap,
 * not awaiting sender review, from a source whose type is in `types`. The auto sweep and the
 * status route filter by this, and the batch path builds its candidate predicate on it.
 * @param types - Source types (an empty list matches nothing)
 * @param statuses - Enrichment statuses to include
 * @returns The `WHERE` predicate on `articles`
 */
export function enrichCandidateWhere(types: SourceType[], statuses: EnrichStatus[]): SQL {
  return and(
    inArray(
      articles.sourceId,
      db.select({ id: sources.id }).from(sources).where(inArray(sources.type, types)),
    ),
    inArray(articles.enrichStatus, statuses),
    lt(articles.enrichAttempts, ENRICH_MAX_ATTEMPTS),
    ne(articles.status, 'pending_review'),
  )!;
}

/**
 * Resolves the enrichment policy of a source type from Settings (§2.2) and logs one
 * `enrich_model_fallback` warning per rejected model level.
 * @param sourceType - The article's source type
 * @returns The mode and the model API id to use
 */
export function resolveEnrichPolicy(sourceType: SourceType): { mode: EnrichMode; model: string } {
  const mode = resolveEnrichMode(getConfig, sourceType);
  const { model, fallbacks } = resolveEnrichModel(getConfig, sourceType);
  for (const { key, rejected } of fallbacks) {
    logger.warn(
      { event: 'enrich_model_fallback', key, rejected, sourceType },
      'Configured enrichment model is not eligible; falling back',
    );
  }
  return { mode, model };
}

/**
 * A per-run model lookup memoized by source type, for the batch submit and the backfill
 * estimate: `resolveEnrichPolicy` logs its fallback warning on every call, so a run over many
 * articles resolves each source type once.
 * @returns A function from source type to the model API id
 */
export function enrichModelResolver(): (sourceType: SourceType) => string {
  const models = new Map<SourceType, string>();
  return (sourceType) => {
    let model = models.get(sourceType);
    if (model === undefined) {
      model = resolveEnrichPolicy(sourceType).model;
      models.set(sourceType, model);
    }
    return model;
  };
}

/** The columns `toView` reads; also what the success `UPDATE` returns. */
const VIEW_COLUMNS = {
  id: articles.id,
  aiSummary: articles.aiSummary,
  aiTags: articles.aiTags,
  enrichStatus: articles.enrichStatus,
  enrichedAt: articles.enrichedAt,
  enrichTruncated: articles.enrichTruncated,
};

type ViewRow = Pick<Article, keyof typeof VIEW_COLUMNS>;

function toView(article: ViewRow): EnrichedArticleView {
  return {
    id: article.id,
    aiSummary: article.aiSummary,
    aiTags: parseAiTags(article.aiTags, () =>
      logger.warn({ event: 'ai_tags_malformed', articleId: article.id }, 'Malformed ai_tags'),
    ),
    enrichStatus: article.enrichStatus,
    enrichedAt: article.enrichedAt,
    enrichTruncated: article.enrichTruncated,
  };
}

/**
 * Writes an enrichment status (never `updated_at`, §2.3) and returns the resulting attempt
 * count, or null when the article no longer exists.
 */
function writeEnrichStatus(
  id: number,
  set: { enrichStatus: EnrichStatus; enrichAttempts?: number | SQL },
): number | null {
  return (
    db
      .update(articles)
      .set(set)
      .where(eq(articles.id, id))
      .returning({ attempts: articles.enrichAttempts })
      .get()?.attempts ?? null
  );
}

/** What a run keeps of the loaded article: the selected text, not the content columns. */
interface RunInput {
  id: number;
  title: string;
  author: string | null;
  siteName: string | null;
  sourceType: SourceType;
  content: string;
  manual: boolean;
  /**
   * The article already has a result: the run started from `done` (a forced Regenerate), or
   * it carries a summary under another status (a backfill re-stamped it `batched`). A
   * failure restores `done` and zero surviving tags keep the old ones.
   */
  wasDone: boolean;
}

/** Steps 2–6 of §2.5 (synchronous): the cached result, or what the run needs. */
function prepareRun(
  id: number,
  options: { force: boolean; manual: boolean },
): { cached: EnrichResult } | { input: RunInput } {
  // Only the columns the steps read: never content_html, and the two content columns only
  // because better-sqlite3 has no lazy column load (the cached path pays for them too).
  const loaded = db
    .select({
      ...VIEW_COLUMNS,
      title: articles.title,
      author: articles.author,
      siteName: articles.siteName,
      status: articles.status,
      contentMarkdown: articles.contentMarkdown,
      contentText: articles.contentText,
      sourceType: sources.type,
    })
    .from(articles)
    .innerJoin(sources, eq(sources.id, articles.sourceId))
    .where(eq(articles.id, id))
    .get();
  if (!loaded) throw new NotFoundError('Article', id);
  const { sourceType, ...article } = loaded;

  if (article.status === 'pending_review') {
    throw new ConflictError('Article is waiting for sender approval');
  }
  if (article.enrichStatus === 'done' && !options.force) {
    return { cached: { article: toView(article), cached: true } };
  }
  // As the batch release and the startup recovery: a summary is a result to keep
  const wasDone = article.enrichStatus === 'done' || hasSummary(article.aiSummary);

  requireAnthropicApiKey();

  const content = selectEnrichContent(article);
  if (!content) {
    // Never retried by the sweep: `failed` at the cap, or `done` when a summary is kept (step
    // 9 rule), so a queued run is not released to `none` and picked up again every tick.
    writeEnrichStatus(
      id,
      wasDone
        ? { enrichStatus: 'done' }
        : { enrichStatus: 'failed', enrichAttempts: ENRICH_MAX_ATTEMPTS },
    );
    logger.info({ event: 'enrich_no_content', articleId: id }, 'Article has no content to enrich');
    throw new ValidationError('Article has no content to analyze');
  }
  return {
    input: {
      id,
      title: article.title,
      author: article.author,
      siteName: article.siteName,
      sourceType,
      content,
      manual: options.manual,
      wasDone,
    },
  };
}

/**
 * Turns a forced tool-use result into the columns a successful enrichment writes (§2.3): the
 * summary markdown, the index text and the tags, unless no tag survived filtering and the
 * caller keeps the existing ones. Shared by the live run and the batch results.
 * @param id - Article id (for the log)
 * @param result - The tool input and stop reason, from `callClaudeTool` or a batch result
 * @param options - Summary language, the tag vocabulary and whether an empty tag list leaves
 *   `ai_tags` untouched
 * @returns The columns to write
 * @throws ExternalServiceError (502) when the response has no valid `record_enrichment` payload
 */
export function enrichmentColumns(
  id: number,
  result: ToolCallResult,
  options: { language: string; vocabulary: Map<string, string>; keepTagsWhenEmpty: boolean },
): Pick<Article, 'aiSummary' | 'aiIndex'> & Partial<Pick<Article, 'aiTags'>> {
  if (result.stopReason !== 'tool_use') {
    throw new ExternalServiceError(
      'Claude API',
      `Enrichment stopped with ${result.stopReason}`,
      502,
    );
  }
  if (result.input === null) {
    throw new ExternalServiceError('Claude API', 'No record_enrichment tool call', 502);
  }
  const parsed = enrichmentResultSchema.safeParse(result.input);
  if (!parsed.success) {
    throw new ExternalServiceError(
      'Claude API',
      `Invalid enrichment payload: ${parsed.error.issues[0]?.message ?? 'unknown'}`,
      502,
    );
  }

  const tags = filterEnrichTags(parsed.data.tags, options.vocabulary);
  if (tags.length === 0) {
    logger.info({ event: 'enrich_tags_all_dropped', articleId: id }, 'No tag survived filtering');
  }
  const keepTags = tags.length === 0 && options.keepTagsWhenEmpty;
  return {
    aiSummary: formatSummaryMarkdown(parsed.data.summary, options.language),
    ...(keepTags ? {} : { aiTags: JSON.stringify(tags) }),
    aiIndex: formatIndexText(parsed.data.index),
  };
}

/**
 * Releases a `queued` article whose run could not start: steps 2–5 throw before any status
 * write (deleted article, pending review, no API key), which would leave the row `queued`
 * for good, since the sweep reads only `none` and `failed`. Back to `none`, attempts
 * untouched; a row that is no longer `queued` (deleted, or finalized by step 6's no-content
 * write: `failed`, or `done` when a summary is kept) is left alone.
 */
function releaseQueued(id: number, error: unknown): void {
  let reset = false;
  try {
    reset =
      db
        .update(articles)
        .set({ enrichStatus: 'none' })
        .where(and(eq(articles.id, id), eq(articles.enrichStatus, 'queued')))
        .run().changes > 0;
  } catch (writeError) {
    // A locked or closed DB: the caller still gets the run's own error, not this one
    logger.error(
      { err: writeError, event: 'enrich_queue_release_failed', articleId: id },
      'Queued article could not be released',
    );
    return;
  }
  if (reset) {
    logger.warn(
      { err: error, event: 'enrich_queue_run_failed', articleId: id },
      'Queued enrichment could not start; article reset to none',
    );
  }
}

/**
 * Enriches one article: summary, tags and concept index from one Claude call (§2.5, single
 * run). Everything that enriches goes through here: `enrichNow` (the route, `manual: true`)
 * and the live queue's workers (the hook and the sweep). Nothing is awaited before the run is
 * registered in the in-flight map, so two concurrent calls for one article share one Claude
 * call. A `queued` article whose run can't start is released to `none` before the throw. No
 * status write touches `updated_at`.
 * @param id - Article id
 * @param options - `force` regenerates a `done` article; `manual` resets the attempt count
 * @returns The enriched view and whether it came from the stored result
 * @throws NotFoundError (404), ConflictError (409, pending review), ValidationError (422, no
 *   content), ExternalServiceError (503 no key or provider failure, 502 bad model output)
 */
export async function enrichArticle(
  id: number,
  options: { force?: boolean; manual?: boolean } = {},
): Promise<EnrichResult> {
  const inFlight = inFlightRuns();
  const running = inFlight.get(id);
  if (running) return running;

  let prepared: ReturnType<typeof prepareRun>;
  try {
    prepared = prepareRun(id, { force: options.force ?? false, manual: options.manual ?? false });
  } catch (error) {
    releaseQueued(id, error);
    throw error;
  }
  if ('cached' in prepared) return prepared.cached;

  const run: Promise<EnrichResult> = runEnrichment(prepared.input).finally(() => {
    if (inFlight.get(id) === run) inFlight.delete(id);
  });
  inFlight.set(id, run);
  return run;
}

/**
 * Steps 8–9 of §2.5: mark running, call, write the result or record the failure. Every
 * failure is logged here (`enrich_failed`; `enrich_status_write_failed` too when the failure
 * itself could not be recorded), so the worker has nothing left to log.
 */
async function runEnrichment(input: RunInput): Promise<EnrichResult> {
  const { id } = input;
  let model = 'unknown';

  let updated: ViewRow | undefined;
  try {
    db.update(articles)
      .set({
        enrichStatus: 'running',
        enrichBatchId: null,
        ...(input.manual && { enrichAttempts: 0 }),
      })
      .where(eq(articles.id, id))
      .run();

    model = resolveEnrichPolicy(input.sourceType).model;
    const language = getConfig('enrich_language') || 'en';
    const vocabulary = getArticleTagVocabulary(id);
    const prepared = prepareEnrichRequest(input, {
      sourceType: input.sourceType,
      model,
      language,
      vocabulary,
      content: input.content,
      // A non-positive budget would make `truncateToBudget` an empty cut: fall back to the default.
      maxInputTokens: getNumberConfig('enrich_max_input_tokens', 1),
    });

    const result = await callClaudeTool(
      prepared.params,
      { feature: 'article_enrich', resourceType: 'article', resourceId: id },
      { timeoutMs: prepared.timeoutMs },
    );

    updated = db
      .update(articles)
      .set({
        // Regenerate never wipes good tags: zero survivors keep the existing ai_tags.
        ...enrichmentColumns(id, result, {
          language,
          vocabulary,
          keepTagsWhenEmpty: input.wasDone,
        }),
        enrichStatus: 'done',
        enrichedAt: sql`(datetime('now'))`,
        enrichTruncated: prepared.truncated,
        enrichAttempts: 0,
      })
      .where(eq(articles.id, id))
      .returning(VIEW_COLUMNS)
      .get();
  } catch (error) {
    let attempts: number | null = null;
    try {
      attempts = input.wasDone
        ? writeEnrichStatus(id, { enrichStatus: 'done' })
        : writeEnrichStatus(id, {
            enrichStatus: 'failed',
            enrichAttempts: sql`${articles.enrichAttempts} + 1`,
          });
    } catch (writeError) {
      // A locked or closed DB: the row keeps its status until the next startup recovery
      logger.error(
        { err: writeError, event: 'enrich_status_write_failed', articleId: id },
        'Enrichment failure could not be recorded',
      );
    }
    logger.warn(
      {
        err: error,
        event: 'enrich_failed',
        articleId: id,
        model,
        statusCode: error instanceof ExternalServiceError ? error.statusCode : undefined,
        attempts,
      },
      'Article enrichment failed',
    );
    throw error;
  }

  if (!updated) {
    logger.warn(
      { event: 'enrich_article_vanished', articleId: id },
      'Article deleted during enrichment',
    );
    throw new NotFoundError('Article', id);
  }
  logger.info(
    {
      event: 'article_enriched',
      articleId: id,
      model,
      truncated: updated.enrichTruncated,
      tagCount: parseAiTags(updated.aiTags).length,
    },
    'Article enriched',
  );
  return { article: toView(updated), cached: false };
}

// --- Live queue and ingestion hook (§2.5, Session 4) ---

/**
 * Whether background enrichment (the ingestion hook and the scheduler, recovery included) is
 * switched off by `ENRICH_BACKGROUND_DISABLED=true`. Read from the environment, never from
 * Settings; `POST /api/articles/[id]/enrich` is unaffected.
 * @returns True when the switch is set
 */
export function isEnrichBackgroundDisabled(): boolean {
  return process.env.ENRICH_BACKGROUND_DISABLED === 'true';
}

/**
 * Size of the in-process queue. For tests and logs: the status route counts the DB instead.
 * @returns Ids waiting for a worker, and workers running
 */
export function enrichQueueStats(): { waiting: number; running: number } {
  const { waiting, running } = queueState();
  return { waiting: waiting.length, running };
}

/**
 * Resolves once no id waits and no worker runs, at once when the queue is idle. Lets tests
 * await background runs.
 * @returns A promise settled when the queue is idle
 */
export function drainEnrichQueue(): Promise<void> {
  return new Promise((resolve) => {
    queueState().idleWaiters.push(resolve);
    pumpQueue();
  });
}

/**
 * One worker run. Errors are never thrown, and both outcomes are already logged: a failed
 * call by the run (`enrich_failed`), a run that could not start by `enrichArticle`'s release
 * of the `queued` row (`enrich_queue_run_failed`).
 */
async function runQueued(id: number): Promise<void> {
  try {
    await enrichArticle(id);
  } catch {
    // Already logged (see above and `runEnrichment`)
  }
}

/** Starts workers while there is capacity and work, and wakes drain waiters once idle. */
function pumpQueue(): void {
  const state = queueState();
  while (state.running < ENRICH_CONCURRENCY && state.waiting.length > 0) {
    const id = state.waiting.shift()!;
    state.running += 1;
    void runQueued(id)
      .catch((error: unknown) => {
        // runQueued swallows the run's errors; anything else escaping it (a bug) would
        // otherwise be a fire-and-forget rejection that takes the process down.
        logger.error(
          { err: error, event: 'enrich_queue_worker_crashed', articleId: id },
          'Enrichment worker crashed',
        );
      })
      .finally(() => {
        state.running -= 1;
        pumpQueue();
      });
  }
  if (state.running === 0 && state.waiting.length === 0) {
    for (const resolve of state.idleWaiters.splice(0)) resolve();
  }
}

/**
 * Marks articles `queued` and adds them to the live queue. An id already waiting or in
 * flight is skipped. Callers (the ingestion hook, the auto sweep) check the API key first, so
 * a worker rarely bounces.
 * @param ids - Article ids
 */
export function enqueueForEnrichment(ids: number[]): void {
  const state = queueState();
  const inFlight = inFlightRuns();
  const fresh = [...new Set(ids)].filter((id) => !state.waiting.includes(id) && !inFlight.has(id));
  if (fresh.length === 0) return;
  updateEnrichByIds(fresh, { enrichStatus: 'queued' });
  state.waiting.push(...fresh);
  logger.debug({ event: 'enrich_enqueued', count: fresh.length }, 'Articles queued');
  pumpQueue();
}

/**
 * The ingestion hook: called once per ingestion run, after the inserts, at every ingestion
 * site (§2.5). Only articles at `none` or `failed` are considered. Resolves each article's policy
 * by source type: `auto` articles are queued, unless the run holds more of them than
 * `enrich_bulk_threshold` (A1), in which case they are stored as `batched` with a NULL batch
 * id for the batch path to submit. `lazy` and
 * `batch` articles stay `none`. No API key or `ENRICH_BACKGROUND_DISABLED` makes it a silent
 * no-op. It never throws into the ingestion path.
 * @param ids - The ids inserted by the run (an empty list is fine)
 */
export function onArticlesIngested(ids: number[]): void {
  try {
    if (ids.length === 0 || isEnrichBackgroundDisabled() || !getConfig('anthropic_api_key')) {
      return;
    }
    const autoTypes = sourceTypesWithMode(getConfig, 'auto');
    const autoIds: number[] = [];
    for (let i = 0; i < ids.length; i += ID_CHUNK_SIZE) {
      const rows = db
        .select({ id: articles.id })
        .from(articles)
        .innerJoin(sources, eq(sources.id, articles.sourceId))
        .where(
          and(
            inArray(articles.id, ids.slice(i, i + ID_CHUNK_SIZE)),
            inArray(sources.type, autoTypes),
            // A poll awaits between inserts, so the sweep, the reader or Generate may have
            // taken an article already: queueing or batching it again would pay twice. A
            // `failed` row has no result to lose (a PDF swept mid-OCR, before its content).
            inArray(articles.enrichStatus, ['none', 'failed']),
          ),
        )
        .all();
      autoIds.push(...rows.map((row) => row.id));
    }
    if (autoIds.length === 0) return;

    const threshold = getNumberConfig('enrich_bulk_threshold', 1);
    if (autoIds.length > threshold) {
      updateEnrichByIds(autoIds, { enrichStatus: 'batched', enrichBatchId: null });
      logger.info(
        { event: 'enrich_bulk_overflow', count: autoIds.length, threshold },
        'Bulk ingestion routed to the batch path',
      );
      return;
    }
    enqueueForEnrichment(autoIds);
  } catch (error) {
    logger.error(
      { err: error, event: 'enrich_ingest_hook_failed', count: ids.length },
      'Enrichment ingestion hook failed',
    );
  }
}

/**
 * Puts an article whose content was just (re)extracted back at the start of the lifecycle, so
 * the caller can re-enter the ingestion hook: only from `failed` or `none`, so re-extracting
 * an enriched PDF never re-enriches it (§7, cases 2 and 3).
 * @param id - Article id
 * @returns True when the article was reset (and the hook should run)
 */
export function resetEnrichmentForReingest(id: number): boolean {
  return (
    db
      .update(articles)
      .set({ enrichStatus: 'none', enrichAttempts: 0 })
      .where(and(eq(articles.id, id), inArray(articles.enrichStatus, ['failed', 'none'])))
      .run().changes > 0
  );
}

/**
 * Enriches one article now, for `POST /api/articles/[id]/enrich`: a waiting article is pulled
 * out of the live queue first, then the run goes through `enrichArticle` with `manual: true`
 * (so Retry resets the attempts), which also joins an in-flight run.
 * @param id - Article id
 * @param options - `force` regenerates a `done` article
 * @returns The enriched view and whether it came from the stored result
 * @throws The errors of `enrichArticle`
 */
export function enrichNow(id: number, options: { force?: boolean } = {}): Promise<EnrichResult> {
  const { waiting } = queueState();
  const index = waiting.indexOf(id);
  if (index !== -1) waiting.splice(index, 1);
  return enrichArticle(id, { force: options.force ?? false, manual: true });
}
