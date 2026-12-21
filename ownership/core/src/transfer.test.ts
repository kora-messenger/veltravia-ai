import { describe, expect, it } from 'vitest';

import {
  createOwnershipTransferManager,
  OwnershipTransferError,
  unavailableIdentity,
  type AppTransfer,
  type CommitOwnershipInput,
  type OwnershipChangeResult,
  type TransferEvent,
  type TransferIdentityPort,
  type TransferProject,
  type TransferStatus,
  type TransferStore,
} from './index.js';

const OWNER = 'acct_ijezie';
const RECIPIENT = 'acct_ada';
const STRANGER = 'acct_stranger';

class MemoryStore implements TransferStore {
  readonly rows = new Map<string, AppTransfer>();
  readonly events: TransferEvent[] = [];
  moves: CommitOwnershipInput[] = [];
  failNextMove: Error | null = null;

  async create(transfer: AppTransfer, event: TransferEvent): Promise<AppTransfer> {
    this.rows.set(transfer.id, transfer);
    this.events.push(event);
    return transfer;
  }
  async get(id: string): Promise<AppTransfer | null> {
    return this.rows.get(id) ?? null;
  }
  async findOpenForProject(projectId: string): Promise<AppTransfer | null> {
    for (const row of this.rows.values()) {
      if (row.projectId === projectId && row.status === 'pending') return row;
    }
    return null;
  }
  async listOutgoing(ownerRef: string): Promise<AppTransfer[]> {
    return [...this.rows.values()].filter((r) => r.fromOwnerRef === ownerRef);
  }
  async listIncoming(ownerRef: string): Promise<AppTransfer[]> {
    return [...this.rows.values()].filter((r) => r.toOwnerRef === ownerRef);
  }
  async listEvents(transferId: string): Promise<TransferEvent[]> {
    return this.events.filter((e) => e.transferId === transferId);
  }
  async decide(input: {
    transferId: string;
    expectedRevision: number;
    status: TransferStatus;
    decidedBy: string | null;
    decidedAt: string | null;
    reason: string | null;
    event: TransferEvent;
  }): Promise<AppTransfer> {
    const row = this.rows.get(input.transferId);
    if (row === undefined) throw new OwnershipTransferError('TRANSFER_NOT_FOUND', 'gone');
    if (row.revision !== input.expectedRevision) {
      throw new OwnershipTransferError('TRANSFER_REVISION_CONFLICT', 'stale');
    }
    if (row.status !== 'pending') {
      throw new OwnershipTransferError('TRANSFER_NOT_PENDING', 'answered');
    }
    const next: AppTransfer = {
      ...row,
      status: input.status,
      revision: row.revision + 1,
      decidedAt: input.decidedAt,
      decidedBy: input.decidedBy,
      reason: input.reason,
    };
    this.rows.set(next.id, next);
    this.events.push(input.event);
    return next;
  }
  async commitOwnershipChange(input: CommitOwnershipInput): Promise<OwnershipChangeResult> {
    if (this.failNextMove !== null) {
      const failure = this.failNextMove;
      this.failNextMove = null;
      throw failure;
    }
    // The same checks a database transaction would make under a row lock.
    const row = this.rows.get(input.transferId);
    if (row === undefined) throw new OwnershipTransferError('TRANSFER_NOT_FOUND', 'gone');
    if (row.revision !== input.expectedRevision) {
      throw new OwnershipTransferError('TRANSFER_REVISION_CONFLICT', 'stale');
    }
    if (row.status !== 'pending') {
      throw new OwnershipTransferError('TRANSFER_NOT_PENDING', 'answered');
    }
    this.moves.push(input);
    this.rows.set(row.id, {
      ...row,
      status: 'accepted',
      revision: row.revision + 1,
      decidedAt: input.occurredAt,
      decidedBy: input.actor,
    });
    return { projectRevision: 7, moved: { revisions: 3 }, disconnected: { sync_connections: 1 } };
  }
  async recordEvent(event: TransferEvent): Promise<void> {
    this.events.push(event);
  }
}

