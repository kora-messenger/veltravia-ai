import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ToastProvider } from '../components/ui';
import { ProjectsPage } from './ProjectsPage';
import { listApps, transitionApp, type AppAction, type AppSummaryView } from '../api/apps';
import { ApiError } from '../api/client';

vi.mock('../api/apps', async () => {
  const actual = await vi.importActual<typeof import('../api/apps')>('../api/apps');
  return {
    ...actual,
    listApps: vi.fn(),
    transitionApp: vi.fn(),
  };
});

vi.mock('../api/projects', () => ({
  createProject: vi.fn(),
  formatTimestamp: (iso: string) => iso,
  PROJECT_TYPE_OPTIONS: ['web', 'mobile', 'backend', 'fullstack', 'library', 'other'],
}));

const mockedListApps = vi.mocked(listApps);
const mockedTransition = vi.mocked(transitionApp);

const ACTIONS: AppAction[] = [
  { to: 'development', action: 'start-development', destructive: false },
  { to: 'archived', action: 'archive', destructive: false },
  { to: 'deletion_pending', action: 'request-deletion', destructive: true },
];

function app(overrides: Partial<AppSummaryView> = {}): AppSummaryView {
  return {
    projectId: 'prj-1',
    name: 'Alpha',
    description: 'First application',
    projectType: 'web',
    state: 'active',
    revision: 3,
    createdAt: '2026-09-13T10:00:00.000Z',
    updatedAt: '2026-09-13T12:00:00.000Z',
    stateChangedAt: '2026-09-13T12:00:00.000Z',
    visibility: 'private',
    customDomain: null,
    lastDeployment: null,
    servingProduction: false,
    actions: ACTIONS,
    ...overrides,
  };
}

function listResult(
  apps: AppSummaryView[],
  over: Partial<{ deploymentProvider: string | null; limits: { maxApps: number } | null }> = {},
) {
  return { apps, limits: over.limits ?? null, deploymentProvider: over.deploymentProvider ?? null };
}

function renderPage() {
  return render(
    <ThemeProvider>
      <ToastProvider>
        <ProjectsPage />
      </ToastProvider>
    </ThemeProvider>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  cleanup();
  window.location.hash = '';
});

