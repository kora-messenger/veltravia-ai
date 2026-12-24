/**
 * Event triggers (Step 75).
 *
 * The claims worth holding: a payload is checked against its event's schema, a
 * condition is a comparison and never code, a mapping cannot address a step that
 * does not exist, a replayed event starts nothing twice, and one owner's event can
 * never run another owner's workflow.
 */
import { describe, expect, it } from 'vitest';

import {
  BUILTIN_EVENT_TYPES,
  createEventRegistry,
  mapEventInput,
  matchesConditions,
  validateEventPayload,
  validateTriggerDraft,
} from './events.js';
import { createWorkflowManager } from './manager.js';
import {
  MemoryWorkflowStore,
  MemoryWorkflowTriggerStore,
  trustedWorkflowIdentity,
} from './testing.js';
import type { WorkflowProject, WorkflowProjectPort } from './types.js';

const OWNER = 'owner:events';
const OTHER = 'owner:events-other';
const DEFINITION = {
  steps: [{ id: 'note', action: 'run.note', input: { text: 'hi' }, dependsOn: [] }],
};

function projects(): WorkflowProjectPort {
  const project: WorkflowProject = {
    id: 'prj_1',
    ownerRef: OWNER,
    name: 'App',
    status: 'active',
    revision: 1,
  };
  const other: WorkflowProject = { ...project, id: 'prj_2', ownerRef: OTHER };
  return {
    async getProject(id) {
      return [project, other].find((entry) => entry.id === id) ?? null;
    },
  };
}

function build() {
  const triggers = new MemoryWorkflowTriggerStore();
  const dispatched: string[] = [];
  const manager = createWorkflowManager({
    projects: projects(),
    store: new MemoryWorkflowStore(),
    identity: trustedWorkflowIdentity([OWNER, OTHER]),
    triggers,
    // Activation needs somewhere to send a run; a run is a task, so this stands in
    // for the existing task graph exactly as Step 72's tests do.
    tasks: {
      async dispatch(input) {
        dispatched.push(input.runId);
        return { taskId: `task_${input.runId}` };
      },
      async cancel() {},
      async status() {
        return null;
      },
    },
  });
  return { manager, triggers, dispatched };
}

describe('event registry', () => {
  it('ships only the events the engine actually emits', () => {
    const registry = createEventRegistry(BUILTIN_EVENT_TYPES);
    expect(registry.list().map((entry) => entry.type)).toEqual([
      'workflow.run.completed',
      'workflow.run.failed',
    ]);
    expect(registry.list().every((entry) => entry.emitted)).toBe(true);
  });

  it('refuses a duplicate or malformed type', () => {
    const registry = createEventRegistry();
    const descriptor = {
      type: 'project.created',
      title: 'Created',
      description: '',
      fields: [],
      emitted: false,
    };
    registry.register(descriptor);
    expect(() => registry.register(descriptor)).toThrow(/already registered/);
    expect(() => registry.register({ ...descriptor, type: 'Project Created' })).toThrow(
      /not a usable event type/,
    );
  });
});

describe('payload validation', () => {
  const completed = createEventRegistry(BUILTIN_EVENT_TYPES).get('workflow.run.completed');

  it('accepts a declared payload and refuses an undeclared field', () => {
    const clean = validateEventPayload(completed!, { workflowId: 'wf_1', runId: 'run_1' });
    expect(clean).toEqual({ workflowId: 'wf_1', runId: 'run_1' });
    expect(() =>
      validateEventPayload(completed!, { workflowId: 'wf_1', runId: 'run_1', admin: 'yes' }),
    ).toThrow(/has no field "admin"/);
  });

  it('refuses a missing required field and a wrong type', () => {
    expect(() => validateEventPayload(completed!, { runId: 'run_1' })).toThrow(
      /must carry "workflowId"/,
    );
    expect(() =>
      validateEventPayload(completed!, { workflowId: 'wf_1', runId: 'r', stepCount: '3' }),
    ).toThrow(/must be a number/);
  });

  it('refuses a credential-shaped value', () => {
    expect(() =>
      validateEventPayload(completed!, { workflowId: 'sk-live-abcdef1234567890', runId: 'r' }),
    ).toThrow(/looks like a credential/);
  });
});

