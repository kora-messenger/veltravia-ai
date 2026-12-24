/**
 * Version history (Step 74).
 *
 * The claims worth testing are the ones that make history trustworthy: a snapshot
 * is immutable, a no-op save records nothing, a restore appends instead of
 * rewriting, a stale restore is refused, and one owner's history is invisible to
 * another.
 */
import { describe, expect, it } from 'vitest';

import { createWorkflowManager, type WorkflowManager } from './manager.js';
import {
  MemoryWorkflowStore,
  MemoryWorkflowVersionStore,
  trustedWorkflowIdentity,
  unavailableWorkflowIdentity,
} from './testing.js';
import {
  compareSnapshots,
  versionChecksum,
  previewValue,
  type WorkflowVersionPort,
  type WorkflowVersion,
} from './versions.js';
import { WorkflowError } from './errors.js';

const OWNER = 'acct_owner';
const OTHER = 'acct_other';

const project = {
  id: 'prj_1',
  ownerRef: OWNER,
  name: 'Storefront',
  status: 'active',
  revision: 1,
};

function definition(text: string) {
  return { steps: [{ id: 'note', action: 'run.note', input: { text }, dependsOn: [] }] };
}

function build(versions: WorkflowVersionPort | null = new MemoryWorkflowVersionStore()) {
  const store = new MemoryWorkflowStore();
  let counter = 0;
  const manager: WorkflowManager = createWorkflowManager({
    projects: {
      async getProject(projectId: string) {
        return projectId === project.id ? project : null;
      },
    },
    store,
    identity: trustedWorkflowIdentity([OWNER]),
    ...(versions === null ? {} : { versions }),
    now: () => new Date(Date.UTC(2026, 11, 23, 12, 0, counter)),
    newId: (prefix) => {
      counter += 1;
      return `${prefix}_${counter}`;
    },
  });
  return { manager, store };
}

async function draft(manager: WorkflowManager, text = 'one') {
  return manager.createWorkflow({
    callerProof: OWNER,
    projectId: project.id,
    name: 'Nightly check',
    description: 'Checks the storefront.',
    definition: definition(text),
  });
}

describe('checksums', () => {
  it('is stable regardless of key order and changes with content', () => {
    const a = versionChecksum({ name: 'n', description: 'd', definition: definition('x') });
    const b = versionChecksum({ name: 'n', description: 'd', definition: definition('x') });
    const c = versionChecksum({ name: 'n', description: 'd', definition: definition('y') });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
  });

  it('counts a rename as a change', () => {
    expect(
      versionChecksum({ name: 'one', description: 'd', definition: definition('x') }),
    ).not.toBe(versionChecksum({ name: 'two', description: 'd', definition: definition('x') }));
  });

  it('never echoes a credential-shaped value in a preview', () => {
    expect(previewValue('sk-live-abcdef1234567890')).toBe('[redacted]');
    expect(previewValue('hello')).toBe('hello');
    expect(previewValue(true)).toBe('true');
  });
});

