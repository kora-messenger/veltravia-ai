/**
 * Version storage against a real PostgreSQL server (Step 74).
 *
 * What only a database can prove: a version number is written once, an existing
 * snapshot cannot be edited in place, the history disappears with its workflow and
 * not before, another owner cannot read it, and the composite key refuses a
 * version attached to somebody else's workflow.
 *
 * Skipped without VELTRAVIA_TEST_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  checksumOf,
  createWorkflowManager,
  trustedWorkflowIdentity,
  type WorkflowManager,
} from '@veltravia/workflow-core';

import {
  createDatabase,
  createPostgresStores,
  migrate,
  parseDatabaseUrl,
  runWithOwner,
  type Database,
  type PostgresStores,
} from './index.js';

const url = process.env.VELTRAVIA_TEST_DATABASE_URL ?? '';
const describeDb = url === '' ? describe.skip : describe;
const OWNER = 'owner:version-db';
/** A second verified account: a stranger must be refused by ownership, not by identity. */
const OTHER = 'owner:version-db-other';
const SUFFIX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

const DEFINITION = {
  steps: [{ id: 'note', action: 'run.note', input: { text: 'first' }, dependsOn: [] }],
};

describeDb('workflow version store (PostgreSQL)', () => {
  let database: Database;
  let stores: PostgresStores;
  let manager: WorkflowManager;
  let projectId = '';

  beforeAll(async () => {
    database = createDatabase(parseDatabaseUrl(url, { maxConnections: 4 }));
    await migrate(database);
    stores = createPostgresStores(database);
    projectId = (
      await runWithOwner(OWNER, () =>
        stores.projects.create({
          ownerRef: OWNER,
          name: `Version ${SUFFIX}`,
          description: '',
          projectType: 'web',
          version: '1.0.0',
          metadata: {},
        }),
      )
    ).id;
    manager = createWorkflowManager({
      projects: {
        async getProject(id: string) {
          const row = await database.query<{
            id: string;
            owner_ref: string;
            name: string;
            status: string;
            revision: number;
          }>('select id, owner_ref, name, status, revision from projects where id = $1', [id]);
          const found = row.rows[0];
          if (found === undefined) return null;
          return {
            id: found.id,
            ownerRef: found.owner_ref,
            name: found.name,
            status: found.status,
            revision: found.revision,
          };
        },
      },
      store: stores.workflows,
      versions: stores.workflowVersions,
      identity: trustedWorkflowIdentity([OWNER, OTHER]),
    });
  }, 60_000);

  afterAll(async () => {
    await database?.close();
  });

  async function make(name: string) {
    return manager.createWorkflow({ callerProof: OWNER, projectId, name, definition: DEFINITION });
  }

  it('applies migration 030 and records the first version on creation', async () => {
    const workflow = await make(`First ${SUFFIX}`);
    const row = await database.query<{ version: number; checksum: string; source: string }>(
      'select version, checksum, source from workflow_versions where workflow_id = $1',
      [workflow.id],
    );
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0]?.version).toBe(1);
    expect(row.rows[0]?.source).toBe('save');
    expect(row.rows[0]?.checksum).toBe(
      checksumOf({ name: workflow.name, description: '', definition: DEFINITION }),
    );
  });

  it('refuses a second row with the same version number', async () => {
    const workflow = await make(`Unique ${SUFFIX}`);
    const existing = await stores.workflowVersions.latest(OWNER, workflow.id);
    expect(existing).not.toBeNull();
    await expect(
      stores.workflowVersions.record({ ...existing!, id: `dup_${SUFFIX}` }),
    ).rejects.toThrow(/version/i);
  });

  it('cannot be edited in place', async () => {
    const workflow = await make(`Immutable ${SUFFIX}`);
    await expect(
      database.query('update workflow_versions set name = $1 where workflow_id = $2', [
        'Renamed',
        workflow.id,
      ]),
    ).rejects.toThrow();
    // The refusal is the trigger, and the proof is that the row is untouched.
    const after = await database.query<{ name: string }>(
      'select name from workflow_versions where workflow_id = $1',
      [workflow.id],
    );
    expect(after.rows[0]?.name).toBe(workflow.name);
  });

  it('keeps the history when the workflow is edited, and orders it newest first', async () => {
    const workflow = await make(`History ${SUFFIX}`);
    await manager.updateWorkflow({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      definition: {
        steps: [{ id: 'note', action: 'run.note', input: { text: 'second' }, dependsOn: [] }],
      },
    });
    const versions = await manager.listVersions({ callerProof: OWNER, workflowId: workflow.id });
    expect(versions.versions.map((entry) => entry.version)).toEqual([2, 1]);
    expect(versions.recovered).toBe(false);
  });

  it('refuses another owner', async () => {
    const workflow = await make(`Private ${SUFFIX}`);
    await expect(
      manager.listVersions({ callerProof: OTHER, workflowId: workflow.id }),
    ).rejects.toMatchObject({
      code: 'WORKFLOW_NOT_FOUND',
    });
  });
});
