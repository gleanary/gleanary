/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { EnrichmentSection } from '@/components/settings/enrichment-section';
import { estimateEnrichInputTokens } from '@/lib/enrichment-core';
import { DEFAULT_ENRICH_MODEL, ENRICH_MODEL_IDS } from '@/lib/models';
import type { EnrichStatusResponse } from '@/types';

// The card fetches relative URLs, which MSW cannot intercept in Node: stub fetch.
const fetchMock = vi.fn<typeof fetch>();
beforeAll(() => vi.stubGlobal('fetch', fetchMock));
afterAll(() => vi.unstubAllGlobals());
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
});

const HAIKU = ENRICH_MODEL_IDS.find((id) => id.includes('haiku'))!;

const STATUS: EnrichStatusResponse = {
  queue: { queued: 5, running: 2 },
  waitingForBatch: 37,
  batches: [
    {
      id: 3,
      status: 'in_progress',
      requestCount: 40,
      submittedAt: '2026-12-20 09:00:00',
      endedAt: null,
    },
    {
      id: 2,
      status: 'processed',
      requestCount: 20,
      submittedAt: '2026-12-19 09:00:00',
      endedAt: '2026-12-19 10:00:00',
    },
  ],
  failed: 0,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Routes the stubbed fetch by pathname; unknown paths get a 404. */
function routeFetch(
  handlers: Partial<Record<string, (url: URL, init?: RequestInit) => Response | Promise<Response>>>,
) {
  fetchMock.mockImplementation((input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const handler = handlers[url.pathname];
    return Promise.resolve(handler ? handler(url, init) : json({ error: 'not found' }, 404));
  });
}

function defaultHandlers(overrides: Parameters<typeof routeFetch>[0] = {}) {
  routeFetch({
    '/api/ai/enrich/status': () => json(STATUS),
    '/api/usage/estimate': () =>
      json({ minUsd: 0.1, maxUsd: 0.1134, estimatedDurationSec: { min: 5, max: 34 } }),
    ...overrides,
  });
}

type Settings = Record<string, { value: string | null } | undefined>;

function makeSettings(values: Record<string, string | null> = {}): Settings {
  return Object.fromEntries(Object.entries(values).map(([k, value]) => [k, { value }]));
}

function renderSection(settings: Settings = makeSettings(), onChange = vi.fn()) {
  render(<EnrichmentSection settings={settings} onChange={onChange} />);
  return onChange;
}

const select = (key: string) => screen.getByTestId(`setting-${key}`) as HTMLSelectElement;
const input = (key: string) => screen.getByTestId(`setting-${key}`) as HTMLInputElement;

function calls(pathname: string) {
  return fetchMock.mock.calls.filter(
    ([url]) => new URL(String(url), 'http://localhost').pathname === pathname,
  );
}

describe('EnrichmentSection', () => {
  describe('defaults', () => {
    it('offers every eligible model and shows the stored default, falling back to the schema default', () => {
      defaultHandlers();
      renderSection(makeSettings({ enrich_default_model: HAIKU }));

      const model = select('enrich_default_model');
      expect(model.value).toBe(HAIKU);
      expect(Array.from(model.options).map((o) => o.value)).toEqual([...ENRICH_MODEL_IDS]);

      cleanup();
      renderSection(makeSettings({ enrich_default_model: null }));
      expect(select('enrich_default_model').value).toBe(DEFAULT_ENRICH_MODEL);
    });

    it('saves a new default model through onChange', () => {
      defaultHandlers();
      const onChange = renderSection();

      fireEvent.change(select('enrich_default_model'), { target: { value: HAIKU } });

      expect(onChange).toHaveBeenCalledWith('enrich_default_model', HAIKU);
    });

    it('shows the summary language select with English and French presets', () => {
      defaultHandlers();
      const onChange = renderSection(makeSettings({ enrich_language: 'fr' }));

      expect(select('enrich_language').value).toBe('fr');
      expect(screen.queryByTestId('setting-enrich_language_code')).toBeNull();

      fireEvent.change(select('enrich_language'), { target: { value: 'en' } });
      expect(onChange).toHaveBeenCalledWith('enrich_language', 'en');
    });

    it('Other… reveals a two-letter code input that saves only a valid ISO 639-1 code', () => {
      defaultHandlers();
      const onChange = renderSection(makeSettings({ enrich_language: 'de' }));

      // A stored code outside the presets selects Other… and shows the code
      expect(select('enrich_language').value).toBe('other');
      expect(input('enrich_language_code').value).toBe('de');

      fireEvent.change(input('enrich_language_code'), { target: { value: 'E' } });
      expect(onChange).not.toHaveBeenCalled();
      fireEvent.change(input('enrich_language_code'), { target: { value: 'es' } });
      expect(onChange).toHaveBeenCalledWith('enrich_language', 'es');

      // Switching to a preset hides the input and saves the preset
      fireEvent.change(select('enrich_language'), { target: { value: 'fr' } });
      expect(onChange).toHaveBeenCalledWith('enrich_language', 'fr');
    });
  });

  describe('per-source policy', () => {
    it('renders one row per policy source type with its mode and model, using the per-type defaults', () => {
      defaultHandlers();
      renderSection(
        makeSettings({
          enrich_mode_web_save: 'batch',
          enrich_model_web_save: HAIKU,
          enrich_mode_rss_feed: null,
          enrich_model_rss_feed: null,
        }),
      );

      const table = screen.getByRole('table', { name: /per source/i });
      const rows = within(table).getAllByRole('row').slice(1);
      expect(rows.map((r) => within(r).getAllByRole('cell')[0]!.textContent)).toEqual([
        'Web saves',
        'RSS feeds',
        'Newsletters',
        'Readwise',
        'Uploads',
      ]);
      expect(select('enrich_mode_web_save').value).toBe('batch');
      expect(select('enrich_model_web_save').value).toBe(HAIKU);
      // RSS feeds default to "When opened" (lazy), the others to Auto; model inherits
      expect(select('enrich_mode_rss_feed').value).toBe('lazy');
      expect(select('enrich_mode_newsletter').value).toBe('auto');
      expect(select('enrich_model_rss_feed').value).toBe('');
      expect(Array.from(select('enrich_mode_rss_feed').options).map((o) => o.textContent)).toEqual([
        'Auto',
        'When opened',
        'Batch',
      ]);
      expect(select('enrich_model_rss_feed').options[0]!.textContent).toBe('Default');
    });

    it('saves a mode and a model override, and "Default" writes the empty string', () => {
      defaultHandlers();
      const onChange = renderSection(makeSettings({ enrich_model_upload: HAIKU }));

      fireEvent.change(select('enrich_mode_newsletter'), { target: { value: 'lazy' } });
      fireEvent.change(select('enrich_model_readwise'), { target: { value: HAIKU } });
      fireEvent.change(select('enrich_model_upload'), { target: { value: '' } });

      expect(onChange).toHaveBeenCalledWith('enrich_mode_newsletter', 'lazy');
      expect(onChange).toHaveBeenCalledWith('enrich_model_readwise', HAIKU);
      expect(onChange).toHaveBeenCalledWith('enrich_model_upload', '');
    });
  });

  describe('batch thresholds and limits', () => {
    it('shows the stored thresholds (schema defaults when unset) and saves edits', () => {
      defaultHandlers();
      const onChange = renderSection(makeSettings({ enrich_batch_min_articles: '50' }));

      expect(input('enrich_batch_min_articles').value).toBe('50');
      expect(input('enrich_batch_max_age_days').value).toBe('1');
      expect(input('enrich_bulk_threshold').value).toBe('25');
      expect(input('enrich_max_input_tokens').value).toBe('150000');

      fireEvent.change(input('enrich_batch_max_age_days'), { target: { value: '3' } });
      fireEvent.change(input('enrich_bulk_threshold'), { target: { value: '100' } });
      fireEvent.change(input('enrich_max_input_tokens'), { target: { value: '20000' } });

      expect(onChange).toHaveBeenCalledWith('enrich_batch_max_age_days', '3');
      expect(onChange).toHaveBeenCalledWith('enrich_bulk_threshold', '100');
      expect(onChange).toHaveBeenCalledWith('enrich_max_input_tokens', '20000');
      // The A1 help text explains the bulk threshold
      expect(screen.getByText(/single ingestion run/i)).toBeTruthy();
    });

    it('prices a maximum-size document on the default model from the pricing route', async () => {
      defaultHandlers();
      renderSection(
        makeSettings({ enrich_default_model: HAIKU, enrich_max_input_tokens: '150000' }),
      );

      await waitFor(() =>
        expect(screen.getByTestId('enrich-cost-hint').textContent).toContain(
          '$0.10–$0.11 per maximum-size document on Haiku 4.5',
        ),
      );
      const [url] = calls('/api/usage/estimate')[0]!;
      const params = new URL(String(url), 'http://localhost').searchParams;
      expect(params.get('model')).toBe(HAIKU);
      // Haiku's 200K window caps the budget below the 150K setting
      expect(params.get('maxInputTokens')).toBe(
        String(estimateEnrichInputTokens(Number.MAX_SAFE_INTEGER, HAIKU, 150_000)),
      );
      expect(params.get('minOutputTokens')).toBe('300');
      expect(params.get('maxOutputTokens')).toBe('2000');
      expect(params.get('maxWebSearches')).toBe('0');
    });

    it('re-prices when the default model or the token limit changes', async () => {
      defaultHandlers();
      const settings = makeSettings({
        enrich_default_model: HAIKU,
        enrich_max_input_tokens: '150000',
      });
      const { rerender } = render(<EnrichmentSection settings={settings} onChange={vi.fn()} />);
      await waitFor(() => expect(calls('/api/usage/estimate')).toHaveLength(1));

      rerender(
        <EnrichmentSection
          settings={makeSettings({ enrich_default_model: HAIKU, enrich_max_input_tokens: '20000' })}
          onChange={vi.fn()}
        />,
      );

      await waitFor(() => expect(calls('/api/usage/estimate')).toHaveLength(2));
      const [url] = calls('/api/usage/estimate')[1]!;
      expect(new URL(String(url), 'http://localhost').searchParams.get('maxInputTokens')).toBe(
        String(estimateEnrichInputTokens(Number.MAX_SAFE_INTEGER, HAIKU, 20_000)),
      );
    });
  });

  describe('status line', () => {
    it('formats the counts of GET /api/ai/enrich/status', async () => {
      defaultHandlers();
      renderSection();

      await waitFor(() =>
        expect(screen.getByTestId('enrich-status-line').textContent).toBe(
          '2 running · 5 queued · 37 waiting for batch · 1 batch in progress',
        ),
      );
    });

    it('pluralizes batches and appends exhausted failures', async () => {
      defaultHandlers({
        '/api/ai/enrich/status': () =>
          json({
            ...STATUS,
            batches: [
              { ...STATUS.batches[0]!, id: 4 },
              { ...STATUS.batches[0]!, id: 5 },
              STATUS.batches[1]!,
            ],
            failed: 3,
          }),
      });
      renderSection();

      await waitFor(() =>
        expect(screen.getByTestId('enrich-status-line').textContent).toBe(
          '2 running · 5 queued · 37 waiting for batch · 2 batches in progress · 3 failed',
        ),
      );
    });

    it('says so when the status cannot be loaded', async () => {
      defaultHandlers({ '/api/ai/enrich/status': () => json({ error: 'boom' }, 500) });
      renderSection();

      await waitFor(() =>
        expect(screen.getByTestId('enrich-status-line').textContent).toBe('Status unavailable'),
      );
    });
  });

  describe('backfill dialog', () => {
    const openDialog = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Enrich existing articles…' }));
      return screen.getByRole('dialog');
    };

    function backfillBodies(): Array<Record<string, unknown>> {
      return calls('/api/ai/enrich/backfill').map(([, init]) => JSON.parse(String(init?.body)));
    }

    it('dry-runs the selection, shows the estimate, then confirms with dryRun: false', async () => {
      defaultHandlers({
        '/api/ai/enrich/backfill': (_url, init) => {
          const { dryRun } = JSON.parse(String(init?.body)) as { dryRun: boolean };
          return json({
            articleCount: 12,
            estimatedCostUsd: { min: 0.1, max: 0.5 },
            submittedBatches: dryRun ? 0 : 1,
          });
        },
      });
      renderSection();
      await waitFor(() => expect(calls('/api/ai/enrich/status')).toHaveLength(1));

      const dialog = openDialog();
      expect(
        (within(dialog).getByLabelText('Articles without a summary') as HTMLInputElement).checked,
      ).toBe(true);
      expect(within(dialog).queryByRole('button', { name: 'Confirm' })).toBeNull();

      await act(async () => {
        fireEvent.click(within(dialog).getByRole('button', { name: 'Estimate' }));
      });

      expect(backfillBodies()).toEqual([{ scope: 'missing', dryRun: true }]);
      expect(within(dialog).getByTestId('enrich-backfill-estimate').textContent).toBe(
        '12 articles · about $0.10–$0.50 at the batch rate',
      );

      await act(async () => {
        fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }));
      });

      expect(backfillBodies()[1]).toEqual({ scope: 'missing', dryRun: false });
      expect(within(dialog).getByTestId('enrich-backfill-result').textContent).toBe(
        'Submitted 1 batch for 12 articles.',
      );
      // The status line is refreshed after a submit
      await waitFor(() => expect(calls('/api/ai/enrich/status')).toHaveLength(2));
    });

    it('Close after a submit resets the dialog, so it reopens on a fresh selection', async () => {
      defaultHandlers({
        '/api/ai/enrich/backfill': () =>
          json({ articleCount: 2, estimatedCostUsd: { min: 0.1, max: 0.2 }, submittedBatches: 1 }),
      });
      renderSection();
      await waitFor(() => expect(calls('/api/ai/enrich/status')).toHaveLength(1));

      let dialog = openDialog();
      await act(async () => {
        fireEvent.click(within(dialog).getByRole('button', { name: 'Estimate' }));
      });
      await act(async () => {
        fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }));
      });
      fireEvent.click(within(dialog).getByTestId('enrich-backfill-close'));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

      dialog = openDialog();
      expect(within(dialog).queryByTestId('enrich-backfill-result')).toBeNull();
      expect(within(dialog).queryByTestId('enrich-backfill-estimate')).toBeNull();
      expect(within(dialog).getByRole('button', { name: 'Estimate' })).toBeTruthy();
    });

    it('sends the chosen scope and source types, and a changed selection needs a new estimate', async () => {
      defaultHandlers({
        '/api/ai/enrich/backfill': () =>
          json({
            articleCount: 3,
            estimatedCostUsd: { min: 0.01, max: 0.02 },
            submittedBatches: 0,
          }),
      });
      renderSection();
      const dialog = openDialog();

      fireEvent.click(within(dialog).getByLabelText('All articles with content'));
      fireEvent.click(within(dialog).getByRole('checkbox', { name: 'RSS feeds' }));
      fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Uploads' }));
      await act(async () => {
        fireEvent.click(within(dialog).getByRole('button', { name: 'Estimate' }));
      });

      expect(backfillBodies()).toEqual([
        { scope: 'all', sourceTypes: ['web_save', 'newsletter', 'readwise'], dryRun: true },
      ]);
      expect(within(dialog).getByRole('button', { name: 'Confirm' })).toBeTruthy();

      // Changing the selection invalidates the estimate
      fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Uploads' }));
      expect(within(dialog).queryByRole('button', { name: 'Confirm' })).toBeNull();
      expect(within(dialog).queryByTestId('enrich-backfill-estimate')).toBeNull();
    });

    it('cannot confirm an empty selection, and shows API errors inline', async () => {
      let status = 200;
      defaultHandlers({
        '/api/ai/enrich/backfill': () =>
          status === 200
            ? json({ articleCount: 0, estimatedCostUsd: { min: 0, max: 0 }, submittedBatches: 0 })
            : json({ error: 'Claude API: API key not configured' }, status),
      });
      renderSection();
      const dialog = openDialog();

      await act(async () => {
        fireEvent.click(within(dialog).getByRole('button', { name: 'Estimate' }));
      });
      expect(within(dialog).getByTestId('enrich-backfill-estimate').textContent).toContain(
        '0 articles',
      );
      expect(
        (within(dialog).getByRole('button', { name: 'Confirm' }) as HTMLButtonElement).disabled,
      ).toBe(true);

      status = 503;
      fireEvent.click(within(dialog).getByLabelText('All articles with content'));
      await act(async () => {
        fireEvent.click(within(dialog).getByRole('button', { name: 'Estimate' }));
      });
      expect(within(dialog).getByRole('alert').textContent).toBe(
        'Claude API: API key not configured',
      );
    });
  });
});
