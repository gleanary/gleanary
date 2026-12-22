import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { http, HttpResponse } from 'msw';
import { server, setupHandlers } from '../mocks/server';

const dbMock = await vi.hoisted(async () => (await import('./setup')).createDbMock());
vi.mock('@/db', () => dbMock.mock);

import { resetClient } from '@/lib/ai';
import { clearSettingsCache, deleteSetting, setSetting } from '@/lib/settings';
import { POST as createArticle } from '@/app/api/articles/route';
import { POST as createHighlight } from '@/app/api/highlights/route';
import { POST as explain } from '@/app/api/ai/explain/route';

setupHandlers(
  http.post('https://api.anthropic.com/v1/messages', () => {
    return HttpResponse.json({
      id: 'msg_mock',
      type: 'message',
      role: 'assistant',
      content: [
        {
          type: 'text',
          text: 'This article discusses testing patterns for modern web applications.',
        },
      ],
      model: 'claude-sonnet-4-6',
      stop_reason: 'end_turn',
      usage: { input_tokens: 100, output_tokens: 20 },
    });
  }),
);

function jsonReq(method: string, url: string, body?: object) {
  return new NextRequest(new URL(url, 'http://localhost:3000'), {
    method,
    ...(body
      ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }
      : {}),
  });
}

const validArticle = {
  url: 'https://example.com/ai-test',
  title: 'AI Test Article',
  contentHtml: '<p>This is a detailed article about testing patterns.</p>',
  contentText:
    'This is a detailed article about testing patterns. It covers unit tests, integration tests, and end-to-end tests for web applications.',
  excerpt: 'Testing patterns for web apps',
};

