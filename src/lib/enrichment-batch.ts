import 'server-only';
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type Anthropic from '@anthropic-ai/sdk';
import { APIConnectionError, APIError } from '@anthropic-ai/sdk/error';
import { setTimeout as sleep } from 'node:timers/promises';
import { db } from '@/db';
import { aiBatches, articles, sources } from '@/db/schema';
import { logger } from '@/lib/logger';
import { getAnthropicClient, toolCallResultOf, usageOf } from '@/lib/ai';
import { recordAiUsage } from '@/lib/ai-usage';
import { ExternalServiceError } from '@/lib/errors';
import { getConfig, getNumberConfig } from '@/lib/settings';
import { getArticleTagVocabulary } from '@/lib/db-helpers';
import {
  BATCH_DISCOUNT,
  BATCH_FEATURE,
  estimateCost,
  normalizeModelId,
  type ModelId,
} from '@/lib/pricing';
import {
  ENRICH_BATCH_MAX_AGE_DAYS_LIMIT,
  ENRICH_MAX_ATTEMPTS,
  ENRICH_OUTPUT_TOKENS_ESTIMATE,
  ENRICH_TOOL_NAME,
  estimateEnrichInputTokens,
  normalizeTagName,
  prepareEnrichRequest,
  sourceTypesWithMode,
} from '@/lib/enrichment-core';
import { parseAiTags } from '@/lib/text-utils';
import {
  enrichCandidateWhere,
  enrichModelResolver,
  enrichmentColumns,
  hasSummarySql,
  lastAttemptSql,
  savedInEnrichWindow,
} from '@/lib/enrichment';
import { globalSingleton } from '@/lib/global-state';
import type { AiBatch, EnrichBackfillScope, SourceType } from '@/types';

/**
 * The batch path of article enrichment (docs/modules/article-enrichment.md §2.5, "Batch
 * path"): submit through the Anthropic Message Batches API, poll, apply the results. The
 * scheduler tick calls `submitDueBatch` and `pollBatches`; the backfill route calls
 * `submitBatch` directly.
 */

/**
 * Articles per batch request (and per tick): anything left over goes in the next tick. A
 * batch can hold fewer under `BATCH_MAX_BYTES`.
 */
export const BATCH_MAX_REQUESTS = 500;
/**
 * Serialized request bytes per batch. The API takes up to 256 MB, but the body is built in
 * memory on a small server, and a smaller upload stays inside `BATCH_CREATE_TIMEOUT_MS`.
 * Articles past it wait for the next submit; one request always goes.
 */
export const BATCH_MAX_BYTES = 50 * 1024 * 1024;
/**
 * A batch still `in_progress` locally this long after submit is checked with Anthropic
 * (which ends every batch within 24 h): ended → applied, else or unreachable → failed.
 */
export const BATCH_STUCK_HOURS = 48;
/**
 * The create call carries up to `BATCH_MAX_REQUESTS` article texts, so it gets its own
 * timeout and no SDK retry: a retry after a timeout the API had in fact accepted would
 * create and pay for a second batch. A lost response is looked up instead
 * (`findAcceptedBatch`).
 */
const BATCH_CREATE_TIMEOUT_MS = 120_000;
/**
 * Clock difference allowed between this server and Anthropic when matching a lost create.
 * Small on purpose: a batch created before the call started (an earlier submit's orphan,
 * another client on the key) must not be taken.
 */
const CREATE_CLOCK_SKEW_MS = 5_000;
/**
 * Waits before each batch-list lookup after a create whose outcome is unknown (about 2 min
 * in all): when the client gives up, the API may still be ingesting a large upload and
 * create the batch only afterwards.
 */
const LOST_CREATE_LOOKUPS_MS = [0, 15_000, 30_000, 60_000];
/** Anthropic keeps batch results this long; an unprocessed batch past it is failed. */
export const BATCH_RESULTS_RETENTION_DAYS = 29;

/**
 * A request's `custom_id`: `article-{id}`, with `-t` when its content was truncated, so the
 * flag is written with the result it describes. An id without the suffix is not truncated.
 */
const CUSTOM_ID_PATTERN = /^article-(\d+)(-t)?$/;

/**
 * The content an enrichment request carries, selected in SQL as `selectEnrichContent` does
 * in JS: `content_markdown`, else `content_text`, the first that is non-blank, trimmed; NULL
 * when both are blank.
 */
const ENRICH_CONTENT_SQL = sql`coalesce(nullif(trim(${articles.contentMarkdown}, ' \t\r\n'), ''), nullif(trim(${articles.contentText}, ' \t\r\n'), ''))`;

