import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { inArray } from 'drizzle-orm';
import { server, setupHandlers } from '../mocks/server';

const dbMock = await vi.hoisted(async () => (await import('./setup')).createDbMock());
vi.mock('@/db', () => dbMock.mock);

import { getTestArticle, insertTestArticle, insertTestSource } from './setup';
import { articles } from '@/db/schema';
import { resetClient } from '@/lib/ai';
import { clearSettingsCache, setSetting } from '@/lib/settings';
import {
  ENRICH_CONCURRENCY,
  drainEnrichQueue,
  enqueueForEnrichment,
  enrichArticle,
  enrichNow,
  enrichQueueStats,
  onArticlesIngested,
} from '@/lib/enrichment';
import { logger } from '@/lib/logger';
import { expectActiveModel } from '../mocks/active-models';
import toolFixture from '../mocks/fixtures/claude-tool-response.json';
import { MESSAGES_URL } from '../mocks/anthropic-model-tripwire';
import { holdClaude, releaseClaude, tick } from '../mocks/claude-gate';

let claudeCalls = 0;
const countCall = () => {
  claudeCalls += 1;
};

setupHandlers(
  http.post(MESSAGES_URL, async ({ request }) => {
    const body = (await request.json()) as Record<string, unknown>;
    claudeCalls += 1;
    expectActiveModel(body.model);
    return HttpResponse.json({ ...toolFixture, model: body.model });
  }),
);

function seed(values: Partial<Parameters<typeof insertTestArticle>[1]> = {}) {
  return insertTestArticle(dbMock.mock.db!, {
    title: 'Queued article',
    contentMarkdown: 'A detailed article about **testing** patterns.\n\nIt has two paragraphs.',
    ...values,
  });
}

function seedMany(count: number, values: Partial<Parameters<typeof insertTestArticle>[1]> = {}) {
  return Array.from({ length: count }, () => seed(values).id);
}

const row = (id: number) => getTestArticle(dbMock.mock.db!, id);

function statuses(ids: number[]) {
  return dbMock.mock
    .db!.select({ id: articles.id, enrichStatus: articles.enrichStatus })
    .from(articles)
    .where(inArray(articles.id, ids))
    .all()
    .map((r) => r.enrichStatus);
}

function rssSourceId() {
  return insertTestSource(dbMock.mock.db!, {
    type: 'rss_feed',
    name: 'Feed',
    feedUrl: 'https://example.com/feed.xml',
  });
}

