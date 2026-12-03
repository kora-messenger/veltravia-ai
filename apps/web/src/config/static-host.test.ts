import { describe, expect, it } from 'vitest';
import { isStaticHost } from './runtime-config';

describe('file-only hosts', () => {
  it('recognises the hosts that only serve files', () => {
    expect(isStaticHost('kora-messenger.github.io')).toBe(true);
    expect(isStaticHost('veltravia.netlify.app')).toBe(true);
    expect(isStaticHost('veltravia.pages.dev')).toBe(true);
    expect(isStaticHost('veltravia.vercel.app')).toBe(true);
    expect(isStaticHost('KORA-MESSENGER.GITHUB.IO')).toBe(true);
  });

  it('never mistakes a real backend or the dev server for one', () => {
    expect(isStaticHost('localhost')).toBe(false);
    expect(isStaticHost('127.0.0.1')).toBe(false);
    expect(isStaticHost('veltraviaai.com')).toBe(false);
    expect(isStaticHost('api.veltraviaai.com')).toBe(false);
    // A look-alike is not a suffix match.
    expect(isStaticHost('notgithub.io')).toBe(false);
    expect(isStaticHost('github.io.evil.com')).toBe(false);
  });
});
