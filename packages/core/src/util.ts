/** Error with a DOMException name for the polyfills of the page (host calls). */
export function domError(name: string, message: string): Error {
  return Object.assign(new Error(message), { name });
}

/** Name and message of an error, then its stack (only V8 starts the stack with both). */
export function errorText(error: Error): string {
  const head = String(error);
  const stack = error.stack ?? '';
  if (stack.startsWith(head)) return stack;
  return stack ? `${head}\n${stack}` : head;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const native = (bytes as Uint8Array & { toBase64?: () => string }).toBase64;
  if (typeof native === 'function') return native.call(bytes);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function base64ToBytes(text: string): Uint8Array<ArrayBuffer> {
  const native = (Uint8Array as { fromBase64?: (text: string) => Uint8Array<ArrayBuffer> })
    .fromBase64;
  if (typeof native === 'function') return native(text);
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

/** NaN for null and undefined (the engine takes NaN as "not available"). */
export const orNaN = (value: number | null | undefined): number => value ?? Number.NaN;

/** Languages of the host browser without suffixes like "@posix" the engine does not know. */
export function hostLanguages(): string[] {
  const list = navigator.languages?.length ? navigator.languages : [navigator.language];
  return list.map((language) => language.split('@')[0] ?? language).filter(Boolean);
}

export const hostTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * The host has 8 GB of memory or more: `navigator.deviceMemory` where the browser reports it
 * (Chromium, rounded to a power of two), else every host that is not a phone or tablet (Firefox
 * and Safari report no device memory).
 */
export function plentyOfMemoryHost(): boolean {
  const deviceMemory = (navigator as { deviceMemory?: number }).deviceMemory;
  if (typeof deviceMemory === 'number') return deviceMemory >= 8;
  return !appleMobileHost() && !/Android/.test(navigator.userAgent);
}

/** The host runs on an iPhone, iPod or iPad (iPadOS reports a Mac, but with touch). */
export function appleMobileHost(): boolean {
  return (
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (/Mac/.test(navigator.platform ?? '') && navigator.maxTouchPoints > 1)
  );
}

/** The host is WebKit: Safari, on iPhone and iPad every browser. */
export function webkitHost(): boolean {
  return /AppleWebKit/.test(navigator.userAgent) && !/Chrom/.test(navigator.userAgent);
}
