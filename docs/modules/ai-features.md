# Module 7: AI Features

**Status**: Done
**Last verified against code**: 2026-12-20 (enrichment Session 6: `POST /api/ai/summarize` and `POST /api/ai/tag` removed)
**Schema tables**: `highlights`, `theses`
**Unimplemented sections**: none

## Purpose

Integrate Claude API for highlight explanations and the other on-demand AI features (cleanup, revert, concept index). Article summaries and tags are produced by **article enrichment** (`POST /api/articles/[id]/enrich`, docs/modules/article-enrichment.md), which superseded `POST /api/ai/summarize` and `POST /api/ai/tag` in its Session 6: the routes, `summarizeSchema`, `autoTagSchema`, `SummarizeResponse`, `AutoTagResponse`, `SUMMARIZE_PROMPT`, `AUTO_TAG_PROMPT` and `parseTagsResponse` no longer exist. The article tag vocabulary helper they used (`getArticleTagVocabulary`, `src/lib/db-helpers.ts`) is kept for enrichment.

## API Contract

### POST /api/ai/explain

Explain a highlight in context using Claude.

**Request:**

```json
{
  "highlightId": 7,
  "mode": "explain"
}
```

**Response (200):**

```json
{
  "explanation": "This passage discusses..."
}
```

**Modes:** `"explain"` (explain this passage) | `"importance"` (why is this important)

**Behavior:**

1. Validate input with Zod
2. Fetch highlight + parent article from DB
3. Send highlight text with article context to Claude
4. Return explanation (not cached — always fresh)

## Dependencies

- `@anthropic-ai/sdk` (already installed)
- `src/lib/errors.ts` — ExternalServiceError
- `src/lib/validators.ts` — shared validation patterns

## System Prompts

Stored as constants in `src/lib/ai.ts`:

- **EXPLAIN_PROMPT**: "You are a reading assistant. Explain the following highlighted passage from an article, providing context and meaning."
- **IMPORTANCE_PROMPT**: "You are a reading assistant. Explain why the following highlighted passage is important or noteworthy in the context of the article."

## Edge Cases

- Article with no content (only URL/title): return error "Article has no content to analyze"
- Very long articles: truncate content to ~100K chars before sending to Claude
- No Anthropic API key (neither the `anthropic_api_key` setting nor `ANTHROPIC_API_KEY`): every Claude call (explain, enrich, chat SSE `error` event, …) fails fast with 503 "API key not configured" instead of the raw SDK auth error. The missing key is not cached, so saving a key in Settings takes effect on the next call. `POST /api/ai/clean` checks this up front when Haiku is the only reformat provider (provider `anthropic`, or no Mistral key), so a chunked reformat returns 503 rather than 422 "All chunks failed"; with Mistral configured as the provider, no Anthropic key is required.
- Claude API timeout: 30s timeout, return 503
- Claude API rate limit: return 503

## Types

```typescript
/** Validates POST /api/ai/explain */
export const explainSchema = z.object({
  highlightId: z.number().int().positive(),
  mode: z.enum(['explain', 'importance']).default('explain'),
});
```
