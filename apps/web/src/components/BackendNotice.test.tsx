// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

afterEach(() => {
  cleanup();
  vi.resetModules();
  vi.unstubAllGlobals();
});

async function noticeOn(hostname: string, apiBaseUrl = '') {
  vi.resetModules();
  vi.stubGlobal('location', { hostname, protocol: 'https:' });
  const config = await import('../config/runtime-config');
  config.setRuntimeConfig({ apiBaseUrl });
  const { BackendNotice } = await import('./BackendNotice');
  return render(<BackendNotice />);
}

describe('the backend notice', () => {
  it('says plainly that a file-only host has no service behind it', async () => {
    await noticeOn('kora-messenger.github.io');
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('not connected to a Veltravia service yet');
    // It reassures about the data rather than claiming something is missing.
    expect(status.textContent).toContain('Nothing is broken and nothing was lost');
    expect(status.textContent).not.toMatch(/no longer exists|could not be found/i);
  });

  it('stays out of the way once a backend address is configured', async () => {
    const { container } = await noticeOn('kora-messenger.github.io', 'https://api.example.com');
    expect(container.textContent).toBe('');
  });

  it('stays out of the way on a host that proxies the API', async () => {
    const { container } = await noticeOn('veltraviaai.com');
    expect(container.textContent).toBe('');
  });
});
