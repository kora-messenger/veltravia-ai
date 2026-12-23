import { describe, expect, it } from 'vitest';

import {
  createActionRegistry,
  createWorkflowManager,
  MemoryWorkflowStore,
  projectReadAction,
  runNoteAction,
  trustedWorkflowIdentity,
  unavailableWorkflowIdentity,
  type WorkflowActionHandler,
  type WorkflowMeteringPort,
  type WorkflowProjectPort,
  type WorkflowRun,
  type WorkflowTaskPort,
} from './index.js';

const OWNER = 'acct_owner';
const STRANGER = 'acct_stranger';
const PROJECT_ID = 'prj_1';

const PROJECT = {
  id: PROJECT_ID,
  ownerRef: OWNER,
  name: 'Storefront',
  status: 'active',
  revision: 3,
};

function projectsPort(project = PROJECT): WorkflowProjectPort {
  return {
    async getProject(projectId) {
      return projectId === project.id ? project : null;
    },
  };
}

/** An action that always fails, so the failure path is a real action failing. */
function failingAction(): WorkflowActionHandler {
  return {
    descriptor: {
      id: 'test.fail',
      title: 'Fail',
      description: 'Always throws.',
      permissions: ['workflow:run'],
      fields: [],
      chargeable: false,
      available: true,
      unavailableReason: null,
    },
    async run() {
      throw new Error('the action refused');
    },
  };
}

/** A chargeable action, used to prove the credit seam. */
function chargeableAction(): WorkflowActionHandler {
  return {
    descriptor: {
      id: 'test.chargeable',
      title: 'Chargeable',
      description: 'Costs one unit.',
      permissions: ['workflow:run'],
      fields: [{ name: 'units', type: 'number', required: true, description: 'How many.' }],
      chargeable: true,
      available: true,
      unavailableReason: null,
    },
    async run(context) {
      return { units: context.input.units ?? 0 };
    },
  };
}

/** An action that returns something credential-shaped, to prove redaction. */
function leakyAction(): WorkflowActionHandler {
  return {
    descriptor: {
      id: 'test.leaky',
      title: 'Leaky',
      description: 'Returns secrets on purpose.',
      permissions: ['workflow:run'],
      fields: [],
      chargeable: false,
      available: true,
      unavailableReason: null,
    },
    async run() {
      return {
        ok: true,
        token: 'sk_live_abcdefghijklmnop',
        nested: { password: 'hunter2', safe: 'visible' },
      };
    },
  };
}

interface Harness {
  readonly manager: ReturnType<typeof createWorkflowManager>;
  readonly store: MemoryWorkflowStore;
  readonly reservations: { operationKey: string; units: number }[];
  readonly settlements: { operationKey: string; outcome: string }[];
  readonly releases: { operationKey: string; reason: string }[];
  readonly dispatched: { runId: string }[];
  readonly taskStatus: { value: string | null };
  readonly clock: { now: Date };
  readonly registry: ReturnType<typeof createActionRegistry>;
}

function harness(
  options: {
    readonly withTasks?: boolean;
    readonly withMetering?: boolean;
    readonly identity?: ReturnType<typeof trustedWorkflowIdentity>;
    readonly registry?: ReturnType<typeof createActionRegistry>;
    readonly store?: MemoryWorkflowStore;
  } = {},
): Harness {
  const store = options.store ?? new MemoryWorkflowStore();
  const clock = { now: new Date('2026-12-23T10:00:00.000Z') };
  const reservations: { operationKey: string; units: number }[] = [];
  const settlements: { operationKey: string; outcome: string }[] = [];
  const releases: { operationKey: string; reason: string }[] = [];
  const dispatched: { runId: string }[] = [];
  const taskStatus = { value: 'running' as string | null };

  const registry =
    options.registry ??
    createActionRegistry([
      projectReadAction(projectsPort()),
      runNoteAction(),
      failingAction(),
      chargeableAction(),
      leakyAction(),
    ]);

  const tasks: WorkflowTaskPort = {
    async dispatch(input) {
      dispatched.push({ runId: input.runId });
      return { taskId: `task_${input.runId}` };
    },
    async cancel() {},
    async status() {
      return taskStatus.value === null ? null : { status: taskStatus.value };
    },
  };

  const metering: WorkflowMeteringPort = {
    async reserve(input) {
      reservations.push({ operationKey: input.operationKey, units: input.units });
      return { reservationId: `res_${reservations.length}` };
    },
    async settle(input) {
      settlements.push({ operationKey: input.operationKey, outcome: input.outcome });
    },
    async release(input) {
      releases.push({ operationKey: input.operationKey, reason: input.reason });
    },
  };

  const manager = createWorkflowManager({
    projects: projectsPort(),
    store,
    identity: options.identity ?? trustedWorkflowIdentity([OWNER, STRANGER]),
    actions: registry,
    tasks: options.withTasks === false ? null : tasks,
    metering: options.withMetering === false ? null : metering,
    now: () => clock.now,
    newId: (() => {
      let counter = 0;
      return (prefix: string) => `${prefix}_${++counter}`;
    })(),
  });

  return {
    manager,
    store,
    reservations,
    settlements,
    releases,
    dispatched,
    taskStatus,
    clock,
    registry,
  };
}