describe('recording versions', () => {
  it('records the first version when a workflow is created', async () => {
    const { manager } = build();
    const workflow = await draft(manager);
    const { versions, recovered } = await manager.listVersions({
      callerProof: OWNER,
      workflowId: workflow.id,
    });
    expect(recovered).toBe(false);
    expect(versions).toHaveLength(1);
    expect(versions[0]?.version).toBe(1);
    expect(versions[0]?.revision).toBe(1);
    expect(versions[0]?.source).toBe('save');
  });

  it('records a new version on a real change', async () => {
    const { manager } = build();
    const workflow = await draft(manager);
    await manager.updateWorkflow({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      definition: definition('two'),
    });
    const { versions } = await manager.listVersions({
      callerProof: OWNER,
      workflowId: workflow.id,
    });
    expect(versions.map((version) => version.version)).toEqual([2, 1]);
    expect(versions[0]?.revision).toBe(2);
  });

  it('records nothing when a save changes nothing', async () => {
    const { manager } = build();
    const workflow = await draft(manager);
    // Same definition and name: a rename-only update is the interesting no-op case.
    await manager.updateWorkflow({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      definition: definition('one'),
    });
    const { versions } = await manager.listVersions({
      callerProof: OWNER,
      workflowId: workflow.id,
    });
    expect(versions).toHaveLength(1);
  });

  it('treats a rename as a version of its own', async () => {
    const { manager } = build();
    const workflow = await draft(manager);
    await manager.updateWorkflow({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      name: 'Renamed',
    });
    const { versions } = await manager.listVersions({
      callerProof: OWNER,
      workflowId: workflow.id,
    });
    expect(versions).toHaveLength(2);
    expect(versions[0]?.name).toBe('Renamed');
    expect(versions[1]?.name).toBe('Nightly check');
  });

  it('keeps an old snapshot exactly as it was', async () => {
    const { manager } = build();
    const workflow = await draft(manager, 'original');
    await manager.updateWorkflow({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      definition: definition('changed'),
    });
    const first = await manager.getVersion({
      callerProof: OWNER,
      workflowId: workflow.id,
      version: 1,
    });
    expect(first.definition.steps[0]?.input['text']).toBe('original');
    // Frozen, so a caller cannot mutate history it was handed.
    expect(Object.isFrozen(first)).toBe(true);
  });

  it('refuses to record the same version number twice', async () => {
    const versions = new MemoryWorkflowVersionStore();
    const { manager } = build(versions);
    const workflow = await draft(manager);
    const first = (await versions.get(OWNER, workflow.id, 1)) as WorkflowVersion;
    await expect(versions.record({ ...first, id: 'other' })).rejects.toBeInstanceOf(WorkflowError);
  });

  it('heals a gap when a snapshot write was lost', async () => {
    // A port that loses the first write, then behaves.
    const inner = new MemoryWorkflowVersionStore();
    let failNext = true;
    const lossy: WorkflowVersionPort = {
      record: async (version) => {
        if (failNext) {
          failNext = false;
          throw new Error('the version write was interrupted');
        }
        return inner.record(version);
      },
      list: (owner, workflowId) => inner.list(owner, workflowId),
      get: (owner, workflowId, version) => inner.get(owner, workflowId, version),
      latest: (owner, workflowId) => inner.latest(owner, workflowId),
    };
    const { manager } = build(lossy);
    const workflow = await draft(manager);
    // The save itself succeeded: the workflow exists with no history yet.
    expect(await inner.latest(OWNER, workflow.id)).toBeNull();

    const { versions, recovered } = await manager.listVersions({
      callerProof: OWNER,
      workflowId: workflow.id,
    });
    expect(recovered).toBe(true);
    expect(versions).toHaveLength(1);
    expect(versions[0]?.source).toBe('recovered');
    expect(versions[0]?.revision).toBe(workflow.revision);
  });

  it('says so when this deployment keeps no history', async () => {
    const { manager } = build(null);
    const workflow = await draft(manager);
    await expect(
      manager.listVersions({ callerProof: OWNER, workflowId: workflow.id }),
    ).rejects.toMatchObject({ code: 'WORKFLOW_VERSION_UNAVAILABLE' });
  });
});

describe('comparing versions', () => {
  it('reports what changed between two versions', async () => {
    const { manager } = build();
    const workflow = await draft(manager, 'one');
    await manager.updateWorkflow({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      definition: {
        steps: [
          { id: 'note', action: 'run.note', input: { text: 'one' }, dependsOn: [] },
          { id: 'note-2', action: 'run.note', input: { text: 'two' }, dependsOn: ['note'] },
        ],
      },
    });
    const diff = await manager.compareVersions({
      callerProof: OWNER,
      workflowId: workflow.id,
      from: 1,
      to: 2,
    });
    expect(diff.identical).toBe(false);
    expect(diff.added).toEqual(['note-2']);
    expect(diff.removed).toEqual([]);
    expect(diff.changed).toEqual([]);
    expect(diff.toOrder).toEqual(['note', 'note-2']);
  });

  it('compares a version with the current workflow', async () => {
    const { manager } = build();
    const workflow = await draft(manager, 'one');
    const updated = await manager.updateWorkflow({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      definition: definition('two'),
    });
    const diff = await manager.compareVersions({
      callerProof: OWNER,
      workflowId: workflow.id,
      from: 1,
      to: 'current',
    });
    expect(diff.changed).toEqual([{ id: 'note', fields: ['input'] }]);
    expect(updated.revision).toBe(2);
  });

  it('reports two identical snapshots as identical', () => {
    const snapshot = { name: 'n', description: 'd', definition: definition('x') };
    const diff = compareSnapshots({ version: 1, snapshot }, { version: 2, snapshot });
    expect(diff.identical).toBe(true);
    expect(diff.added).toEqual([]);
    expect(diff.changed).toEqual([]);
  });

  it('refuses to compare with a version that does not exist', async () => {
    const { manager } = build();
    const workflow = await draft(manager);
    await expect(
      manager.compareVersions({ callerProof: OWNER, workflowId: workflow.id, from: 1, to: 9 }),
    ).rejects.toMatchObject({ code: 'WORKFLOW_VERSION_UNKNOWN' });
  });
});

