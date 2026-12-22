/** @vitest-environment jsdom */
import { useState } from 'react';
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ArticleProvider, useArticle } from '@/components/reader/article-context';
import { GenerateAction } from '@/components/context-panel/generate-action';
import type { Article, EnrichedArticleView, EnrichStatus } from '@/types';
import { enrichedArticleResponse } from '../mocks/enrich-fixtures';

// The widget fetches relative URLs, which MSW cannot intercept in Node: stub fetch.
const fetchMock = vi.fn<typeof fetch>();
beforeAll(() => vi.stubGlobal('fetch', fetchMock));
afterAll(() => vi.unstubAllGlobals());
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
});

// Typo-safe partial fixture (see reading-progress-bar.test.tsx)
function makeArticle(fields: Partial<Article>): Article {
  return {
    id: 100,
    status: 'inbox',
    aiSummary: null,
    aiTags: null,
    enrichStatus: 'none',
    enrichTruncated: false,
    enrichedAt: null,
    ...fields,
  } as Article;
}

const ARTICLE_ID = 100;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** A successful enrich response for the fixture article. */
function enriched(summary: string, extra: Partial<EnrichedArticleView> = {}) {
  return jsonResponse(
    200,
    enrichedArticleResponse(ARTICLE_ID, summary, ['ai', 'Databases'], extra),
  );
}

/** Makes the next fetch hang until `resolve` is called with a response. */
function deferFetch() {
  let resolve!: (res: Response) => void;
  fetchMock.mockImplementationOnce(
    () =>
      new Promise<Response>((r) => {
        resolve = r;
      }),
  );
  return {
    resolve: async (res: Response) => {
      await act(async () => {
        resolve(res);
      });
    },
  };
}

/** Shows the article state held by the provider (what the panel sections render from). */
function ArticleProbe() {
  const { article } = useArticle();
  return (
    <span data-testid="probe">
      {JSON.stringify({
        id: article.id,
        aiSummary: article.aiSummary,
        aiTags: article.aiTags,
        enrichStatus: article.enrichStatus,
        enrichTruncated: article.enrichTruncated,
      })}
    </span>
  );
}

/** Counts renders of a `useArticle()` consumer that does not read enrich state. */
let articleConsumerRenders = 0;
function ArticleRenderCounter() {
  useArticle();
  articleConsumerRenders++;
  return null;
}

function Harness({
  article,
  aiAvailable = true,
  enrichOnOpen = aiAvailable,
}: {
  article: Partial<Article>;
  aiAvailable?: boolean;
  enrichOnOpen?: boolean;
}) {
  const [shown, setShown] = useState(true);
  return (
    <ArticleProvider
      initialArticle={makeArticle(article)}
      aiAvailable={aiAvailable}
      enrichOnOpen={enrichOnOpen}
    >
      <button onClick={() => setShown((s) => !s)}>toggle widget</button>
      {shown && <GenerateAction hint="No summary yet." />}
      <ArticleProbe />
      <ArticleRenderCounter />
    </ArticleProvider>
  );
}

/** Renders the widget on an article that will not auto-enrich (already failed). */
function renderAction(aiAvailable = true, article: Partial<Article> = { enrichStatus: 'failed' }) {
  const { unmount } = render(<Harness article={article} aiAvailable={aiAvailable} />);
  return unmount;
}

function probe(): {
  id: number;
  aiSummary: string | null;
  aiTags: string | null;
  enrichStatus: EnrichStatus;
  enrichTruncated: boolean;
} {
  return JSON.parse(screen.getByTestId('probe').textContent ?? '{}');
}

const generateButton = () => screen.getByRole('button', { name: 'Generate' });
const pending = () => screen.getByRole('status');
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

function lastRequest(): { url: string; body: unknown } {
  const [url, init] = fetchMock.mock.calls.at(-1)!;
  return { url: String(url), body: JSON.parse(String(init?.body)) };
}