function projectsPort(status = 'published') {
  const project: TransferProject = {
    id: 'proj_1',
    ownerRef: OWNER,
    name: 'Invoice Chaser',
    status,
    revision: 6,
  };
  return {
    getProject: async (id: string) =>
      id === project.id ? project : Promise.reject(new Error('404')),
  };
}

function trustedIdentity(overrides: Partial<TransferIdentityPort> = {}): TransferIdentityPort {
  return {
    async capabilities() {
      return { trusted: true, reason: null };
    },
    async resolveCaller(proof) {
      const ref = typeof proof === 'string' ? proof : '';
      if (ref === '') return null;
      return { accountRef: ref, proof: 'session' };
    },
    async resolveRecipient(ref) {
      if (ref === RECIPIENT) return { accountRef: RECIPIENT, verified: true };
      if (ref === 'acct_unverified') return { accountRef: ref, verified: false };
      return null;
    },
    ...overrides,
  };
}

function build(
  overrides: {
    status?: string;
    identity?: TransferIdentityPort;
    now?: () => Date;
  } = {},
) {
  const store = new MemoryStore();
  const manager = createOwnershipTransferManager({
    projects: projectsPort(overrides.status),
    store,
    identity: overrides.identity ?? trustedIdentity(),
    now: overrides.now,
    newId: (() => {
      let n = 0;
      return () => `t_${++n}`;
    })(),
  });
  return { store, manager };
}

async function pendingTransfer(manager: ReturnType<typeof build>['manager']) {
  const view = await manager.create({
    projectId: 'proj_1',
    callerOwnerRef: OWNER,
    callerProof: OWNER,
    recipientAccountRef: RECIPIENT,
  });
  return view.transfer;
}

describe('ownership transfer: identity is the boundary', () => {
  it('refuses every mutating call while the deployment cannot verify accounts', async () => {
    const store = new MemoryStore();
    const manager = createOwnershipTransferManager({
      projects: projectsPort(),
      store,
      identity: unavailableIdentity(),
    });
    const caps = await manager.capabilities();
    expect(caps.enabled).toBe(false);
    expect(caps.verification).toBe('unavailable');
    expect(caps.reason).toMatch(/trusted account identity/i);

    await expect(
      manager.create({
        projectId: 'proj_1',
        callerOwnerRef: OWNER,
        callerProof: OWNER,
        recipientAccountRef: RECIPIENT,
      }),
    ).rejects.toMatchObject({ code: 'TRANSFER_IDENTITY_UNAVAILABLE' });
    expect(store.rows.size).toBe(0);
  });

  it('refuses a caller whose proof does not resolve to the owner they claim', async () => {
    const { manager } = build();
    await expect(
      manager.create({
        projectId: 'proj_1',
        callerOwnerRef: OWNER,
        callerProof: STRANGER,
        recipientAccountRef: RECIPIENT,
      }),
    ).rejects.toMatchObject({ code: 'TRANSFER_ACTOR_UNVERIFIED' });
  });

  it('answers like a missing application when the caller does not own it', async () => {
    const { manager } = build();
    await expect(
      manager.create({
        projectId: 'proj_1',
        callerOwnerRef: STRANGER,
        callerProof: STRANGER,
        recipientAccountRef: RECIPIENT,
      }),
    ).rejects.toMatchObject({ code: 'TRANSFER_NOT_FOUND' });
  });
});

