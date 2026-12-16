// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { TemplatesPage } from './TemplatesPage';
import {
  getTemplate,
  listTemplates,
  newCopyKey,
  remixProject,
  useTemplate,
  type TemplatePage,
  type TemplateView,
} from '../../api/templates';
import { listProjects } from '../../api/projects';
import { ApiError } from '../../api/client';

const navigate = vi.fn();

vi.mock('../../shell/useHashRoute', () => ({
  navigateToHash: (hash: string) => navigate(hash),
}));

vi.mock('../../api/projects', () => ({
  listProjects: vi.fn(),
}));

vi.mock('../../api/templates', async () => {
  const actual = await vi.importActual<typeof import('../../api/templates')>('../../api/templates');
  return {
    ...actual,
    listTemplates: vi.fn(),
    getTemplate: vi.fn(),
    useTemplate: vi.fn(),
    remixProject: vi.fn(),
    createTemplateFromProject: vi.fn(),
    publishTemplate: vi.fn(),
    archiveTemplate: vi.fn(),
  };
});

const mockedList = vi.mocked(listTemplates);
const mockedGet = vi.mocked(getTemplate);
const mockedUse = vi.mocked(useTemplate);
const mockedRemix = vi.mocked(remixProject);
const mockedProjects = vi.mocked(listProjects);

function template(over: Partial<TemplateView> = {}): TemplateView {
  return {
    id: 'tpl-1',
    name: 'Studio starter',
    description: 'A studio app with a page and a layout',
    category: 'starter',
    tags: ['react'],
    visibility: 'public',
    status: 'published',
    authorName: 'owner',
    ownerRef: 'owner',
    isOwned: true,
    sourceProjectId: 'prj-1',
    latestRevision: 1,
    revisionCount: 1,
    revision: 2,
    compatibility: { projectType: 'web', requires: [] },
    useCount: 3,
    createdAt: '2026-12-16T09:00:00.000Z',
    updatedAt: '2026-12-16T09:00:00.000Z',
    actions: {
      update: true,
      addRevision: true,
      publish: false,
      unpublish: true,
      archive: true,
      use: true,
    },
    usable: true,
    unusableReason: null,
    ...over,
  };
}

function page(templates: TemplateView[]): TemplatePage {
  return {
    templates,
    total: templates.length,
    nextCursor: null,
    categories: [{ id: 'starter', count: templates.length }],
    tags: [{ id: 'react', count: templates.length }],
  };
}

beforeEach(() => {
  navigate.mockReset();
  mockedList.mockResolvedValue(page([template()]));
  mockedProjects.mockResolvedValue([]);
});

afterEach(cleanup);