type BatchRequest = Anthropic.Messages.BatchCreateParams.Request;
type BatchResult = Anthropic.Messages.MessageBatchIndividualResponse;

/** Outcome of `submitBatch`. */
export interface SubmitBatchResult {
  /** The `ai_batches` row id, or null when nothing was submitted. */
  batchId: number | null;
  /** Requests in the batch. */
  submitted: number;
  /**
   * Articles left out because they have no content (marked `failed`, attempts capped, unless
   * `done`). An article a live run or another batch owns is not read, so not counted.
   */
  skipped: number;
  /** Articles past the byte budget (`BATCH_MAX_BYTES`): not sent, left as they were. */
  deferred: number[];
}

/**
 * The columns an article released by the batch path (a failed batch, a failed request, no
 * result line in an ended batch) is set to, evaluated in one `UPDATE` against the old row:
 * - with a non-blank summary (a backfill over `legacy` or `all`, or an article enriched by
 *   the old Generate button): `done`, attempts unchanged, as the live path's failure branch
 *   and startup recovery do;
 * - otherwise, one more attempt and, under `ENRICH_MAX_ATTEMPTS`, the A1 overflow (`batched`
 *   with a NULL batch id), which the next tick's batch submit takes whatever the article's
 *   source policy and age; at the cap, `failed` (an exhausted failure).
 * Apply it only to rows still `batchedIn` the batch.
 */
const RELEASE_FOR_RETRY = {
  enrichStatus: sql`case when ${hasSummarySql()} then 'done' when ${lastAttemptSql()} then 'failed' else 'batched' end`,
  enrichAttempts: sql`case when ${hasSummarySql()} then ${articles.enrichAttempts} else ${articles.enrichAttempts} + 1 end`,
  enrichBatchId: sql`case when ${hasSummarySql()} or ${lastAttemptSql()} then ${articles.enrichBatchId} else null end`,
};

/** An article may be (re)stamped `batched` only while nothing else is enriching it. */
const SUBMITTABLE_SQL = and(
  notInArray(articles.enrichStatus, ['queued', 'running']),
  or(ne(articles.enrichStatus, 'batched'), isNull(articles.enrichBatchId)),
)!;

/** `WHERE` on `articles`: still waiting for the result of batch `batchId`. */
function batchedIn(batchId: number): SQL {
  return and(eq(articles.enrichStatus, 'batched'), eq(articles.enrichBatchId, batchId))!;
}

/**
 * The articles the scheduler's batch submit picks up: `none` articles (under the attempt cap,
 * not pending review) whose source resolves to `batch`, plus the A1 overflow (`batched` with
 * a NULL batch id). Only a never-attempted article must be saved within `ENRICH_WINDOW_DAYS`
 * (a source switched to `batch` doesn't submit its history): one a batch released for a
 * retry, or the overflow (already marked `batched`), is taken whatever its age, else a batch
 * that comes back after the window would strand it.
 * @returns The `WHERE` predicate on `articles`
 */
export function batchCandidateWhere(): SQL {
  return or(
    and(
      enrichCandidateWhere(sourceTypesWithMode(getConfig, 'batch'), ['none']),
      or(savedInEnrichWindow(), gt(articles.enrichAttempts, 0)),
    ),
    and(eq(articles.enrichStatus, 'batched'), isNull(articles.enrichBatchId)),
  )!;
}

/** Process-wide tail of the batch submit chain (see `serializeSubmit`). */
const SUBMIT_CHAIN_KEY = Symbol.for('gleanary.enrich.batchSubmitChain');

/**
 * Runs batch submits one at a time, process-wide. A submit only marks its articles `batched`
 * after the awaited create call, so two overlapping submits (a scheduler tick during a
 * backfill, two backfill requests) would both read the same articles as free and send and pay
 * for them twice. Serialized, the later submit reads after the earlier one has stamped, and
 * `SUBMITTABLE_SQL` leaves those articles out.
 * @param run - The submit
 * @returns The submit's result
 */
function serializeSubmit<T>(run: () => Promise<T>): Promise<T> {
  const chain = globalSingleton(SUBMIT_CHAIN_KEY, () => ({ tail: Promise.resolve() }));
  const result = chain.tail.then(run);
  const settled = () => undefined;
  chain.tail = result.then(settled, settled);
  return result;
}

/** Options of `submitBatch` and `submitBatches`. */
export interface SubmitBatchOptions {
  /** The backfill: resets the attempt count. */
  manual?: boolean;
  /** Extra condition each article must still meet when its batch is built. */
  where?: SQL;
  /** Byte budget per batch (default `BATCH_MAX_BYTES`; tests set it small). */
  maxBytes?: number;
  /** Waits before each lost-create lookup (default `LOST_CREATE_LOOKUPS_MS`; tests: zeros). */
  lostCreateLookupsMs?: number[];
}

