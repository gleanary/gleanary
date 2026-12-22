import { describe, it, expect, beforeEach, vi } from 'vitest';

const dbMock = await vi.hoisted(async () => (await import('./setup')).createDbMock());
vi.mock('@/db', () => dbMock.mock);

import { insertTestArticle, insertTestSource } from './setup';
import { aiBatches } from '@/db/schema';
import { clearSettingsCache, setSetting } from '@/lib/settings';
import { GET as status } from '@/app/api/ai/enrich/status/route';
import type { EnrichStatusResponse } from '@/types';

function seed(values: Partial<Parameters<typeof insertTestArticle>[1]> = {}) {
  return insertTestArticle(dbMock.mock.db!, {
    title: 'Status article',
    ...values,
  });
}

async function fetchStatus(): Promise<EnrichStatusResponse> {
  const res = await status();
  expect(res.status).toBe(200);
  return (await res.json()) as EnrichStatusResponse;
}

describe('GET /api/ai/enrich/status', () => {
  beforeEach(() => {
    dbMock.setup();
    clearSettingsCache();
  });

  it('reports zeros and no batches on an empty DB', async () => {
    expect(await fetchStatus()).toEqual({
      queue: { queued: 0, running: 0 },
      waitingForBatch: 0,
      batches: [],
      failed: 0,
    });
  });

  it('counts by enrich_status from the DB, with A1 overflow and batch-policy articles waiting for batch', async () => {
    setSetting('enrich_mode_rss_feed', 'batch', { encrypted: false });
    clearSettingsCache();
    const rss = insertTestSource(dbMock.mock.db!, {
      type: 'rss_feed',
      name: 'Feed',
      feedUrl: 'https://example.com/feed.xml',
    });

    seed({ enrichStatus: 'queued' });
    seed({ enrichStatus: 'queued' });
    seed({ enrichStatus: 'running' });
    seed({ enrichStatus: 'failed', enrichAttempts: 3 });
    seed({ enrichStatus: 'failed', enrichAttempts: 1 });
    seed({ enrichStatus: 'batched', enrichBatchId: null }); // A1 overflow
    seed({ enrichStatus: 'batched', enrichBatchId: 7 }); // submitted: not waiting
    seed({ sourceId: rss }); // none + batch policy
    seed({ sourceId: rss, enrichStatus: 'failed', enrichAttempts: 1 }); // failed is not waiting
    seed({ sourceId: rss, enrichStatus: 'none', enrichAttempts: 3 }); // exhausted: not waiting
    seed({ sourceId: rss, status: 'pending_review' }); // never enriched: not waiting
    seed(); // none + auto policy: the sweep's, not the batch's
    seed({ enrichStatus: 'done', aiSummary: '**x**' });

    expect(await fetchStatus()).toEqual({
      queue: { queued: 2, running: 1 },
      waitingForBatch: 2,
      batches: [],
      failed: 1,
    });
  });

  it('lists the 10 most recent batches, newest first', async () => {
    const db = dbMock.mock.db!;
    for (let i = 1; i <= 11; i += 1) {
      db.insert(aiBatches)
        .values({
          anthropicBatchId: `msgbatch_${i}`,
          status: i === 11 ? 'in_progress' : 'processed',
          requestCount: i,
          submittedAt: `2026-01-${String(i).padStart(2, '0')} 00:00:00`,
          endedAt: i === 11 ? null : `2026-01-${String(i).padStart(2, '0')} 01:00:00`,
        })
        .run();
    }

    const { batches } = await fetchStatus();
    expect(batches).toHaveLength(10);
    expect(batches[0]).toEqual({
      id: 11,
      status: 'in_progress',
      requestCount: 11,
      submittedAt: '2026-01-11 00:00:00',
      endedAt: null,
    });
    expect(batches.map((b) => b.id)).toEqual([11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
  });
});
