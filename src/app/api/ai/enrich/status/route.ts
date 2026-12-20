import { NextResponse } from 'next/server';
import { and, desc, eq, gte, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '@/db';
import { aiBatches, articles } from '@/db/schema';
import { withRoute } from '@/lib/api-error-handler';
import { getConfig } from '@/lib/settings';
import { ENRICH_MAX_ATTEMPTS, sourceTypesWithMode } from '@/lib/enrichment-core';
import { enrichCandidateWhere } from '@/lib/enrichment';
import type { EnrichStatusResponse } from '@/types';

const RECENT_BATCHES = 10;

function countArticles(where: SQL): number {
  return db
    .select({ count: sql<number>`count(*)` })
    .from(articles)
    .where(where)
    .get()!.count;
}

/**
 * GET /api/ai/enrich/status — Enrichment counts for the Settings status line. Every count is a
 * DB count by `enrich_status`, not the in-memory queue's size; `batches` is empty until the
 * batch path ships. See docs/modules/article-enrichment.md §5.
 * @returns Queue counts, articles waiting for a batch, the last 10 batches and exhausted failures
 */
export const GET = withRoute('GET /api/ai/enrich/status', async () => {
  const batchPolicyWaiting = countArticles(
    enrichCandidateWhere(sourceTypesWithMode(getConfig, 'batch'), ['none']),
  );
  const overflowWaiting = countArticles(
    and(eq(articles.enrichStatus, 'batched'), isNull(articles.enrichBatchId))!,
  );

  const batches = db
    .select({
      id: aiBatches.id,
      status: aiBatches.status,
      requestCount: aiBatches.requestCount,
      submittedAt: aiBatches.submittedAt,
      endedAt: aiBatches.endedAt,
    })
    .from(aiBatches)
    .orderBy(desc(aiBatches.id))
    .limit(RECENT_BATCHES)
    .all();

  return NextResponse.json<EnrichStatusResponse>({
    queue: {
      queued: countArticles(eq(articles.enrichStatus, 'queued')),
      running: countArticles(eq(articles.enrichStatus, 'running')),
    },
    waitingForBatch: batchPolicyWaiting + overflowWaiting,
    batches,
    failed: countArticles(
      and(eq(articles.enrichStatus, 'failed'), gte(articles.enrichAttempts, ENRICH_MAX_ATTEMPTS))!,
    ),
  });
});
