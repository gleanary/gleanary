import cron from 'node-cron';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '@/db';
import { articles } from '@/db/schema';
import { getConfig } from '@/lib/settings';
import { logger } from '@/lib/logger';
import { cronLogger } from '@/lib/cron-logger';
import { globalSingleton } from '@/lib/global-state';
import { ENRICH_MAX_ATTEMPTS, sourceTypesWithMode } from '@/lib/enrichment-core';
import {
  enqueueForEnrichment,
  enrichCandidateWhere,
  isEnrichBackgroundDisabled,
  savedInEnrichWindow,
} from '@/lib/enrichment';
import { pollBatches, submitDueBatch } from '@/lib/enrichment-batch';

/** Articles the auto sweep queues per tick. */
export const ENRICH_SWEEP_LIMIT = 50;
const SWEEP_CRON = '*/5 * * * *';

/** The cron task is process-wide like the queue (see `global-state.ts`). */
const SCHEDULER_KEY = Symbol.for('gleanary.enrich.scheduler');

interface SchedulerState {
  task: ReturnType<typeof cron.schedule> | null;
}

function schedulerState(): SchedulerState {
  return globalSingleton(SCHEDULER_KEY, () => ({ task: null }));
}

/**
 * Startup recovery (§2.5): the in-process queue is lost on restart, so `queued` and `running`
 * rows go to `done` when the article has a non-blank `ai_summary` (a Regenerate that crashed
 * mid-call keeps its summary), attempts unchanged. Without a summary, a `queued` row goes to
 * `none`, attempts unchanged (it never started a call), and a `running` row counts one attempt:
 * `failed` at `ENRICH_MAX_ATTEMPTS`, otherwise `none`, so an article whose call crashes the
 * process is not re-queued forever. `batched` rows are left alone. Runs once at init, before
 * the cron starts.
 * @returns How many rows went to `done`, how many to `none` and how many to `failed`
 */
export function recoverEnrichmentState(): { done: number; reset: number; failed: number } {
  const done = db
    .update(articles)
    .set({ enrichStatus: 'done' })
    .where(
      and(
        inArray(articles.enrichStatus, ['queued', 'running']),
        sql`${articles.aiSummary} IS NOT NULL AND trim(${articles.aiSummary}) != ''`,
      ),
    )
    .run().changes;
  const queued = db
    .update(articles)
    .set({ enrichStatus: 'none' })
    .where(eq(articles.enrichStatus, 'queued'))
    .run().changes;
  // SET is evaluated against the old row, so the CASE sees the attempts before the + 1.
  const running = db
    .update(articles)
    .set({
      enrichAttempts: sql`${articles.enrichAttempts} + 1`,
      enrichStatus: sql`CASE WHEN ${articles.enrichAttempts} + 1 >= ${ENRICH_MAX_ATTEMPTS} THEN 'failed' ELSE 'none' END`,
    })
    .where(eq(articles.enrichStatus, 'running'))
    .returning({ enrichStatus: articles.enrichStatus })
    .all();
  const failed = running.filter((row) => row.enrichStatus === 'failed').length;
  const reset = queued + running.length - failed;
  if (done + reset + failed > 0) {
    logger.info(
      { event: 'enrich_recovery', done, reset, failed },
      'Interrupted enrichments recovered',
    );
  }
  return { done, reset, failed };
}

/**
 * The auto sweep (§2.5): queues articles whose source resolves to `auto`, in `none` or
 * `failed` with fewer than 3 attempts, saved in the last 14 days, at most 50 per tick. Covers
 * restarts, failures and articles that arrived without an API key. Does nothing without a key
 * (the queue would only bounce them). `pending_review` articles are never enriched.
 * @returns The number of articles queued
 */
export function sweepAutoEnrichment(): number {
  if (!getConfig('anthropic_api_key')) return 0;
  const ids = db
    .select({ id: articles.id })
    .from(articles)
    .where(
      and(
        enrichCandidateWhere(sourceTypesWithMode(getConfig, 'auto'), ['none', 'failed']),
        savedInEnrichWindow(),
      ),
    )
    .orderBy(desc(articles.savedAt))
    .limit(ENRICH_SWEEP_LIMIT)
    .all()
    .map((row) => row.id);
  if (ids.length > 0) {
    enqueueForEnrichment(ids);
    logger.info({ event: 'enrich_sweep', count: ids.length }, 'Auto sweep queued articles');
  }
  return ids.length;
}

/** The tick's steps, in order (§2.5): auto sweep, batch submit, batch poll. */
const TICK_STEPS: ReadonlyArray<[step: string, run: () => unknown]> = [
  ['sweep', sweepAutoEnrichment],
  ['batch_submit', submitDueBatch],
  ['batch_poll', pollBatches],
];

/**
 * One scheduler tick: the auto sweep, then the batch submit, then the batch poll. A step that
 * throws is logged (`enrich_scheduler_error` with the step name) and the next steps still
 * run. Does nothing when `ENRICH_BACKGROUND_DISABLED=true`.
 */
export async function runEnrichmentTick(): Promise<void> {
  if (isEnrichBackgroundDisabled()) return;
  for (const [step, run] of TICK_STEPS) {
    try {
      await run();
    } catch (error) {
      logger.error(
        { err: error, event: 'enrich_scheduler_error', step },
        'Enrichment scheduler step failed',
      );
    }
  }
}

/**
 * Starts (or restarts) the tick every 5 minutes, without overlapping ticks.
 */
export function startEnrichmentScheduler(): void {
  stopEnrichmentScheduler();
  const task = cron.schedule(SWEEP_CRON, runEnrichmentTick, {
    noOverlap: true,
    logger: cronLogger,
  });
  task.on('execution:overlap', () => {
    logger.debug({ event: 'enrich_scheduler_skip' }, 'Previous sweep still running, skipping');
  });
  schedulerState().task = task;
  logger.info({ event: 'enrich_scheduler_started' }, 'Enrichment scheduler started (every 5m)');
}

/**
 * Stops the sweep. Safe to call when it is not running.
 */
export function stopEnrichmentScheduler(): void {
  const state = schedulerState();
  if (state.task) {
    state.task.destroy();
    state.task = null;
    logger.info({ event: 'enrich_scheduler_stopped' }, 'Enrichment scheduler stopped');
  }
}

/**
 * Initialises background enrichment at app startup: recovery, then the tick. With
 * `ENRICH_BACKGROUND_DISABLED=true` neither runs.
 */
export async function initEnrichmentScheduler(): Promise<void> {
  if (isEnrichBackgroundDisabled()) {
    logger.info(
      { event: 'enrich_scheduler_disabled' },
      'Background enrichment disabled (ENRICH_BACKGROUND_DISABLED)',
    );
    return;
  }
  recoverEnrichmentState();
  startEnrichmentScheduler();
}
