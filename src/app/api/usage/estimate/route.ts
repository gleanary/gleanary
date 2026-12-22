import { NextRequest, NextResponse } from 'next/server';
import { estimateCost, MODEL_PRICING } from '@/lib/pricing';
import { withRoute } from '@/lib/api-error-handler';
import { usageEstimateQuerySchema } from '@/lib/validators';

/**
 * GET /api/usage/estimate — Pre-flight cost estimate for a planned call. `model` may be a
 * dated API id (as the settings store them): the schema normalizes it.
 * @param req - NextRequest with query params matching usageEstimateQuerySchema
 * @returns CostEstimate { minUsd, maxUsd, estimatedDurationSec }
 */
export const GET = withRoute('GET /api/usage/estimate', async (req: NextRequest) => {
  const parsed = usageEstimateQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams));

  const estimate = estimateCost({
    model: parsed.model as keyof typeof MODEL_PRICING,
    maxInputTokens: parsed.maxInputTokens,
    minOutputTokens: parsed.minOutputTokens,
    maxOutputTokens: parsed.maxOutputTokens,
    maxWebSearches: parsed.maxWebSearches,
  });

  return NextResponse.json(estimate);
});
