/** Cordis effect disposers are callable thenables whose .then() runs disposal. */
export function isCordisEffectDisposer(value) {
  return typeof value === 'function' && typeof value.then === 'function'
}

/**
 * Invoke a disposer without assimilating a Cordis disposer as a thenable.
 * Cordis owns effect teardown during fiber unload and exposes its in-flight
 * completion through fiber inertia; awaiting that completion from inside the
 * owning plugin's disposer would wait on the outer unload itself.
 */
export async function invokeDisposer(dispose) {
  if (typeof dispose !== 'function') return
  const result = dispose()
  if (!isCordisEffectDisposer(dispose) && result && typeof result.then === 'function') await result
}

/**
 * DSH registration APIs return their Cordis effect disposer synchronously.
 * Never put that callable thenable through a Promise or await expression:
 * Promise assimilation invokes .then() and immediately disposes the effect.
 */
export function resolveDisposer(result) {
  if (typeof result !== 'function') throw new Error('DSH registration must return a disposer synchronously')
  return result
}

/** Dispose a registration while preserving Cordis effect ownership. */
export async function invokeRegistration(registration) {
  await invokeDisposer(resolveDisposer(registration))
}
