// @vitest-environment jsdom
/**
 * Version history on screen (Step 74).
 *
 * The screen has to be honest in three directions: it shows what was really
 * saved, it explains an empty or failed history instead of looking blank, and it
 * does not offer a restore it cannot perform.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as api from '../api/workflows';
import { WorkflowVersionsPanel } from './WorkflowVersionsPanel';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const version = (over: Partial<api.WorkflowVersionRecord> = {}): api.WorkflowVersionRecord => ({
  id: 'wfv-1',
  workflowId: 'wf-1',
  version: 1,
  revision: 1,
  name: 'Nightly',
  description: '',
  checksum: '0123456789abcdef',
  source: 'save',
  restoredFrom: null,
  createdBy: 'owner:one',
  createdAt: '2026-12-23T10:00:00.000Z',
  definition: { steps: [{ id: 'note', action: 'run.note', input: { text: 'hi' }, dependsOn: [] }] },
  ...over,
});

function renderPanel(overrides: Partial<Parameters<typeof WorkflowVersionsPanel>[0]> = {}) {
  return render(
    <WorkflowVersionsPanel workflowId="wf-1" revision={3} writesEnabled={false} {...overrides} />,
  );
}

describe('workflow versions panel', () => {
  it('lists saved versions newest first with their source', async () => {
    vi.spyOn(api, 'listWorkflowVersions').mockResolvedValue({
      versions: [
        version({ id: 'wfv-2', version: 2, source: 'restore', restoredFrom: 1, revision: 3 }),
        version(),
      ],
      recovered: false,
    });
    renderPanel();
    expect(await screen.findAllByText('Version 2')).toBeTruthy();
    expect(screen.getAllByText('Version 1').length).toBeGreaterThan(0);
    expect(screen.getByText(/from version 1/)).toBeTruthy();
  });

  it('explains an empty history instead of showing nothing', async () => {
    vi.spyOn(api, 'listWorkflowVersions').mockResolvedValue({ versions: [], recovered: false });
    renderPanel();
    expect(await screen.findByText(/No versions yet/)).toBeTruthy();
  });

  it('surfaces a load failure with a retry', async () => {
    vi.spyOn(api, 'listWorkflowVersions').mockRejectedValue(
      new Error('Workflow history is closed.'),
    );
    renderPanel();
    expect(await screen.findByText('Workflow history is closed.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('says a snapshot was recovered when the server healed a gap', async () => {
    vi.spyOn(api, 'listWorkflowVersions').mockResolvedValue({
      versions: [version({ source: 'recovered' })],
      recovered: true,
    });
    renderPanel();
    expect(await screen.findByText(/recorded from the current definition/)).toBeTruthy();
  });

  it('keeps restore closed without a trusted identity and says why', async () => {
    vi.spyOn(api, 'listWorkflowVersions').mockResolvedValue({
      versions: [version()],
      recovered: false,
    });
    renderPanel({ writesEnabled: false });
    await screen.findAllByText('Version 1');
    const restore = screen.getByRole('button', { name: 'Restore' }) as HTMLButtonElement;
    expect(restore.disabled).toBe(true);
    expect(screen.getByText(/Restoring is unavailable in this deployment/)).toBeTruthy();
  });

  it('compares a version with the current definition', async () => {
    vi.spyOn(api, 'listWorkflowVersions').mockResolvedValue({
      versions: [version({ id: 'wfv-2', version: 2 }), version()],
      recovered: false,
    });
    const compare = vi.spyOn(api, 'compareWorkflowVersions').mockResolvedValue({
      identical: false,
      nameChanged: false,
      descriptionChanged: true,
      fromName: 'Nightly',
      toName: 'Nightly',
      added: ['report'],
      removed: [],
      changed: [{ id: 'note', changes: ['input'] }],
      reordered: false,
    });
    renderPanel();
    await screen.findAllByText('Version 1');
    fireEvent.click(screen.getAllByRole('button', { name: /Compare version/ })[0] as HTMLElement);
    await waitFor(() => expect(compare).toHaveBeenCalled());
    expect(await screen.findByText(/Added steps: report/)).toBeTruthy();
    expect(screen.getByText(/Description changed/)).toBeTruthy();
    expect(screen.getByText(/Step note: input changed/)).toBeTruthy();
  });

  it('restores a version when writes are open, and reports the result', async () => {
    vi.spyOn(api, 'listWorkflowVersions').mockResolvedValue({
      versions: [version()],
      recovered: false,
    });
    const restore = vi
      .spyOn(api, 'restoreWorkflowVersion')
      .mockResolvedValue({ id: 'wf-1' } as api.WorkflowRecord);
    const onRestored = vi.fn();
    renderPanel({ writesEnabled: true, onRestored });
    await screen.findAllByText('Version 1');
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(restore).toHaveBeenCalledWith('wf-1', 1, 3, {}));
    expect(await screen.findByText(/is now the current revision/)).toBeTruthy();
    expect(onRestored).toHaveBeenCalled();
  });

  it('does not claim a restore happened when the server refuses it', async () => {
    vi.spyOn(api, 'listWorkflowVersions').mockResolvedValue({
      versions: [version()],
      recovered: false,
    });
    vi.spyOn(api, 'restoreWorkflowVersion').mockRejectedValue(
      new Error('This workflow changed since you loaded it.'),
    );
    renderPanel({ writesEnabled: true });
    await screen.findAllByText('Version 1');
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    expect(await screen.findByText(/The restore did not happen/)).toBeTruthy();
  });
});
