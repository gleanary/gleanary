import { NextRequest, NextResponse } from 'next/server';
import { withRoute } from '@/lib/api-error-handler';
import { logger } from '@/lib/logger';
import { enrichBackfillSchema, readOptionalJsonBody } from '@/lib/validators';
import {
  backfillCandidateWhere,
  estimateBackfillCost,
  selectBackfillArticles,
  submitBatches,
} from '@/lib/enrichment-batch';
import type { EnrichBackfillResponse } from '@/types';

/**
 * POST /api/ai/enrich/backfill — Enrich existing articles through the Batch API. With
 * `dryRun` (the default) it only returns the count and the discounted estimate; otherwise it
 * submits the selection in batches of 500, resetting the attempt count. Articles already
 * `queued`, `running` or `batched`, pending review, or without content are never selected.
 * See docs/modules/article-enrichment.md §5.
 * @param req - NextRequest with JSON body { scope, sourceTypes?, dryRun? }
 * @returns The article count, the estimate and the number of batches submitted
 */
export const POST = withRoute('POST /api/ai/enrich/backfill', async (req: NextRequest) => {
  const { scope, sourceTypes, dryRun } = enrichBackfillSchema.parse(
    await readOptionalJsonBody(req),
  );
  const candidates = selectBackfillArticles(scope, sourceTypes);
  const estimatedCostUsd = estimateBackfillCost(candidates);

  let submittedBatches = 0;
  if (!dryRun) {
    const { batches } = await submitBatches(
      candidates.map((candidate) => candidate.id),
      // Re-checked per batch: a live run may take an article while earlier batches are created.
      { manual: true, where: backfillCandidateWhere(scope, sourceTypes) },
    );
    submittedBatches = batches;
    logger.info(
      {
        event: 'enrich_backfill_submitted',
        scope,
        sourceTypes,
        articleCount: candidates.length,
        submittedBatches,
      },
      'Enrichment backfill submitted',
    );
  }

  return NextResponse.json<EnrichBackfillResponse>({
    articleCount: candidates.length,
    estimatedCostUsd,
    submittedBatches,
  });
});