describe('conditions and mapping', () => {
  it('compares with the listed operators only', () => {
    const payload = { workflowId: 'wf_1', stepCount: 3, workflowName: 'Nightly' };
    expect(
      matchesConditions([{ field: 'workflowId', operator: 'equals', value: 'wf_1' }], payload),
    ).toBe(true);
    expect(
      matchesConditions([{ field: 'workflowId', operator: 'equals', value: 'wf_2' }], payload),
    ).toBe(false);
    expect(
      matchesConditions(
        [{ field: 'workflowName', operator: 'starts_with', value: 'Night' }],
        payload,
      ),
    ).toBe(true);
    expect(
      matchesConditions([{ field: 'stepCount', operator: 'greater_than', value: '2' }], payload),
    ).toBe(true);
    expect(
      matchesConditions([{ field: 'stepCount', operator: 'greater_than', value: 'x' }], payload),
    ).toBe(false);
    expect(
      matchesConditions(
        [{ field: 'workflowName', operator: 'in', value: 'Nightly, Daily' }],
        payload,
      ),
    ).toBe(true);
    expect(
      matchesConditions([{ field: 'workflowName', operator: 'exists', value: null }], payload),
    ).toBe(true);
    expect(
      matchesConditions([{ field: 'runId', operator: 'not_exists', value: null }], payload),
    ).toBe(true);
    expect(matchesConditions([], payload)).toBe(true);
  });

  it('maps only declared event fields onto declared step inputs', () => {
    const mapped = mapEventInput([{ target: 'note.text', source: 'workflowName' }], {
      workflowName: 'Nightly',
    });
    expect(mapped).toEqual({ 'note.text': 'Nightly' });
  });

  it('refuses a mapping to a step that is not in the workflow', () => {
    const registry = createEventRegistry(BUILTIN_EVENT_TYPES);
    expect(() =>
      validateTriggerDraft(
        {
          eventType: 'workflow.run.completed',
          conditions: [],
          mapping: [{ target: 'ghost.text', source: 'workflowId' }],
        },
        registry,
        DEFINITION,
      ),
    ).toThrow(/is not a step in this workflow/);
  });

  it('refuses an unknown event type and an unsupported operator', () => {
    const registry = createEventRegistry(BUILTIN_EVENT_TYPES);
    expect(() =>
      validateTriggerDraft(
        { eventType: 'project.created', conditions: [], mapping: [] },
        registry,
        DEFINITION,
      ),
    ).toThrow(/is not a registered event/);
    expect(() =>
      validateTriggerDraft(
        {
          eventType: 'workflow.run.completed',
          conditions: [{ field: 'workflowId', operator: 'matches_regex', value: '.*' }],
          mapping: [],
        },
        registry,
        DEFINITION,
      ),
    ).toThrow(/is not a supported operator/);
  });
});