describe('live enrichment queue', () => {
  beforeEach(() => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test-dummy-key');
    vi.stubEnv('ENRICH_BACKGROUND_DISABLED', '');
    dbMock.setup();
    clearSettingsCache();
    resetClient();
    claudeCalls = 0;
  });

  afterEach(async () => {
    releaseClaude();
    await drainEnrichQueue();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('onArticlesIngested', () => {
    it('queues auto-policy articles and enriches them in the background', async () => {
      const ids = seedMany(2);
      onArticlesIngested(ids);
      await drainEnrichQueue();
      expect(statuses(ids)).toEqual(['done', 'done']);
      expect(claudeCalls).toBe(2);
      expect(enrichQueueStats()).toEqual({ waiting: 0, running: 0 });
    });

    it(`runs at most ${ENRICH_CONCURRENCY} articles at a time, the rest wait as queued`, async () => {
      holdClaude(countCall);
      const ids = seedMany(3);
      onArticlesIngested(ids);
      await tick();
      expect(enrichQueueStats()).toEqual({ waiting: 1, running: 2 });
      expect(statuses(ids).sort()).toEqual(['queued', 'running', 'running']);
      expect(claudeCalls).toBe(2);

      releaseClaude();
      await drainEnrichQueue();
      expect(statuses(ids)).toEqual(['done', 'done', 'done']);
      expect(claudeCalls).toBe(3);
    });

    it('leaves lazy-policy articles at none with no call', async () => {
      const id = seed({ sourceId: rssSourceId() }).id;
      onArticlesIngested([id]);
      await drainEnrichQueue();
      expect(row(id).enrichStatus).toBe('none');
      expect(claudeCalls).toBe(0);
    });

    it('leaves batch-policy articles at none', async () => {
      setSetting('enrich_mode_web_save', 'batch', { encrypted: false });
      clearSettingsCache();
      const id = seed().id;
      onArticlesIngested([id]);
      await drainEnrichQueue();
      expect(row(id)).toMatchObject({ enrichStatus: 'none', enrichBatchId: null });
      expect(claudeCalls).toBe(0);
    });

    it('does nothing, silently, when no API key is configured', async () => {
      vi.stubEnv('ANTHROPIC_API_KEY', '');
      const info = vi.spyOn(logger, 'info');
      const warn = vi.spyOn(logger, 'warn');
      const id = seed().id;
      onArticlesIngested([id]);
      await drainEnrichQueue();
      expect(row(id).enrichStatus).toBe('none');
      expect(claudeCalls).toBe(0);
      expect(info).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    });

    it('does nothing when ENRICH_BACKGROUND_DISABLED=true', async () => {
      vi.stubEnv('ENRICH_BACKGROUND_DISABLED', 'true');
      const id = seed().id;
      onArticlesIngested([id]);
      await drainEnrichQueue();
      expect(row(id).enrichStatus).toBe('none');
      expect(claudeCalls).toBe(0);
    });

    it('A1: a run over enrich_bulk_threshold stores every auto article as batched with a NULL batch id', async () => {
      setSetting('enrich_bulk_threshold', '5', { encrypted: false });
      clearSettingsCache();
      const autoIds = seedMany(6);
      const lazyId = seed({ sourceId: rssSourceId() }).id;
      onArticlesIngested([...autoIds, lazyId]);
      await drainEnrichQueue();
      expect(statuses(autoIds)).toEqual(Array(6).fill('batched'));
      expect(autoIds.map((id) => row(id).enrichBatchId)).toEqual(Array(6).fill(null));
      expect(row(lazyId).enrichStatus).toBe('none');
      expect(claudeCalls).toBe(0);
    });

    it('A1 counts auto articles per run: exactly the threshold is still enqueued', async () => {
      setSetting('enrich_bulk_threshold', '5', { encrypted: false });
      clearSettingsCache();
      const ids = seedMany(5);
      onArticlesIngested(ids);
      await drainEnrichQueue();
      expect(statuses(ids)).toEqual(Array(5).fill('done'));
      expect(claudeCalls).toBe(5);
    });

    it('enqueues an id that is already waiting only once', async () => {
      holdClaude(countCall);
      const [a, b, c] = seedMany(3);
      onArticlesIngested([a!, b!, c!]);
      onArticlesIngested([c!]);
      await tick();
      expect(enrichQueueStats()).toEqual({ waiting: 1, running: 2 });
      releaseClaude();
      await drainEnrichQueue();
      expect(claudeCalls).toBe(3);
    });

    it('leaves an article another path enriched during the run alone: no second call', async () => {
      const summary = '**Enriched mid-run**';
      const doneId = seed({ enrichStatus: 'done', aiSummary: summary }).id;
      const freshId = seed().id;
      onArticlesIngested([doneId, freshId]);
      await drainEnrichQueue();
      expect(row(doneId)).toMatchObject({ enrichStatus: 'done', aiSummary: summary });
      expect(row(freshId).enrichStatus).toBe('done');
      expect(claudeCalls).toBe(1);
    });

    it('still enqueues an article the sweep failed during the run (a PDF swept mid-OCR, before its content was written)', async () => {
      const id = seed({ enrichStatus: 'failed', enrichAttempts: 3 }).id;
      onArticlesIngested([id]);
      await drainEnrichQueue();
      expect(row(id).enrichStatus).toBe('done');
      expect(claudeCalls).toBe(1);
    });

    it('A1 batches only the articles not taken by another path, and counts only them against the threshold', async () => {
      setSetting('enrich_bulk_threshold', '2', { encrypted: false });
      clearSettingsCache();
      const freshIds = seedMany(3);
      const doneId = seed({ enrichStatus: 'done', aiSummary: '**Kept**' }).id;
      const queuedId = seed({ enrichStatus: 'queued' }).id;
      const runningId = seed({ enrichStatus: 'running' }).id;
      onArticlesIngested([...freshIds, doneId, queuedId, runningId]);
      expect(statuses(freshIds)).toEqual(Array(3).fill('batched'));
      expect(row(doneId)).toMatchObject({ enrichStatus: 'done', enrichBatchId: null });
      expect(row(queuedId).enrichStatus).toBe('queued');
      expect(row(runningId).enrichStatus).toBe('running');
      expect(claudeCalls).toBe(0);
    });

    it('ignores an empty list and unknown ids', async () => {
      onArticlesIngested([]);
      onArticlesIngested([99_999]);
      await drainEnrichQueue();
      expect(claudeCalls).toBe(0);
    });

    it('never throws into the ingestion path: a failure is logged', async () => {
      const error = vi.spyOn(logger, 'error');
      const id = seed().id;
      vi.spyOn(dbMock.mock.db!, 'select').mockImplementationOnce(() => {
        throw new Error('db exploded');
      });
      expect(() => onArticlesIngested([id])).not.toThrow();
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'enrich_ingest_hook_failed' }),
        expect.any(String),
      );
    });
  });

  describe('workers', () => {
    it('puts an article back to none, attempts unchanged, when the run rejects before it starts', async () => {
      vi.stubEnv('ANTHROPIC_API_KEY', '');
      const warn = vi.spyOn(logger, 'warn');
      const id = seed({ enrichStatus: 'failed', enrichAttempts: 1 }).id;
      enqueueForEnrichment([id]);
      await drainEnrichQueue();
      expect(row(id)).toMatchObject({ enrichStatus: 'none', enrichAttempts: 1 });
      expect(claudeCalls).toBe(0);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'enrich_queue_run_failed', articleId: id }),
        expect.any(String),
      );
    });

    it('logs a run whose status writes throw, and frees the worker slot', async () => {
      const error = vi.spyOn(logger, 'error');
      const warn = vi.spyOn(logger, 'warn');
      const id = seed().id;
      // The first write marks the article queued; the run's `running` write and the
      // failure write that follows both hit a locked DB
      const db = dbMock.mock.db!;
      const update = db.update.bind(db);
      let writes = 0;
      vi.spyOn(db, 'update').mockImplementation((table) => {
        if (++writes >= 2) throw new Error('database is locked');
        return update(table);
      });
      enqueueForEnrichment([id]);
      await drainEnrichQueue();
      expect(enrichQueueStats()).toEqual({ waiting: 0, running: 0 });
      expect(row(id).enrichStatus).toBe('queued');
      expect(claudeCalls).toBe(0);
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'enrich_status_write_failed', articleId: id }),
        expect.any(String),
      );
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'enrich_failed', articleId: id, attempts: null }),
        expect.any(String),
      );
    });

    it('survives a reset write that throws: logged, the worker slot is freed', async () => {
      vi.stubEnv('ANTHROPIC_API_KEY', '');
      const error = vi.spyOn(logger, 'error');
      const id = seed().id;
      // The first write marks the article queued; the worker's run rejects at once (no
      // key) and its reset is the second write, still inside enqueueForEnrichment
      const db = dbMock.mock.db!;
      const update = db.update.bind(db);
      let writes = 0;
      vi.spyOn(db, 'update').mockImplementation((table) => {
        if (++writes === 2) throw new Error('database is locked');
        return update(table);
      });
      enqueueForEnrichment([id]);
      await drainEnrichQueue();
      expect(enrichQueueStats()).toEqual({ waiting: 0, running: 0 });
      expect(row(id).enrichStatus).toBe('queued');
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'enrich_queue_release_failed', articleId: id }),
        expect.any(String),
      );
    });

    it('leaves a failed live call as failed with attempts + 1', async () => {
      server.use(
        http.post(MESSAGES_URL, () => {
          claudeCalls += 1;
          return HttpResponse.json(
            { error: { type: 'api_error', message: 'boom' } },
            { status: 500 },
          );
        }),
      );
      const id = seed({ enrichStatus: 'failed', enrichAttempts: 1 }).id;
      enqueueForEnrichment([id]);
      await drainEnrichQueue();
      expect(row(id)).toMatchObject({ enrichStatus: 'failed', enrichAttempts: 2 });
      expect(claudeCalls).toBe(1);
    });

    it('does not enrich a pending_review article and resets it to none', async () => {
      const id = seed({ status: 'pending_review' }).id;
      enqueueForEnrichment([id]);
      await drainEnrichQueue();
      expect(row(id)).toMatchObject({ enrichStatus: 'none', enrichAttempts: 0 });
      expect(claudeCalls).toBe(0);
    });
  });

  describe('enrichNow', () => {
    it('pulls a waiting article out of the queue and runs it at once, once', async () => {
      holdClaude(countCall);
      const [a, b, c] = seedMany(3);
      onArticlesIngested([a!, b!, c!]);
      await tick();
      expect(row(c!).enrichStatus).toBe('queued');

      const run = enrichNow(c!, { force: false });
      await tick();
      expect(enrichQueueStats()).toEqual({ waiting: 0, running: 2 });
      expect(row(c!).enrichStatus).toBe('running');
      expect(claudeCalls).toBe(3);

      releaseClaude();
      const result = await run;
      await drainEnrichQueue();
      expect(result.article.enrichStatus).toBe('done');
      expect(statuses([a!, b!, c!])).toEqual(['done', 'done', 'done']);
      expect(claudeCalls).toBe(3);
    });

    it('puts a waiting article back to none, attempts unchanged, when its run rejects before it starts', async () => {
      holdClaude(countCall);
      const warn = vi.spyOn(logger, 'warn');
      const [a, b, c] = seedMany(3, { enrichAttempts: 1 });
      onArticlesIngested([a!, b!, c!]);
      await tick();
      expect(row(c!).enrichStatus).toBe('queued');

      // The key goes away while c waits: the manual run can't start, and c is no longer in
      // the queue, so nothing else would release it
      vi.stubEnv('ANTHROPIC_API_KEY', '');
      clearSettingsCache();
      await expect(enrichNow(c!, { force: false })).rejects.toMatchObject({ statusCode: 503 });
      expect(row(c!)).toMatchObject({ enrichStatus: 'none', enrichAttempts: 1 });
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'enrich_queue_run_failed', articleId: c }),
        expect.any(String),
      );
    });

    it('joins the in-flight run of an article a worker is already enriching', async () => {
      holdClaude(countCall);
      const id = seed().id;
      onArticlesIngested([id]);
      await tick();
      const run = enrichNow(id, { force: true });
      releaseClaude();
      await run;
      await drainEnrichQueue();
      expect(claudeCalls).toBe(1);
    });

    it('runs with manual: true, so a failed article gets its attempts reset', async () => {
      const id = seed({ enrichStatus: 'failed', enrichAttempts: 3 }).id;
      const result = await enrichNow(id, { force: false });
      expect(result.cached).toBe(false);
      expect(row(id)).toMatchObject({ enrichStatus: 'done', enrichAttempts: 0 });
    });

    it('returns the cached result for a done article without force', async () => {
      const id = seed({ enrichStatus: 'done', aiSummary: '**Old**' }).id;
      const result = await enrichNow(id, { force: false });
      expect(result).toMatchObject({ cached: true, article: { aiSummary: '**Old**' } });
      expect(claudeCalls).toBe(0);
    });
  });

  describe('drainEnrichQueue', () => {
    it('resolves at once when nothing is queued or running', async () => {
      await expect(drainEnrichQueue()).resolves.toBeUndefined();
    });
  });

  describe('module state', () => {
    it('two module instances share the queue and the in-flight map', async () => {
      holdClaude(countCall);
      const [a, b, c] = seedMany(3);
      onArticlesIngested([a!, b!, c!]);
      await tick();

      vi.resetModules();
      const second = await import('@/lib/enrichment');
      expect(second.onArticlesIngested).not.toBe(onArticlesIngested);
      expect(second.enrichQueueStats()).toEqual({ waiting: 1, running: 2 });

      // The second instance sees the first instance's run: no new Claude call.
      const joined = second.enrichArticle(a!);
      await tick();
      expect(claudeCalls).toBe(2);

      // And pulls the waiting article from the shared queue.
      const pulled = second.enrichNow(c!, { force: false });
      await tick();
      expect(enrichQueueStats()).toEqual({ waiting: 0, running: 2 });
      expect(claudeCalls).toBe(3);

      releaseClaude();
      await Promise.all([joined, pulled, second.drainEnrichQueue(), drainEnrichQueue()]);
      expect(statuses([a!, b!, c!])).toEqual(['done', 'done', 'done']);
      expect(claudeCalls).toBe(3);
      expect(await enrichArticle(a!)).toMatchObject({ cached: true });
    });
  });
});
