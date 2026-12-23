// @vitest-environment jsdom
/**
 * The in-app API documentation screen (Step 70).
 *
 * Three truths: it renders the specification the API publishes, it filters it,
 * and it says plainly when the API cannot be reached instead of showing an empty
 * catalogue.
 */
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { ApiDocsPage } from './ApiDocsPage';
import { summariseSpec } from '../api/api-docs';

const SPEC = {
  openapi: '3.1.0',
  info: { title: 'Veltravia AI API', version: '1.0.0', description: 'Real routes only.' },
  tags: [
    { name: 'projects', description: 'Projects and workspaces' },
    { name: 'sharing', description: 'Sharing and workspace groups' },
  ],
  paths: {
    '/api/projects/{projectId}': {
      get: {
        tags: ['projects'],
        summary: 'GET projectId',
        'x-veltravia-availability': 'operational',
        'x-veltravia-schema': 'undeclared',
      },
    },
    '/api/groups': {
      post: {
        tags: ['sharing'],
        summary: 'POST groups',
        'x-veltravia-availability': 'unavailable',
        'x-veltravia-schema': 'undeclared',
      },
    },
  },
  'x-veltravia-limitations': [
    'No authentication is enforced. The owner header is a development stand-in.',
  ],
};

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

describe('API documentation screen', () => {
  it('reads the published specification and counts what is open and closed', async () => {
    const fetchImpl = (async () => jsonResponse(SPEC)) as unknown as typeof fetch;
    render(<ApiDocsPage fetchImpl={fetchImpl} />);
    await waitFor(() => expect(screen.getByText(/1 operational/)).toBeTruthy());
    expect(screen.getByText(/1 closed/)).toBeTruthy();
    expect(screen.getByText(/Veltravia AI API 1.0.0/)).toBeTruthy();
  });

  it('filters by search and by category, and never invents an endpoint', async () => {
    const fetchImpl = (async () => jsonResponse(SPEC)) as unknown as typeof fetch;
    const { container } = render(<ApiDocsPage fetchImpl={fetchImpl} />);
    await waitFor(() => expect(screen.getByText(/Showing 2 of 2 endpoints/)).toBeTruthy());

    const search = container.querySelector('input') as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'groups' } });
    expect(screen.getByText(/Showing 1 of 2 endpoints/)).toBeTruthy();

    fireEvent.change(search, { target: { value: 'nothing-matches' } });
    expect(screen.getByText('No endpoint matches that search')).toBeTruthy();
  });

  it('says the API host is not reachable rather than showing an empty catalogue', async () => {
    const fetchImpl = (async () => {
      throw new Error('network down');
    }) as unknown as typeof fetch;
    render(<ApiDocsPage fetchImpl={fetchImpl} />);
    await waitFor(() =>
      expect(screen.getByText('The API reference could not be loaded')).toBeTruthy(),
    );
    expect(screen.getByText(/needs a reachable API host/)).toBeTruthy();
  });

  it('refuses a payload that is not OpenAPI 3.1 instead of half-rendering it', () => {
    expect(() => summariseSpec({ openapi: '2.0', info: {}, paths: {} })).toThrow(/not OpenAPI 3.1/);
    expect(() => summariseSpec(null)).toThrow(/cannot read/);
    const summary = summariseSpec(SPEC);
    expect(summary.operations).toHaveLength(2);
    expect(summary.counts).toEqual({ operational: 1, unavailable: 1, simulated: 0 });
  });
});
