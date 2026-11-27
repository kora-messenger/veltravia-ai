// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { AppErrorBoundary } from './AppErrorBoundary';

function Boom(): never {
  throw new Error('chunk failed');
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('the screen boundary', () => {
  it('says a screen failed and offers a reload', () => {
    // React logs the caught error; the test does not need to see it twice.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <AppErrorBoundary>
        <Boom />
      </AppErrorBoundary>,
    );
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('This screen could not load.');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeDefined();
    // It does not pretend the connection is the problem.
    expect(alert.textContent).not.toContain('connection');
  });

  it('leaves a healthy screen alone', () => {
    render(
      <AppErrorBoundary>
        <p>Projects</p>
      </AppErrorBoundary>,
    );
    expect(screen.getByText('Projects')).toBeDefined();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
