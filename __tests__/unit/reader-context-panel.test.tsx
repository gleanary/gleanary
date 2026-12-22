/** @vitest-environment jsdom */
import { describe, it, expect, vi, afterEach, beforeAll, afterAll } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ArticleProvider, useArticle } from '@/components/reader/article-context';
import { ReaderContextPanel } from '@/components/reader/reader-context-panel';
import type { Article } from '@/types';
import { enrichedArticleResponse } from '../mocks/enrich-fixtures';

// Render the tabs in place instead of portaling them into the app shell's slot: the
// shell is covered by context-panel.test.tsx, this file covers the reader composition.
vi.mock('@/components/layout/context-panel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/layout/context-panel')>();
  return {
    ...actual,
    ContextPanelPortal: ({
      tabs,
    }: {
      tabs: Parameters<typeof actual.ContextPanelTabs>[0]['tabs'];
    }) => <actual.ContextPanelTabs tabs={tabs} />,
  };
});

// Enrichment fetches a relative URL, which MSW cannot intercept in Node: stub fetch.
const fetchMock = vi.fn<typeof fetch>();
beforeAll(() => vi.stubGlobal('fetch', fetchMock));
afterAll(() => vi.unstubAllGlobals());

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  fetchMock.mockReset();
});

// Typo-safe partial fixture (see reading-progress-bar.test.tsx)
function makeArticle(fields: Partial<Article>): Article {
  return {
    id: 1,
    author: 'Jane Doe',
    siteName: 'Example Blog',
    sourceId: 1,
    publishedAt: '2024-01-15T12:00:00Z',
    savedAt: '2024-02-20 12:00:00',
    readAt: null,
    wordCount: 1190,
    pageCount: null,
    aiSummary: null,
    aiTags: null,
    status: 'inbox',
    enrichStatus: 'failed',
    enrichTruncated: false,
    enrichedAt: null,
    ...fields,
  } as Article;
}

