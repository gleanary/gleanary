import type { EnrichArticleResponse, EnrichedArticleView } from '@/types';

/**
 * A 200 body of `POST /api/articles/[id]/enrich` (docs/modules/article-enrichment.md §5)
 * for a freshly enriched article. The one source for the client-side tests of the panel,
 * the provider and `requestArticleEnrichment`.
 * @param id - Article id
 * @param aiSummary - Summary markdown
 * @param aiTags - Tag names
 * @param extra - Overrides of the article view (for example `enrichTruncated: true`)
 * @returns The response body
 */
export function enrichedArticleResponse(
  id: number,
  aiSummary: string,
  aiTags: string[],
  extra: Partial<EnrichedArticleView> = {},
): EnrichArticleResponse {
  return {
    article: {
      id,
      aiSummary,
      aiTags,
      enrichStatus: 'done',
      enrichedAt: '2026-12-20 10:00:00',
      enrichTruncated: false,
      ...extra,
    },
    cached: false,
  };
}