describe('GenerateAction', () => {
  it('idle: shows a hint and an enabled Generate button, without fetching', () => {
    renderAction();
    expect((generateButton() as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText('No summary yet.')).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('pending: shows "Generating…" with a spinner and sends one enrich request', () => {
    renderAction();
    deferFetch();

    fireEvent.click(generateButton());

    expect(pending().textContent).toContain('Generating…');
    expect(pending().querySelector('.animate-spin')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Generate' })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lastRequest()).toEqual({
      url: `/api/articles/${ARTICLE_ID}/enrich`,
      body: { force: false },
    });
  });

  it('forces the run on a done article, whose tags were all dropped', () => {
    renderAction(true, { enrichStatus: 'done', aiSummary: '**Done.** No tags.', aiTags: '[]' });
    deferFetch();

    fireEvent.click(generateButton());

    expect(lastRequest()).toEqual({
      url: `/api/articles/${ARTICLE_ID}/enrich`,
      body: { force: true },
    });
  });

  it('success: applies the summary, tags and status through the article context', async () => {
    renderAction();
    const request = deferFetch();

    fireEvent.click(generateButton());
    await request.resolve(enriched('A short summary.', { enrichTruncated: true }));

    expect(probe()).toEqual({
      id: ARTICLE_ID,
      aiSummary: 'A short summary.',
      aiTags: '["ai","Databases"]',
      enrichStatus: 'done',
      enrichTruncated: true,
    });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('error: shows the API message inline with a Retry button that retries', async () => {
    renderAction();
    const failed = deferFetch();

    fireEvent.click(generateButton());
    await failed.resolve(jsonResponse(422, { error: 'Article has no content to analyze' }));

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Article has no content to analyze');
    expect(alert.className).toContain('text-destructive');
    expect(probe().aiSummary).toBeNull();

    const retry = deferFetch();
    click('Retry');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(lastRequest().body).toEqual({ force: false });
    expect(screen.queryByRole('alert')).toBeNull();
    await retry.resolve(enriched('Second time lucky.'));

    expect(probe().aiSummary).toBe('Second time lucky.');
  });

  it('error: shows a message when the request itself fails', async () => {
    renderAction();
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    await act(async () => {
      fireEvent.click(generateButton());
    });

    expect(screen.getByRole('alert').textContent).toContain('Failed to fetch');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('error: an unexpected response shape is rejected, not stored', async () => {
    renderAction();
    const request = deferFetch();

    fireEvent.click(generateButton());
    await request.resolve(jsonResponse(200, { summary: 'old route shape', cached: false }));

    expect(screen.getByRole('alert').textContent).toContain('Unexpected response from server');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(probe().aiSummary).toBeNull();
  });

  it('unavailable: links to Settings and shows no button', () => {
    renderAction(false);

    const link = screen.getByRole('link', { name: /add an anthropic api key in settings/i });
    expect(link.getAttribute('href')).toBe('/settings');
    expect(screen.queryByRole('button', { name: 'Generate' })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('applies the result even if the widget unmounted while the request was running', async () => {
    renderAction();
    const request = deferFetch();

    fireEvent.click(generateButton());
    click('toggle widget');
    expect(screen.queryByRole('status')).toBeNull();
    await request.resolve(enriched('Outlived the widget.'));

    expect(probe().aiSummary).toBe('Outlived the widget.');
  });

  it('a remounted widget shows the request still running and does not send another', async () => {
    renderAction();
    const request = deferFetch();

    fireEvent.click(generateButton());
    click('toggle widget');
    click('toggle widget');

    expect(pending().textContent).toContain('Generating…');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await request.resolve(enriched('Remounted.'));
    expect(probe().aiSummary).toBe('Remounted.');
  });

  it('a result that settles after the provider unmounted is a no-op', async () => {
    const unmount = renderAction();
    const request = deferFetch();

    fireEvent.click(generateButton());
    expect(pending()).toBeTruthy();
    // Navigating to another article remounts the reader page, and with it the provider
    unmount();
    await request.resolve(enriched('For the old article.'));

    // The next visit starts from the server's article and an idle request
    render(<Harness article={{ enrichStatus: 'failed' }} />);
    expect(probe().aiSummary).toBeNull();
    expect(generateButton().hasAttribute('disabled')).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a pending request does not re-render useArticle() consumers', async () => {
    renderAction();
    const request = deferFetch();
    const before = articleConsumerRenders;

    fireEvent.click(generateButton());

    expect(pending()).toBeTruthy();
    expect(articleConsumerRenders).toBe(before);
    await request.resolve(enriched('Landed.'));
    // The result changes the article, so article consumers render once more
    expect(articleConsumerRenders).toBe(before + 1);
    expect(probe().aiSummary).toBe('Landed.');
  });
});

describe('ArticleProvider auto-enrich on mount (§2.5 lazy)', () => {
  it.each<EnrichStatus>(['none', 'queued', 'batched'])(
    'sends one enrich request on mount when the article is %s',
    (enrichStatus) => {
      deferFetch();

      render(<Harness article={{ enrichStatus }} />);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(lastRequest()).toEqual({
        url: `/api/articles/${ARTICLE_ID}/enrich`,
        body: { force: false },
      });
      expect(pending().textContent).toContain('Generating…');
    },
  );

  it.each<EnrichStatus>(['done', 'running', 'failed'])(
    'does not trigger when the article is %s',
    (enrichStatus) => {
      render(<Harness article={{ enrichStatus }} />);

      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('does not trigger for a pending_review article even when it is unenriched', () => {
    render(<Harness article={{ enrichStatus: 'none', status: 'pending_review' }} />);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Generate' })).toBeTruthy();
  });

  it('does not trigger without an Anthropic API key', () => {
    render(<Harness article={{ enrichStatus: 'none' }} aiAvailable={false} />);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not trigger when the page turns it off (ENRICH_BACKGROUND_DISABLED), Generate still works', () => {
    render(<Harness article={{ enrichStatus: 'none' }} enrichOnOpen={false} />);

    expect(fetchMock).not.toHaveBeenCalled();
    deferFetch();
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not trigger for a batched article that already has a summary (backfill re-stamp)', () => {
    render(<Harness article={{ enrichStatus: 'batched', aiSummary: '**Legacy.** Kept.' }} />);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('runs once per article view: a widget remount and a re-render send nothing more', async () => {
    const request = deferFetch();
    const { rerender } = render(<Harness article={{ enrichStatus: 'none' }} />);

    click('toggle widget');
    click('toggle widget');
    rerender(<Harness article={{ enrichStatus: 'none' }} />);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await request.resolve(enriched('Auto-generated.'));
    expect(probe().aiSummary).toBe('Auto-generated.');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a failed auto-trigger shows the error with Retry instead of looping', async () => {
    const request = deferFetch();
    render(<Harness article={{ enrichStatus: 'none' }} />);

    await request.resolve(jsonResponse(503, { error: 'Claude API: rate limited' }));

    expect(screen.getByRole('alert').textContent).toContain('rate limited');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
