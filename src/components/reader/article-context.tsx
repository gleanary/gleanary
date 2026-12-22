'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { requestArticleEnrichment } from '@/lib/article-api';
import { hasSummary } from '@/lib/enrichment-core';
import type { Article, EnrichRequest, EnrichStatus } from '@/types';

interface ArticleContextValue {
  article: Article;
  /** Merges `updates` into the article. */
  updateArticle: (updates: Partial<Article>) => void;
  progressResetKey: number;
  triggerProgressReset: () => void;
}

/** Enrich state, in its own context so a pending request does not re-render article consumers. */
interface ArticleEnrichContextValue {
  /** The running or failed enrich request; null when idle. */
  enrichRequest: EnrichRequest | null;
  /** Enriches the article (summary, tags, index) and applies the result to it. */
  enrich: (options?: { force?: boolean }) => void;
  /** Whether an Anthropic API key is configured (resolved by the server page). */
  aiAvailable: boolean;
}

/**
 * Statuses the reader enriches on open (docs/modules/article-enrichment.md §2.5, lazy path),
 * when the article has no summary yet. `failed` is never retried automatically: the panel
 * shows Retry instead.
 */
const AUTO_ENRICH_STATUSES: ReadonlySet<EnrichStatus> = new Set(['none', 'queued', 'batched']);

/** Whether the on-open trigger applies to `article` (§3 A2, §7 edge case 4). */
function enrichesOnOpen(article: Article): boolean {
  return (
    AUTO_ENRICH_STATUSES.has(article.enrichStatus) &&
    article.status !== 'pending_review' &&
    // A backfill re-stamps summarized articles `batched`: their summary stands until the
    // batch result lands, so opening one must not pay for a second, live run.
    !hasSummary(article.aiSummary)
  );
}

const ArticleContext = createContext<ArticleContextValue | null>(null);
const ArticleEnrichContext = createContext<ArticleEnrichContextValue | null>(null);

/**
 * Provides shared article state for the reader view.
 * Allows client-side updates to article properties like readingProgress.
 * Also owns the article's one enrich request (exposed separately via `useArticleEnrich`),
 * so it survives its consumers remounting, and triggers it once on mount when the article
 * is not enriched yet. The provider itself remounts per article (the reader page keys it by
 * id), so a result that settles after navigating away reaches an unmounted provider and is
 * dropped.
 * @param initialArticle - The article data from the server
 * @param aiAvailable - Whether an Anthropic API key is configured (gates the panel's
 *   Generate and Regenerate actions)
 * @param enrichOnOpen - Whether to enrich an unenriched article on mount (the server page
 *   passes `aiAvailable` unless `ENRICH_BACKGROUND_DISABLED` is set)
 * @param children - Child components that consume the context
 */
export function ArticleProvider({
  initialArticle,
  aiAvailable = false,
  enrichOnOpen = false,
  children,
}: {
  initialArticle: Article;
  aiAvailable?: boolean;
  enrichOnOpen?: boolean;
  children: React.ReactNode;
}) {
  const [article, setArticle] = useState<Article>(initialArticle);
  const [progressResetKey, setProgressResetKey] = useState(0);
  const [enrichRequest, setEnrichRequest] = useState<EnrichRequest | null>(null);

  // Stable callbacks (they only use setters), so the memoised context values below change
  // only with the state they carry
  const updateArticle = useCallback((updates: Partial<Article>) => {
    setArticle((prev) => ({ ...prev, ...updates }));
  }, []);

  const triggerProgressReset = useCallback(() => setProgressResetKey((k) => k + 1), []);

  // Only the id is captured, so a request left running after navigating away does not
  // keep this article's content alive. Not aborted on unmount: the server stores the
  // result on the article anyway.
  const articleId = article.id;
  // Synchronous guard: two calls before the pending state renders must not send two
  // (paid) requests
  const pendingRef = useRef(false);
  const enrich = useCallback(
    async ({ force = false }: { force?: boolean } = {}) => {
      if (pendingRef.current) return;
      pendingRef.current = true;
      setEnrichRequest({ status: 'pending' });
      try {
        updateArticle(await requestArticleEnrichment(articleId, { force }));
        setEnrichRequest(null);
      } catch (err) {
        setEnrichRequest({
          status: 'error',
          message: err instanceof Error ? err.message : 'Request failed',
        });
      } finally {
        pendingRef.current = false;
      }
    },
    [articleId, updateArticle],
  );

  // Lazy enrichment on open (§2.5): once per article view, guarded by a ref so a re-render
  // or Strict Mode's double effect never sends a second request.
  const autoTriggeredRef = useRef(false);
  const triggerOnOpen = enrichOnOpen && enrichesOnOpen(initialArticle);
  useEffect(() => {
    if (autoTriggeredRef.current) return;
    autoTriggeredRef.current = true;
    if (triggerOnOpen) {
      // Async IIFE: the request is an external system; its state updates come back through
      // `enrich`, which the react-hooks/set-state-in-effect rule can't see through a direct call.
      (async () => {
        await enrich();
      })();
    }
  }, [enrich, triggerOnOpen]);

  const articleValue = useMemo(
    () => ({ article, updateArticle, progressResetKey, triggerProgressReset }),
    [article, updateArticle, progressResetKey, triggerProgressReset],
  );
  const enrichValue = useMemo(
    () => ({ enrichRequest, enrich, aiAvailable }),
    [enrichRequest, enrich, aiAvailable],
  );

  return (
    <ArticleContext.Provider value={articleValue}>
      <ArticleEnrichContext.Provider value={enrichValue}>{children}</ArticleEnrichContext.Provider>
    </ArticleContext.Provider>
  );
}

/**
 * Hook to access shared article data from the reader view context.
 * @returns The current article data, its update function and the progress reset trigger
 */
export function useArticle(): ArticleContextValue {
  const ctx = useContext(ArticleContext);
  if (!ctx) throw new Error('useArticle must be used within ArticleProvider');
  return ctx;
}

/**
 * Hook to access the article's enrich request and trigger, owned by `ArticleProvider`.
 * Separate from {@link useArticle} so a pending request re-renders only its consumers.
 * @returns The running or failed enrich request, the `enrich` function and `aiAvailable`
 */
export function useArticleEnrich(): ArticleEnrichContextValue {
  const ctx = useContext(ArticleEnrichContext);
  if (!ctx) throw new Error('useArticleEnrich must be used within ArticleProvider');
  return ctx;
}
