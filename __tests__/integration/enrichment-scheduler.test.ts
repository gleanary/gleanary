import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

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
vi.mock('@/lib/enrichment-batch', () => ({
  submitDueBatch: mockSubmitDue,
  pollBatches: mockPoll,
}));

import { getTestArticle, insertTestArticle, insertTestSource } from './setup';
import { clearSettingsCache, setSetting } from '@/lib/settings';
import { logger } from '@/lib/logger';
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
    it('resets queued and running rows to done when they have a summary, otherwise to none', () => {
      const queuedWithSummary = seed({ enrichStatus: 'queued', aiSummary: '**Kept**' }).id;
      const runningWithSummary = seed({ enrichStatus: 'running', aiSummary: '**Kept**' }).id;
      const queuedBlank = seed({ enrichStatus: 'queued', aiSummary: '   ' }).id;
      const runningNull = seed({ enrichStatus: 'running', enrichAttempts: 2 }).id;

      expect(recoverEnrichmentState()).toEqual({ done: 2, reset: 2 });

      expect(row(queuedWithSummary).enrichStatus).toBe('done');
      expect(row(runningWithSummary).enrichStatus).toBe('done');
      expect(row(queuedBlank).enrichStatus).toBe('none');
      expect(row(runningNull)).toMatchObject({ enrichStatus: 'none', enrichAttempts: 2 });
    });

    it('leaves batched, done, failed and none rows alone', () => {
      const batched = seed({ enrichStatus: 'batched', enrichBatchId: 3 }).id;
      const overflow = seed({ enrichStatus: 'batched' }).id;
      const done = seed({ enrichStatus: 'done', aiSummary: '**x**' }).id;
      const failed = seed({ enrichStatus: 'failed', enrichAttempts: 1 }).id;
      const none = seed({ aiSummary: '**legacy, never marked**' }).id;

      expect(recoverEnrichmentState()).toEqual({ done: 0, reset: 0 });

      expect(row(batched)).toMatchObject({ enrichStatus: 'batched', enrichBatchId: 3 });
      expect(row(overflow)).toMatchObject({ enrichStatus: 'batched', enrichBatchId: null });
      expect(row(done).enrichStatus).toBe('done');
      expect(row(failed)).toMatchObject({ enrichStatus: 'failed', enrichAttempts: 1 });
      expect(row(none).enrichStatus).toBe('none');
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

      expect(row(stale).enrichStatus).toBe('none');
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