/**
 * Submits one Message Batch for `ids`: one request per article with `custom_id`
 * `article-{id}` (`article-{id}-t` when its content is truncated), the article's own model
 * (resolved per source type) and the same prompt and tool as a live call. The `ai_batches`
 * row and the articles' `batched` status and batch id are written in one transaction once the
 * API has accepted the batch; a create failure leaves every article as it was. The truncation
 * flag is left alone until a succeeded result lands (`applyResult`), so the summary an
 * article keeps meanwhile keeps its own flag. An article with no content is marked
 * `failed` with the attempt cap and left out. The rows are re-read when the batch is built:
 * an article a live run or another batch has taken since `ids` was selected, or that no
 * longer matches `options.where`, is not sent. The same check runs again when the articles
 * are stamped after the awaited create, together with an `enrichedAt` check against the time
 * the rows were read, so an article a live run took or finished meanwhile keeps its live
 * result in any backfill scope, including a `done` article under `all`. Submits run one at a
 * time (`serializeSubmit`), so another submit's articles are never sent twice.
 * @param ids - At most `BATCH_MAX_REQUESTS` article ids
 * @param options - See `SubmitBatchOptions`
 * @returns The batch row id and the request counts
 * @throws ExternalServiceError (503) when no API key is configured or the API refused the batch
 */
export async function submitBatch(
  ids: number[],
  options: SubmitBatchOptions = {},
): Promise<SubmitBatchResult> {
  if (ids.length > BATCH_MAX_REQUESTS) {
    throw new Error(`submitBatch: at most ${BATCH_MAX_REQUESTS} articles per batch`);
  }
  if (ids.length === 0) return { batchId: null, submitted: 0, skipped: 0, deferred: [] };
  return serializeSubmit(() => submitBatchNow(ids, options));
}

/**
 * Whether a failed create may still have reached Anthropic: no response (timeout, dropped
 * connection) or a 5xx. A 4xx is a rejection, so nothing was created.
 */
function createOutcomeUnknown(error: unknown): boolean {
  if (error instanceof APIConnectionError) return true;
  return error instanceof APIError && (error.status ?? 0) >= 500;
}

/**
 * Looks for the batch a failed create may have made, once per `lookupsMs` wait, on
 * Anthropic's recent batch list (`lookUpAcceptedBatch`). Stops at the first match, or when
 * several match (not guessed between). Submits run one at a time, so a single match is ours.
 */
async function findAcceptedBatch(
  client: Anthropic,
  count: number,
  startedAt: number,
  lookupsMs: number[],
): Promise<Anthropic.Messages.MessageBatch | null> {
  for (const waitMs of lookupsMs) {
    if (waitMs > 0) await sleep(waitMs);
    const found = await lookUpAcceptedBatch(client, count, startedAt);
    if (found === 'ambiguous') return null;
    if (found) return found;
  }
  return null;
}

/**
 * One lookup: the batch created since `startedAt` (less `CREATE_CLOCK_SKEW_MS`) with `count`
 * requests that no `ai_batches` row records. A failing list call finds nothing.
 */
async function lookUpAcceptedBatch(
  client: Anthropic,
  count: number,
  startedAt: number,
): Promise<Anthropic.Messages.MessageBatch | 'ambiguous' | null> {
  let recent: Anthropic.Messages.MessageBatch[];
  try {
    recent = (await client.messages.batches.list({ limit: 20 })).data;
  } catch (error) {
    logger.warn(
      { err: error, event: 'enrich_batch_list_failed' },
      'Batch list could not be read after a failed create',
    );
    return null;
  }
  const candidates = recent.filter((batch) => {
    const counts = batch.request_counts;
    const total =
      counts.processing + counts.succeeded + counts.errored + counts.canceled + counts.expired;
    return total === count && Date.parse(batch.created_at) >= startedAt - CREATE_CLOCK_SKEW_MS;
  });
  if (candidates.length === 0) return null;
  const recorded = new Set(
    db
      .select({ id: aiBatches.anthropicBatchId })
      .from(aiBatches)
      .where(
        inArray(
          aiBatches.anthropicBatchId,
          candidates.map((batch) => batch.id),
        ),
      )
      .all()
      .map((row) => row.id),
  );
  const matches = candidates.filter((batch) => !recorded.has(batch.id));
  if (matches.length > 1) {
    logger.error(
      {
        event: 'enrich_batch_create_ambiguous',
        matches: matches.length,
        anthropicBatchIds: matches.map((batch) => batch.id),
      },
      'Several unrecorded batches match a failed create; none is taken',
    );
    return 'ambiguous';
  }
  return matches[0] ?? null;
}

