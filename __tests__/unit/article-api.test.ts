import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { uploadPdf, parseArticleByUrl, requestArticleEnrichment } from '@/lib/article-api';
import { enrichedArticleResponse } from '../mocks/enrich-fixtures';

const mockFetch = vi.fn();

function mockResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

beforeAll(() => {
  // Stub after the global MSW setup patches fetch in its beforeAll — this file
  // tests client-side relative-URL fetches, which MSW cannot intercept in Node.
  vi.stubGlobal('fetch', mockFetch);
});

beforeEach(() => {
  mockFetch.mockReset();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe('uploadPdf', () => {
  it('returns ok:true with article on 201 response', async () => {
    const article = { id: 42, title: 'My PDF', extractionTier: 'mistral' };
    mockFetch.mockResolvedValue(mockResponse(201, { article }));
    const result = await uploadPdf(new File([], 'doc.pdf', { type: 'application/pdf' }));
    expect(result).toEqual({ ok: true, duplicate: false, article });
  });

  it('returns duplicate:true with existingId on 409 with body', async () => {
    mockFetch.mockResolvedValue(mockResponse(409, { existingId: 7 }));
    const result = await uploadPdf(new File([], 'doc.pdf', { type: 'application/pdf' }));
    expect(result).toEqual({ ok: false, duplicate: true, existingId: 7 });
  });

  it('returns duplicate:true with no existingId on 409 with empty body', async () => {
    mockFetch.mockResolvedValue(mockResponse(409, {}));
    const result = await uploadPdf(new File([], 'doc.pdf', { type: 'application/pdf' }));
    expect(result).toEqual({ ok: false, duplicate: true, existingId: undefined });
  });

  it('returns ok:false with error message on 422 with error body', async () => {
    mockFetch.mockResolvedValue(mockResponse(422, { error: 'PDF is encrypted' }));
    const result = await uploadPdf(new File([], 'doc.pdf', { type: 'application/pdf' }));
    expect(result).toEqual({ ok: false, duplicate: false, error: 'PDF is encrypted' });
  });

  it('returns ok:false with generic error on non-ok status with non-JSON body', async () => {
    mockFetch.mockResolvedValue({
      status: 500,
      ok: false,
      json: () => Promise.reject(new Error('not json')),
    } as unknown as Response);
    const result = await uploadPdf(new File([], 'doc.pdf', { type: 'application/pdf' }));
    expect(result).toEqual({ ok: false, duplicate: false, error: 'Error 500' });
  });

  it('returns ok:false with network error message when fetch rejects', async () => {
    mockFetch.mockRejectedValue(new Error('Failed to fetch'));
    const result = await uploadPdf(new File([], 'doc.pdf', { type: 'application/pdf' }));
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Network error/);
  });
});

describe('parseArticleByUrl', () => {
  it('returns duplicate:true with existingId on 409 with body', async () => {
    mockFetch.mockResolvedValue(mockResponse(409, { existingId: 99 }));
    const result = await parseArticleByUrl('https://example.com/dup');
    expect(result).toEqual({ ok: false, duplicate: true, existingId: 99 });
  });

  it('returns duplicate:true with undefined existingId on 409 with empty body', async () => {
    mockFetch.mockResolvedValue(mockResponse(409, {}));
    const result = await parseArticleByUrl('https://example.com/dup');
    expect(result).toEqual({ ok: false, duplicate: true, existingId: undefined });
  });
});

describe('requestArticleEnrichment', () => {
  const enriched = enrichedArticleResponse(42, '**Bottom line.** Short.', ['ai', 'Databases']);

  it('posts to the enrich route and maps the response to an article update', async () => {
    mockFetch.mockResolvedValue(mockResponse(200, enriched));

    const update = await requestArticleEnrichment(42);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe('/api/articles/42/enrich');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ force: false });
    expect(update).toEqual({
      aiSummary: '**Bottom line.** Short.',
      aiTags: '["ai","Databases"]',
      enrichStatus: 'done',
      enrichedAt: '2026-12-20 10:00:00',
      enrichTruncated: false,
    });
  });

  it('sends force: true for a regenerate', async () => {
    mockFetch.mockResolvedValue(mockResponse(200, enriched));

    await requestArticleEnrichment(42, { force: true });

    expect(JSON.parse(mockFetch.mock.calls[0]![1].body)).toEqual({ force: true });
  });

  it('throws the API error message on a non-OK response', async () => {
    mockFetch.mockResolvedValue(
      mockResponse(409, { error: 'Article is waiting for sender approval' }),
    );

    await expect(requestArticleEnrichment(42)).rejects.toThrow(
      'Article is waiting for sender approval',
    );
  });

  it('throws a generic message when the error body is not JSON', async () => {
    mockFetch.mockResolvedValue({
      status: 500,
      ok: false,
      json: () => Promise.reject(new Error('not json')),
    } as unknown as Response);

    await expect(requestArticleEnrichment(42)).rejects.toThrow('Failed (500)');
  });

  it('rejects a 200 with an unexpected shape instead of storing it', async () => {
    mockFetch.mockResolvedValue(mockResponse(200, { summary: 'old route shape', cached: true }));

    await expect(requestArticleEnrichment(42)).rejects.toThrow('Unexpected response from server');
  });
});