describe('triggers', () => {
  async function activeWorkflow(manager: ReturnType<typeof build>['manager']) {
    const created = await manager.createWorkflow({
      callerProof: OWNER,
      projectId: 'prj_1',
      name: 'Nightly',
      definition: DEFINITION,
    });
    await manager.setStatus({
      callerProof: OWNER,
      workflowId: created.id,
      expectedRevision: created.revision,
      transition: 'activate',
    });
    return manager.getWorkflow(OWNER, created.id);
  }

  it('creates a trigger paused, and refuses a second one for the same event', async () => {
    const { manager } = build();
    const workflow = await activeWorkflow(manager);
    const trigger = await manager.createTrigger({
      callerProof: OWNER,
      workflowId: workflow.id,
      trigger: {
        eventType: 'workflow.run.completed',
        conditions: [],
        mapping: [{ target: 'note.text', source: 'workflowName' }],
      },
    });
    expect(trigger.status).toBe('paused');
    await expect(
      manager.createTrigger({
        callerProof: OWNER,
        workflowId: workflow.id,
        trigger: { eventType: 'workflow.run.completed', conditions: [], mapping: [] },
      }),
    ).rejects.toMatchObject({ code: 'WORKFLOW_TRIGGER_DUPLICATE' });
  });

  it('requires the current revision to edit, and arms only when asked', async () => {
    const { manager } = build();
    const workflow = await activeWorkflow(manager);
    const trigger = await manager.createTrigger({
      callerProof: OWNER,
      workflowId: workflow.id,
      trigger: { eventType: 'workflow.run.completed', conditions: [], mapping: [] },
    });
    await expect(
      manager.updateTrigger({
        callerProof: OWNER,
        workflowId: workflow.id,
        triggerId: trigger.id,
        expectedRevision: 9,
        status: 'active',
      }),
    ).rejects.toMatchObject({ code: 'WORKFLOW_REVISION_CONFLICT' });

    const armed = await manager.updateTrigger({
      callerProof: OWNER,
      workflowId: workflow.id,
      triggerId: trigger.id,
      expectedRevision: trigger.revision,
      status: 'active',
    });
    expect(armed.status).toBe('active');
    expect(armed.revision).toBe(trigger.revision + 1);
  });

  it('delivers an event to an active trigger and starts exactly one run', async () => {
    const { manager } = build();
    const workflow = await activeWorkflow(manager);
    const trigger = await manager.createTrigger({
      callerProof: OWNER,
      workflowId: workflow.id,
      trigger: { eventType: 'workflow.run.completed', conditions: [], mapping: [] },
    });
    await manager.updateTrigger({
      callerProof: OWNER,
      workflowId: workflow.id,
      triggerId: trigger.id,
      expectedRevision: trigger.revision,
      status: 'active',
    });

    const result = await manager.ingestEvent({
      id: 'evt_1',
      type: 'workflow.run.completed',
      ownerRef: OWNER,
      projectId: 'prj_1',
      payload: { workflowId: 'wf_other', runId: 'run_other' },
    });
    expect(result.accepted).toBe(1);
    expect(result.deliveries[0]?.status).toBe('started');
    expect(result.deliveries[0]?.runId).toBeTruthy();

    // The same event again is answered with the delivery it already produced.
    const again = await manager.ingestEvent({
      id: 'evt_1',
      type: 'workflow.run.completed',
      ownerRef: OWNER,
      projectId: 'prj_1',
      payload: { workflowId: 'wf_other', runId: 'run_other' },
    });
    expect(again.accepted).toBe(0);
    expect(again.deliveries[0]?.runId).toBe(result.deliveries[0]?.runId);
    const runs = await manager.listRuns({ callerProof: OWNER, workflowId: workflow.id });
    expect(runs.length).toBe(1);
  });

  it('skips an event that fails the conditions, and says why', async () => {
    const { manager } = build();
    const workflow = await activeWorkflow(manager);
    const trigger = await manager.createTrigger({
      callerProof: OWNER,
      workflowId: workflow.id,
      trigger: {
        eventType: 'workflow.run.completed',
        conditions: [{ field: 'workflowName', operator: 'equals', value: 'Weekly' }],
        mapping: [],
      },
    });
    await manager.updateTrigger({
      callerProof: OWNER,
      workflowId: workflow.id,
      triggerId: trigger.id,
      expectedRevision: trigger.revision,
      status: 'active',
    });
    const result = await manager.ingestEvent({
      id: 'evt_2',
      type: 'workflow.run.completed',
      ownerRef: OWNER,
      projectId: 'prj_1',
      payload: { workflowId: 'wf_other', runId: 'r', workflowName: 'Nightly' },
    });
    expect(result.deliveries[0]?.status).toBe('skipped');
    expect(result.deliveries[0]?.reason).toBe('no_condition_met');
  });

  it('refuses an unknown event type and a malformed payload', async () => {
    const { manager } = build();
    await expect(
      manager.ingestEvent({
        id: 'evt_3',
        type: 'project.created',
        ownerRef: OWNER,
        projectId: 'prj_1',
        payload: {},
      }),
    ).rejects.toMatchObject({ code: 'WORKFLOW_EVENT_UNKNOWN' });
    await expect(
      manager.ingestEvent({
        id: 'evt_4',
        type: 'workflow.run.completed',
        ownerRef: OWNER,
        projectId: 'prj_1',
        payload: { workflowId: 'wf_1', runId: 'r', injected: 'x' },
      }),
    ).rejects.toMatchObject({ code: 'WORKFLOW_INVALID_REQUEST' });
  });

  it('never runs another owner’s workflow from an event', async () => {
    const { manager } = build();
    const workflow = await activeWorkflow(manager);
    const trigger = await manager.createTrigger({
      callerProof: OWNER,
      workflowId: workflow.id,
      trigger: { eventType: 'workflow.run.completed', conditions: [], mapping: [] },
    });
    await manager.updateTrigger({
      callerProof: OWNER,
      workflowId: workflow.id,
      triggerId: trigger.id,
      expectedRevision: trigger.revision,
      status: 'active',
    });
    // Same event type, different owner: no trigger of theirs matches.
    const result = await manager.ingestEvent({
      id: 'evt_5',
      type: 'workflow.run.completed',
      ownerRef: OTHER,
      projectId: 'prj_2',
      payload: { workflowId: 'wf_1', runId: 'r' },
    });
    expect(result.deliveries.length).toBe(0);
    await expect(
      manager.listTriggers({ callerProof: OTHER, workflowId: workflow.id }),
    ).rejects.toMatchObject({ code: 'WORKFLOW_NOT_FOUND' });
  });
});

