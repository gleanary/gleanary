/**
 * Process-wide singletons for modules that Next.js may load more than once: `instrumentation.ts`
 * can get its own module instance from the route handlers, and dev HMR reloads modules. State
 * that must be shared across those instances (the enrichment queue, its cron task) lives on
 * `globalThis` under a `Symbol.for` key instead of a module-level variable.
 */

/**
 * Returns the value stored on `globalThis` under `key`, creating it with `init` on first use.
 * @param key - A `Symbol.for` key, so every module instance resolves the same slot
 * @param init - Builds the initial value
 * @returns The shared value
 */
export function globalSingleton<T>(key: symbol, init: () => T): T {
  const scope = globalThis as typeof globalThis & Record<symbol, T | undefined>;
  return (scope[key] ??= init());
}