/** `submitBatch`'s body: read → create → stamp. Call only through `serializeSubmit`. */
async function submitBatchNow(
  ids: number[],
  options: SubmitBatchOptions,
): Promise<SubmitBatchResult> {
  const client = getAnthropicClient();

  // Read cutoff for the stamp: an article enriched after this was finished by a live run.
  const readAt = db.get<{ now: string }>(sql`select datetime('now') as now`).now;
  const rows = db
    .select({
      id: articles.id,
      title: articles.title,
      author: articles.author,
      siteName: articles.siteName,
      content: sql<string | null>`${ENRICH_CONTENT_SQL}`,
      sourceType: sources.type,
    })
    .from(articles)
    .innerJoin(sources, eq(sources.id, articles.sourceId))
    .where(and(inArray(articles.id, ids), SUBMITTABLE_SQL, options.where))
    .all();

  const language = getConfig('enrich_language') || 'en';
  const maxInputTokens = getNumberConfig('enrich_max_input_tokens', 1);
  // One vocabulary aggregate for the whole batch (the live path runs one per article).
  const vocabulary = getArticleTagVocabulary(ids);
  const modelOf = enrichModelResolver();
  const maxBytes = options.maxBytes ?? BATCH_MAX_BYTES;
  const requests: BatchRequest[] = [];
  const requested: number[] = [];
  const empty: number[] = [];
  const deferred: number[] = [];
  let bytes = 0;
  for (const row of rows) {
    if (row.content === null) {
      empty.push(row.id);
      continue;
    }
    const prepared = prepareEnrichRequest(row, {
      sourceType: row.sourceType,
      model: modelOf(row.sourceType),
      language,
      vocabulary,
      content: row.content,
      maxInputTokens,
    });
    const request = {
      custom_id: `article-${row.id}${prepared.truncated ? '-t' : ''}`,
      params: prepared.params,
    };
    const size = Buffer.byteLength(JSON.stringify(request));
    if (requests.length > 0 && bytes + size > maxBytes) {
      deferred.push(row.id);
      continue;
    }
    bytes += size;
    requests.push(request);
    requested.push(row.id);
  }

  if (empty.length > 0) {
    // As the live path's step 6: never retried by the sweep. A `done` article keeps its
    // result (step 9 rule), and one a live run owns is left to that run.
    db.update(articles)
      .set({ enrichStatus: 'failed', enrichAttempts: ENRICH_MAX_ATTEMPTS })
      .where(and(inArray(articles.id, empty), SUBMITTABLE_SQL, ne(articles.enrichStatus, 'done')))
      .run();
    logger.info(
      { event: 'enrich_batch_no_content', count: empty.length },
      'Articles without content left out of the batch',
    );
  }
  if (requests.length === 0) {
    return { batchId: null, submitted: 0, skipped: empty.length, deferred };
  }

  let batch: Anthropic.Messages.MessageBatch;
  const createStartedAt = Date.now();
  try {
    batch = await client.messages.batches.create(
      { requests },
      { maxRetries: 0, timeout: BATCH_CREATE_TIMEOUT_MS },
    );
  } catch (error) {
    const recovered = createOutcomeUnknown(error)
      ? await findAcceptedBatch(
          client,
          requests.length,
          createStartedAt,
          options.lostCreateLookupsMs ?? LOST_CREATE_LOOKUPS_MS,
        )
      : null;
    if (!recovered) {
      logger.warn(
        { err: error, event: 'enrich_batch_submit_failed', count: requests.length },
        'Enrichment batch could not be submitted',
      );
      throw new ExternalServiceError(
        'Claude API',
        error instanceof Error ? error.message : 'Batch submission failed',
      );
    }
    batch = recovered;
    logger.info(
      { err: error, event: 'enrich_batch_create_recovered', anthropicBatchId: recovered.id },
      'Batch create failed after Anthropic accepted it; the batch was found on the list',
    );
  }

  const created = db.transaction((tx) => {
    const { id } = tx
      .insert(aiBatches)
      .values({
        anthropicBatchId: batch.id,
        status: 'in_progress',
        requestCount: requests.length,
      })
      .returning({ id: aiBatches.id })
      .get()!;
    // The create call was awaited: an article a live run took or finished in the meantime,
    // or that no longer matches `options.where`, is left alone, and its batch result will
    // count as stale. An article enriched after the rows were read (a live run finished it
    // during the create, even a `done` one a backfill over `all` keeps in scope) keeps that
    // result; a same-second tie counts as moved, the safe side.
    const stamped = tx
      .update(articles)
      .set({
        enrichStatus: 'batched',
        enrichBatchId: id,
        ...(options.manual && { enrichAttempts: 0 }),
      })
      .where(
        and(
          inArray(articles.id, requested),
          SUBMITTABLE_SQL,
          options.where,
          or(isNull(articles.enrichedAt), lt(articles.enrichedAt, readAt)),
        ),
      )
      .run().changes;
    return { id, moved: requests.length - stamped };
  });
  if (created.moved > 0) {
    logger.info(
      { event: 'enrich_batch_moved', batchId: created.id, count: created.moved },
      'Articles taken by a live run or another batch while the batch was being created',
    );
  }
  logger.info(
    {
      event: 'enrich_batch_submitted',
      batchId: created.id,
      anthropicBatchId: batch.id,
      count: requests.length,
      skipped: empty.length,
      deferred: deferred.length,
    },
    'Enrichment batch submitted',
  );
  return { batchId: created.id, submitted: requests.length, skipped: empty.length, deferred };
}

