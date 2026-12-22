import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { http } from 'msw';
import { eq } from 'drizzle-orm';
import { server, setupHandlers } from '../mocks/server';
import { BATCHES_URL, mockBatchApi } from '../mocks/anthropic-batches';

const dbMock = await vi.hoisted(async () => (await import('./setup')).createDbMock());
vi.mock('@/db', () => dbMock.mock);

import { getTestArticle, insertTestArticle, insertTestSource } from './setup';
import { aiBatches, articles } from '@/db/schema';
import { resetClient } from '@/lib/ai';
import { clearSettingsCache, setSetting } from '@/lib/settings';
import { DEFAULT_ENRICH_MODEL } from '@/lib/models';
import { BATCH_DISCOUNT, estimateCost, normalizeModelId, type ModelId } from '@/lib/pricing';
import { ENRICH_OUTPUT_TOKENS_ESTIMATE, estimateEnrichInputTokens } from '@/lib/enrichment-core';
import { BATCH_MAX_REQUESTS } from '@/lib/enrichment-batch';
import { POST as backfill } from '@/app/api/ai/enrich/backfill/route';
import type { EnrichBackfillResponse } from '@/types';

const api = mockBatchApi();
setupHandlers(...api.handlers);

const CONTENT = 'A detailed article about **testing** patterns.\n\nIt has two paragraphs.';

function seed(values: Partial<Parameters<typeof insertTestArticle>[1]> = {}) {
  return insertTestArticle(dbMock.mock.db!, {
    title: 'Backfill article',
    contentMarkdown: CONTENT,
    ...values,
  });
}

const row = (id: number) => getTestArticle(dbMock.mock.db!, id);