describe('run announcements', () => {
  it('announces a completed run to a subscriber, once, without looping', async () => {
    const { manager } = build();
    const created = await manager.createWorkflow({
      callerProof: OWNER,
      projectId: 'prj_1',
      name: 'Nightly',
      definition: DEFINITION,
    });
    const workflow = await manager.setStatus({
      callerProof: OWNER,
      workflowId: created.id,
      expectedRevision: created.revision,
      transition: 'activate',
    });
    const trigger = await manager.createTrigger({
      callerProof: OWNER,
      workflowId: workflow.id,
      trigger: { eventType: 'workflow.run.completed', conditions: [], mapping: [] },
    });
    await manager.updateTrigger({
      callerProof: OWNER,
      workflowId: workflow.id,
      triggerId: trigger.id,
      expectedRevision: trigger.revision,
      status: 'active',
    });

    // A run started by a person finishes, and that completion is the event.
    const run = await manager.execute({
      callerProof: OWNER,
      workflowId: workflow.id,
      input: {},
    });
    // The deadline passes, so the engine finishes the run and announces it.
    await manager.reconcileForTest(run.id);
    const settled = await manager.getRun({
      callerProof: OWNER,
      workflowId: workflow.id,
      runId: run.id,
    });
    expect(settled.status).toBe('completed');

    const deliveries = await manager.listDeliveries({
      callerProof: OWNER,
      workflowId: workflow.id,
    });
    expect(deliveries.length).toBe(1);
    expect(deliveries[0]?.status).toBe('started');
    expect(deliveries[0]?.payload['workflowId']).toBe(workflow.id);

    // The run that event started does not announce again: the second delivery is
    // the only one, so a trigger cannot feed itself.
    const runs = await manager.listRuns({ callerProof: OWNER, workflowId: workflow.id });
    expect(runs.length).toBe(2);
  });
});