describe('ownership transfer: creation', () => {
  it('creates a pending transfer with an expiry and a created event', async () => {
    const { manager, store } = build();
    const transfer = await pendingTransfer(manager);
    expect(transfer.status).toBe('pending');
    expect(transfer.fromOwnerRef).toBe(OWNER);
    expect(transfer.toOwnerRef).toBe(RECIPIENT);
    expect(transfer.applicationName).toBe('Invoice Chaser');
    expect(Date.parse(transfer.expiresAt)).toBeGreaterThan(Date.parse(transfer.createdAt));
    expect(store.events.map((e) => e.kind)).toEqual(['transfer.created']);
  });

  it('refuses an unknown, unverified or self recipient', async () => {
    const { manager } = build();
    await expect(
      manager.create({
        projectId: 'proj_1',
        callerOwnerRef: OWNER,
        callerProof: OWNER,
        recipientAccountRef: 'acct_nobody',
      }),
    ).rejects.toMatchObject({ code: 'TRANSFER_RECIPIENT_INVALID' });
    await expect(
      manager.create({
        projectId: 'proj_1',
        callerOwnerRef: OWNER,
        callerProof: OWNER,
        recipientAccountRef: 'acct_unverified',
      }),
    ).rejects.toMatchObject({ code: 'TRANSFER_RECIPIENT_NOT_VERIFIED' });
    await expect(
      manager.create({
        projectId: 'proj_1',
        callerOwnerRef: OWNER,
        callerProof: OWNER,
        recipientAccountRef: OWNER,
      }),
    ).rejects.toMatchObject({ code: 'TRANSFER_RECIPIENT_IS_OWNER' });
  });

  it('refuses an application in an unsafe lifecycle state', async () => {
    for (const status of ['suspended', 'archived', 'deleted', 'deletion_pending', 'deploying']) {
      const { manager } = build({ status });
      await expect(
        manager.create({
          projectId: 'proj_1',
          callerOwnerRef: OWNER,
          callerProof: OWNER,
          recipientAccountRef: RECIPIENT,
        }),
      ).rejects.toMatchObject({ code: 'TRANSFER_APPLICATION_NOT_ELIGIBLE' });
    }
  });

  it('allows only one open transfer per application', async () => {
    const { manager } = build();
    await pendingTransfer(manager);
    await expect(
      manager.create({
        projectId: 'proj_1',
        callerOwnerRef: OWNER,
        callerProof: OWNER,
        recipientAccountRef: RECIPIENT,
      }),
    ).rejects.toMatchObject({ code: 'TRANSFER_ALREADY_PENDING' });
  });
});