const NOTE_DEFINITION = {
  steps: [{ id: 'note', action: 'run.note', input: { text: 'hello' } }],
};

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code });
}

async function created(
  manager: ReturnType<typeof createWorkflowManager>,
  overrides: { definition?: unknown; name?: string } = {},
) {
  return manager.createWorkflow({
    callerProof: OWNER,
    projectId: PROJECT_ID,
    name: overrides.name ?? 'Nightly check',
    description: 'Runs the nightly check.',
    definition: overrides.definition ?? NOTE_DEFINITION,
  });
}

async function activated(manager: ReturnType<typeof createWorkflowManager>) {
  const workflow = await created(manager);
  return manager.setStatus({
    callerProof: OWNER,
    workflowId: workflow.id,
    expectedRevision: workflow.revision,
    transition: 'activate',
  });
}

/** A run left in the store, as a crash or another process would leave it. */
function seedRun(
  store: MemoryWorkflowStore,
  workflowId: string,
  overrides: Partial<WorkflowRun> = {},
) {
  const at = '2026-12-23T10:00:00.000Z';
  const run: WorkflowRun = {
    id: 'wrun_seeded',
    workflowId,
    ownerRef: OWNER,
    projectId: PROJECT_ID,
    workspaceId: null,
    status: 'queued',
    stage: 'queued',
    attempt: 1,
    retryOf: null,
    idempotencyKey: null,
    taskId: null,
    input: {},
    output: {},
    error: null,
    usage: {
      chargeable: false,
      units: 0,
      operationKey: 'workflow.run:wrun_seeded',
      reservationId: null,
      settled: false,
      released: false,
      releaseReason: null,
    },
    startedAt: null,
    completedAt: null,
    deadlineAt: '2026-12-23T10:05:00.000Z',
    revision: 1,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
  return store.createRun(run, {
    id: `wev_seed_${run.id}`,
    workflowId,
    runId: run.id,
    kind: 'workflow.run.queued',
    actor: OWNER,
    occurredAt: at,
    detail: {},
  });
}

describe('workflow creation', () => {
  it('creates a draft with a validated definition and records the event', async () => {
    const { manager, store } = harness();
    const workflow = await created(manager);

    expect(workflow.status).toBe('draft');
    expect(workflow.revision).toBe(1);
    expect(workflow.runCount).toBe(0);
    expect(workflow.definition.steps).toHaveLength(1);
    const events = await store.history(workflow.id);
    expect(events.map((event) => event.kind)).toEqual(['workflow.created']);
    // The audit line counts steps and names actions, never their values.
    expect(events[0]?.detail).toMatchObject({ stepCount: 1, actions: ['run.note'] });
    expect(JSON.stringify(events)).not.toContain('hello');
  });

  it('refuses an application that belongs to someone else, and does not say it exists', async () => {
    const { manager } = harness();
    await expectCode(
      manager.createWorkflow({
        callerProof: STRANGER,
        projectId: PROJECT_ID,
        name: 'Theirs',
        definition: NOTE_DEFINITION,
      }),
      'WORKFLOW_FORBIDDEN',
    );
  });

  it('refuses an application that is in the trash', async () => {
    const manager = createWorkflowManager({
      projects: projectsPort({ ...PROJECT, status: 'deleted' }),
      store: new MemoryWorkflowStore(),
      identity: trustedWorkflowIdentity([OWNER]),
      tasks: {
        dispatch: async () => ({ taskId: 't' }),
        cancel: async () => {},
        status: async () => null,
      },
    });
    await expectCode(created(manager), 'WORKFLOW_PROJECT_INELIGIBLE');
  });

  it('refuses a definition that names an action nothing registered', async () => {
    const { manager } = harness();
    await expectCode(
      created(manager, {
        definition: { steps: [{ id: 'x', action: 'shell.exec', input: {} }] },
      }),
      'WORKFLOW_ACTION_UNKNOWN',
    );
  });

  it('refuses an action this deployment cannot run', async () => {
    // No project store wired, so project.read is registered but unavailable.
    const registry = createActionRegistry([projectReadAction(null), runNoteAction()]);
    const { manager } = harness({ registry });
    await expectCode(
      created(manager, { definition: { steps: [{ id: 'p', action: 'project.read', input: {} }] } }),
      'WORKFLOW_ACTION_UNAVAILABLE',
    );
  });

  it('refuses a forward dependency, a self dependency and a duplicate id', async () => {
    const { manager } = harness();
    await expectCode(
      created(manager, {
        definition: {
          steps: [
            { id: 'a', action: 'run.note', input: { text: 'a' }, dependsOn: ['b'] },
            { id: 'b', action: 'run.note', input: { text: 'b' } },
          ],
        },
      }),
      'WORKFLOW_DEFINITION_INVALID',
    );
    await expectCode(
      created(manager, {
        definition: {
          steps: [{ id: 'a', action: 'run.note', input: { text: 'a' }, dependsOn: ['a'] }],
        },
      }),
      'WORKFLOW_DEFINITION_INVALID',
    );
    await expectCode(
      created(manager, {
        definition: {
          steps: [
            { id: 'a', action: 'run.note', input: { text: 'a' } },
            { id: 'a', action: 'run.note', input: { text: 'b' } },
          ],
        },
      }),
      'WORKFLOW_DEFINITION_INVALID',
    );
  });

  it('refuses an empty definition and one with too many steps', async () => {
    const { manager } = harness();
    await expectCode(
      created(manager, { definition: { steps: [] } }),
      'WORKFLOW_DEFINITION_INVALID',
    );
    const steps = Array.from({ length: 26 }, (_value, index) => ({
      id: `s${index}`,
      action: 'run.note',
      input: { text: 'x' },
    }));
    await expectCode(created(manager, { definition: { steps } }), 'WORKFLOW_DEFINITION_INVALID');
  });

  it('validates action input: unknown fields, missing values, wrong types and length', async () => {
    const { manager } = harness();
    for (const input of [{ nope: 'x' }, {}, { text: 5 }, { text: 'x'.repeat(501) }]) {
      await expectCode(
        created(manager, { definition: { steps: [{ id: 'n', action: 'run.note', input }] } }),
        'WORKFLOW_ACTION_INPUT_INVALID',
      );
    }
  });

  it('refuses credential-shaped input and names, because workflows never store secrets', async () => {
    const { manager } = harness();
    await expectCode(
      created(manager, {
        definition: {
          steps: [{ id: 'n', action: 'run.note', input: { text: 'ghp_abcdefghijklmnopqrstuvwx' } }],
        },
      }),
      'WORKFLOW_SECRET_REJECTED',
    );
    await expectCode(
      created(manager, { name: 'token=abcd1234efgh5678' }),
      'WORKFLOW_SECRET_REJECTED',
    );
  });

  it('enforces the per-application limit', async () => {
    const { manager } = harness();
    for (let index = 0; index < 20; index += 1) {
      await created(manager, { name: `Workflow ${index}` });
    }
    await expectCode(created(manager, { name: 'One too many' }), 'WORKFLOW_LIMIT_REACHED');
  });
});

describe('lifecycle', () => {
  it('walks draft -> active -> paused -> disabled -> active', async () => {
    const { manager } = harness();
    const workflow = await created(manager);

    const active = await manager.setStatus({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      transition: 'activate',
    });
    expect(active.status).toBe('active');
    expect(active.activatedAt).not.toBeNull();

    const paused = await manager.setStatus({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: active.revision,
      transition: 'pause',
    });
    expect(paused.status).toBe('paused');

    const disabled = await manager.setStatus({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: paused.revision,
      transition: 'disable',
    });
    expect(disabled.status).toBe('disabled');

    const again = await manager.setStatus({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: disabled.revision,
      transition: 'activate',
    });
    expect(again.status).toBe('active');
  });

  it('refuses moves the table does not allow', async () => {
    const { manager } = harness();
    const workflow = await created(manager);
    // A draft cannot be paused or disabled: nothing has started yet.
    for (const transition of ['pause', 'disable'] as const) {
      await expectCode(
        manager.setStatus({
          callerProof: OWNER,
          workflowId: workflow.id,
          expectedRevision: workflow.revision,
          transition,
        }),
        'WORKFLOW_TRANSITION_REFUSED',
      );
    }

    const active = await manager.setStatus({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      transition: 'activate',
    });
    // Already active is not a transition.
    await expectCode(
      manager.setStatus({
        callerProof: OWNER,
        workflowId: workflow.id,
        expectedRevision: active.revision,
        transition: 'activate',
      }),
      'WORKFLOW_TRANSITION_REFUSED',
    );

    const archived = await manager.setStatus({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: active.revision,
      transition: 'archive',
    });
    expect(archived.status).toBe('archived');
    // Archived is terminal.
    for (const transition of ['activate', 'pause', 'disable', 'archive'] as const) {
      await expectCode(
        manager.setStatus({
          callerProof: OWNER,
          workflowId: workflow.id,
          expectedRevision: archived.revision,
          transition,
        }),
        'WORKFLOW_TRANSITION_REFUSED',
      );
    }
  });

  it('refuses a stale revision instead of overwriting a concurrent change', async () => {
    const { manager } = harness();
    const workflow = await created(manager);
    await manager.updateWorkflow({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      name: 'Renamed',
    });
    await expectCode(
      manager.updateWorkflow({
        callerProof: OWNER,
        workflowId: workflow.id,
        expectedRevision: workflow.revision,
        name: 'Renamed again',
      }),
      'WORKFLOW_REVISION_CONFLICT',
    );
  });

  it('refuses to edit an archived workflow', async () => {
    const { manager } = harness();
    const workflow = await created(manager);
    const archived = await manager.setStatus({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      transition: 'archive',
    });
    await expectCode(
      manager.updateWorkflow({
        callerProof: OWNER,
        workflowId: workflow.id,
        expectedRevision: archived.revision,
        name: 'Too late',
      }),
      'WORKFLOW_TRANSITION_REFUSED',
    );
  });

  it('re-checks the stored definition at activation, not at creation', async () => {
    const store = new MemoryWorkflowStore();
    const first = harness({ store });
    const workflow = await created(first.manager, {
      definition: { steps: [{ id: 'p', action: 'project.read', input: {} }] },
    });

    // The same workflow, seen by a process where project.read is unavailable.
    const second = createWorkflowManager({
      projects: projectsPort(),
      store,
      identity: trustedWorkflowIdentity([OWNER]),
      actions: createActionRegistry([projectReadAction(null)]),
      tasks: {
        dispatch: async () => ({ taskId: 't' }),
        cancel: async () => {},
        status: async () => null,
      },
    });
    await expectCode(
      second.setStatus({
        callerProof: OWNER,
        workflowId: workflow.id,
        expectedRevision: workflow.revision,
        transition: 'activate',
      }),
      'WORKFLOW_ACTION_UNAVAILABLE',
    );
  });

  it('refuses activation when runs cannot be dispatched into the task graph', async () => {
    const { manager } = harness({ withTasks: false });
    const workflow = await created(manager);
    await expectCode(
      manager.setStatus({
        callerProof: OWNER,
        workflowId: workflow.id,
        expectedRevision: workflow.revision,
        transition: 'activate',
      }),
      'WORKFLOW_TASK_DISPATCH_UNAVAILABLE',
    );
  });

  it('refuses activation of a chargeable workflow with no credit seam', async () => {
    const { manager } = harness({ withMetering: false });
    const workflow = await created(manager, {
      definition: { steps: [{ id: 'c', action: 'test.chargeable', input: { units: 1 } }] },
    });
    await expectCode(
      manager.setStatus({
        callerProof: OWNER,
        workflowId: workflow.id,
        expectedRevision: workflow.revision,
        transition: 'activate',
      }),
      'WORKFLOW_METERING_UNAVAILABLE',
    );
  });
});

describe('execution', () => {
  it('refuses to run a workflow that is not active', async () => {
    const { manager } = harness();
    const workflow = await created(manager);
    await expectCode(
      manager.execute({ callerProof: OWNER, workflowId: workflow.id }),
      'WORKFLOW_NOT_ACTIVE',
    );
  });

  it('runs a definition, records the steps and dispatches a real task reference', async () => {
    const { manager, store, dispatched } = harness();
    const workflow = await activated(manager);

    const run = await manager.execute({ callerProof: OWNER, workflowId: workflow.id });
    expect(run.status).toBe('completed');
    expect(run.stage).toBe('completed');
    expect(run.startedAt).not.toBeNull();
    expect(run.completedAt).not.toBeNull();
    expect(run.taskId).toBe(`task_${run.id}`);
    expect(dispatched).toHaveLength(1);
    expect(run.output.note?.status).toBe('completed');
    expect(run.output.note?.output).toMatchObject({ note: 'hello' });
    expect(run.usage.chargeable).toBe(false);

    const after = await manager.getWorkflow(OWNER, workflow.id);
    expect(after.runCount).toBe(1);
    expect(after.lastRunAt).not.toBeNull();

    const events = (await store.history(workflow.id)).map((event) => event.kind);
    expect(events).toContain('workflow.run.queued');
    expect(events).toContain('workflow.run.started');
    expect(events).toContain('workflow.run.completed');
  });

  it('records a failed run with a code and a redacted message, and never corrupts the workflow', async () => {
    const { manager } = harness();
    const workflow = await created(manager, {
      definition: { steps: [{ id: 'boom', action: 'test.fail', input: {} }] },
    });
    const active = await manager.setStatus({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      transition: 'activate',
    });

    const run = await manager.execute({ callerProof: OWNER, workflowId: active.id });
    expect(run.status).toBe('failed');
    expect(run.error?.code).toBe('WORKFLOW_STEP_FAILED');
    expect(run.output.boom?.status).toBe('failed');

    const after = await manager.getWorkflow(OWNER, workflow.id);
    expect(after.status).toBe('active');
    expect(after.runCount).toBe(1);
  });

  it('stops at the first failure, marks dependents skipped and reports partially_completed', async () => {
    const { manager } = harness();
    const workflow = await created(manager, {
      definition: {
        steps: [
          { id: 'first', action: 'run.note', input: { text: 'ok' } },
          { id: 'boom', action: 'test.fail', input: {}, dependsOn: ['first'] },
          { id: 'after', action: 'run.note', input: { text: 'never' }, dependsOn: ['boom'] },
        ],
      },
    });
    const active = await manager.setStatus({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      transition: 'activate',
    });

    const run = await manager.execute({ callerProof: OWNER, workflowId: active.id });
    expect(run.status).toBe('partially_completed');
    expect(run.output.first?.status).toBe('completed');
    expect(run.output.boom?.status).toBe('failed');
    // The step after the failure is skipped, not run against a broken graph.
    expect(run.output.after?.status).toBe('skipped');
  });

  it('redacts credential-shaped output before storing it', async () => {
    const { manager } = harness();
    const workflow = await created(manager, {
      definition: { steps: [{ id: 'leak', action: 'test.leaky', input: {} }] },
    });
    const active = await manager.setStatus({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      transition: 'activate',
    });
    const run = await manager.execute({ callerProof: OWNER, workflowId: active.id });
    const output = run.output.leak?.output as Record<string, unknown>;
    expect(output.ok).toBe(true);
    expect(output.token).toBe('[redacted]');
    expect((output.nested as Record<string, unknown>).password).toBe('[redacted]');
    expect((output.nested as Record<string, unknown>).safe).toBe('visible');
    expect(JSON.stringify(run)).not.toContain('sk_live_abcdefghijklmnop');
  });

  it('refuses a run for another owner and never reveals that the workflow exists', async () => {
    const { manager } = harness();
    const workflow = await activated(manager);
    await expectCode(
      manager.execute({ callerProof: STRANGER, workflowId: workflow.id }),
      'WORKFLOW_NOT_FOUND',
    );
    await expectCode(manager.getWorkflow(STRANGER, workflow.id), 'WORKFLOW_NOT_FOUND');
  });

  it('refuses every owner operation when the deployment cannot prove identity', async () => {
    const manager = createWorkflowManager({
      projects: projectsPort(),
      store: new MemoryWorkflowStore(),
      identity: unavailableWorkflowIdentity('No identity provider is connected.'),
      tasks: {
        dispatch: async () => ({ taskId: 't' }),
        cancel: async () => {},
        status: async () => null,
      },
    });
    await expectCode(
      manager.createWorkflow({
        callerProof: OWNER,
        projectId: PROJECT_ID,
        name: 'x',
        definition: NOTE_DEFINITION,
      }),
      'WORKFLOW_IDENTITY_UNAVAILABLE',
    );
    await expectCode(manager.listWorkflows(OWNER), 'WORKFLOW_IDENTITY_UNAVAILABLE');
    await expectCode(manager.getWorkflow(OWNER, 'wf_1'), 'WORKFLOW_IDENTITY_UNAVAILABLE');
    await expectCode(
      manager.execute({ callerProof: OWNER, workflowId: 'wf_1' }),
      'WORKFLOW_IDENTITY_UNAVAILABLE',
    );
    await expectCode(
      manager.cancelRun({ callerProof: OWNER, workflowId: 'wf_1', runId: 'r' }),
      'WORKFLOW_IDENTITY_UNAVAILABLE',
    );
    await expectCode(
      manager.retryRun({ callerProof: OWNER, workflowId: 'wf_1', runId: 'r' }),
      'WORKFLOW_IDENTITY_UNAVAILABLE',
    );
    await expectCode(manager.history(OWNER, 'wf_1'), 'WORKFLOW_IDENTITY_UNAVAILABLE');

    const capabilities = await manager.capabilities();
    expect(capabilities.enabled).toBe(false);
    expect(capabilities.executionAvailable).toBe(false);
    expect(capabilities.reason).toBe('No identity provider is connected.');
  });

  it('answers the same idempotency key with the run it already produced, and charges once', async () => {
    const { manager, store, reservations } = harness();
    const workflow = await created(manager, {
      definition: { steps: [{ id: 'c', action: 'test.chargeable', input: { units: 1 } }] },
    });
    const active = await manager.setStatus({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      transition: 'activate',
    });

    const first = await manager.execute({
      callerProof: OWNER,
      workflowId: active.id,
      idempotencyKey: 'nightly-2026-12-23',
    });
    const second = await manager.execute({
      callerProof: OWNER,
      workflowId: active.id,
      idempotencyKey: 'nightly-2026-12-23',
    });

    expect(second.id).toBe(first.id);
    expect(store.allRuns()).toHaveLength(1);
    expect(reservations).toHaveLength(1);
  });

  it('refuses a second concurrent run of the same workflow', async () => {
    const { manager, store } = harness();
    const workflow = await activated(manager);
    await seedRun(store, workflow.id);
    await expectCode(
      manager.execute({ callerProof: OWNER, workflowId: workflow.id }),
      'WORKFLOW_RUN_CONFLICT',
    );
  });

  it('cancels a run that is still in flight and refuses one that is finished', async () => {
    const { manager, store, releases } = harness();
    const workflow = await activated(manager);
    await seedRun(store, workflow.id, {
      usage: {
        chargeable: true,
        units: 1,
        operationKey: 'workflow.run:wrun_seeded',
        reservationId: 'res_seeded',
        settled: false,
        released: false,
        releaseReason: null,
      },
    });

    const cancelled = await manager.cancelRun({
      callerProof: OWNER,
      workflowId: workflow.id,
      runId: 'wrun_seeded',
    });
    expect(cancelled.status).toBe('cancelled');
    // Cancelling releases the reservation instead of charging for nothing.
    expect(releases).toHaveLength(1);

    await expectCode(
      manager.cancelRun({ callerProof: OWNER, workflowId: workflow.id, runId: 'wrun_seeded' }),
      'WORKFLOW_RUN_NOT_CANCELLABLE',
    );
  });

  it('retries a failed run as a new attempt, idempotently', async () => {
    const { manager } = harness();
    const workflow = await created(manager, {
      definition: { steps: [{ id: 'boom', action: 'test.fail', input: {} }] },
    });
    const active = await manager.setStatus({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      transition: 'activate',
    });
    const failed = await manager.execute({ callerProof: OWNER, workflowId: active.id });
    expect(failed.status).toBe('failed');

    const retry = await manager.retryRun({
      callerProof: OWNER,
      workflowId: workflow.id,
      runId: failed.id,
    });
    expect(retry.attempt).toBe(2);
    expect(retry.retryOf).toBe(failed.id);
    expect(retry.idempotencyKey).toBe(`retry:${failed.id}`);

    // Asking again returns the same second attempt, not a third.
    const again = await manager.retryRun({
      callerProof: OWNER,
      workflowId: workflow.id,
      runId: failed.id,
    });
    expect(again.id).toBe(retry.id);
  });

  it('refuses to retry a run that succeeded', async () => {
    const { manager } = harness();
    const workflow = await activated(manager);
    const run = await manager.execute({ callerProof: OWNER, workflowId: workflow.id });
    expect(run.status).toBe('completed');
    await expectCode(
      manager.retryRun({ callerProof: OWNER, workflowId: workflow.id, runId: run.id }),
      'WORKFLOW_RUN_NOT_RETRYABLE',
    );
  });

  it('reconciles a run that outlived its deadline into a failure', async () => {
    const { manager, store, clock } = harness();
    const workflow = await activated(manager);
    await seedRun(store, workflow.id);
    clock.now = new Date('2026-12-23T10:06:00.000Z');

    const run = await manager.getRun({
      callerProof: OWNER,
      workflowId: workflow.id,
      runId: 'wrun_seeded',
    });
    expect(run.status).toBe('failed');
    expect(run.error?.code).toBe('WORKFLOW_RUN_TIMEOUT');
  });

  it('reconciles a run whose task can no longer be read as interrupted', async () => {
    const { manager, store, taskStatus } = harness();
    const workflow = await activated(manager);
    await seedRun(store, workflow.id, { taskId: 'task_gone' });
    taskStatus.value = null;

    const run = await manager.getRun({
      callerProof: OWNER,
      workflowId: workflow.id,
      runId: 'wrun_seeded',
    });
    expect(run.status).toBe('failed');
    expect(run.error?.code).toBe('WORKFLOW_RUN_INTERRUPTED');
  });
});

describe('credits', () => {
  it('reserves before a chargeable run and settles on success', async () => {
    const { manager, reservations, settlements } = harness();
    const workflow = await created(manager, {
      definition: { steps: [{ id: 'c', action: 'test.chargeable', input: { units: 2 } }] },
    });
    const active = await manager.setStatus({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      transition: 'activate',
    });

    const run = await manager.execute({ callerProof: OWNER, workflowId: active.id });
    expect(reservations).toHaveLength(1);
    expect(reservations[0]?.operationKey).toBe(`workflow.run:${run.id}`);
    expect(settlements).toHaveLength(1);
    expect(run.usage.settled).toBe(true);
    expect(run.usage.chargeable).toBe(true);
  });

  it('releases the reservation when the run fails, so a failure is not charged', async () => {
    const { manager, releases } = harness();
    const workflow = await created(manager, {
      definition: {
        steps: [
          { id: 'c', action: 'test.chargeable', input: { units: 1 } },
          { id: 'boom', action: 'test.fail', input: {}, dependsOn: ['c'] },
        ],
      },
    });
    const active = await manager.setStatus({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      transition: 'activate',
    });

    const run = await manager.execute({ callerProof: OWNER, workflowId: active.id });
    expect(run.status).toBe('partially_completed');
    expect(run.usage.released).toBe(true);
    expect(run.usage.settled).toBe(false);
    expect(releases).toHaveLength(1);
  });
});

describe('capabilities', () => {
  it('reports the actions this deployment can actually run, and the limits', async () => {
    const { manager } = harness();
    const capabilities = await manager.capabilities();
    const ids = capabilities.actions.map((action) => action.id);
    expect(ids).toContain('project.read');
    expect(ids).toContain('run.note');
    expect(capabilities.actions.every((action) => action.available)).toBe(true);
    expect(capabilities.limits.maxSteps).toBe(25);
    expect(capabilities.taskDispatchConfigured).toBe(true);
    expect(capabilities.meteringConfigured).toBe(true);
    expect(capabilities.executionAvailable).toBe(true);
  });

  it('does not publish an action it cannot run as available', async () => {
    const { manager } = harness({ registry: createActionRegistry([projectReadAction(null)]) });
    const capabilities = await manager.capabilities();
    const read = capabilities.actions.find((action) => action.id === 'project.read');
    expect(read?.available).toBe(false);
    expect(read?.unavailableReason).toContain('no project store');
    expect(capabilities.executionAvailable).toBe(false);
  });
});
