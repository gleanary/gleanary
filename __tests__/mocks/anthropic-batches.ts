import { http, HttpResponse } from 'msw';
import type Anthropic from '@anthropic-ai/sdk';
import toolFixture from './fixtures/claude-tool-response.json';

/** The Message Batches endpoint. The model tripwire inspects only `/v1/messages` itself. */
export const BATCHES_URL = 'https://api.anthropic.com/v1/messages/batches';

type MessageBatch = Anthropic.Messages.MessageBatch;
type IndividualResponse = Anthropic.Messages.MessageBatchIndividualResponse;

/**
 * A `message_batch` object as the API returns it.
 * @param overrides - Fields to change (`id`, `processing_status`, counts, …)
 * @returns The batch object
 */
export function batchObject(overrides: Partial<MessageBatch> = {}): MessageBatch {
  const processing = overrides.processing_status ?? 'in_progress';
  return {
    id: 'msgbatch_test_1',
    type: 'message_batch',
    processing_status: processing,
    request_counts: { processing: 0, succeeded: 0, errored: 0, canceled: 0, expired: 0 },
    created_at: '2026-12-20T10:00:00Z',
    expires_at: '2026-12-21T10:00:00Z',
    ended_at: processing === 'ended' ? '2026-12-20T11:00:00Z' : null,
    archived_at: null,
    cancel_initiated_at: null,
    results_url:
      processing === 'ended' ? `${BATCHES_URL}/${overrides.id ?? 'msgbatch_test_1'}/results` : null,
    ...overrides,
  };
}

/**
 * A succeeded result line for one article, built from the shared tool-use fixture.
 * @param articleId - The article the request was for
 * @param message - Overrides of the message (e.g. `model`, `content`, `stop_reason`)
 * @returns The JSONL item
 */
export function succeededResult(
  articleId: number,
  message: Partial<Anthropic.Message> = {},
): IndividualResponse {
  return {
    custom_id: `article-${articleId}`,
    result: {
      type: 'succeeded',
      message: { ...(toolFixture as unknown as Anthropic.Message), ...message },
    },
  };
}

/**
 * A non-succeeded result line.
 * @param articleId - The article the request was for
 * @param type - `errored`, `expired` or `canceled`
 * @returns The JSONL item
 */
export function failedResult(
  articleId: number,
  type: 'errored' | 'expired' | 'canceled',
): IndividualResponse {
  const custom_id = `article-${articleId}`;
  if (type === 'errored') {
    return {
      custom_id,
      result: {
        type,
        error: {
          type: 'error',
          error: { type: 'api_error', message: 'Internal server error' },
          request_id: null,
        },
      },
    };
  }
  return { custom_id, result: { type } };
}

/** What the mocked batch endpoints saw and will answer. */
export interface BatchApiState {
  /** Every `requests` array sent to create, in order. */
  created: Array<Array<{ custom_id: string; params: Record<string, unknown> }>>;
  /** Anthropic ids handed out by create, in order (`msgbatch_test_1`, `msgbatch_test_2`, …). */
  ids: string[];
  /** The batch returned by retrieve, by Anthropic id (default: `in_progress`). */
  batches: Map<string, MessageBatch>;
  /** The result lines served for a batch, by Anthropic id. */
  results: Map<string, IndividualResponse[]>;
  /** Calls to the list endpoint. */
  listCalls: number;
}

/**
 * Builds a fresh in-memory state plus the MSW handlers (create, list, retrieve, results).
 * Register the handlers with `setupHandlers(...)` or `server.use(...)`.
 * @returns The state to inspect and tune, and the handlers
 */
export function mockBatchApi(): { state: BatchApiState; handlers: ReturnType<typeof http.get>[] } {
  const state: BatchApiState = {
    created: [],
    ids: [],
    batches: new Map(),
    results: new Map(),
    listCalls: 0,
  };
  const handlers = [
    http.post(BATCHES_URL, async ({ request }) => {
      const body = (await request.json()) as { requests: BatchApiState['created'][number] };
      state.created.push(body.requests);
      const id = `msgbatch_test_${state.ids.length + 1}`;
      state.ids.push(id);
      const batch = batchObject({
        id,
        created_at: new Date().toISOString(),
        request_counts: {
          processing: body.requests.length,
          succeeded: 0,
          errored: 0,
          canceled: 0,
          expired: 0,
        },
      });
      state.batches.set(id, batch);
      return HttpResponse.json(batch);
    }),
    http.get(BATCHES_URL, () => {
      state.listCalls += 1;
      return HttpResponse.json(batchListPage(state));
    }),
    http.get(`${BATCHES_URL}/:id/results`, ({ params }) => {
      const lines = state.results.get(String(params.id));
      if (!lines) return HttpResponse.json({ error: 'not found' }, { status: 404 });
      // An empty list is an empty body: a lone '\n' is a blank line the SDK's JSONL decoder rejects.
      const body = lines.map((line) => `${JSON.stringify(line)}\n`).join('');
      return HttpResponse.text(body, { headers: { 'Content-Type': 'application/x-jsonl' } });
    }),
    http.get(`${BATCHES_URL}/:id`, ({ params }) => {
      const batch = state.batches.get(String(params.id));
      if (!batch) return HttpResponse.json({ error: 'not found' }, { status: 404 });
      return HttpResponse.json(batch);
    }),
  ];
  return { state, handlers };
}

/**
 * The list endpoint's answer: every mocked batch, newest first, on one page.
 * @param state - The mock state
 * @returns The page body
 */
export function batchListPage(state: BatchApiState) {
  const data = [...state.batches.values()].reverse();
  return { data, has_more: false, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null };
}

/**
 * Marks a mocked batch as ended with the given result lines, so the next poll processes it.
 * @param state - The mock state
 * @param id - Anthropic batch id
 * @param lines - The results to serve
 */
export function endBatch(state: BatchApiState, id: string, lines: IndividualResponse[]): void {
  const counts = { processing: 0, succeeded: 0, errored: 0, canceled: 0, expired: 0 };
  for (const line of lines) counts[line.result.type] += 1;
  state.batches.set(id, batchObject({ id, processing_status: 'ended', request_counts: counts }));
  state.results.set(id, lines);
}
