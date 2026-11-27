/**
 * The few newer standard methods this bundle uses, for browsers that predate
 * them.
 *
 * They are here because the failure they prevent is invisible: a phone with an
 * older engine throws on the first call and the app never mounts, which looks
 * exactly like a slow connection. Each one is a direct stand-in for the
 * standard behaviour, installed only when the method is missing.
 */

type WithHasOwn = { hasOwn?: (target: object, key: PropertyKey) => boolean };
type WithAt = { at?: (index: number) => unknown };
type WithReplaceAll = { replaceAll?: (search: string, replacement: string) => string };
type WithRandomUUID = { randomUUID?: () => `${string}-${string}-${string}-${string}-${string}` };

export function installPolyfills(): void {
  const objectWithHasOwn = Object as unknown as WithHasOwn;
  if (typeof objectWithHasOwn.hasOwn !== 'function') {
    objectWithHasOwn.hasOwn = (target, key) => Object.prototype.hasOwnProperty.call(target, key);
  }

  const arrayProto = Array.prototype as unknown as WithAt;
  if (typeof arrayProto.at !== 'function') {
    arrayProto.at = function at(this: unknown[], index: number) {
      const length = this.length;
      const resolved = Math.trunc(index) || 0;
      const position = resolved < 0 ? length + resolved : resolved;
      return position < 0 || position >= length ? undefined : this[position];
    };
  }

  const stringProto = String.prototype as unknown as WithReplaceAll;
  if (typeof stringProto.replaceAll !== 'function') {
    stringProto.replaceAll = function replaceAll(
      this: string,
      search: string,
      replacement: string,
    ) {
      // A literal search only, which is how this codebase uses it.
      return this.split(search).join(replacement);
    };
  }

  const cryptoWithUuid = (globalThis.crypto ?? {}) as WithRandomUUID;
  if (typeof cryptoWithUuid.randomUUID !== 'function') {
    const random = (): string => {
      const bytes = new Uint8Array(16);
      const webCrypto = globalThis.crypto;
      if (typeof webCrypto?.getRandomValues === 'function') {
        webCrypto.getRandomValues(bytes);
      } else {
        for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
      }
      bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
      bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
      const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` as const;
    };
    try {
      Object.defineProperty(globalThis.crypto ?? {}, 'randomUUID', {
        value: random,
        configurable: true,
      });
    } catch {
      // A frozen crypto object is not worth failing the page over.
    }
  }
}

installPolyfills();
