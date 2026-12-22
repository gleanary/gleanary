import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { eq, sql } from 'drizzle-orm';
import { server, setupHandlers } from '../mocks/server';
import {
  BATCHES_URL,
  batchListPage,
  batchObject,
  endBatch,
  failedResult,
  mockBatchApi,
  succeededResult,
} from '../mocks/anthropic-batches';
import { ACTIVE_MODEL_IDS } from '../mocks/active-models';
import type { EnrichStatusResponse } from '@/types';

const dbMock = await vi.hoisted(async () => (await import('./setup')).createDbMock());
vi.mock('@/db', () => dbMock.mock);

import { getTestArticle, insertTestArticle, insertTestSource } from './setup';
import { aiBatches, aiUsage, articles } from '@/db/schema';
import { getAnthropicClient, resetClient } from '@/lib/ai';
import { clearSettingsCache, setSetting } from '@/lib/settings';
import { logger } from '@/lib/logger';
import { ExternalServiceError } from '@/lib/errors';
import { DEFAULT_ENRICH_MODEL, ENRICH_MODEL_IDS } from '@/lib/models';
import { ENRICH_MAX_ATTEMPTS, ENRICH_PROMPT, ENRICH_TOOL_NAME } from '@/lib/enrichment-core';
import {
  BATCH_MAX_REQUESTS,
  backfillCandidateWhere,
  pollBatches,
  submitBatch,
  submitBatches,
  submitDueBatch,
} from '@/lib/enrichment-batch';
import { GET as enrichStatus } from '@/app/api/ai/enrich/status/route';

const OTHER_MODEL = ENRICH_MODEL_IDS.find((id) => id !== DEFAULT_ENRICH_MODEL)!;
const OLD_UPDATED_AT = '2020-01-01 00:00:00';
/** The A1 overflow, where the batch path also releases a failed article for a retry. */
const OVERFLOW = { enrichStatus: 'batched', enrichBatchId: null } as const;

/** A `savedAt` value `days` days before now, in SQLite's `datetime()` format. */
const daysAgo = (days: number) =>
  new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');

const api = mockBatchApi();
/** Lost-create lookups without the production waits. */
const QUICK_LOOKUPS = { lostCreateLookupsMs: [0, 0, 0] };
setupHandlers(...api.handlers);

function seed(values: Partial<Parameters<typeof insertTestArticle>[1]> = {}) {
  return insertTestArticle(dbMock.mock.db!, {
    title: 'Batch article',
    contentMarkdown: 'A detailed article about **testing** patterns.\n\nIt has two paragraphs.',
    updatedAt: OLD_UPDATED_AT,
    ...values,
  });
}

const row = (id: number) => getTestArticle(dbMock.mock.db!, id);
const batchRows = () => dbMock.mock.db!.select().from(aiBatches).all();
const usageRows = () => dbMock.mock.db!.select().from(aiUsage).all();

function rssSourceId() {
  return insertTestSource(dbMock.mock.db!, {
    type: 'rss_feed',
    name: 'Feed',
    feedUrl: 'https://example.com/feed.xml',
  });
}

function setBatchPolicy(type: 'web_save' | 'rss_feed' = 'web_save') {
  setSetting(`enrich_mode_${type}`, 'batch', { encrypted: false });
  clearSettingsCache();
}

/**
 * The create call reaches Anthropic, which records the batch, but the response is lost (a
 * dropped connection, as a timeout after acceptance would be).
 */
function acceptThenDropCreate() {
  server.use(
    http.post(BATCHES_URL, async ({ request }) => {
      const body = (await request.json()) as { requests: unknown[] };
      remoteBatch('msgbatch_lost_1', body.requests.length);
      return HttpResponse.error();
    }),
  );
}

/** A batch on the remote list with `count` requests, created `createdAt`. */
function remoteBatch(id: string, count: number, createdAt = new Date().toISOString()) {
  api.state.batches.set(
    id,
    batchObject({
      id,
      created_at: createdAt,
      request_counts: { processing: count, succeeded: 0, errored: 0, canceled: 0, expired: 0 },
    }),
  );
}

/** Answers the batch create after a live run has finished `id` with `aiSummary`. */
function finishLiveDuringCreate(id: number, aiSummary: string) {
  server.use(
    http.post(BATCHES_URL, async ({ request }) => {
      dbMock.mock
        .db!.update(articles)
        .set({ enrichStatus: 'done', aiSummary, enrichedAt: sql`(datetime('now'))` })
        .where(eq(articles.id, id))
        .run();
      const body = (await request.json()) as { requests: unknown[] };
      return HttpResponse.json(
        batchObject({
          id: 'msgbatch_test_1',
          request_counts: {
            processing: body.requests.length,
            succeeded: 0,
            errored: 0,
            canceled: 0,
            expired: 0,
          },
        }),
      );
    }),
  );
}