/** Outcome of `submitBatches`. */
export interface SubmitBatchesResult {
  /** Batches created. */
  batches: number;
  submitted: number;
  skipped: number;
}

/**
 * Submits any number of articles, `BATCH_MAX_REQUESTS` per batch, one `submitBatch` after
 * the other (the backfill). Articles a batch could not fit in its byte budget go first in the
 * next one. A submit failure propagates after the batches already accepted.
 * @param ids - Article ids
 * @param options - As `submitBatch`
 * @returns The number of batches created and the request counts
 */
export async function submitBatches(
  ids: number[],
  options: SubmitBatchOptions = {},
): Promise<SubmitBatchesResult> {
  const total: SubmitBatchesResult = { batches: 0, submitted: 0, skipped: 0 };
  let pending = ids;
  while (pending.length > 0) {
    const result = await submitBatch(pending.slice(0, BATCH_MAX_REQUESTS), options);
    // Each round consumes its slice and only deferred ids come back; at least one request
    // goes whenever any article has content, so `pending` shrinks every round.
    pending = [...result.deferred, ...pending.slice(BATCH_MAX_REQUESTS)];
    if (result.batchId !== null) total.batches += 1;
    total.submitted += result.submitted;
    total.skipped += result.skipped;
  }
  return total;
}

/**
 * The scheduler's batch submit step (§2.5): submits the waiting candidates when there are at
 * least `enrich_batch_min_articles`, or the oldest one is older than
 * `enrich_batch_max_age_days`, or an A1 overflow article waits. At most `BATCH_MAX_REQUESTS`
 * per tick, oldest first. Does nothing without an API key.
 * @returns The number of articles submitted
 */
export async function submitDueBatch(): Promise<number> {
  if (!getConfig('anthropic_api_key')) return 0;
  const where = batchCandidateWhere();
  // A value saved before the limit existed could never fire inside the window.
  const maxAgeDays = Math.min(
    getNumberConfig('enrich_batch_max_age_days', 1),
    ENRICH_BATCH_MAX_AGE_DAYS_LIMIT,
  );
  const stats = db
    .select({
      count: sql<number>`count(*)`,
      overflow: sql<number>`sum(case when ${articles.enrichStatus} = 'batched' then 1 else 0 end)`,
      aged: sql<number>`min(${articles.savedAt}) < datetime('now', ${`-${maxAgeDays} days`})`,
    })
    .from(articles)
    .where(where)
    .get()!;
  const due =
    stats.count >= getNumberConfig('enrich_batch_min_articles', 1) ||
    (stats.overflow ?? 0) > 0 ||
    stats.aged === 1;
  if (!due) return 0;

  const ids = db
    .select({ id: articles.id })
    .from(articles)
    .where(where)
    .orderBy(asc(articles.savedAt), asc(articles.id))
    .limit(BATCH_MAX_REQUESTS)
    .all()
    .map((row) => row.id);
  return (await submitBatch(ids, { where })).submitted;
}

/** Marks a batch `failed` and releases its waiting articles (`RELEASE_FOR_RETRY`). */
function failBatch(batch: AiBatch, reason: string): void {
  const reset = db.transaction((tx) => {
    tx.update(aiBatches)
      .set({ status: 'failed', error: reason, endedAt: batch.endedAt ?? sql`(datetime('now'))` })
      .where(eq(aiBatches.id, batch.id))
      .run();
    return tx.update(articles).set(RELEASE_FOR_RETRY).where(batchedIn(batch.id)).run().changes;
  });
  logger.warn(
    {
      event: 'enrich_batch_failed',
      batchId: batch.id,
      anthropicBatchId: batch.anthropicBatchId,
      reason,
      reset,
    },
    'Enrichment batch failed',
  );
}

