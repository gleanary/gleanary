'use client';

import { RefreshCw } from 'lucide-react';
import { ContextPanelPortal } from '@/components/layout/context-panel';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/context-panel/field';
import { TextBlock } from '@/components/context-panel/text-block';
import { TagList } from '@/components/context-panel/tag-list';
import { GenerateAction } from '@/components/context-panel/generate-action';
import { useArticle, useArticleEnrich } from '@/components/reader/article-context';
import { formatDate, parseAiTags, readingTime } from '@/lib/text-utils';
import type { Article, ContextPanelTab } from '@/types';

interface ReaderContextPanelProps {
  /** Name of the article's source (RSS feed or newsletter), when it has one. */
  sourceName: string | null;
}

/** Page count for PDFs, otherwise word count and reading time; null when unknown. */
function lengthLabel({ wordCount, pageCount }: Article): string | null {
  if (pageCount) return readingTime(wordCount, pageCount);
  if (!wordCount) return null;
  return `${wordCount.toLocaleString('en-US')} words · ${readingTime(wordCount)}`;
}

/**
 * The reader page's context panel: one Details tab with the article's metadata (About),
 * its AI summary (markdown, with a Regenerate action and a truncation note) and its AI
 * tags, both filled by the article's one enrich request (docs/modules/article-enrichment.md
 * §6.1). Rendered inside the reader's providers and portaled into the shell, so it
 * re-renders from `useArticle()`.
 * @param props.sourceName - Name of the article's source, or null
 * @returns The panel portal
 */
export function ReaderContextPanel({ sourceName }: ReaderContextPanelProps) {
  const { article } = useArticle();
  const { enrichRequest, enrich, aiAvailable } = useArticleEnrich();
  const aiTags = parseAiTags(article.aiTags);
  const pending = enrichRequest?.status === 'pending';

  const tabs: ContextPanelTab[] = [
    {
      id: 'details',
      label: 'Details',
      sections: [
        {
          id: 'about',
          label: 'About',
          content: (
            <dl className="flex flex-col gap-1.5">
              <Field label="Author" value={article.author} />
              <Field label="Site" value={article.siteName} />
              <Field label="Source" value={sourceName} />
              <Field
                label="Published"
                value={article.publishedAt ? formatDate(article.publishedAt) : null}
              />
              <Field label="Saved" value={formatDate(article.savedAt)} />
              {article.readAt && <Field label="Read" value={formatDate(article.readAt)} />}
              <Field label="Length" value={lengthLabel(article)} />
            </dl>
          ),
        },
        {
          id: 'summary',
          label: 'Summary',
          action: aiAvailable ? (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Regenerate summary and tags"
              title="Regenerate summary and tags"
              disabled={pending}
              onClick={() => enrich({ force: true })}
              className="text-sidebar-foreground/60 hover:text-sidebar-foreground"
            >
              <RefreshCw className={pending ? 'animate-spin' : undefined} />
            </Button>
          ) : undefined,
          content: (
            <div className="flex flex-col gap-2">
              <TextBlock
                variant="markdown"
                value={article.aiSummary}
                emptyState={<GenerateAction hint="No summary yet." />}
              />
              {article.aiSummary && (
                <>
                  {article.enrichTruncated && (
                    <p
                      data-testid="enrich-truncated-note"
                      className="text-sidebar-foreground/60 text-xs"
                    >
                      Summary covers the first part of this document only.
                    </p>
                  )}
                  {/* A failed Regenerate keeps the summary (§7, edge case 17): its error goes below */}
                  {enrichRequest?.status === 'error' && (
                    <p role="alert" className="text-destructive text-sm">
                      {enrichRequest.message}
                    </p>
                  )}
                </>
              )}
            </div>
          ),
        },
        {
          id: 'tags',
          label: 'Tags',
          content: <TagList tags={aiTags} emptyState={<GenerateAction hint="No tags yet." />} />,
        },
      ],
    },
  ];

  return <ContextPanelPortal title="Details" tabs={tabs} />;
}