/** A 200 response of `POST /api/articles/[id]/enrich`. */
function enrichResponse(id: number, aiSummary: string, aiTags: string[]): Response {
  return new Response(JSON.stringify(enrichedArticleResponse(id, aiSummary, aiTags)), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function renderPanel(
  fields: Partial<Article> = {},
  {
    sourceName = null,
    aiAvailable = true,
  }: { sourceName?: string | null; aiAvailable?: boolean } = {},
) {
  render(
    <ArticleProvider
      initialArticle={makeArticle(fields)}
      aiAvailable={aiAvailable}
      enrichOnOpen={aiAvailable}
    >
      <ReaderContextPanel sourceName={sourceName} />
    </ArticleProvider>,
  );
}

/** Value of the About field labelled `label`, or null when the row is not rendered. */
function field(label: string): string | null {
  const row = screen
    .queryAllByTestId('panel-field')
    .find((el) => within(el).getByRole('term').textContent === label);
  return row ? (within(row).getByRole('definition').textContent ?? '') : null;
}

function section(label: string): HTMLElement {
  const heading = screen.getByRole('heading', { name: label });
  return heading.closest('section')!;
}

/** Text of the Summary block (marked ends its output with a newline). */
function summaryText(): string | undefined {
  return within(section('Summary')).getByTestId('panel-text-block').textContent?.trim();
}

describe('ReaderContextPanel', () => {
  it('shows the About fields of a web article', () => {
    renderPanel();

    expect(field('Author')).toBe('Jane Doe');
    expect(field('Site')).toBe('Example Blog');
    expect(field('Published')).toBe('January 15, 2024');
    expect(field('Saved')).toBe('February 20, 2024');
    expect(field('Length')).toBe('1,190 words · 5 min read');
  });

  it('skips Read until the article is read', () => {
    renderPanel();

    expect(field('Read')).toBeNull();
  });

  it('shows Source for every article, web saves included', () => {
    renderPanel({}, { sourceName: 'Web saves' });

    expect(field('Source')).toBe('Web saves');
  });

  it('shows Source when the article has one, and Read once it is stamped', () => {
    renderPanel({ sourceId: 7, readAt: '2024-03-01 09:00:00' }, { sourceName: 'Morning Brew' });

    expect(field('Source')).toBe('Morning Brew');
    expect(field('Read')).toBe('March 1, 2024');
  });

  it('dashes missing metadata', () => {
    renderPanel({ author: null, siteName: '', publishedAt: null, wordCount: null });

    expect(field('Author')).toBe('—');
    expect(field('Site')).toBe('—');
    expect(field('Published')).toBe('—');
    expect(field('Length')).toBe('—');
  });

  it('shows the page count as the length of a PDF', () => {
    renderPanel({ pageCount: 42, wordCount: 9000 });

    expect(field('Length')).toBe('42 pages');
  });

  it('renders the summary as markdown and lists the tags', () => {
    renderPanel({
      aiSummary: '**Bottom line.** A short summary.',
      aiTags: '["ai","Databases"]',
      enrichStatus: 'done',
    });

    const block = within(section('Summary')).getByTestId('panel-text-block');
    expect(block.querySelector('strong')?.textContent).toBe('Bottom line.');
    expect(summaryText()).toBe('Bottom line. A short summary.');
    const tags = within(section('Tags')).getAllByRole('listitem');
    expect(tags.map((t) => t.textContent)).toEqual(['ai', 'Databases']);
    expect(screen.queryByRole('button', { name: 'Generate' })).toBeNull();
    expect(screen.queryByTestId('enrich-truncated-note')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows the truncation note under a truncated summary', () => {
    renderPanel({ aiSummary: 'Partial.', enrichStatus: 'done', enrichTruncated: true });

    expect(within(section('Summary')).getByTestId('enrich-truncated-note').textContent).toBe(
      'Summary covers the first part of this document only.',
    );
  });

  it('offers Generate for an empty summary and for malformed tags once enrichment failed', () => {
    renderPanel({ aiSummary: null, aiTags: 'not json', enrichStatus: 'failed' });

    expect(within(section('Summary')).getByRole('button', { name: 'Generate' })).toBeTruthy();
    expect(within(section('Tags')).getByRole('button', { name: 'Generate' })).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows the Settings hint instead of Generate when AI is unavailable', () => {
    renderPanel({}, { aiAvailable: false });

    expect(screen.queryByRole('button', { name: 'Generate' })).toBeNull();
    expect(screen.getAllByRole('link', { name: /add an anthropic api key/i })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /regenerate/i })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('an unenriched article auto-enriches on mount: both sections show Generating…, then fill', async () => {
    const summary = '**Bottom line.** Generated on open.';
    let resolve!: (res: Response) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((r) => {
          resolve = r;
        }),
    );
    function AiTagsProbe() {
      return <span data-testid="ai-tags">{useArticle().article.aiTags}</span>;
    }
    render(
      <ArticleProvider
        initialArticle={makeArticle({ id: 900, enrichStatus: 'none' })}
        aiAvailable
        enrichOnOpen
      >
        <ReaderContextPanel sourceName={null} />
        <AiTagsProbe />
      </ArticleProvider>,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/articles/900/enrich', expect.anything());
    expect(within(section('Summary')).getByRole('status').textContent).toContain('Generating…');
    expect(within(section('Tags')).getByRole('status').textContent).toContain('Generating…');
    expect(screen.queryByRole('button', { name: 'Generate' })).toBeNull();

    await act(async () => {
      resolve(enrichResponse(900, summary, ['machine learning', 'Databases']));
    });

    expect(summaryText()).toBe('Bottom line. Generated on open.');
    expect(screen.getByTestId('ai-tags').textContent).toBe('["machine learning","Databases"]');
    const items = within(section('Tags')).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual(['machine learning', 'Databases']);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('Regenerate in the Summary header forces a new run and replaces the summary and tags', async () => {
    let resolve!: (res: Response) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((r) => {
          resolve = r;
        }),
    );
    renderPanel({ id: 901, aiSummary: 'Old summary.', aiTags: '["old"]', enrichStatus: 'done' });
    const regenerate = within(section('Summary')).getByRole('button', {
      name: 'Regenerate summary and tags',
    });
    expect((regenerate as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(regenerate);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/articles/901/enrich');
    expect(JSON.parse(String(init?.body))).toEqual({ force: true });
    // The old summary stays visible while the new one is generated; the button is disabled
    expect(summaryText()).toBe('Old summary.');
    expect((regenerate as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(regenerate);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolve(enrichResponse(901, 'New summary.', ['fresh']));
    });

    expect(summaryText()).toBe('New summary.');
    expect(
      within(section('Tags'))
        .getAllByRole('listitem')
        .map((t) => t.textContent),
    ).toEqual(['fresh']);
    expect((regenerate as HTMLButtonElement).disabled).toBe(false);
  });

  it('a failed Regenerate keeps the summary and shows the error under it', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Claude API: rate limited' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    renderPanel({ id: 902, aiSummary: 'Kept summary.', aiTags: '["kept"]', enrichStatus: 'done' });

    await act(async () => {
      fireEvent.click(
        within(section('Summary')).getByRole('button', { name: 'Regenerate summary and tags' }),
      );
    });

    expect(summaryText()).toBe('Kept summary.');
    expect(within(section('Summary')).getByRole('alert').textContent).toBe(
      'Claude API: rate limited',
    );
    expect(
      within(section('Tags'))
        .getAllByRole('listitem')
        .map((t) => t.textContent),
    ).toEqual(['kept']);
  });

  it('a failed Generate shows its error for the current visit only', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'AI provider failed' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const panel = (
      <ArticleProvider
        initialArticle={makeArticle({ id: 903, enrichStatus: 'failed' })}
        aiAvailable
      >
        <ReaderContextPanel sourceName={null} />
      </ArticleProvider>
    );
    const { unmount } = render(panel);
    await act(async () => {
      fireEvent.click(within(section('Summary')).getByRole('button', { name: 'Generate' }));
    });
    expect(within(section('Summary')).getByRole('alert').textContent).toBe('AI provider failed');
    // The Tags section reads the same request
    expect(within(section('Tags')).getByRole('alert').textContent).toBe('AI provider failed');

    // Leaving the article and coming back starts idle
    unmount();
    render(panel);
    expect(within(section('Summary')).queryByRole('alert')).toBeNull();
    expect(within(section('Summary')).getByRole('button', { name: 'Generate' })).toBeTruthy();
  });
});