describe('ownership transfer: answering', () => {
  it('moves ownership when the intended recipient accepts', async () => {
    const { manager, store } = build();
    const transfer = await pendingTransfer(manager);
    const view = await manager.accept({
      transferId: transfer.id,
      callerOwnerRef: RECIPIENT,
      callerProof: RECIPIENT,
    });
    expect(view.transfer.status).toBe('accepted');
    expect(view.transfer.decidedBy).toBe(RECIPIENT);
    expect(store.moves).toHaveLength(1);
    expect(store.moves[0]?.toOwnerRef).toBe(RECIPIENT);
  });

  it('refuses acceptance by anyone but the intended recipient', async () => {
    const { manager, store } = build();
    const transfer = await pendingTransfer(manager);
    await expect(
      manager.accept({ transferId: transfer.id, callerOwnerRef: STRANGER, callerProof: STRANGER }),
    ).rejects.toMatchObject({ code: 'TRANSFER_NOT_FOUND' });
    await expect(
      manager.accept({ transferId: transfer.id, callerOwnerRef: OWNER, callerProof: OWNER }),
    ).rejects.toMatchObject({ code: 'TRANSFER_NOT_RECIPIENT' });
    expect(store.moves).toHaveLength(0);
  });

  it('is single use: a second acceptance changes nothing', async () => {
    const { manager, store } = build();
    const transfer = await pendingTransfer(manager);
    await manager.accept({
      transferId: transfer.id,
      callerOwnerRef: RECIPIENT,
      callerProof: RECIPIENT,
    });
    await expect(
      manager.accept({
        transferId: transfer.id,
        callerOwnerRef: RECIPIENT,
        callerProof: RECIPIENT,
      }),
    ).rejects.toMatchObject({ code: 'TRANSFER_NOT_PENDING' });
    expect(store.moves).toHaveLength(1);
  });

  it('does not move anything when the ownership change fails', async () => {
    const { manager, store } = build();
    const transfer = await pendingTransfer(manager);
    store.failNextMove = new Error('database went away');
    await expect(
      manager.accept({
        transferId: transfer.id,
        callerOwnerRef: RECIPIENT,
        callerProof: RECIPIENT,
      }),
    ).rejects.toMatchObject({ code: 'TRANSFER_OWNERSHIP_CHANGE_FAILED' });
    const after = await store.get(transfer.id);
    expect(after?.status).toBe('pending');
  });

  it('expires a lapsed request and refuses to accept it', async () => {
    let clock = new Date('2026-12-21T10:00:00.000Z');
    const { manager, store } = build({ now: () => clock });
    const transfer = await pendingTransfer(manager);
    clock = new Date(Date.parse(transfer.expiresAt) + 1000);
    await expect(
      manager.accept({
        transferId: transfer.id,
        callerOwnerRef: RECIPIENT,
        callerProof: RECIPIENT,
      }),
    ).rejects.toMatchObject({ code: 'TRANSFER_EXPIRED' });
    const after = await store.get(transfer.id);
    expect(after?.status).toBe('expired');
    expect(store.moves).toHaveLength(0);
    expect(store.events.map((e) => e.kind)).toContain('transfer.expired');
  });

  it('lets the recipient decline and the initiator cancel, but not each other', async () => {
    const declined = build();
    const first = await pendingTransfer(declined.manager);
    const declinedView = await declined.manager.decline({
      transferId: first.id,
      callerOwnerRef: RECIPIENT,
      callerProof: RECIPIENT,
      reason: 'Not mine to take on',
    });
    expect(declinedView.transfer.status).toBe('declined');
    expect(declined.store.moves).toHaveLength(0);

    const cancelled = build();
    const second = await pendingTransfer(cancelled.manager);
    await expect(
      cancelled.manager.cancel({
        transferId: second.id,
        callerOwnerRef: RECIPIENT,
        callerProof: RECIPIENT,
      }),
    ).rejects.toMatchObject({ code: 'TRANSFER_NOT_INITIATOR' });
    const cancelledView = await cancelled.manager.cancel({
      transferId: second.id,
      callerOwnerRef: OWNER,
      callerProof: OWNER,
    });
    expect(cancelledView.transfer.status).toBe('cancelled');
  });

  it('refuses a reason that would carry markup to the other side', async () => {
    const { manager } = build();
    await expect(
      manager.create({
        projectId: 'proj_1',
        callerOwnerRef: OWNER,
        callerProof: OWNER,
        recipientAccountRef: RECIPIENT,
        reason: '<script>alert(1)</script>',
      }),
    ).rejects.toMatchObject({ code: 'TRANSFER_INVALID_REQUEST' });
  });
});

describe('ownership transfer: visibility', () => {
  it('lists outgoing and incoming separately and hides a transfer from strangers', async () => {
    const { manager } = build();
    const transfer = await pendingTransfer(manager);
    expect(await manager.listOutgoing(OWNER)).toHaveLength(1);
    expect(await manager.listIncoming(OWNER)).toHaveLength(0);
    expect(await manager.listIncoming(RECIPIENT)).toHaveLength(1);
    await expect(manager.get(transfer.id, STRANGER)).rejects.toMatchObject({
      code: 'TRANSFER_NOT_FOUND',
    });
  });

  it('describes eligibility and the pending request for the settings page', async () => {
    const { manager } = build();
    const before = await manager.describe('proj_1', OWNER);
    expect(before.eligible).toBe(true);
    expect(before.pending).toBeNull();
    expect(before.capabilities.enabled).toBe(true);
    await pendingTransfer(manager);
    const after = await manager.describe('proj_1', OWNER);
    expect(after.pending?.toOwnerRef).toBe(RECIPIENT);
    expect(after.history).toHaveLength(1);
  });
});