function request(body: unknown): NextRequest {
  return new NextRequest('http://localhost/api/ai/enrich/backfill', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function call(body: unknown, expected = 200): Promise<EnrichBackfillResponse> {
  const res = await backfill(request(body));
  expect(res.status, await res.clone().text()).toBe(expected);
  return (await res.json()) as EnrichBackfillResponse;
}

/** Ids of the articles the mocked create endpoint received, across batches. */
function submittedIds(): number[] {
  return api.state.created.flat().map((r) => Number(r.custom_id.replace('article-', '')));
}

describe('POST /api/ai/enrich/backfill', () => {
  let none: number;
  let failed: number;
  let legacy: number;
  let enriched: number;
  let rss: number;

  beforeEach(() => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test-dummy-key');
    dbMock.setup();
    clearSettingsCache();
    resetClient();
    api.state.created.length = 0;
    api.state.ids.length = 0;
    api.state.batches.clear();
    api.state.results.clear();

    none = seed().id;
    failed = seed({ enrichStatus: 'failed', enrichAttempts: 3 }).id;
    legacy = seed({ enrichStatus: 'done', aiSummary: '**legacy**', enrichedAt: null }).id;
    enriched = seed({
      enrichStatus: 'done',
      aiSummary: '**fresh**',
      enrichedAt: '2026-12-01 00:00:00',
    }).id;
    seed({ enrichStatus: 'queued' });
    seed({ enrichStatus: 'running' });
    seed({ enrichStatus: 'batched', enrichBatchId: 4 });
    seed({ enrichStatus: 'batched', enrichBatchId: null }); // A1 overflow: the tick's
    seed({ status: 'pending_review' });
    seed({ contentMarkdown: '', contentText: '  ' }); // nothing to enrich
    const feed = insertTestSource(dbMock.mock.db!, {
      type: 'rss_feed',
      name: 'Feed',
      feedUrl: 'https://example.com/feed.xml',
    });
    rss = seed({ sourceId: feed }).id;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('dry run (the default) returns the count and the discounted estimate and creates nothing', async () => {
    const res = await call({ scope: 'missing' });

    expect(res.articleCount).toBe(3);
    expect(res.submittedBatches).toBe(0);
    expect(res.estimatedCostUsd.min).toBeGreaterThan(0);
    expect(res.estimatedCostUsd.max).toBeGreaterThan(res.estimatedCostUsd.min);

    const inputTokens =
      3 * estimateEnrichInputTokens(CONTENT.length, DEFAULT_ENRICH_MODEL, 150_000);
    const expected = estimateCost({
      model: normalizeModelId(DEFAULT_ENRICH_MODEL) as ModelId,
      maxInputTokens: inputTokens,
      minOutputTokens: 3 * ENRICH_OUTPUT_TOKENS_ESTIMATE.min,
      maxOutputTokens: 3 * ENRICH_OUTPUT_TOKENS_ESTIMATE.max,
      maxWebSearches: 0,
    });
    expect(res.estimatedCostUsd.min).toBeCloseTo(expected.minUsd * BATCH_DISCOUNT, 8);
    expect(res.estimatedCostUsd.max).toBeCloseTo(expected.maxUsd * BATCH_DISCOUNT, 8);

    expect(api.state.created).toHaveLength(0);
    expect(dbMock.mock.db!.select().from(aiBatches).all()).toHaveLength(0);
    expect(row(none).enrichStatus).toBe('none');
  });

  it('scope missing selects none and failed articles, whatever their attempt count', async () => {
    const res = await call({ scope: 'missing', dryRun: false });
    expect(res.articleCount).toBe(3);
    expect(res.submittedBatches).toBe(1);
    expect(submittedIds().sort()).toEqual([none, failed, rss].sort());
  });

  it('scope legacy selects done articles with no enriched_at', async () => {
    const res = await call({ scope: 'legacy', dryRun: false });
    expect(res.articleCount).toBe(1);
    expect(submittedIds()).toEqual([legacy]);
    expect(row(enriched).enrichStatus).toBe('done');
  });

  it('scope all selects every article with content that is not queued, running, batched or pending review', async () => {
    const res = await call({ scope: 'all', dryRun: false });
    expect(res.articleCount).toBe(5);
    expect(submittedIds().sort()).toEqual([none, failed, legacy, enriched, rss].sort());
  });

  it('sourceTypes narrows the selection', async () => {
    const res = await call({ scope: 'missing', sourceTypes: ['rss_feed'], dryRun: false });
    expect(res.articleCount).toBe(1);
    expect(submittedIds()).toEqual([rss]);
  });

  it('submitting marks the articles batched and resets their attempts', async () => {
    await call({ scope: 'missing', dryRun: false });
    expect(row(failed)).toMatchObject({
      enrichStatus: 'batched',
      enrichBatchId: 1,
      enrichAttempts: 0,
    });
    expect(row(none)).toMatchObject({ enrichStatus: 'batched', enrichBatchId: 1 });
  });

  it(`splits the submission into batches of ${BATCH_MAX_REQUESTS}`, async () => {
    for (let i = 0; i < BATCH_MAX_REQUESTS; i += 1) seed();
    const res = await call({ scope: 'missing', dryRun: false });
    expect(res.articleCount).toBe(BATCH_MAX_REQUESTS + 3);
    expect(res.submittedBatches).toBe(2);
    expect(api.state.created.map((r) => r.length)).toEqual([BATCH_MAX_REQUESTS, 3]);
    expect(dbMock.mock.db!.select().from(aiBatches).all()).toHaveLength(2);
  });

  it('a later batch leaves out articles a live run or another batch took while an earlier batch was being created', async () => {
    // With the three beforeEach candidates, the first batch is full; ids ascending, the
    // four below make the second one.
    for (let i = 0; i < BATCH_MAX_REQUESTS - 3; i += 1) seed();
    const enrichedLive = seed().id;
    const running = seed().id;
    const takenByTick = seed().id;
    const stillWaiting = seed().id;
    server.use(
      http.post(BATCHES_URL, () => {
        if (api.state.created.length === 0) {
          // The sweep, the reader or the scheduler's own submit acts during the first create.
          const patch = (id: number, values: Partial<typeof articles.$inferInsert>) =>
            dbMock.mock.db!.update(articles).set(values).where(eq(articles.id, id)).run();
          patch(enrichedLive, { enrichStatus: 'done', aiSummary: '**live**' });
          patch(running, { enrichStatus: 'running' });
          patch(takenByTick, { enrichStatus: 'batched', enrichBatchId: 9 });
        }
        // Nothing returned: the shared mock create handler answers.
      }),
    );

    await call({ scope: 'missing', dryRun: false });

    expect(api.state.created).toHaveLength(2);
    const second = api.state.created[1]!.map((r) => Number(r.custom_id.replace('article-', '')));
    expect(second).toEqual([stillWaiting]);
    expect(row(enrichedLive)).toMatchObject({ enrichStatus: 'done', aiSummary: '**live**' });
    expect(row(takenByTick)).toMatchObject({ enrichStatus: 'batched', enrichBatchId: 9 });
  });

  it('uses the configured model of each source type for the estimate', async () => {
    setSetting('enrich_default_model', 'claude-haiku-4-5-20251001', { encrypted: false });
    clearSettingsCache();
    const sonnet = await call({ scope: 'missing' });
    setSetting('enrich_default_model', DEFAULT_ENRICH_MODEL, { encrypted: false });
    clearSettingsCache();
    const haiku = await call({ scope: 'missing' });
    expect(sonnet.estimatedCostUsd.max).not.toBeCloseTo(haiku.estimatedCostUsd.max, 10);
  });

  it('returns 422 on an unknown scope, a bad source type or a missing scope', async () => {
    await call({ scope: 'everything' }, 422);
    await call({ scope: 'missing', sourceTypes: ['bogus'] }, 422);
    await call({}, 422);
    expect(api.state.created).toHaveLength(0);
  });

  it('returns 400 on malformed JSON', async () => {
    await call('{not json', 400);
  });

  it('a real run without an API key returns 503 and submits nothing', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    await call({ scope: 'missing', dryRun: false }, 503);
    expect(api.state.created).toHaveLength(0);
    expect(row(none).enrichStatus).toBe('none');
  });

  it('a dry run needs no API key', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    const res = await call({ scope: 'missing' });
    expect(res.articleCount).toBe(3);
  });
});