describe('restoring a version', () => {
  it('writes the old definition forward as a new revision', async () => {
    const { manager } = build();
    const workflow = await draft(manager, 'original');
    const changed = await manager.updateWorkflow({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      definition: definition('changed'),
    });

    const restored = await manager.restoreVersion({
      callerProof: OWNER,
      workflowId: workflow.id,
      version: 1,
      expectedRevision: changed.revision,
    });

    expect(restored.workflow.revision).toBe(3);
    expect(restored.version.version).toBe(3);
    expect(restored.version.source).toBe('restore');
    expect(restored.version.restoredFrom).toBe(1);
    expect(restored.workflow.definition.steps[0]?.input['text']).toBe('original');

    // Nothing was destroyed: the version that was current is still readable.
    const { versions } = await manager.listVersions({
      callerProof: OWNER,
      workflowId: workflow.id,
    });
    expect(versions.map((version) => version.version)).toEqual([3, 2, 1]);
    expect(versions[1]?.definition.steps[0]?.input['text']).toBe('changed');
  });

  it('refuses a stale restore instead of overwriting newer work', async () => {
    const { manager } = build();
    const workflow = await draft(manager, 'original');
    const changed = await manager.updateWorkflow({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      definition: definition('changed'),
    });
    await expect(
      manager.restoreVersion({
        callerProof: OWNER,
        workflowId: workflow.id,
        version: 1,
        expectedRevision: changed.revision - 1,
      }),
    ).rejects.toMatchObject({ code: 'WORKFLOW_REVISION_CONFLICT' });
  });

  it('refuses a restore that would change nothing', async () => {
    const { manager } = build();
    const workflow = await draft(manager, 'original');
    await expect(
      manager.restoreVersion({
        callerProof: OWNER,
        workflowId: workflow.id,
        version: 1,
        expectedRevision: workflow.revision,
      }),
    ).rejects.toMatchObject({ code: 'WORKFLOW_VERSION_UNCHANGED' });
  });

  it('refuses an unknown version', async () => {
    const { manager } = build();
    const workflow = await draft(manager);
    await expect(
      manager.restoreVersion({
        callerProof: OWNER,
        workflowId: workflow.id,
        version: 7,
        expectedRevision: workflow.revision,
      }),
    ).rejects.toMatchObject({ code: 'WORKFLOW_VERSION_UNKNOWN' });
  });

  it('refuses to restore into an archived workflow', async () => {
    const { manager } = build();
    const workflow = await draft(manager, 'original');
    const changed = await manager.updateWorkflow({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      definition: definition('changed'),
    });
    const archived = await manager.setStatus({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: changed.revision,
      transition: 'archive',
    });
    await expect(
      manager.restoreVersion({
        callerProof: OWNER,
        workflowId: workflow.id,
        version: 1,
        expectedRevision: archived.revision,
      }),
    ).rejects.toMatchObject({ code: 'WORKFLOW_TRANSITION_REFUSED' });
  });
});

describe('ownership', () => {
  it('hides one owner’s versions from another', async () => {
    const { manager } = build();
    const workflow = await draft(manager);
    await expect(
      manager.listVersions({ callerProof: OTHER, workflowId: workflow.id }),
    ).rejects.toBeInstanceOf(WorkflowError);
    await expect(
      manager.getVersion({ callerProof: OTHER, workflowId: workflow.id, version: 1 }),
    ).rejects.toBeInstanceOf(WorkflowError);
    await expect(
      manager.restoreVersion({
        callerProof: OTHER,
        workflowId: workflow.id,
        version: 1,
        expectedRevision: 1,
      }),
    ).rejects.toBeInstanceOf(WorkflowError);
  });

  it('refuses every version operation without a trusted identity', async () => {
    const manager = createWorkflowManager({
      projects: {
        async getProject() {
          return project;
        },
      },
      store: new MemoryWorkflowStore(),
      identity: unavailableWorkflowIdentity('No identity provider is connected.'),
      versions: new MemoryWorkflowVersionStore(),
    });
    await expect(
      manager.listVersions({ callerProof: 'anything', workflowId: 'wf_1' }),
    ).rejects.toMatchObject({ code: 'WORKFLOW_IDENTITY_UNAVAILABLE' });
  });
});