/** Fails `ended` batches whose results Anthropic no longer keeps (`BATCH_RESULTS_RETENTION_DAYS`). */
function expireBatches(): void {
  const retainedSince = sql`datetime('now', ${`-${BATCH_RESULTS_RETENTION_DAYS} days`})`;
  const expired = db
    .select()
    .from(aiBatches)
    .where(and(eq(aiBatches.status, 'ended'), lt(aiBatches.submittedAt, retainedSince)))
    .all();
  for (const batch of expired) {
    failBatch(batch, `Results not processed within ${BATCH_RESULTS_RETENTION_DAYS} days`);
  }
}

/** Ids of the batches `in_progress` locally for more than `BATCH_STUCK_HOURS`. */
function stuckBatchIds(): Set<number> {
  const stuckSince = sql`datetime('now', ${`-${BATCH_STUCK_HOURS} hours`})`;
  return new Set(
    db
      .select({ id: aiBatches.id })
      .from(aiBatches)
      .where(and(eq(aiBatches.status, 'in_progress'), lt(aiBatches.submittedAt, stuckSince)))
      .all()
      .map((row) => row.id),
  );
}

/** Counters of one batch's results, for the log. */
interface ApplyTally {
  done: number;
  failed: number;
  stale: number;
  unknown: number;
  /** Articles still waiting for the batch once its results are applied (no result line). */
  missing: number;
}

interface ApplyContext {
  batch: AiBatch;
  language: string;
  /** One aggregate for the batch, extended with the tags each applied result writes. */
  vocabulary: Map<string, string>;
  tally: ApplyTally;
}

/**
 * Releases an article whose request failed, if it still waits for this batch
 * (`RELEASE_FOR_RETRY`): to the overflow with one more attempt, `failed` at the attempt cap,
 * or `done` with its attempts unchanged when it already has a summary.
 */
function bounceArticle(ctx: ApplyContext, id: number, reason: string, err?: unknown): void {
  const changes = db
    .update(articles)
    .set(RELEASE_FOR_RETRY)
    .where(and(eq(articles.id, id), batchedIn(ctx.batch.id)))
    .run().changes;
  if (changes === 0) {
    ctx.tally.stale += 1;
    return;
  }
  ctx.tally.failed += 1;
  logger.warn(
    { err, event: 'enrich_batch_request_failed', articleId: id, batchId: ctx.batch.id, reason },
    'Batch request failed; article released',
  );
}

/**
 * Applies one result line. A succeeded request is recorded in `ai_usage` whatever happens to
 * the article (it was paid for), then written only if the article is still `batched` with this
 * batch id, together with the truncation flag its `custom_id` carries; otherwise it is logged
 * as `enrich_batch_result_stale` (enriched live in the meantime, resubmitted, or deleted).
 * Errored, expired and canceled requests, and succeeded ones without a valid payload, release
 * the article (`bounceArticle`).
 */
function applyResult(ctx: ApplyContext, item: BatchResult): void {
  const match = CUSTOM_ID_PATTERN.exec(item.custom_id);
  if (!match) {
    ctx.tally.unknown += 1;
    logger.warn(
      { event: 'enrich_batch_result_unknown', batchId: ctx.batch.id, customId: item.custom_id },
      'Batch result with an unknown custom_id',
    );
    return;
  }
  const id = Number(match[1]);
  const { result } = item;
  if (result.type !== 'succeeded') {
    bounceArticle(
      ctx,
      id,
      `Request ${result.type}`,
      result.type === 'errored' ? result.error : undefined,
    );
    return;
  }

  const { message } = result;
  recordAiUsage(
    {
      feature: BATCH_FEATURE,
      runId: ctx.batch.anthropicBatchId,
      resourceType: 'article',
      resourceId: id,
    },
    usageOf(message.model, message.usage),
  );
  let columns: ReturnType<typeof enrichmentColumns>;
  try {
    columns = enrichmentColumns(id, toolCallResultOf(message, ENRICH_TOOL_NAME), {
      language: ctx.language,
      vocabulary: ctx.vocabulary,
      keepTagsWhenEmpty: true,
    });
  } catch (error) {
    bounceArticle(ctx, id, 'Invalid enrichment payload', error);
    return;
  }
  const changes = db
    .update(articles)
    .set({
      ...columns,
      enrichTruncated: match[2] !== undefined,
      enrichStatus: 'done',
      enrichedAt: sql`(datetime('now'))`,
      enrichAttempts: 0,
    })
    .where(and(eq(articles.id, id), batchedIn(ctx.batch.id)))
    .run().changes;
  if (changes === 0) {
    ctx.tally.stale += 1;
    logger.info(
      { event: 'enrich_batch_result_stale', articleId: id, batchId: ctx.batch.id },
      'Batch result for an article no longer waiting for it',
    );
    return;
  }
  ctx.tally.done += 1;
  // Later results in this batch prefer the spellings written by earlier ones.
  for (const tag of parseAiTags(columns.aiTags ?? null)) {
    const key = normalizeTagName(tag);
    if (!ctx.vocabulary.has(key)) ctx.vocabulary.set(key, tag);
  }
}

