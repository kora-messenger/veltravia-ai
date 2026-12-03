import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '../theme/ThemeProvider';
import { AppLifecyclePage } from './AppLifecyclePage';
import {
  getApp,
  listAppHistory,
  requestDeployment,
  transitionApp,
  updateAppSettings,
  type AppDetailView,
  type AppHistoryView,
} from '../api/apps';
import { ApiError } from '../api/client';

vi.mock('../api/apps', async () => {
  const actual = await vi.importActual<typeof import('../api/apps')>('../api/apps');
  return {
    ...actual,
    getApp: vi.fn(),
    listAppHistory: vi.fn(),
    updateAppSettings: vi.fn(),
    transitionApp: vi.fn(),
    requestDeployment: vi.fn(),
  };
});

vi.mock('../api/projects', () => ({
  formatTimestamp: (iso: string) => iso,
}));

const mockedGetApp = vi.mocked(getApp);
const mockedHistory = vi.mocked(listAppHistory);
const mockedSave = vi.mocked(updateAppSettings);
const mockedTransition = vi.mocked(transitionApp);
const mockedDeploy = vi.mocked(requestDeployment);

function detail(over: Partial<AppDetailView> = {}): AppDetailView {
  return {
    projectId: 'prj-1',
    name: 'Invoicing',
    description: 'Invoices for studios',
    projectType: 'web',
    state: 'active',
    revision: 4,
    createdAt: '2026-09-13T10:00:00.000Z',
    updatedAt: '2026-09-13T12:00:00.000Z',
    stateChangedAt: '2026-09-13T12:00:00.000Z',
    visibility: 'private',
    customDomain: null,
    lastDeployment: null,
    servingProduction: false,
    actions: [
      { to: 'development', action: 'start-development', destructive: false },
      { to: 'deletion_pending', action: 'request-deletion', destructive: true },
    ],
    settings: {
      name: 'Invoicing',
      description: 'Invoices for studios',
      visibility: 'private',
      defaultEnvironment: 'development',
      customDomain: null,
      icon: null,
      branding: { accent: null, logoUrl: null },
      deployment: { autoDeployOnCheckpoint: false, productionRequiresApproval: true },
    },
    projectRevision: 2,
    version: '0.1.0',
    workspaceId: null,
    ...over,
  };
}

const HISTORY: AppHistoryView[] = [
  {
    id: 'evt-1',
    actor: 'owner_a',
    operation: 'lifecycle.transition',
    fromState: 'active',
    toState: 'development',
    result: 'applied',
    failureCode: null,
    detail: { action: 'start-development' },
    occurredAt: '2026-09-13T12:00:00.000Z',
  },
];

function renderPage() {
  return render(
    <ThemeProvider>
      <AppLifecyclePage projectId="prj-1" />
    </ThemeProvider>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  mockedHistory.mockResolvedValue(HISTORY);
});

afterEach(() => {
  cleanup();
});

describe('the application settings screen', () => {
  it('loads the application and its history', async () => {
    mockedGetApp.mockResolvedValue(detail());
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Invoicing' })).toBeDefined();
    expect(screen.getByText(/Active · created/)).toBeDefined();
    expect(screen.getByText(/Settings changed|Active → In development/)).toBeDefined();
  });

  it('offers only the moves the server listed', async () => {
    mockedGetApp.mockResolvedValue(detail());
    renderPage();
    await screen.findByRole('heading', { name: 'Invoicing' });
    expect(screen.getByRole('button', { name: 'Start Development' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Request Deletion' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull();
  });

  it('saves settings with the revision the server gave it', async () => {
    mockedGetApp.mockResolvedValue(detail());
    mockedSave.mockResolvedValue(detail({ revision: 5, name: 'Invoicing Pro' }));
    renderPage();
    await screen.findByRole('heading', { name: 'Invoicing' });

    // The label carries a required marker, so it is matched as a pattern.
    fireEvent.change(screen.getByLabelText(/Application name/), {
      target: { value: 'Invoicing Pro' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));

    await waitFor(() =>
      expect(mockedSave).toHaveBeenCalledWith(
        'prj-1',
        expect.objectContaining({ name: 'Invoicing Pro' }),
        4,
      ),
    );
    expect(await screen.findByRole('status')).toBeDefined();
  });

  it('shows the server’s own refusal and does not pretend it saved', async () => {
    mockedGetApp.mockResolvedValue(detail());
    mockedSave.mockRejectedValueOnce(
      new ApiError(
        422,
        'LIFECYCLE_SECRET_REJECTED',
        'Application settings cannot store credentials.',
      ),
    );
    renderPage();
    await screen.findByRole('heading', { name: 'Invoicing' });

    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByRole('alert')).toBeDefined();
    // The heading is still the stored name: nothing was written locally.
    expect(screen.getByRole('heading', { name: 'Invoicing' })).toBeDefined();
  });

  it('asks before a destructive move and sends the confirmation', async () => {
    mockedGetApp.mockResolvedValue(detail());
    mockedTransition.mockResolvedValue(detail({ state: 'deletion_pending', revision: 5 }));
    renderPage();
    await screen.findByRole('heading', { name: 'Invoicing' });

    fireEvent.click(screen.getByRole('button', { name: 'Request Deletion' }));
    expect(await screen.findByRole('dialog')).toBeDefined();
    expect(mockedTransition).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(mockedTransition).toHaveBeenCalledWith('prj-1', {
        to: 'deletion_pending',
        expectedRevision: 4,
        confirmed: true,
      }),
    );
  });

  it('reports a refused deployment honestly instead of showing progress', async () => {
    mockedGetApp.mockResolvedValue(detail());
    mockedDeploy.mockRejectedValueOnce(
      new ApiError(
        409,
        'LIFECYCLE_DEPLOYMENT_UNAVAILABLE',
        'This deployment has no hosting provider connected, so nothing can be published yet.',
      ),
    );
    renderPage();
    await screen.findByRole('heading', { name: 'Invoicing' });

    fireEvent.click(screen.getByRole('button', { name: 'Deploy to production' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/no hosting provider connected/i);
    expect(screen.queryByText(/deploying/i)).toBeNull();
  });

  it('shows an error state with a retry when the application cannot be read', async () => {
    mockedGetApp.mockRejectedValueOnce(new ApiError(404, 'LIFECYCLE_NOT_FOUND', 'not found'));
    renderPage();
    expect(await screen.findByRole('alert')).toBeDefined();

    mockedGetApp.mockResolvedValueOnce(detail());
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByRole('heading', { name: 'Invoicing' })).toBeDefined();
  });

  it('says when there is no history rather than showing an empty box', async () => {
    mockedGetApp.mockResolvedValue(detail());
    mockedHistory.mockResolvedValue([]);
    renderPage();
    expect(await screen.findByText('Nothing has happened to this application yet.')).toBeDefined();
  });
});
