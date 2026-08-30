/**
 * Coerce a caught value to Error.
 *
 * `catch` bindings are `unknown` under strict mode, but the engine's contracts
 * (Route.onError, Logger error fields) take Error instances. A thrown string,
 * number, or object is wrapped with its String() form; real Errors pass
 * through untouched so stacks survive.
 */
export function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}