describe('enrichment batch path', () => {
  beforeEach(() => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test-dummy-key');
    dbMock.setup();
    clearSettingsCache();
    resetClient();
    api.state.created.length = 0;
    api.state.ids.length = 0;
    api.state.batches.clear();
    api.state.results.clear();
    api.state.listCalls = 0;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('submitBatch', () => {
    it('sends one request per article with its model and the live prompt and tool, then marks the articles batched with the new ai_batches id', async () => {
      setSetting('enrich_model_rss_feed', OTHER_MODEL, { encrypted: false });
      clearSettingsCache();
      const web = seed().id;
      const rss = seed({ sourceId: rssSourceId() }).id;

      const result = await submitBatch([web, rss]);

      expect(result).toEqual({ batchId: 1, submitted: 2, skipped: 0, deferred: [] });
      const [requests] = api.state.created;
      expect(requests).toHaveLength(2);
      const byId = new Map(requests!.map((r) => [r.custom_id, r.params]));
      expect([...byId.keys()].sort()).toEqual([`article-${rss}`, `article-${web}`].sort());
      expect(byId.get(`article-${web}`)!.model).toBe(DEFAULT_ENRICH_MODEL);
      expect(byId.get(`article-${rss}`)!.model).toBe(OTHER_MODEL);
      for (const params of byId.values()) {
        expect(ACTIVE_MODEL_IDS.has(params.model as string)).toBe(true);
        expect(params.system).toBe(ENRICH_PROMPT);
        expect(params.tool_choice).toEqual({ type: 'tool', name: ENRICH_TOOL_NAME });
        expect((params.tools as Array<{ name: string }>)[0]!.name).toBe(ENRICH_TOOL_NAME);
        expect(params.thinking).toEqual({ type: 'disabled' });
        expect(params.messages).toEqual([
          { role: 'user', content: expect.stringContaining('Article content:') },
        ]);
      }

      expect(batchRows()).toEqual([
        expect.objectContaining({
          id: 1,
          anthropicBatchId: 'msgbatch_test_1',
          purpose: 'article_enrich',
          status: 'in_progress',
          requestCount: 2,
          endedAt: null,
          processedAt: null,
        }),
      ]);
      for (const id of [web, rss]) {
        expect(row(id)).toMatchObject({
          enrichStatus: 'batched',
          enrichBatchId: 1,
          enrichTruncated: false,
          updatedAt: OLD_UPDATED_AT,
        });
      }
    });

    it('carries truncation in the custom_id, not the article, and tells the model the coverage', async () => {
      setSetting('enrich_max_input_tokens', '10000', { encrypted: false });
      clearSettingsCache();
      const long = seed({ contentMarkdown: 'word '.repeat(12_000) }).id;
      const short = seed().id;

      await submitBatch([long, short]);

      expect(api.state.created[0]!.map((r) => r.custom_id).sort()).toEqual(
        [`article-${long}-t`, `article-${short}`].sort(),
      );
      // Written only with a succeeded result, next to the summary it describes.
      expect(row(long)).toMatchObject({ enrichStatus: 'batched', enrichTruncated: false });
      expect(row(short)).toMatchObject({ enrichStatus: 'batched', enrichTruncated: false });
      const longRequest = api.state.created[0]!.find((r) => r.custom_id === `article-${long}-t`)!;
      const message = (longRequest.params.messages as Array<{ content: string }>)[0]!.content;
      expect(message).toMatch(/Coverage: first ~\d+% of the document \(truncated\)/);
    });

    it('marks an article with no content failed with the attempt cap and leaves it out', async () => {
      const empty = seed({ contentMarkdown: '', contentText: '   ' }).id;
      const full = seed().id;

      expect(await submitBatch([empty, full])).toEqual({
        batchId: 1,
        submitted: 1,
        skipped: 1,
        deferred: [],
      });

      expect(api.state.created[0]!.map((r) => r.custom_id)).toEqual([`article-${full}`]);
      expect(row(empty)).toMatchObject({
        enrichStatus: 'failed',
        enrichAttempts: ENRICH_MAX_ATTEMPTS,
      });
      expect(batchRows()[0]!.requestCount).toBe(1);
    });

    it('leaves a no-content article alone when it is done or owned by a live run', async () => {
      const done = seed({
        enrichStatus: 'done',
        enrichAttempts: 1,
        aiSummary: '**Old**',
        contentMarkdown: '',
        contentText: '',
      }).id;
      const running = seed({ enrichStatus: 'running', contentMarkdown: '', contentText: '' }).id;
      const full = seed().id;

      // The running article is not even read; only the done one counts as skipped.
      expect(await submitBatch([done, running, full])).toEqual({
        batchId: 1,
        submitted: 1,
        skipped: 1,
        deferred: [],
      });

      expect(row(done)).toMatchObject({
        enrichStatus: 'done',
        enrichAttempts: 1,
        aiSummary: '**Old**',
      });
      expect(row(running).enrichStatus).toBe('running');
    });

    it('creates no batch when every article is skipped or the list is empty', async () => {
      const empty = seed({ contentMarkdown: '', contentText: '' }).id;
      expect(await submitBatch([])).toEqual({
        batchId: null,
        submitted: 0,
        skipped: 0,
        deferred: [],
      });
      expect(await submitBatch([empty])).toEqual({
        batchId: null,
        submitted: 0,
        skipped: 1,
        deferred: [],
      });
      expect(api.state.created).toHaveLength(0);
      expect(batchRows()).toHaveLength(0);
    });

    it('a manual submit resets the attempt count; a scheduled one keeps it', async () => {
      const scheduled = seed({ enrichStatus: 'failed', enrichAttempts: 2 }).id;
      const manual = seed({ enrichStatus: 'failed', enrichAttempts: 3 }).id;

      await submitBatch([scheduled]);
      await submitBatch([manual], { manual: true });

      expect(row(scheduled)).toMatchObject({ enrichStatus: 'batched', enrichAttempts: 2 });
      expect(row(manual)).toMatchObject({ enrichStatus: 'batched', enrichAttempts: 0 });
    });

    it('stops adding requests at the byte budget: the rest stay as they were for the next submit, and one request always goes', async () => {
      const [first, second, third] = [seed().id, seed().id, seed().id];

      const result = await submitBatch([first!, second!, third!], { maxBytes: 1 });

      expect(result).toEqual({ batchId: 1, submitted: 1, skipped: 0, deferred: [second, third] });
      expect(api.state.created[0]!.map((r) => r.custom_id)).toEqual([`article-${first}`]);
      expect(row(first!)).toMatchObject({ enrichStatus: 'batched', enrichBatchId: 1 });
      for (const id of [second!, third!]) {
        expect(row(id)).toMatchObject({ enrichStatus: 'none', enrichBatchId: null });
      }
    });

    it('fills a batch up to the byte budget, not past it', async () => {
      const ids = [seed().id, seed().id, seed().id];
      await submitBatch(ids);
      const sizes = api.state.created[0]!.map((r) => Buffer.byteLength(JSON.stringify(r)));
      api.state.created.length = 0;
      dbMock.setup();
      const again = [seed().id, seed().id, seed().id];

      const result = await submitBatch(again, { maxBytes: sizes[0]! + sizes[1]! });

      expect(result).toMatchObject({ submitted: 2, deferred: [again[2]] });
    });

    it('submitBatches carries the articles a batch could not fit into the next batch, so a backfill sends every article', async () => {
      const ids = [seed().id, seed().id, seed().id];

      const result = await submitBatches(ids, { manual: true, maxBytes: 1 });

      expect(result).toEqual({ batches: 3, submitted: 3, skipped: 0 });
      expect(api.state.created.map((requests) => requests.map((r) => r.custom_id))).toEqual(
        ids.map((id) => [`article-${id}`]),
      );
      expect(ids.map((id) => row(id).enrichStatus)).toEqual(['batched', 'batched', 'batched']);
    });

    it('a create failure leaves every article as it was, writes no ai_batches row and logs enrich_batch_submit_failed', async () => {
      const warn = vi.spyOn(logger, 'warn');
      server.use(http.post(BATCHES_URL, () => HttpResponse.json({ error: 'x' }, { status: 500 })));
      const plain = seed().id;
      const overflow = seed({ enrichStatus: 'batched', enrichBatchId: null }).id;

      await expect(submitBatch([plain, overflow], QUICK_LOOKUPS)).rejects.toBeInstanceOf(
        ExternalServiceError,
      );

      expect(row(plain)).toMatchObject({ enrichStatus: 'none', enrichBatchId: null });
      expect(row(overflow)).toMatchObject(OVERFLOW);
      expect(batchRows()).toHaveLength(0);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'enrich_batch_submit_failed', count: 2 }),
        expect.any(String),
      );
    });

    it('a create whose response was lost after Anthropic accepted it is found on the batch list and recorded, so the articles are not sent and paid for again', async () => {
      const info = vi.spyOn(logger, 'info');
      acceptThenDropCreate();
      const ids = [seed().id, seed().id];

      const result = await submitBatch(ids, QUICK_LOOKUPS);

      expect(result).toEqual({ batchId: 1, submitted: 2, skipped: 0, deferred: [] });
      expect(batchRows()).toMatchObject([
        { anthropicBatchId: 'msgbatch_lost_1', status: 'in_progress', requestCount: 2 },
      ]);
      for (const id of ids) {
        expect(row(id)).toMatchObject({ enrichStatus: 'batched', enrichBatchId: 1 });
      }
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'enrich_batch_create_recovered',
          anthropicBatchId: 'msgbatch_lost_1',
        }),
        expect.any(String),
      );
    });

    it('keeps looking when the accepted batch reaches the list only after the client gave up (a large upload still being ingested)', async () => {
      server.use(
        http.post(BATCHES_URL, () => HttpResponse.error()),
        http.get(BATCHES_URL, () => {
          api.state.listCalls += 1;
          if (api.state.listCalls === 3) remoteBatch('msgbatch_late', 2);
          return HttpResponse.json(batchListPage(api.state));
        }),
      );
      const ids = [seed().id, seed().id];

      const result = await submitBatch(ids, QUICK_LOOKUPS);

      expect(result).toMatchObject({ batchId: 1, submitted: 2 });
      expect(batchRows()).toMatchObject([{ anthropicBatchId: 'msgbatch_late' }]);
      expect(api.state.listCalls).toBe(3);
    });

    it('a lost create response with no matching batch on the list fails as before: an older batch, one already recorded, or one of another size is not taken', async () => {
      const recorded = 'msgbatch_recorded';
      dbMock.mock
        .db!.insert(aiBatches)
        .values({ anthropicBatchId: recorded, status: 'in_progress', requestCount: 2 })
        .run();
      remoteBatch(recorded, 2);
      remoteBatch('msgbatch_old', 2, '2026-01-01T00:00:00Z');
      // An orphan of an earlier submit, created 30 s before this call started
      remoteBatch('msgbatch_before_call', 2, new Date(Date.now() - 30_000).toISOString());
      remoteBatch('msgbatch_other_size', 3);
      server.use(http.post(BATCHES_URL, () => HttpResponse.error()));
      const ids = [seed().id, seed().id];

      await expect(submitBatch(ids, QUICK_LOOKUPS)).rejects.toBeInstanceOf(ExternalServiceError);

      expect(api.state.listCalls).toBe(3);
      expect(batchRows()).toHaveLength(1);
      for (const id of ids) {
        expect(row(id)).toMatchObject({ enrichStatus: 'none', enrichBatchId: null });
      }
    });

    it('does not guess between two matching batches on the list: fails and logs enrich_batch_create_ambiguous', async () => {
      const error = vi.spyOn(logger, 'error');
      remoteBatch('msgbatch_a', 2);
      remoteBatch('msgbatch_b', 2);
      server.use(http.post(BATCHES_URL, () => HttpResponse.error()));
      const ids = [seed().id, seed().id];

      await expect(submitBatch(ids, QUICK_LOOKUPS)).rejects.toBeInstanceOf(ExternalServiceError);

      expect(api.state.listCalls).toBe(1);
      expect(batchRows()).toHaveLength(0);
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'enrich_batch_create_ambiguous', matches: 2 }),
        expect.any(String),
      );
    });

    it('a create the API rejected (4xx) is not looked up on the list', async () => {
      server.use(
        http.post(BATCHES_URL, () => HttpResponse.json({ error: 'bad' }, { status: 400 })),
      );
      remoteBatch('msgbatch_unrelated', 1);

      await expect(submitBatch([seed().id])).rejects.toBeInstanceOf(ExternalServiceError);

      expect(api.state.listCalls).toBe(0);
      expect(batchRows()).toHaveLength(0);
    });

    it('a failing list call after a lost create fails the submit as before', async () => {
      server.use(
        http.post(BATCHES_URL, () => HttpResponse.error()),
        http.get(BATCHES_URL, () => HttpResponse.error()),
      );
      const id = seed().id;

      await expect(submitBatch([id], QUICK_LOOKUPS)).rejects.toBeInstanceOf(ExternalServiceError);

      expect(row(id)).toMatchObject({ enrichStatus: 'none', enrichBatchId: null });
      expect(batchRows()).toHaveLength(0);
    });

    it('creates the batch with no SDK retry and its own timeout: a retry after a timeout the API accepted would pay for a second batch', async () => {
      const create = vi.spyOn(getAnthropicClient().messages.batches, 'create');
      const id = seed().id;

      await submitBatch([id]);

      expect(create).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ requests: expect.any(Array) }),
        {
          maxRetries: 0,
          timeout: 120_000,
        },
      );
    });

    it('does not stamp an article that a live run took while the create call was in flight', async () => {
      const info = vi.spyOn(logger, 'info');
      const taken = seed().id;
      const kept = seed().id;
      server.use(
        http.post(BATCHES_URL, async ({ request }) => {
          // The sweep queues it and a worker starts it between the select and the create.
          dbMock.mock
            .db!.update(articles)
            .set({ enrichStatus: 'running' })
            .where(eq(articles.id, taken))
            .run();
          const body = (await request.json()) as { requests: unknown[] };
          return HttpResponse.json(
            batchObject({
              id: 'msgbatch_test_1',
              request_counts: {
                processing: body.requests.length,
                succeeded: 0,
                errored: 0,
                canceled: 0,
                expired: 0,
              },
            }),
          );
        }),
      );

      expect(await submitBatch([taken, kept])).toEqual({
        batchId: 1,
        submitted: 2,
        skipped: 0,
        deferred: [],
      });

      expect(row(taken)).toMatchObject({ enrichStatus: 'running', enrichBatchId: null });
      expect(row(kept)).toMatchObject({ enrichStatus: 'batched', enrichBatchId: 1 });
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'enrich_batch_moved', batchId: 1, count: 1 }),
        expect.any(String),
      );
    });

    it('a backfill does not stamp an article a live run finished while the create call was in flight', async () => {
      const finished = seed().id;
      const kept = [seed().id, seed().id];
      finishLiveDuringCreate(finished, 'Live summary');

      const result = await submitBatches([finished, ...kept], {
        manual: true,
        // The source type filter is deliberate: the predicate must hold without a join.
        where: backfillCandidateWhere('missing', ['web_save']),
      });

      expect(result).toEqual({ batches: 1, submitted: 3, skipped: 0 });
      expect(row(finished)).toMatchObject({
        enrichStatus: 'done',
        enrichBatchId: null,
        aiSummary: 'Live summary',
      });
      for (const id of kept)
        expect(row(id)).toMatchObject({ enrichStatus: 'batched', enrichBatchId: 1 });
    });

    it('a backfill over all articles does not stamp a done article a live run re-finished while the create call was in flight', async () => {
      const info = vi.spyOn(logger, 'info');
      const done = { enrichStatus: 'done' as const, aiSummary: 'Old summary' };
      const refinished = seed({ ...done, enrichedAt: OLD_UPDATED_AT }).id;
      const untouched = seed({ ...done, enrichedAt: OLD_UPDATED_AT }).id;
      const fresh = seed().id;
      finishLiveDuringCreate(refinished, 'Live summary');

      const result = await submitBatches([refinished, untouched, fresh], {
        manual: true,
        where: backfillCandidateWhere('all'),
      });

      expect(result).toEqual({ batches: 1, submitted: 3, skipped: 0 });
      expect(row(refinished)).toMatchObject({
        enrichStatus: 'done',
        enrichBatchId: null,
        aiSummary: 'Live summary',
      });
      for (const id of [untouched, fresh])
        expect(row(id)).toMatchObject({ enrichStatus: 'batched', enrichBatchId: 1 });
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'enrich_batch_moved', batchId: 1, count: 1 }),
        expect.any(String),
      );
    });

    it('a backfill over legacy articles stamps a done article left untouched during the create call', async () => {
      const legacy = seed({ enrichStatus: 'done', aiSummary: 'Old summary' }).id;

      const result = await submitBatches([legacy], {
        manual: true,
        where: backfillCandidateWhere('legacy'),
      });

      expect(result).toEqual({ batches: 1, submitted: 1, skipped: 0 });
      expect(row(legacy)).toMatchObject({ enrichStatus: 'batched', enrichBatchId: 1 });
    });

    it('throws 503 without an API key and writes nothing', async () => {
      vi.stubEnv('ANTHROPIC_API_KEY', '');
      const id = seed().id;
      await expect(submitBatch([id])).rejects.toMatchObject({ statusCode: 503 });
      expect(row(id).enrichStatus).toBe('none');
      expect(api.state.created).toHaveLength(0);
    });
    it('never sends an article twice when two submits overlap (a tick during a backfill)', async () => {
      // Each create answers a little later, so both submits are in flight together.
      server.use(
        http.post(BATCHES_URL, async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }),
      );
      const shared = [seed().id, seed().id];
      const own = seed().id;

      const [first, second] = await Promise.all([
        submitBatch(shared),
        submitBatch([...shared, own]),
      ]);

      const sent = api.state.created.flat().map((r) => r.custom_id);
      expect(sent.sort()).toEqual([...shared, own].map((id) => `article-${id}`).sort());
      expect(first.submitted + second.submitted).toBe(3);
      for (const id of [...shared, own]) expect(row(id).enrichStatus).toBe('batched');
    });
  });

  describe('submitDueBatch (scheduler step)', () => {
    beforeEach(() => {
      setSetting('enrich_batch_min_articles', '3', { encrypted: false });
      setBatchPolicy();
    });

    it('does not submit below the minimum when the oldest candidate is fresh and no overflow waits', async () => {
      seed();
      seed();
      expect(await submitDueBatch()).toBe(0);
      expect(api.state.created).toHaveLength(0);
    });

    it('submits when the count reaches enrich_batch_min_articles', async () => {
      const ids = [seed().id, seed().id, seed().id];
      expect(await submitDueBatch()).toBe(3);
      expect(api.state.created[0]!.map((r) => r.custom_id).sort()).toEqual(
        ids.map((id) => `article-${id}`).sort(),
      );
      for (const id of ids)
        expect(row(id)).toMatchObject({ enrichStatus: 'batched', enrichBatchId: 1 });
    });

    it('does not stamp a candidate a live run finished while the create call was in flight', async () => {
      const info = vi.spyOn(logger, 'info');
      const finished = seed().id;
      const kept = [seed().id, seed().id];
      finishLiveDuringCreate(finished, 'Live summary');

      expect(await submitDueBatch()).toBe(3);

      expect(row(finished)).toMatchObject({
        enrichStatus: 'done',
        enrichBatchId: null,
        aiSummary: 'Live summary',
      });
      for (const id of kept)
        expect(row(id)).toMatchObject({ enrichStatus: 'batched', enrichBatchId: 1 });
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'enrich_batch_moved', batchId: 1, count: 1 }),
        expect.any(String),
      );
    });

    it('submits when the oldest candidate is older than enrich_batch_max_age_days', async () => {
      setSetting('enrich_batch_max_age_days', '2', { encrypted: false });
      clearSettingsCache();
      seed({ savedAt: daysAgo(3) });
      expect(await submitDueBatch()).toBe(1);

      api.state.created.length = 0;
      seed(); // a fresh one alone is not due
      expect(await submitDueBatch()).toBe(0);
      expect(api.state.created).toHaveLength(0);
    });

    it('retries an article a batch released whatever its age: the window only holds back never-attempted articles', async () => {
      setSetting('enrich_batch_min_articles', '1', { encrypted: false });
      clearSettingsCache();
      const released = seed({ savedAt: daysAgo(20), enrichAttempts: 1 }).id; // errored in a batch
      seed({ savedAt: daysAgo(20) }); // never attempted: left to the backfill

      expect(await submitDueBatch()).toBe(1);
      expect(api.state.created[0]!.map((r) => r.custom_id)).toEqual([`article-${released}`]);
    });

    it('caps a stored enrich_batch_max_age_days above the limit, so the age trigger still fires inside the window', async () => {
      setSetting('enrich_batch_max_age_days', '30', { encrypted: false }); // saved before the limit
      clearSettingsCache();
      seed({ savedAt: daysAgo(11.5) });
      expect(await submitDueBatch()).toBe(1);
    });

    it('submits whatever the thresholds when an A1 overflow article waits, together with the batch-policy articles', async () => {
      const overflow = seed({ enrichStatus: 'batched', enrichBatchId: null }).id;
      const policy = seed().id;
      expect(await submitDueBatch()).toBe(2);
      expect(api.state.created[0]!.map((r) => r.custom_id).sort()).toEqual(
        [`article-${overflow}`, `article-${policy}`].sort(),
      );
      expect(row(overflow)).toMatchObject({ enrichStatus: 'batched', enrichBatchId: 1 });
    });

    it('takes only none articles of batch-policy sources under the attempt cap, not pending review, plus the overflow', async () => {
      setSetting('enrich_batch_min_articles', '1', { encrypted: false });
      clearSettingsCache();
      const policy = seed().id;
      seed({ sourceId: rssSourceId() }); // lazy policy
      seed({ enrichStatus: 'failed', enrichAttempts: 1 }); // failed waits for the sweep or the backfill
      seed({ enrichAttempts: ENRICH_MAX_ATTEMPTS }); // exhausted
      seed({ status: 'pending_review' });
      seed({ enrichStatus: 'queued' });
      seed({ enrichStatus: 'batched', enrichBatchId: 9 }); // already submitted
      seed({ enrichStatus: 'done', aiSummary: '**x**' });

      expect(await submitDueBatch()).toBe(1);
      expect(api.state.created[0]!.map((r) => r.custom_id)).toEqual([`article-${policy}`]);
    });

    it('leaves out none articles saved more than 14 days ago, but takes an overflow article whatever its age', async () => {
      setSetting('enrich_batch_min_articles', '1', { encrypted: false });
      clearSettingsCache();
      seed({ savedAt: daysAgo(15) }); // out of the window: left to the backfill
      const recent = seed({ savedAt: daysAgo(13) }).id;
      const overflow = seed({
        enrichStatus: 'batched',
        enrichBatchId: null,
        savedAt: daysAgo(30),
      }).id;

      expect(await submitDueBatch()).toBe(2);
      expect(api.state.created[0]!.map((r) => r.custom_id).sort()).toEqual(
        [`article-${recent}`, `article-${overflow}`].sort(),
      );
    });

    it(`submits at most ${BATCH_MAX_REQUESTS} articles per tick, oldest first`, async () => {
      const oldest = seed({ savedAt: daysAgo(1) }).id;
      for (let i = 0; i < BATCH_MAX_REQUESTS; i += 1) seed();

      expect(await submitDueBatch()).toBe(BATCH_MAX_REQUESTS);

      const sent = api.state.created[0]!.map((r) => r.custom_id);
      expect(sent).toHaveLength(BATCH_MAX_REQUESTS);
      expect(sent).toContain(`article-${oldest}`);
      const left = dbMock.mock
        .db!.select({ id: articles.id })
        .from(articles)
        .where(eq(articles.enrichStatus, 'none'))
        .all();
      expect(left).toHaveLength(1);
    });

    it('does nothing without an API key', async () => {
      vi.stubEnv('ANTHROPIC_API_KEY', '');
      seed({ enrichStatus: 'batched', enrichBatchId: null });
      expect(await submitDueBatch()).toBe(0);
      expect(api.state.created).toHaveLength(0);
    });
  });

  describe('pollBatches', () => {
    it('leaves an in_progress batch and its articles alone', async () => {
      const id = seed().id;
      await submitBatch([id]);
      await pollBatches();
      expect(batchRows()[0]).toMatchObject({ status: 'in_progress', endedAt: null });
      expect(row(id)).toMatchObject({ enrichStatus: 'batched', enrichBatchId: 1 });
    });

    it('applies an ended batch: succeeded writes the enrichment, errored, expired and canceled go back to the overflow with one more attempt, one ai_usage row per succeeded request, and the batch becomes processed', async () => {
      const ok = seed().id;
      const errored = seed({ enrichAttempts: 1 }).id;
      const expired = seed().id;
      const canceled = seed().id;
      await submitBatch([ok, errored, expired, canceled]);
      endBatch(api.state, 'msgbatch_test_1', [
        succeededResult(ok, { model: OTHER_MODEL }),
        failedResult(errored, 'errored'),
        failedResult(expired, 'expired'),
        failedResult(canceled, 'canceled'),
      ]);

      await pollBatches();

      const done = row(ok);
      expect(done).toMatchObject({
        enrichStatus: 'done',
        enrichBatchId: 1,
        enrichAttempts: 0,
        aiTags: JSON.stringify(['testing', 'software-engineering']),
        updatedAt: OLD_UPDATED_AT,
      });
      expect(done.aiSummary).toMatch(/^\*\*Unit tests catch regressions cheaply/);
      expect(done.aiIndex).toMatch(/^TOPICS: software testing/);
      expect(done.enrichedAt).not.toBeNull();
      expect(row(errored)).toMatchObject({ ...OVERFLOW, enrichAttempts: 2 });
      expect(row(expired)).toMatchObject({ ...OVERFLOW, enrichAttempts: 1 });
      expect(row(canceled)).toMatchObject({ ...OVERFLOW, enrichAttempts: 1 });

      expect(usageRows()).toEqual([
        expect.objectContaining({
          feature: 'article_enrich_batch',
          model: OTHER_MODEL,
          status: 'success',
          inputTokens: 1843,
          outputTokens: 412,
          runId: 'msgbatch_test_1',
          resourceType: 'article',
          resourceId: ok,
        }),
      ]);
      expect(batchRows()[0]).toMatchObject({
        status: 'processed',
        succeededCount: 1,
        erroredCount: 3,
      });
      expect(batchRows()[0]!.endedAt).not.toBeNull();
      expect(batchRows()[0]!.processedAt).not.toBeNull();
    });

    it('ignores a succeeded result for an article that is no longer batched with this batch id, logged enrich_batch_result_stale', async () => {
      const info = vi.spyOn(logger, 'info');
      const live = seed().id;
      const resubmitted = seed().id;
      await submitBatch([live, resubmitted]);
      // Enriched live in the meantime (A2), and resubmitted in a later batch.
      dbMock.mock
        .db!.update(articles)
        .set({ enrichStatus: 'done', enrichBatchId: null, aiSummary: '**live**' })
        .where(eq(articles.id, live))
        .run();
      dbMock.mock
        .db!.update(articles)
        .set({ enrichBatchId: 2 })
        .where(eq(articles.id, resubmitted))
        .run();
      endBatch(api.state, 'msgbatch_test_1', [succeededResult(live), succeededResult(resubmitted)]);

      await pollBatches();

      expect(row(live)).toMatchObject({ enrichStatus: 'done', aiSummary: '**live**' });
      expect(row(resubmitted)).toMatchObject({ enrichStatus: 'batched', enrichBatchId: 2 });
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'enrich_batch_result_stale', articleId: live }),
        expect.any(String),
      );
      // The request was paid for whatever happened to the article.
      expect(usageRows()).toHaveLength(2);
      expect(batchRows()[0]!.status).toBe('processed');
    });

    it('a failed request for an article that already has a summary restores done with its attempts unchanged', async () => {
      const legacy = seed({ enrichStatus: 'done', aiSummary: '**legacy**', enrichedAt: null }).id;
      const fresh = seed().id;
      await submitBatch([legacy, fresh], { manual: true });
      endBatch(api.state, 'msgbatch_test_1', [
        failedResult(legacy, 'expired'),
        failedResult(fresh, 'expired'),
      ]);

      await pollBatches();

      expect(row(legacy)).toMatchObject({
        enrichStatus: 'done',
        enrichAttempts: 0,
        aiSummary: '**legacy**',
      });
      expect(row(fresh)).toMatchObject({ ...OVERFLOW, enrichAttempts: 1 });
    });

    it('a succeeded result without a valid tool payload goes back to the overflow with one more attempt', async () => {
      const noTool = seed().id;
      const badShape = seed().id;
      await submitBatch([noTool, badShape]);
      endBatch(api.state, 'msgbatch_test_1', [
        succeededResult(noTool, { content: [{ type: 'text', text: 'no tool', citations: null }] }),
        succeededResult(badShape, {
          content: [
            {
              type: 'tool_use',
              id: 'toolu_x',
              name: ENRICH_TOOL_NAME,
              input: { summary: { bottom_line: '' }, tags: [], index: {} },
              caller: { type: 'direct' },
            },
          ],
        }),
      ]);

      await pollBatches();

      for (const id of [noTool, badShape]) {
        expect(row(id)).toMatchObject({ ...OVERFLOW, enrichAttempts: 1 });
      }
      expect(usageRows()).toHaveLength(2);
    });

    it('a result for a deleted article or with an unknown custom_id is ignored', async () => {
      const id = seed().id;
      await submitBatch([id]);
      dbMock.mock.db!.delete(articles).where(eq(articles.id, id)).run();
      endBatch(api.state, 'msgbatch_test_1', [
        succeededResult(id),
        { custom_id: 'not-an-article', result: { type: 'expired' } },
      ]);

      await expect(pollBatches()).resolves.toBeUndefined();
      expect(batchRows()[0]!.status).toBe('processed');
    });

    it('a results fetch failure leaves the batch ended for the next tick, which then applies it', async () => {
      const id = seed().id;
      await submitBatch([id]);
      endBatch(api.state, 'msgbatch_test_1', [succeededResult(id)]);
      api.state.results.delete('msgbatch_test_1'); // the results GET now 404s

      await pollBatches();
      expect(batchRows()[0]).toMatchObject({ status: 'ended' });
      expect(batchRows()[0]!.endedAt).not.toBeNull();
      expect(row(id)).toMatchObject({ enrichStatus: 'batched', enrichBatchId: 1 });

      api.state.results.set('msgbatch_test_1', [succeededResult(id)]);
      await pollBatches();
      expect(batchRows()[0]!.status).toBe('processed');
      expect(row(id).enrichStatus).toBe('done');
    });

    it('a retrieve failure is logged and the other batches are still polled', async () => {
      const warn = vi.spyOn(logger, 'warn');
      const first = seed().id;
      const second = seed().id;
      await submitBatch([first]);
      await submitBatch([second]);
      api.state.batches.delete('msgbatch_test_1'); // retrieve 404s
      endBatch(api.state, 'msgbatch_test_2', [succeededResult(second)]);

      await pollBatches();

      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'enrich_batch_poll_failed', batchId: 1 }),
        expect.any(String),
      );
      expect(batchRows().map((b) => b.status)).toEqual(['in_progress', 'processed']);
      expect(row(second).enrichStatus).toBe('done');
    });

    it('applies a batch stuck in_progress locally whose results are ready at Anthropic, instead of failing it', async () => {
      dbMock.mock
        .db!.insert(aiBatches)
        .values({
          anthropicBatchId: 'msgbatch_late',
          status: 'in_progress',
          requestCount: 1,
          submittedAt: '2026-01-01 00:00:00',
        })
        .run();
      const id = seed({ enrichStatus: 'batched', enrichBatchId: 1 }).id;
      endBatch(api.state, 'msgbatch_late', [succeededResult(id)]);

      await pollBatches();

      expect(batchRows()[0]).toMatchObject({ status: 'processed', succeededCount: 1 });
      expect(row(id).enrichStatus).toBe('done');
    });

    it('fails a batch that Anthropic still reports in progress after 48 hours', async () => {
      dbMock.mock
        .db!.insert(aiBatches)
        .values({
          anthropicBatchId: 'msgbatch_late',
          status: 'in_progress',
          requestCount: 1,
          submittedAt: '2026-01-01 00:00:00',
        })
        .run();
      const id = seed({ enrichStatus: 'batched', enrichBatchId: 1 }).id;
      api.state.batches.set('msgbatch_late', batchObject({ id: 'msgbatch_late' }));

      await pollBatches();

      expect(batchRows()[0]).toMatchObject({
        status: 'failed',
        error: 'Still in progress after 48 hours',
      });
      expect(row(id)).toMatchObject(OVERFLOW);
    });

    it('fails a batch stuck in_progress for more than 48 hours that Anthropic cannot return, and releases its articles to the overflow with one more attempt', async () => {
      const warn = vi.spyOn(logger, 'warn');
      dbMock.mock
        .db!.insert(aiBatches)
        .values({
          anthropicBatchId: 'msgbatch_stuck',
          status: 'in_progress',
          requestCount: 1,
          submittedAt: '2026-01-01 00:00:00',
        })
        .run();
      const stuck = seed({ enrichStatus: 'batched', enrichBatchId: 1, enrichAttempts: 1 }).id;
      const summarized = seed({ enrichStatus: 'batched', enrichBatchId: 1, aiSummary: '**x**' }).id;
      const other = seed({ enrichStatus: 'batched', enrichBatchId: 2 }).id;

      await pollBatches();

      expect(batchRows()[0]).toMatchObject({
        status: 'failed',
        error: expect.stringContaining('48'),
      });
      expect(row(stuck)).toMatchObject({ ...OVERFLOW, enrichAttempts: 2 });
      expect(row(summarized)).toMatchObject({ enrichStatus: 'done', enrichAttempts: 0 });
      expect(row(other)).toMatchObject({ enrichStatus: 'batched', enrichBatchId: 2 });
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'enrich_batch_failed', batchId: 1 }),
        expect.any(String),
      );
    });

    it('fails an ended batch whose results are older than 29 days', async () => {
      dbMock.mock
        .db!.insert(aiBatches)
        .values({
          anthropicBatchId: 'msgbatch_old',
          status: 'ended',
          requestCount: 1,
          submittedAt: '2026-01-01 00:00:00',
          endedAt: '2026-01-01 12:00:00',
        })
        .run();
      const id = seed({ enrichStatus: 'batched', enrichBatchId: 1 }).id;

      await pollBatches();

      expect(batchRows()[0]).toMatchObject({
        status: 'failed',
        error: expect.stringContaining('29'),
      });
      expect(row(id)).toMatchObject(OVERFLOW);
    });

    it('does nothing without an API key', async () => {
      const id = seed().id;
      await submitBatch([id]);
      endBatch(api.state, 'msgbatch_test_1', [succeededResult(id)]);
      vi.stubEnv('ANTHROPIC_API_KEY', '');

      await pollBatches();

      expect(batchRows()[0]!.status).toBe('in_progress');
      expect(row(id).enrichStatus).toBe('batched');
    });
  });

  describe('release of a failed batch or request', () => {
    /** An `ai_batches` row submitted `submittedDaysAgo` days ago. */
    function insertBatch(status: 'in_progress' | 'ended', submittedDaysAgo: number): number {
      return dbMock.mock
        .db!.insert(aiBatches)
        .values({
          anthropicBatchId: `msgbatch_old_${status}`,
          status,
          requestCount: 1,
          submittedAt: daysAgo(submittedDaysAgo),
          endedAt: status === 'ended' ? daysAgo(submittedDaysAgo) : null,
        })
        .returning({ id: aiBatches.id })
        .get()!.id;
    }

    const sentIn = (n: number) => api.state.created[n]!.map((r) => r.custom_id);
    /** A result line for none of the batch's articles, so the stream is not empty. */
    const UNRELATED_RESULT = {
      custom_id: 'not-an-article',
      result: { type: 'expired' },
    } as const;

    it('an expired batch sends a never-attempted article outside the 14-day window back to the overflow, and the next tick submits it', async () => {
      setBatchPolicy();
      const batchId = insertBatch('ended', 30);
      const id = seed({
        savedAt: daysAgo(30),
        enrichStatus: 'batched',
        enrichBatchId: batchId,
      }).id;

      await pollBatches();

      expect(batchRows()[0]).toMatchObject({ status: 'failed' });
      expect(row(id)).toMatchObject({ ...OVERFLOW, enrichAttempts: 1 });
      expect(await submitDueBatch()).toBe(1);
      expect(sentIn(0)).toEqual([`article-${id}`]);
    });

    it('a backfilled auto-source article outside the 14-day window whose request errored goes back to the overflow, and the next tick submits it', async () => {
      const id = seed({ savedAt: daysAgo(30) }).id; // web_save: auto policy by default
      await submitBatch([id], { manual: true });
      endBatch(api.state, 'msgbatch_test_1', [failedResult(id, 'errored')]);

      await pollBatches();

      expect(row(id)).toMatchObject({ ...OVERFLOW, enrichAttempts: 1 });
      expect(await submitDueBatch()).toBe(1);
      expect(sentIn(1)).toEqual([`article-${id}`]);
    });

    it('a request that errors on the last attempt marks the article failed, not resubmitted and counted as an exhausted failure', async () => {
      const id = seed({ enrichAttempts: ENRICH_MAX_ATTEMPTS - 1 }).id;
      await submitBatch([id]);
      endBatch(api.state, 'msgbatch_test_1', [failedResult(id, 'errored')]);

      await pollBatches();

      expect(row(id)).toMatchObject({
        enrichStatus: 'failed',
        enrichAttempts: ENRICH_MAX_ATTEMPTS,
      });
      expect(await submitDueBatch()).toBe(0);
      const body = (await (await enrichStatus()).json()) as EnrichStatusResponse;
      expect(body).toMatchObject({ waitingForBatch: 0, failed: 1 });
    });

    it('a failed batch on the last attempt marks its unsummarized article failed', async () => {
      const batchId = insertBatch('ended', 30);
      const id = seed({
        enrichStatus: 'batched',
        enrichBatchId: batchId,
        enrichAttempts: ENRICH_MAX_ATTEMPTS - 1,
      }).id;

      await pollBatches();

      expect(row(id)).toMatchObject({
        enrichStatus: 'failed',
        enrichAttempts: ENRICH_MAX_ATTEMPTS,
      });
    });

    it('a failed batch or request releases an article that has a summary to done, attempts and summary unchanged', async () => {
      const failedBatch = insertBatch('ended', 30);
      const inFailedBatch = seed({
        enrichStatus: 'batched',
        enrichBatchId: failedBatch,
        enrichAttempts: 1,
        aiSummary: '**kept**',
      }).id;
      const legacy = seed({ enrichStatus: 'done', aiSummary: '**legacy**', enrichedAt: null }).id;
      await submitBatch([legacy], { manual: true });
      endBatch(api.state, 'msgbatch_test_1', [failedResult(legacy, 'errored')]);

      await pollBatches();

      expect(row(inFailedBatch)).toMatchObject({
        enrichStatus: 'done',
        enrichAttempts: 1,
        aiSummary: '**kept**',
      });
      expect(row(legacy)).toMatchObject({
        enrichStatus: 'done',
        enrichAttempts: 0,
        aiSummary: '**legacy**',
      });
    });

    it('a failed batch or request treats a summary of only tabs, newlines and spaces as no summary: overflow with one more attempt', async () => {
      const failedBatch = insertBatch('ended', 30);
      const inFailedBatch = seed({
        enrichStatus: 'batched',
        enrichBatchId: failedBatch,
        aiSummary: '\n',
      }).id;
      const errored = seed({ aiSummary: '\t\n \r' }).id;
      await submitBatch([errored]);
      endBatch(api.state, 'msgbatch_test_1', [failedResult(errored, 'errored')]);

      await pollBatches();

      expect(row(inFailedBatch)).toMatchObject({ ...OVERFLOW, enrichAttempts: 1 });
      expect(row(errored)).toMatchObject({ ...OVERFLOW, enrichAttempts: 1 });
    });

    it('a stuck batch still processing releases its articles to the overflow', async () => {
      const batchId = insertBatch('in_progress', 3);
      api.state.batches.set(
        'msgbatch_old_in_progress',
        batchObject({ id: 'msgbatch_old_in_progress' }),
      );
      const id = seed({ savedAt: daysAgo(30), enrichStatus: 'batched', enrichBatchId: batchId }).id;

      await pollBatches();

      expect(batchRows()[0]).toMatchObject({ status: 'failed' });
      expect(row(id)).toMatchObject({ ...OVERFLOW, enrichAttempts: 1 });
    });

    it('does not release an article that moved to another batch or a live run, and counts its failed request stale', async () => {
      const info = vi.spyOn(logger, 'info');
      const moved = seed().id;
      const live = seed().id;
      await submitBatch([moved, live]);
      dbMock.mock
        .db!.update(articles)
        .set({ enrichBatchId: 7 })
        .where(eq(articles.id, moved))
        .run();
      dbMock.mock
        .db!.update(articles)
        .set({ enrichStatus: 'running', enrichBatchId: null })
        .where(eq(articles.id, live))
        .run();
      endBatch(api.state, 'msgbatch_test_1', [
        failedResult(moved, 'errored'),
        failedResult(live, 'expired'),
      ]);

      await pollBatches();

      expect(row(moved)).toMatchObject({
        enrichStatus: 'batched',
        enrichBatchId: 7,
        enrichAttempts: 0,
      });
      expect(row(live)).toMatchObject({
        enrichStatus: 'running',
        enrichBatchId: null,
        enrichAttempts: 0,
      });
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'enrich_batch_processed', failed: 0, stale: 2 }),
        expect.any(String),
      );
    });

    it('releases an article with no result line in an ended batch to the overflow with one more attempt, and the next tick submits it', async () => {
      const warn = vi.spyOn(logger, 'warn');
      const info = vi.spyOn(logger, 'info');
      const answered = seed().id;
      const missing = seed().id;
      await submitBatch([answered, missing]);
      endBatch(api.state, 'msgbatch_test_1', [succeededResult(answered)]);

      await pollBatches();

      expect(row(answered)).toMatchObject({ enrichStatus: 'done', enrichBatchId: 1 });
      expect(row(missing)).toMatchObject({ ...OVERFLOW, enrichAttempts: 1 });
      expect(batchRows()[0]!.status).toBe('processed');
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'enrich_batch_result_missing',
          batchId: 1,
          anthropicBatchId: 'msgbatch_test_1',
          count: 1,
        }),
        expect.any(String),
      );
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'enrich_batch_processed', done: 1, missing: 1 }),
        expect.any(String),
      );
      expect(await submitDueBatch()).toBe(1);
      expect(sentIn(1)).toEqual([`article-${missing}`]);

      // The retry's batch ends with no result line at all: released again, one more attempt.
      endBatch(api.state, 'msgbatch_test_2', []);
      await pollBatches();

      expect(row(missing)).toMatchObject({ ...OVERFLOW, enrichAttempts: 2 });
      expect(batchRows()[1]!.status).toBe('processed');
    });

    it('releases an article with no result line that has a summary to done, attempts and summary unchanged, and one on its last attempt to failed', async () => {
      const legacy = seed({ enrichStatus: 'done', aiSummary: '**legacy**', enrichedAt: null }).id;
      const lastTry = seed({ enrichAttempts: ENRICH_MAX_ATTEMPTS - 1 }).id;
      await submitBatch([legacy, lastTry]);
      endBatch(api.state, 'msgbatch_test_1', [UNRELATED_RESULT]);

      await pollBatches();

      expect(row(legacy)).toMatchObject({
        enrichStatus: 'done',
        enrichAttempts: 0,
        aiSummary: '**legacy**',
      });
      expect(row(lastTry)).toMatchObject({
        enrichStatus: 'failed',
        enrichAttempts: ENRICH_MAX_ATTEMPTS,
      });
      expect(batchRows()[0]!.status).toBe('processed');
    });

    it('does not release an article with no result line that moved to another batch or a live run', async () => {
      const warn = vi.spyOn(logger, 'warn');
      const moved = seed().id;
      const live = seed().id;
      await submitBatch([moved, live]);
      dbMock.mock
        .db!.update(articles)
        .set({ enrichBatchId: 7 })
        .where(eq(articles.id, moved))
        .run();
      dbMock.mock
        .db!.update(articles)
        .set({ enrichStatus: 'running', enrichBatchId: null })
        .where(eq(articles.id, live))
        .run();
      endBatch(api.state, 'msgbatch_test_1', [UNRELATED_RESULT]);

      await pollBatches();

      expect(row(moved)).toMatchObject({
        enrichStatus: 'batched',
        enrichBatchId: 7,
        enrichAttempts: 0,
      });
      expect(row(live)).toMatchObject({
        enrichStatus: 'running',
        enrichBatchId: null,
        enrichAttempts: 0,
      });
      expect(batchRows()[0]!.status).toBe('processed');
      expect(warn).not.toHaveBeenCalledWith(
        expect.objectContaining({ event: 'enrich_batch_result_missing' }),
        expect.any(String),
      );
    });
  });

  describe('truncation flag', () => {
    /** An over-budget article: its request is truncated under `enrich_max_input_tokens`. */
    function seedLong(values: Partial<Parameters<typeof insertTestArticle>[1]> = {}) {
      setSetting('enrich_max_input_tokens', '10000', { encrypted: false });
      clearSettingsCache();
      return seed({ contentMarkdown: 'word '.repeat(12_000), ...values }).id;
    }
    /** A `done` legacy article with a summary that covers the whole document. */
    const LEGACY = {
      enrichStatus: 'done',
      aiSummary: '**legacy**',
      enrichedAt: null,
      enrichTruncated: false,
    } as const;
    const truncatedId = (result: ReturnType<typeof succeededResult>, id: number) => ({
      ...result,
      custom_id: `article-${id}-t`,
    });

    it('a legacy backfill of an over-budget article keeps its flag while batched', async () => {
      const id = seedLong(LEGACY);

      await submitBatch([id], { manual: true });

      expect(api.state.created[0]!.map((r) => r.custom_id)).toEqual([`article-${id}-t`]);
      expect(row(id)).toMatchObject({
        enrichStatus: 'batched',
        enrichBatchId: 1,
        aiSummary: '**legacy**',
        enrichTruncated: false,
      });
    });

    it('a failed request releases an over-budget legacy article to done with its old summary and flag', async () => {
      const errored = seedLong(LEGACY);
      const expired = seedLong(LEGACY);
      await submitBatch([errored, expired], { manual: true });
      endBatch(api.state, 'msgbatch_test_1', [
        truncatedId(failedResult(errored, 'errored'), errored),
        truncatedId(failedResult(expired, 'expired'), expired),
      ]);

      await pollBatches();

      for (const id of [errored, expired]) {
        expect(row(id)).toMatchObject({
          enrichStatus: 'done',
          aiSummary: '**legacy**',
          enrichTruncated: false,
        });
      }
    });

    it('a failed batch releases an over-budget legacy article to done with its old summary and flag', async () => {
      const id = seedLong(LEGACY);
      await submitBatch([id], { manual: true });
      dbMock.mock
        .db!.update(aiBatches)
        .set({ status: 'ended', submittedAt: daysAgo(30), endedAt: daysAgo(30) })
        .run();

      await pollBatches();

      expect(batchRows()[0]).toMatchObject({ status: 'failed' });
      expect(row(id)).toMatchObject({
        enrichStatus: 'done',
        aiSummary: '**legacy**',
        enrichTruncated: false,
      });
    });

    it('a truncated summary keeps its flag until a whole-document result lands, which clears it', async () => {
      const id = seed({ ...LEGACY, enrichTruncated: true }).id;

      await submitBatch([id], { manual: true });

      expect(api.state.created[0]!.map((r) => r.custom_id)).toEqual([`article-${id}`]);
      expect(row(id)).toMatchObject({ enrichStatus: 'batched', enrichTruncated: true });

      endBatch(api.state, 'msgbatch_test_1', [succeededResult(id)]);
      await pollBatches();

      expect(row(id)).toMatchObject({ enrichStatus: 'done', enrichTruncated: false });
      expect(row(id).aiSummary).toMatch(/^\*\*Unit tests catch regressions cheaply/);
    });

    it('a succeeded result for an article-{id}-t request writes the flag', async () => {
      const id = seedLong();
      await submitBatch([id]);
      endBatch(api.state, 'msgbatch_test_1', [truncatedId(succeededResult(id), id)]);

      await pollBatches();

      expect(row(id)).toMatchObject({ enrichStatus: 'done', enrichTruncated: true });
    });

    it('applies a result with the old article-{id} custom_id and counts foo-1 unknown', async () => {
      const info = vi.spyOn(logger, 'info');
      const id = seed({ enrichTruncated: true }).id;
      await submitBatch([id]);
      endBatch(api.state, 'msgbatch_test_1', [
        succeededResult(id),
        { custom_id: 'foo-1', result: { type: 'expired' } },
        { custom_id: `article-${id}-x`, result: { type: 'expired' } },
      ]);

      await pollBatches();

      expect(row(id)).toMatchObject({ enrichStatus: 'done', enrichTruncated: false });
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'enrich_batch_processed', done: 1, unknown: 2 }),
        expect.any(String),
      );
    });

    it('a stale succeeded result writes nothing, the flag included', async () => {
      const id = seedLong();
      await submitBatch([id]);
      dbMock.mock.db!.update(articles).set({ enrichBatchId: 2 }).where(eq(articles.id, id)).run();
      endBatch(api.state, 'msgbatch_test_1', [truncatedId(succeededResult(id), id)]);

      await pollBatches();

      expect(row(id)).toMatchObject({
        enrichStatus: 'batched',
        enrichBatchId: 2,
        aiSummary: null,
        enrichTruncated: false,
      });
    });

    it('does not stamp an article a live run took during the create, whatever its truncation', async () => {
      const long = seedLong();
      const short = seed().id;
      server.use(
        http.post(BATCHES_URL, async ({ request }) => {
          dbMock.mock
            .db!.update(articles)
            .set({ enrichStatus: 'running' })
            .where(eq(articles.id, long))
            .run();
          const body = (await request.json()) as { requests: unknown[] };
          return HttpResponse.json(
            batchObject({
              request_counts: {
                processing: body.requests.length,
                succeeded: 0,
                errored: 0,
                canceled: 0,
                expired: 0,
              },
            }),
          );
        }),
      );

      await submitBatch([long, short]);

      expect(row(long)).toMatchObject({ enrichStatus: 'running', enrichBatchId: null });
      expect(row(short)).toMatchObject({ enrichStatus: 'batched', enrichBatchId: 1 });
    });
  });
});
