'use client';

import type { ReactNode } from 'react';
import { renderMarkdown } from '@/lib/markdown-renderer';

interface TextBlockProps {
  value: string | null;
  /** `text` (default) renders the value as plain text; `markdown` renders it as sanitized HTML. */
  variant?: 'text' | 'markdown';
  /** Rendered when the value is null or empty. */
  emptyState?: ReactNode;
}

/**
 * Multi-line text of a context panel section. With `variant="text"` the value goes through
 * React as text, so it is auto-escaped. With `variant="markdown"` (the enrichment summary)
 * it goes through `renderMarkdown()`, marked followed by DOMPurify (`sanitizeArticleHtml`),
 * before `dangerouslySetInnerHTML`: model output is never injected raw. See
 * docs/modules/article-enrichment.md §8.
 * @param props.value - The text, or null
 * @param props.variant - Plain text (default) or markdown
 * @param props.emptyState - Rendered instead when the value is null or empty
 * @returns The text block, the empty state, or nothing
 */
export function TextBlock({ value, variant = 'text', emptyState = null }: TextBlockProps) {
  if (!value) return <>{emptyState}</>;
  if (variant === 'markdown') {
    return (
      <div
        data-testid="panel-text-block"
        // `.chat-content` (globals.css) is the app's markdown typography: paragraphs, lists,
        // headings and inline code at panel size
        className="chat-content"
        // Sanitized by renderMarkdown (DOMPurify); article-enrichment.md §8
        dangerouslySetInnerHTML={{ __html: renderMarkdown(value) }}
      />
    );
  }
  return (
    <p data-testid="panel-text-block" className="text-sm leading-relaxed whitespace-pre-line">
      {value}
    </p>
  );
}