/**
 * Retrieves one open batch; once Anthropic reports it ended, records the counts, streams the
 * results and applies them in one transaction with the `processed` mark, so a batch is
 * applied whole or not at all. An article still waiting for the batch once its results are
 * applied (Anthropic returned no line for it) is released in the same transaction
 * (`RELEASE_FOR_RETRY`) and logged as `enrich_batch_result_missing`. A failure while
 * streaming leaves the row `ended` for the next tick (applying is idempotent through the
 * batch-id guard).
 */
async function processBatch(batch: AiBatch, stuck: boolean): Promise<void> {
  const client = getAnthropicClient();
  let remote: Anthropic.Messages.MessageBatch;
  try {
    remote = await client.messages.batches.retrieve(batch.anthropicBatchId);
  } catch (error) {
    // A stuck batch is given up only once Anthropic has been asked: results that are
    // ready there (kept 29 days) must not be thrown away for a poll that did not run.
    if (!stuck) throw error;
    logger.warn(
      { err: error, event: 'enrich_batch_poll_failed', batchId: batch.id },
      'Stuck enrichment batch could not be retrieved',
    );
    failBatch(batch, `Unreachable after ${BATCH_STUCK_HOURS} hours`);
    return;
  }
  if (remote.processing_status !== 'ended') {
    if (stuck) failBatch(batch, `Still in progress after ${BATCH_STUCK_HOURS} hours`);
    return;
  }

  if (batch.status === 'in_progress') {
    const counts = remote.request_counts;
    db.update(aiBatches)
      .set({
        status: 'ended',
        endedAt: sql`(datetime('now'))`,
        succeededCount: counts.succeeded,
        erroredCount: counts.errored + counts.expired + counts.canceled,
      })
      .where(eq(aiBatches.id, batch.id))
      .run();
  }

  const results: BatchResult[] = [];
  for await (const item of await client.messages.batches.results(batch.anthropicBatchId)) {
    results.push(item);
  }

  const waiting = db
    .select({ id: articles.id })
    .from(articles)
    .where(batchedIn(batch.id))
    .all()
    .map((row) => row.id);
  const ctx: ApplyContext = {
    batch,
    language: getConfig('enrich_language') || 'en',
    vocabulary: getArticleTagVocabulary(waiting),
    tally: { done: 0, failed: 0, stale: 0, unknown: 0, missing: 0 },
  };
  db.transaction((tx) => {
    for (const item of results) applyResult(ctx, item);
    ctx.tally.missing = tx
      .update(articles)
      .set(RELEASE_FOR_RETRY)
      .where(batchedIn(batch.id))
      .run().changes;
    tx.update(aiBatches)
      .set({ status: 'processed', processedAt: sql`(datetime('now'))` })
      .where(eq(aiBatches.id, batch.id))
      .run();
  });
  if (ctx.tally.missing > 0) {
    logger.warn(
      {
        event: 'enrich_batch_result_missing',
        batchId: batch.id,
        anthropicBatchId: batch.anthropicBatchId,
        count: ctx.tally.missing,
      },
      'Batch ended without a result for some articles; released',
    );
  }
  logger.info(
    {
      event: 'enrich_batch_processed',
      batchId: batch.id,
      anthropicBatchId: batch.anthropicBatchId,
      ...ctx.tally,
    },
    'Enrichment batch processed',
  );
}

/**
 * The scheduler's batch poll step (§2.5): fails expired batches, then retrieves every open
 * one and applies the results of those that ended; one `in_progress` past
 * `BATCH_STUCK_HOURS` is failed unless Anthropic reports it ended. A failing batch is logged
 * and the others are still polled. Does nothing without an API key.
 */
