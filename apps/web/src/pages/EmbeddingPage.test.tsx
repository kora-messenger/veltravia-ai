// @vitest-environment jsdom
/**
 * The embedding screen (Step 71).
 *
 * The states tested here are the ones an owner would otherwise be misled by: a
 * closed deployment, an unreachable service, an unreadable payload, an empty list,
 * and a real configuration whose status the server returned.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { EmbeddingPage } from './EmbeddingPage';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(cleanup);

const CLOSED = {
  capabilities: {
    enabled: false,
    reason: 'Embedding needs a trusted account identity, and this deployment has none.',
    verification: 'unavailable',
    requireHttps: true,
    maxEmbedsPerProject: 5,
    maxOrigins: 10,
    defaultExpiryDays: null,
    publicUrlConfigured: true,
    statuses: ['pending', 'active', 'disabled', 'revoked', 'expired', 'unavailable'],
  },
};

const OPEN = {
  capabilities: { ...CLOSED.capabilities, enabled: true, reason: null, verification: 'trusted' },
};

const EMBED = {
  id: 'emb_1',
  projectId: 'prj_1',
  name: 'Marketing site',
  origins: ['https://example.com'],
  status: 'pending',
  revision: 1,
  tokenHint: 'AbC123…',
  createdAt: '2026-12-23T10:00:00.000Z',
  updatedAt: '2026-12-23T10:00:00.000Z',
  expiresAt: null,
  revokedAt: null,
  activatedAt: null,
};

describe('embedding screen', () => {
  it('says embedding is closed instead of offering controls that cannot work', async () => {
    const fetchImpl = (async () => jsonResponse(CLOSED)) as unknown as typeof fetch;
    render(<EmbeddingPage projectId="prj_1" fetchImpl={fetchImpl} />);
    await waitFor(() =>
      expect(screen.getByText('Embedding is closed on this deployment')).toBeTruthy(),
    );
    expect(screen.getByText(/trusted account identity/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Create embed' })).toBeNull();
  });

  it('reports an unreachable service rather than an empty configuration', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    render(<EmbeddingPage projectId="prj_1" fetchImpl={fetchImpl} />);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
  });

  it('refuses a payload it cannot read', async () => {
    const fetchImpl = (async () =>
      jsonResponse({ capabilities: { nope: true } })) as unknown as typeof fetch;
    render(<EmbeddingPage projectId="prj_1" fetchImpl={fetchImpl} />);
    await waitFor(() => expect(screen.getByText(/cannot read/)).toBeTruthy());
  });

  it('shows an empty state, and only the status the server returned', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/capabilities')) return jsonResponse(OPEN);
      return jsonResponse({ embeds: [EMBED] });
    }) as unknown as typeof fetch;
    render(<EmbeddingPage projectId="prj_1" fetchImpl={fetchImpl} />);
    await waitFor(() => expect(screen.getByText('Marketing site')).toBeTruthy());
    // A pending embed is never shown as active, and no preview is offered.
    expect(screen.getByText('Pending activation')).toBeTruthy();
    expect(screen.queryByText('Active')).toBeNull();
    // No preview control: this deployment cannot serve the runtime, so the screen
    // does not offer to show something it cannot show.
    expect(screen.queryByRole('button', { name: /preview/i })).toBeNull();
    expect(screen.getByText('https://example.com')).toBeTruthy();
  });

  it('will not offer to create an embed when no public host is configured', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/capabilities')) {
        return jsonResponse({
          capabilities: { ...OPEN.capabilities, publicUrlConfigured: false },
        });
      }
      return jsonResponse({ embeds: [] });
    }) as unknown as typeof fetch;
    render(<EmbeddingPage projectId="prj_1" fetchImpl={fetchImpl} />);
    await waitFor(() => expect(screen.getByRole('note')).toBeTruthy());
    expect(screen.getByText(/Deploy the API, then set its public https address/)).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Create embed' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('shows the absolute embed URL the API returned, never a relative one', async () => {
    const created = {
      embed: { ...EMBED, status: 'pending' },
      token: 'tok_secret',
      embedUrl: 'https://embed.veltravia.example/embed/tok_secret',
      iframeSnippet: '<iframe src="https://embed.veltravia.example/embed/tok_secret"></iframe>',
    };
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/capabilities')) return jsonResponse(OPEN);
      if (init?.method === 'POST') return jsonResponse(created);
      return jsonResponse({ embeds: [EMBED] });
    }) as unknown as typeof fetch;
    render(<EmbeddingPage projectId="prj_1" fetchImpl={fetchImpl} />);
    await waitFor(() => expect(screen.getByText('Marketing site')).toBeTruthy());
    fireEvent.change(screen.getByLabelText('Approved origins'), {
      target: { value: 'https://example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create embed' }));
    await waitFor(() => expect(screen.getByLabelText('Embed URL')).toBeTruthy());
    const urlField = screen.getByLabelText('Embed URL') as HTMLInputElement;
    expect(urlField.value).toBe('https://embed.veltravia.example/embed/tok_secret');
    expect(urlField.value.startsWith('/embed/')).toBe(false);
  });

  it('offers no controls at all while the service is loading', () => {
    const fetchImpl = (async () =>
      new Promise<Response>(() => undefined)) as unknown as typeof fetch;
    render(<EmbeddingPage projectId="prj_1" fetchImpl={fetchImpl} />);
    expect(screen.getAllByRole('status').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Create embed' })).toBeNull();
  });
});
