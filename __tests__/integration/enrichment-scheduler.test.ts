import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';

const dbMock = await vi.hoisted(async () => (await import('./setup')).createDbMock());
vi.mock('@/db', () => dbMock.mock);

const { mockSchedule, mockDestroy, mockOn } = vi.hoisted(() => ({
  mockSchedule: vi.fn(),
  mockDestroy: vi.fn(),
  mockOn: vi.fn(),
}));
vi.mock('node-cron', () => ({
  default: {
    schedule: (...args: unknown[]) => {
      mockSchedule(...args);
      return { destroy: mockDestroy, on: mockOn };
    },
  },
}));

const mockEnqueue = vi.hoisted(() => vi.fn());
vi.mock('@/lib/enrichment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/enrichment')>()),
  enqueueForEnrichment: mockEnqueue,
}));

const { mockSubmitDue, mockPoll } = vi.hoisted(() => ({
  mockSubmitDue: vi.fn(),
  mockPoll: vi.fn(),
}));
vi.mock('@/lib/enrichment-batch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/enrichment-batch')>()),
  submitDueBatch: mockSubmitDue,
  pollBatches: mockPoll,
}));

import { getTestArticle, insertTestArticle, insertTestSource } from './setup';
import { articles } from '@/db/schema';
import { clearSettingsCache, setSetting } from '@/lib/settings';
import { logger } from '@/lib/logger';
import { ENRICH_MAX_ATTEMPTS } from '@/lib/enrichment-core';
import { GET as enrichStatus } from '@/app/api/ai/enrich/status/route';
import type { EnrichStatusResponse } from '@/types';
import {
  ENRICH_SWEEP_LIMIT,
  initEnrichmentScheduler,
  recoverEnrichmentState,
  startEnrichmentScheduler,
  stopEnrichmentScheduler,
  sweepAutoEnrichment,
} from '@/lib/enrichment-scheduler';

function seed(values: Partial<Parameters<typeof insertTestArticle>[1]> = {}) {
  return insertTestArticle(dbMock.mock.db!, {
    title: 'Swept article',
    contentMarkdown: 'Some content.',
    ...values,
  });
}

const row = (id: number) => getTestArticle(dbMock.mock.db!, id);

function rssSourceId() {
  return insertTestSource(dbMock.mock.db!, {
    type: 'rss_feed',
    name: 'Feed',
    feedUrl: 'https://example.com/feed.xml',
  });
}

/** The ids the sweep enqueued, flattened across calls. */
function enqueuedIds(): number[] {
  return mockEnqueue.mock.calls.flatMap((call) => call[0] as number[]);
}