describe('the templates screen', () => {
  it('lists the catalogue and says what a card is', async () => {
    render(<TemplatesPage />);
    expect(await screen.findByText('Studio starter')).toBeDefined();
    expect(screen.getByText('A studio app with a page and a layout')).toBeDefined();
    expect(screen.getByText('Published')).toBeDefined();
    expect(screen.getByText(/Revision 1/)).toBeDefined();
  });

  it('shows an honest empty state rather than an empty grid', async () => {
    mockedList.mockResolvedValue(page([]));
    render(<TemplatesPage />);
    expect(await screen.findByText('No templates yet')).toBeDefined();
  });

  it('surfaces a load failure with a retry', async () => {
    mockedList.mockRejectedValueOnce(new ApiError(500, 'INTERNAL', 'the catalogue is unavailable'));
    render(<TemplatesPage />);
    expect(await screen.findByText('Templates could not be loaded')).toBeDefined();
    expect(screen.getByText('the catalogue is unavailable')).toBeDefined();
    mockedList.mockResolvedValue(page([template()]));
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    expect(await screen.findByText('Studio starter')).toBeDefined();
  });

  it('opens a template, explains why a draft cannot be used, and starts an application', async () => {
    mockedGet.mockResolvedValue(template());
    mockedUse.mockResolvedValue({
      projectId: 'prj-new',
      workspaceId: 'ws-new',
      fileCount: 4,
      directoryCount: 1,
      totalBytes: 120,
      skipped: [],
      provenance: {
        kind: 'template',
        templateId: 'tpl-1',
        templateRevision: 1,
        sourceProjectId: 'prj-1',
      },
    });

    render(<TemplatesPage />);
    fireEvent.click(await screen.findByRole('button', { name: /open studio starter/i }));

    expect(await screen.findByText('Revision')).toBeDefined();
    const name = screen.getByLabelText(/name for the new application/i) as HTMLInputElement;
    expect(name.value).toBe('Studio starter copy');

    fireEvent.change(name, { target: { value: 'My studio' } });
    fireEvent.click(screen.getByRole('button', { name: /start with this template/i }));

    await waitFor(() => expect(mockedUse).toHaveBeenCalled());
    const [templateId, input] = mockedUse.mock.calls[0] ?? [];
    expect(templateId).toBe('tpl-1');
    expect(input?.name).toBe('My studio');
    // A fresh key per copy, so a retry cannot build a second application.
    expect(input?.idempotencyKey).toBeTruthy();
    expect(input?.idempotencyKey).not.toBe(newCopyKey());
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('#/projects/prj-new'));
  });

  it('says why a template cannot be used instead of offering the button', async () => {
    mockedList.mockResolvedValue(
      page([
        template({
          status: 'draft',
          usable: false,
          unusableReason: 'publish this template before using it',
          actions: {
            update: true,
            addRevision: true,
            publish: true,
            unpublish: false,
            archive: true,
            use: false,
          },
        }),
      ]),
    );
    mockedGet.mockResolvedValue(
      template({
        status: 'draft',
        usable: false,
        unusableReason: 'publish this template before using it',
        actions: {
          update: true,
          addRevision: true,
          publish: true,
          unpublish: false,
          archive: true,
          use: false,
        },
      }),
    );

    render(<TemplatesPage />);
    expect(await screen.findByText('Draft')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: /open studio starter/i }));

    expect(await screen.findByText('publish this template before using it')).toBeDefined();
    expect(screen.queryByRole('button', { name: /start with this template/i })).toBeNull();
    // The owner still gets the controls the server allows.
    expect(screen.getByRole('button', { name: 'Publish' })).toBeDefined();
  });

  it('reports a refused copy without pretending it worked', async () => {
    mockedGet.mockResolvedValue(template());
    mockedUse.mockRejectedValue(
      new ApiError(409, 'TEMPLATE_ARCHIVED', 'this template is archived'),
    );

    render(<TemplatesPage />);
    fireEvent.click(await screen.findByRole('button', { name: /open studio starter/i }));
    fireEvent.click(await screen.findByRole('button', { name: /start with this template/i }));

    expect(await screen.findByText('this template is archived')).toBeDefined();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('remixes one of the caller’s applications and opens the copy', async () => {
    mockedProjects.mockResolvedValue([
      {
        id: 'prj-1',
        name: 'Studio',
        description: '',
        status: 'active',
        projectType: 'web',
        version: '0.1.0',
        revision: 1,
        createdAt: '2026-12-16T09:00:00.000Z',
        updatedAt: '2026-12-16T09:00:00.000Z',
      } as never,
    ]);
    mockedRemix.mockResolvedValue({
      projectId: 'prj-copy',
      workspaceId: 'ws-copy',
      fileCount: 2,
      directoryCount: 1,
      totalBytes: 40,
      skipped: [{ path: '.env', reason: 'environment file (credentials)' }],
      provenance: {
        kind: 'remix',
        templateId: null,
        templateRevision: null,
        sourceProjectId: 'prj-1',
      },
    });

    render(<TemplatesPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remix' }));

    await waitFor(() => expect(mockedRemix).toHaveBeenCalled());
    const [input] = mockedRemix.mock.calls[0] ?? [];
    expect(input?.sourceProjectId).toBe('prj-1');
    expect(input?.name).toContain('Studio');
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('#/projects/prj-copy'));
  });
});