describe('the applications dashboard', () => {
  it('renders each application with its state as text, not colour alone', async () => {
    mockedListApps.mockResolvedValue(
      listResult([
        app({ projectId: 'prj-1', name: 'Alpha' }),
        app({ projectId: 'prj-2', name: 'Beta', state: 'archived' }),
      ]),
    );
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Alpha' })).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Beta' })).toBeDefined();
    expect(screen.getAllByText('Active').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Archived').length).toBeGreaterThan(0);
    // Nothing is measured, so nothing is claimed about health.
    expect(screen.queryByText(/healthy/i)).toBeNull();
  });

  it('asks the server for the search, the state and the sort', async () => {
    mockedListApps.mockResolvedValue(listResult([app()]));
    renderPage();
    await screen.findByRole('heading', { name: 'Alpha' });

    fireEvent.change(screen.getByLabelText('Search applications'), {
      target: { value: 'inv' },
    });
    await waitFor(() =>
      expect(mockedListApps).toHaveBeenLastCalledWith(
        expect.objectContaining({ search: 'inv', state: 'all', sort: 'activity' }),
      ),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Published' }));
    await waitFor(() =>
      expect(mockedListApps).toHaveBeenLastCalledWith(
        expect.objectContaining({ state: 'published' }),
      ),
    );

    fireEvent.change(screen.getByLabelText('Sort by'), { target: { value: 'name' } });
    await waitFor(() =>
      expect(mockedListApps).toHaveBeenLastCalledWith(
        expect.objectContaining({ sort: 'name', direction: 'asc' }),
      ),
    );
  });

  it('says plainly when no hosting provider is connected', async () => {
    mockedListApps.mockResolvedValue(listResult([app()]));
    renderPage();
    expect(await screen.findByText(/no hosting provider is connected/i)).toBeDefined();
  });

  it('opens an application from its card', async () => {
    mockedListApps.mockResolvedValue(listResult([app({ projectId: 'prj-9' })]));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
    expect(window.location.hash).toBe('#/projects/prj-9');
  });

  it('reaches settings and history from the card menu', async () => {
    mockedListApps.mockResolvedValue(listResult([app({ projectId: 'prj-9' })]));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /more actions for alpha/i }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Settings & history' }));
    expect(window.location.hash).toBe('#/projects/prj-9/lifecycle');
  });

  it('offers only the moves the server listed', async () => {
    mockedListApps.mockResolvedValue(
      listResult([
        app({ actions: [{ to: 'development', action: 'start-development', destructive: false }] }),
      ]),
    );
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /more actions for alpha/i }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: 'Start Development' })).toBeDefined();
    expect(within(menu).queryByRole('menuitem', { name: 'Archive' })).toBeNull();
  });

  it('moves an application without asking when the move is not destructive', async () => {
    mockedListApps.mockResolvedValue(listResult([app()]));
    mockedTransition.mockResolvedValue(
      // The API answers with a detail view; the card only needs the summary part.
      {
        ...app({ state: 'development' }),
        settings: {
          name: 'Alpha',
          description: '',
          visibility: 'private',
          defaultEnvironment: 'development',
          customDomain: null,
          icon: null,
          branding: { accent: null, logoUrl: null },
          deployment: { autoDeployOnCheckpoint: false, productionRequiresApproval: true },
        },
        projectRevision: 1,
        version: '1',
        workspaceId: null,
      },
    );
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /more actions for alpha/i }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Start Development' }));

    await waitFor(() =>
      expect(mockedTransition).toHaveBeenCalledWith('prj-1', {
        to: 'development',
        expectedRevision: 3,
      }),
    );
  });

  it('asks before a destructive move, and sends the confirmation the server needs', async () => {
    mockedListApps.mockResolvedValue(listResult([app()]));
    mockedTransition.mockResolvedValue({
      ...app({ state: 'deletion_pending' }),
      settings: {
        name: 'Alpha',
        description: '',
        visibility: 'private',
        defaultEnvironment: 'development',
        customDomain: null,
        icon: null,
        branding: { accent: null, logoUrl: null },
        deployment: { autoDeployOnCheckpoint: false, productionRequiresApproval: true },
      },
      projectRevision: 1,
      version: '1',
      workspaceId: null,
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /more actions for alpha/i }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Request Deletion' }));

    const dialog = await screen.findByRole('dialog');
    // Nothing was sent before the confirmation.
    expect(mockedTransition).not.toHaveBeenCalled();
    expect(within(dialog).getByText(/your files are not deleted/i)).toBeDefined();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(mockedTransition).toHaveBeenCalledWith('prj-1', {
        to: 'deletion_pending',
        expectedRevision: 3,
        confirmed: true,
      }),
    );
  });

  it('does not send anything when the confirmation is cancelled', async () => {
    mockedListApps.mockResolvedValue(listResult([app()]));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /more actions for alpha/i }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Request Deletion' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mockedTransition).not.toHaveBeenCalled();
  });

  it('shows a server refusal once, without reloading the list', async () => {
    mockedListApps.mockResolvedValue(listResult([app()]));
    mockedTransition.mockRejectedValueOnce(
      new ApiError(
        409,
        'LIFECYCLE_REVISION_CONFLICT',
        'This application changed since you opened it.',
      ),
    );
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /more actions for alpha/i }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Start Development' }));

    expect(await screen.findByRole('alert')).toBeDefined();
    expect(mockedTransition).toHaveBeenCalledTimes(1);
    expect(mockedListApps).toHaveBeenCalledTimes(1);
  });

  it('shows an error state with a retry when the list fails', async () => {
    mockedListApps.mockRejectedValueOnce(new ApiError(500, 'INTERNAL', 'unexpected failure'));
    renderPage();
    expect(await screen.findByRole('alert')).toBeDefined();

    mockedListApps.mockResolvedValueOnce(listResult([app()]));
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByRole('heading', { name: 'Alpha' })).toBeDefined();
  });

  it('shows an empty state that names the query that found nothing', async () => {
    mockedListApps.mockResolvedValue(listResult([]));
    renderPage();
    expect(
      await screen.findByText('No applications yet. Create your first one and start building.'),
    ).toBeDefined();

    fireEvent.change(screen.getByLabelText('Search applications'), { target: { value: 'zzz' } });
    expect(await screen.findByText(/no applications match/i)).toBeDefined();
  });

  it('offers creation from the empty state', async () => {
    mockedListApps.mockResolvedValue(listResult([]));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Create an application' }));
    expect(await screen.findByRole('dialog')).toBeDefined();
  });
});
