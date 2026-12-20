import { http, HttpResponse } from 'msw';
import { server } from './server';
import { MESSAGES_URL } from './anthropic-model-tripwire';
import toolFixture from './fixtures/claude-tool-response.json';

let release: () => void = () => {};

/**
 * Makes every Claude call wait until `releaseClaude()` runs, so a test can observe the
 * enrichment queue with workers in flight. A per-test override: the global `afterEach`
 * resets it. Call `releaseClaude()` in `afterEach` so a failing test does not hang the drain.
 * @param onCall - Runs once per held call (for counting)
 */
export function holdClaude(onCall: () => void = () => {}): void {
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.use(
    http.post(MESSAGES_URL, async () => {
      onCall();
      await gate;
      return HttpResponse.json(toolFixture);
    }),
  );
}

/** Lets the calls held by `holdClaude` complete. A no-op when nothing is held. */
export function releaseClaude(): void {
  release();
}

/** Lets the synchronous part of the queue workers run (they register before their first await). */
export function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