describe('AI Features API', () => {
  let articleId: number;

  beforeEach(async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test-dummy-key');
    dbMock.setup();
    resetClient();

    // Create a test article
    const res = await createArticle(jsonReq('POST', '/api/articles', validArticle));
    const body = await res.json();
    articleId = body.article.id;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('POST /api/ai/explain', () => {
    let highlightId: number;

    beforeEach(async () => {
      // Create a highlight on the article
      const res = await createHighlight(
        jsonReq('POST', '/api/highlights', {
          articleId,
          text: 'Testing patterns are essential for maintainable code.',
        }),
      );
      const body = await res.json();
      highlightId = body.highlight.id;
    });

    it('explains a highlight', async () => {
      server.use(
        http.post('https://api.anthropic.com/v1/messages', () => {
          return HttpResponse.json({
            id: 'msg_explain',
            type: 'message',
            role: 'assistant',
            content: [
              {
                type: 'text',
                text: 'This passage emphasizes the importance of testing patterns for code quality.',
              },
            ],
            model: 'claude-sonnet-4-6',
            stop_reason: 'end_turn',
            usage: { input_tokens: 100, output_tokens: 30 },
          });
        }),
      );

      const res = await explain(
        jsonReq('POST', '/api/ai/explain', { highlightId, mode: 'explain' }),
      );
      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body.explanation).toBeTruthy();
      expect(typeof body.explanation).toBe('string');
    });

    it('supports importance mode', async () => {
      server.use(
        http.post('https://api.anthropic.com/v1/messages', () => {
          return HttpResponse.json({
            id: 'msg_importance',
            type: 'message',
            role: 'assistant',
            content: [
              {
                type: 'text',
                text: 'This is important because it highlights a key software engineering principle.',
              },
            ],
            model: 'claude-sonnet-4-6',
            stop_reason: 'end_turn',
            usage: { input_tokens: 100, output_tokens: 30 },
          });
        }),
      );

      const res = await explain(
        jsonReq('POST', '/api/ai/explain', { highlightId, mode: 'importance' }),
      );
      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body.explanation).toBeTruthy();
    });

    it('defaults to explain mode', async () => {
      const res = await explain(jsonReq('POST', '/api/ai/explain', { highlightId }));
      expect(res.status).toBe(200);
    });

    it('returns 404 for nonexistent highlight', async () => {
      const res = await explain(
        jsonReq('POST', '/api/ai/explain', { highlightId: 9999, mode: 'explain' }),
      );
      expect(res.status).toBe(404);
    });

    it('returns 422 for invalid input', async () => {
      const res = await explain(jsonReq('POST', '/api/ai/explain', {}));
      expect(res.status).toBe(422);
    });

    it('returns 503 when Claude API fails', async () => {
      server.use(
        http.post('https://api.anthropic.com/v1/messages', () => {
          return HttpResponse.json({ error: { message: 'Overloaded' } }, { status: 529 });
        }),
      );

      const res = await explain(
        jsonReq('POST', '/api/ai/explain', { highlightId, mode: 'explain' }),
      );
      expect(res.status).toBe(503);
    });
  });
  describe('without an Anthropic API key', () => {
    let anthropicCalled: boolean;

    beforeEach(() => {
      vi.stubEnv('ANTHROPIC_API_KEY', '');
      deleteSetting('anthropic_api_key');
      clearSettingsCache();
      resetClient();
      anthropicCalled = false;
    });

    afterEach(() => {
      clearSettingsCache();
    });

    /** Registers a handler that records whether any request reached the Anthropic API. */
    function trackAnthropicCalls() {
      server.use(
        http.post('https://api.anthropic.com/v1/messages', () => {
          anthropicCalled = true;
          return HttpResponse.json({ error: { message: 'unexpected' } }, { status: 401 });
        }),
      );
    }

    async function expectNotConfigured(res: Response) {
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.error).toContain('not configured');
      expect(body.error).not.toContain('Could not resolve authentication');
      expect(anthropicCalled).toBe(false);
    }

    it('explain returns 503 not configured instead of the raw SDK error', async () => {
      const hlRes = await createHighlight(
        jsonReq('POST', '/api/highlights', {
          articleId,
          text: 'Testing patterns are essential for maintainable code.',
        }),
      );
      const { highlight } = await hlRes.json();
      trackAnthropicCalls();

      const res = await explain(
        jsonReq('POST', '/api/ai/explain', { highlightId: highlight.id, mode: 'explain' }),
      );
      await expectNotConfigured(res);
    });

    it('succeeds on the next call once a key is saved in Settings (missing key not cached)', async () => {
      const hlRes = await createHighlight(
        jsonReq('POST', '/api/highlights', {
          articleId,
          text: 'Testing patterns are essential for maintainable code.',
        }),
      );
      const { highlight } = await hlRes.json();
      const explainReq = () =>
        jsonReq('POST', '/api/ai/explain', { highlightId: highlight.id, mode: 'explain' });
      trackAnthropicCalls();
      const failed = await explain(explainReq());
      expect(failed.status).toBe(503);

      server.use(
        http.post('https://api.anthropic.com/v1/messages', () =>
          HttpResponse.json({
            id: 'msg_later',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: 'Explanation after the key was saved.' }],
            model: 'claude-sonnet-4-6',
            stop_reason: 'end_turn',
            usage: { input_tokens: 100, output_tokens: 20 },
          }),
        ),
      );
      setSetting('anthropic_api_key', 'sk-ant-saved-later');

      const res = await explain(explainReq());
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.explanation).toBe('Explanation after the key was saved.');
    });
  });

  describe('API key rotation', () => {
    afterEach(() => {
      deleteSetting('anthropic_api_key');
      clearSettingsCache();
    });

    it('sends the new Settings key on the next call without a client reset', async () => {
      const hlRes = await createHighlight(
        jsonReq('POST', '/api/highlights', {
          articleId,
          text: 'Testing patterns are essential for maintainable code.',
        }),
      );
      const { highlight } = await hlRes.json();
      const sentAuth: (string | null)[] = [];
      server.use(
        http.post('https://api.anthropic.com/v1/messages', ({ request }) => {
          sentAuth.push(request.headers.get('authorization'));
          return HttpResponse.json({
            id: 'msg_rotation',
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: 'Explanation.' }],
            model: 'claude-sonnet-4-6',
            stop_reason: 'end_turn',
            usage: { input_tokens: 100, output_tokens: 20 },
          });
        }),
      );
      const explainReq = () =>
        explain(jsonReq('POST', '/api/ai/explain', { highlightId: highlight.id, mode: 'explain' }));

      setSetting('anthropic_api_key', 'sk-ant-first-key');
      expect((await explainReq()).status).toBe(200);
      setSetting('anthropic_api_key', 'sk-ant-rotated-key');
      expect((await explainReq()).status).toBe(200);

      expect(sentAuth).toEqual(['Bearer sk-ant-first-key', 'Bearer sk-ant-rotated-key']);
    });
  });
});