describe('enrichment scheduler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSubmitDue.mockResolvedValue(0);
    mockPoll.mockResolvedValue(undefined);
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test-dummy-key');
    vi.stubEnv('ENRICH_BACKGROUND_DISABLED', '');
    dbMock.setup();
    clearSettingsCache();
    stopEnrichmentScheduler();
  });

  afterEach(() => {
    stopEnrichmentScheduler();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('recoverEnrichmentState', () => {
    it('sends queued and running rows with a summary to done, attempts unchanged', () => {
      const queuedWithSummary = seed({
        enrichStatus: 'queued',
        aiSummary: '**Kept**',
        enrichAttempts: 1,
      }).id;
      const runningWithSummary = seed({
        enrichStatus: 'running',
        aiSummary: '**Kept**',
        enrichAttempts: 2,
      }).id;

      expect(recoverEnrichmentState()).toEqual({ done: 2, reset: 0, failed: 0 });

      expect(row(queuedWithSummary)).toMatchObject({ enrichStatus: 'done', enrichAttempts: 1 });
      expect(row(runningWithSummary)).toMatchObject({ enrichStatus: 'done', enrichAttempts: 2 });
    });

    it('sends a queued row without a summary to none, attempts unchanged: it never started a call', () => {
      const queuedBlank = seed({ enrichStatus: 'queued', aiSummary: '   ' }).id;
      const queuedRetry = seed({ enrichStatus: 'queued', enrichAttempts: 2 }).id;

      expect(recoverEnrichmentState()).toEqual({ done: 0, reset: 2, failed: 0 });

      expect(row(queuedBlank)).toMatchObject({ enrichStatus: 'none', enrichAttempts: 0 });
      expect(row(queuedRetry)).toMatchObject({ enrichStatus: 'none', enrichAttempts: 2 });
    });

    it('treats a summary of only tabs, newlines and spaces as no summary, as JS trim() does', () => {
      const newline = seed({ enrichStatus: 'running', aiSummary: '\n' }).id;
      const mixed = seed({ enrichStatus: 'running', aiSummary: '\t\n \r' }).id;

      expect(recoverEnrichmentState()).toEqual({ done: 0, reset: 2, failed: 0 });

      expect(row(newline)).toMatchObject({ enrichStatus: 'none', enrichAttempts: 1 });
      expect(row(mixed)).toMatchObject({ enrichStatus: 'none', enrichAttempts: 1 });
    });

    it('counts an attempt for an interrupted running row: none under the cap, and the sweep still takes it', () => {
      const id = seed({ enrichStatus: 'running' }).id;

      expect(recoverEnrichmentState()).toEqual({ done: 0, reset: 1, failed: 0 });

      expect(row(id)).toMatchObject({ enrichStatus: 'none', enrichAttempts: 1 });
      expect(sweepAutoEnrichment()).toBe(1);
      expect(enqueuedIds()).toEqual([id]);
    });

    it('sends an interrupted running row to failed when its attempt reaches the cap', async () => {
      const id = seed({ enrichStatus: 'running', enrichAttempts: ENRICH_MAX_ATTEMPTS - 1 }).id;

      expect(recoverEnrichmentState()).toEqual({ done: 0, reset: 0, failed: 1 });

      expect(row(id)).toMatchObject({
        enrichStatus: 'failed',
        enrichAttempts: ENRICH_MAX_ATTEMPTS,
      });
      const res = await enrichStatus();
      expect(((await res.json()) as EnrichStatusResponse).failed).toBe(1);
    });

    it('an article whose run keeps crashing the process stops being re-queued at the attempt cap', () => {
      const id = seed().id;
      for (let crash = 1; crash <= ENRICH_MAX_ATTEMPTS; crash += 1) {
        dbMock.mock
          .db!.update(articles)
          .set({ enrichStatus: 'running' })
          .where(eq(articles.id, id))
          .run();
        recoverEnrichmentState();
      }

      expect(row(id)).toMatchObject({
        enrichStatus: 'failed',
        enrichAttempts: ENRICH_MAX_ATTEMPTS,
      });
      expect(sweepAutoEnrichment()).toBe(0);
      expect(mockEnqueue).not.toHaveBeenCalled();
    });

    it('leaves batched, done, failed and none rows alone', () => {
      const batched = seed({ enrichStatus: 'batched', enrichBatchId: 3 }).id;
      const overflow = seed({ enrichStatus: 'batched' }).id;
      const done = seed({ enrichStatus: 'done', aiSummary: '**x**' }).id;
      const failed = seed({ enrichStatus: 'failed', enrichAttempts: 1 }).id;
      const none = seed({ aiSummary: '**legacy, never marked**' }).id;

      expect(recoverEnrichmentState()).toEqual({ done: 0, reset: 0, failed: 0 });

      expect(row(batched)).toMatchObject({ enrichStatus: 'batched', enrichBatchId: 3 });
      expect(row(overflow)).toMatchObject({ enrichStatus: 'batched', enrichBatchId: null });
      expect(row(done).enrichStatus).toBe('done');
      expect(row(failed)).toMatchObject({ enrichStatus: 'failed', enrichAttempts: 1 });
      expect(row(none)).toMatchObject({ enrichStatus: 'none', enrichAttempts: 0 });
    });
  });

  describe('sweepAutoEnrichment', () => {
    it('enqueues none and failed auto articles under 3 attempts, saved in the last 14 days', () => {
      const fresh = seed().id;
      const retry = seed({ enrichStatus: 'failed', enrichAttempts: 2 }).id;
      seed({ enrichStatus: 'failed', enrichAttempts: 3 }); // exhausted
      seed({ savedAt: '2020-01-01 00:00:00' }); // older than the window
      seed({ sourceId: rssSourceId() }); // lazy policy
      seed({ status: 'pending_review' });
      seed({ enrichStatus: 'batched' }); // A1 overflow
      seed({ enrichStatus: 'queued' });
      seed({ enrichStatus: 'done', aiSummary: '**x**' });

      expect(sweepAutoEnrichment()).toBe(2);
      expect(enqueuedIds().sort()).toEqual([fresh, retry].sort());
    });

    it('follows the policy settings: a batch-mode source is not swept, an auto RSS feed is', () => {
      setSetting('enrich_mode_web_save', 'batch', { encrypted: false });
      setSetting('enrich_mode_rss_feed', 'auto', { encrypted: false });
      clearSettingsCache();
      seed(); // web_save: batch mode
      const rss = seed({ sourceId: rssSourceId() }).id;

      expect(sweepAutoEnrichment()).toBe(1);
      expect(enqueuedIds()).toEqual([rss]);
    });

    it(`enqueues at most ${ENRICH_SWEEP_LIMIT} articles per tick`, () => {
      const ids = Array.from({ length: ENRICH_SWEEP_LIMIT + 5 }, () => seed().id);
      expect(sweepAutoEnrichment()).toBe(ENRICH_SWEEP_LIMIT);
      expect(enqueuedIds()).toHaveLength(ENRICH_SWEEP_LIMIT);
      expect(ids).toEqual(expect.arrayContaining(enqueuedIds()));
    });

    it('does nothing without an API key', () => {
      vi.stubEnv('ANTHROPIC_API_KEY', '');
      const id = seed().id;
      expect(sweepAutoEnrichment()).toBe(0);
      expect(mockEnqueue).not.toHaveBeenCalled();
      expect(row(id).enrichStatus).toBe('none');
    });
  });

  describe('scheduler lifecycle', () => {
    it('init runs recovery before the cron starts, every 5 minutes without overlap', async () => {
      const stale = seed({ enrichStatus: 'running' }).id;
      await initEnrichmentScheduler();

      expect(row(stale)).toMatchObject({ enrichStatus: 'none', enrichAttempts: 1 });
      expect(mockSchedule).toHaveBeenCalledTimes(1);
      expect(mockSchedule.mock.calls[0]![0]).toBe('*/5 * * * *');
      expect(mockSchedule.mock.calls[0]![2]).toMatchObject({ noOverlap: true });
      expect(mockOn).toHaveBeenCalledWith('execution:overlap', expect.any(Function));
    });

    it('does not start, and does not recover, when ENRICH_BACKGROUND_DISABLED=true', async () => {
      vi.stubEnv('ENRICH_BACKGROUND_DISABLED', 'true');
      const stale = seed({ enrichStatus: 'running' }).id;
      await initEnrichmentScheduler();
      expect(row(stale).enrichStatus).toBe('running');
      expect(mockSchedule).not.toHaveBeenCalled();
    });

    it('a tick runs the auto sweep, then the batch submit, then the batch poll', async () => {
      const id = seed().id;
      startEnrichmentScheduler();
      const tick = mockSchedule.mock.calls[0]![1] as () => Promise<void>;
      await tick();
      expect(enqueuedIds()).toEqual([id]);
      expect(mockSubmitDue).toHaveBeenCalledTimes(1);
      expect(mockPoll).toHaveBeenCalledTimes(1);
      const order = [mockEnqueue, mockSubmitDue, mockPoll].map(
        (mock) => mock.mock.invocationCallOrder[0]!,
      );
      expect(order).toEqual([...order].sort((a, b) => a - b));
    });

    it('a tick does nothing when ENRICH_BACKGROUND_DISABLED=true', async () => {
      startEnrichmentScheduler();
      vi.stubEnv('ENRICH_BACKGROUND_DISABLED', 'true');
      seed();
      const tick = mockSchedule.mock.calls[0]![1] as () => Promise<void>;
      await tick();
      expect(mockEnqueue).not.toHaveBeenCalled();
      expect(mockSubmitDue).not.toHaveBeenCalled();
      expect(mockPoll).not.toHaveBeenCalled();
    });

    it('a step that throws is logged with its name, not rethrown, and the next steps still run', async () => {
      const error = vi.spyOn(logger, 'error');
      mockEnqueue.mockImplementationOnce(() => {
        throw new Error('queue broke');
      });
      mockSubmitDue.mockRejectedValueOnce(new Error('submit broke'));
      seed();
      startEnrichmentScheduler();
      const tick = mockSchedule.mock.calls[0]![1] as () => Promise<void>;
      await expect(tick()).resolves.toBeUndefined();
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'enrich_scheduler_error', step: 'sweep' }),
        expect.any(String),
      );
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'enrich_scheduler_error', step: 'batch_submit' }),
        expect.any(String),
      );
      expect(mockPoll).toHaveBeenCalledTimes(1);
    });

    it('starting twice replaces the task, and stop destroys it', () => {
      startEnrichmentScheduler();
      startEnrichmentScheduler();
      expect(mockDestroy).toHaveBeenCalledTimes(1);
      expect(mockSchedule).toHaveBeenCalledTimes(2);
      stopEnrichmentScheduler();
      expect(mockDestroy).toHaveBeenCalledTimes(2);
      stopEnrichmentScheduler();
      expect(mockDestroy).toHaveBeenCalledTimes(2);
    });

    it('keeps its task on globalThis so a second module instance can stop it', async () => {
      startEnrichmentScheduler();
      vi.resetModules();
      const second = await import('@/lib/enrichment-scheduler');
      second.stopEnrichmentScheduler();
      expect(mockDestroy).toHaveBeenCalledTimes(1);
    });
  });
});
