'use client';

import Link from 'next/link';
import { Loader2, RotateCcw, Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useArticle, useArticleEnrich } from '@/components/reader/article-context';

interface GenerateActionProps {
  /** Muted hint shown while idle (e.g. "No summary yet."). */
  hint: string;
}

/**
 * Empty state of the summary and tags sections, reading the article's one enrich request
 * from `useArticleEnrich()` (docs/modules/article-enrichment.md §6.1). Pending shows
 * "Generating…" with a spinner; an error shows inline with a Retry button; idle offers
 * Generate. The request is owned by `ArticleProvider`, so it survives this widget
 * remounting. On a `done` article (a summary whose tags were all dropped) the run is forced,
 * since the route answers `cached` otherwise. Without an Anthropic API key it links to
 * Settings instead.
 * @param props.hint - Hint shown while idle
 * @returns The empty state
 */
export function GenerateAction({ hint }: GenerateActionProps) {
  const { enrichRequest, enrich, aiAvailable } = useArticleEnrich();
  const { article } = useArticle();

  if (!aiAvailable) {
    return (
      <p className="text-sidebar-foreground/60 text-sm">
        <Link
          href="/settings"
          className="hover:text-sidebar-foreground underline underline-offset-2"
        >
          Add an Anthropic API key in Settings to generate
        </Link>
      </p>
    );
  }

  if (enrichRequest?.status === 'pending') {
    return (
      <p role="status" className="text-sidebar-foreground/60 flex items-center gap-2 text-sm">
        <Loader2 className="animate-spin" size={14} aria-hidden="true" />
        Generating…
      </p>
    );
  }

  const failed = enrichRequest?.status === 'error';
  return (
    <div className="flex flex-col items-start gap-2">
      {failed ? (
        <p role="alert" className="text-destructive text-sm">
          {enrichRequest.message}
        </p>
      ) : (
        <p className="text-sidebar-foreground/60 text-sm">{hint}</p>
      )}
      <Button
        variant="outline"
        size="sm"
        onClick={() => enrich({ force: article.enrichStatus === 'done' })}
      >
        {failed ? <RotateCcw /> : <Sparkles />}
        {failed ? 'Retry' : 'Generate'}
      </Button>
    </div>
  );
}