export async function pollBatches(): Promise<void> {
  if (!getConfig('anthropic_api_key')) return;
  expireBatches();
  const stuck = stuckBatchIds();
  const open = db
    .select()
    .from(aiBatches)
    .where(inArray(aiBatches.status, ['in_progress', 'ended']))
    .orderBy(asc(aiBatches.id))
    .all();
  for (const batch of open) {
    try {
      await processBatch(batch, stuck.has(batch.id));
    } catch (error) {
      logger.warn(
        {
          err: error,
          event: 'enrich_batch_poll_failed',
          batchId: batch.id,
          anthropicBatchId: batch.anthropicBatchId,
        },
        'Enrichment batch poll failed',
      );
    }
  }
}

// --- Backfill (POST /api/ai/enrich/backfill, §5) ---

/** An article the backfill would submit, with what the estimate needs. */
export interface BackfillCandidate {
  id: number;
  /** Model API id resolved from the source's policy. */
  model: string;
  /** Length of the content the request would carry before truncation. */
  contentChars: number;
}

/**
 * Selects the articles a backfill of `scope` would submit: with content, not `queued`,
 * `running` or `batched`, not pending review, from `sourceTypes` when given. `missing` is
 * `none` or `failed` whatever the attempt count; `legacy` is `done` with no `enriched_at`;
 * `all` is every status.
 * @param scope - The backfill scope
 * @param sourceTypes - Source types to include (default: all)
 * @returns The candidates with their model and content length, by id
 */
export function selectBackfillArticles(
  scope: EnrichBackfillScope,
  sourceTypes?: SourceType[],
): BackfillCandidate[] {
  const modelOf = enrichModelResolver();
  return db
    .select({
      id: articles.id,
      sourceType: sources.type,
      // Never the content itself: a dry run over the whole library stays cheap.
      contentChars: sql<number>`coalesce(length(${ENRICH_CONTENT_SQL}), 0)`,
    })
    .from(articles)
    .innerJoin(sources, eq(sources.id, articles.sourceId))
    .where(backfillCandidateWhere(scope, sourceTypes))
    .orderBy(asc(articles.id))
    .all()
    .filter((row) => row.contentChars > 0)
    .map((row) => ({ id: row.id, model: modelOf(row.sourceType), contentChars: row.contentChars }));
}

/**
 * The backfill selection, on `articles` (no join needed). Also re-checked as each later
 * batch is built and stamped (`submitBatch`'s `where`), since the earlier creates take minutes.
 * @param scope - `missing`, `legacy` or `all`
 * @param sourceTypes - Optional source type filter
 * @returns The `WHERE` predicate
 */
export function backfillCandidateWhere(
  scope: EnrichBackfillScope,
  sourceTypes?: SourceType[],
): SQL {
  const scopeWhere = {
    missing: inArray(articles.enrichStatus, ['none', 'failed']),
    legacy: and(eq(articles.enrichStatus, 'done'), isNull(articles.enrichedAt)),
    all: undefined,
  }[scope];
  return and(
    scopeWhere,
    notInArray(articles.enrichStatus, ['queued', 'running', 'batched']),
    ne(articles.status, 'pending_review'),
    sourceTypes
      ? inArray(
          articles.sourceId,
          db.select({ id: sources.id }).from(sources).where(inArray(sources.type, sourceTypes)),
        )
      : undefined,
  )!;
}

/**
 * Batch-discounted cost estimate of enriching `candidates`, one `estimateCost` per model.
 * @param candidates - From `selectBackfillArticles`
 * @returns The min and max in USD
 */
export function estimateBackfillCost(candidates: BackfillCandidate[]): {
  min: number;
  max: number;
} {
  const maxInputTokens = getNumberConfig('enrich_max_input_tokens', 1);
  const perModel = new Map<string, { count: number; inputTokens: number }>();
  for (const candidate of candidates) {
    const entry = perModel.get(candidate.model) ?? { count: 0, inputTokens: 0 };
    entry.count += 1;
    entry.inputTokens += estimateEnrichInputTokens(
      candidate.contentChars,
      candidate.model,
      maxInputTokens,
    );
    perModel.set(candidate.model, entry);
  }
  let min = 0;
  let max = 0;
  for (const [model, { count, inputTokens }] of perModel) {
    const estimate = estimateCost({
      model: normalizeModelId(model) as ModelId,
      maxInputTokens: inputTokens,
      minOutputTokens: count * ENRICH_OUTPUT_TOKENS_ESTIMATE.min,
      maxOutputTokens: count * ENRICH_OUTPUT_TOKENS_ESTIMATE.max,
      maxWebSearches: 0,
      discount: BATCH_DISCOUNT,
    });
    min += estimate.minUsd;
    max += estimate.maxUsd;
  }
  return { min, max };
}
