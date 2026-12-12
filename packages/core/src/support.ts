import type { SupportFeature, SupportReport } from './types.js';

/** Checks the host browser for everything the engine needs. */
export function checkSupport(): SupportReport {
  const scope = globalThis as Record<string, unknown>;
  const missing: SupportFeature[] = [];
  if (typeof document === 'undefined') missing.push('document');
  if (!scope.crossOriginIsolated) missing.push('crossOriginIsolated');
  if (typeof SharedArrayBuffer === 'undefined') missing.push('SharedArrayBuffer');
  if (typeof Atomics === 'undefined') missing.push('Atomics');
  if (typeof Worker === 'undefined') missing.push('Worker');
  if (typeof WebAssembly === 'undefined') missing.push('WebAssembly');
  else {
    // (module (type (func (param v128)))) uses the same vector type as engine.wasm.
    if (!WebAssembly.validate(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 1, 123, 0)))
      missing.push('WebAssembly SIMD');
    try {
      new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    } catch {
      missing.push('WebAssembly threads');
    }
  }
  if (typeof ResizeObserver === 'undefined') missing.push('ResizeObserver');
  return { supported: !missing.length, missing };
}
