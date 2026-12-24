/**
 * Postgres storage for workflow versions (Step 74).
 *
 * The database owns the guarantees: a version number is written once, a snapshot
 * cannot be updated, and a restore must name what it restored from. This file only
 * reads and appends, so there is no path here that could rewrite history.
 */
import type { WorkflowVersion, WorkflowVersionPort } from '@veltravia/workflow-core';

import { WorkflowError } from '@veltravia/workflow-core';

import type { Database } from '../index.js';

interface VersionRow {
  id: string;
  workflow_id: string;
  owner_ref: string;
  project_id: string;
  version: number;
  revision: number;
  name: string;
  description: string;
  definition: WorkflowVersion['definition'];
  checksum: string;
  source: string;
  restored_from: number | null;
  created_by: string | null;
  created_at: Date;
}

const COLUMNS = `id, workflow_id, owner_ref, project_id, version, revision, name, description,
  definition, checksum, source, restored_from, created_by, created_at`;

function versionOf(row: VersionRow): WorkflowVersion {
  return {
    id: row.id,
    workflowId: row.workflow_id,
    ownerRef: row.owner_ref,
    projectId: row.project_id,
    version: row.version,
    revision: row.revision,
    name: row.name,
    description: row.description,
    definition: row.definition,
    checksum: row.checksum,
    source: row.source as WorkflowVersion['source'],
    restoredFrom: row.restored_from,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
  };
}

export class PostgresWorkflowVersionStore implements WorkflowVersionPort {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  async record(version: WorkflowVersion): Promise<WorkflowVersion> {
    const result = await this.#db.query<VersionRow>(
      `insert into workflow_versions (${COLUMNS})
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14)
       on conflict (workflow_id, version) do nothing
       returning ${COLUMNS}`,
      [
        version.id,
        version.workflowId,
        version.ownerRef,
        version.projectId,
        version.version,
        version.revision,
        version.name,
        version.description,
        JSON.stringify(version.definition),
        version.checksum,
        version.source,
        version.restoredFrom,
        version.createdBy,
        version.createdAt,
      ],
    );
    const row = result.rows[0];
    if (row === undefined) {
      // The number is taken, which means another writer got there first. That is a
      // conflict, not a silent success: the caller must not think it recorded.
      throw new WorkflowError(
        'WORKFLOW_REVISION_CONFLICT',
        `Version ${version.version} of this workflow was recorded by someone else.`,
      );
    }
    return versionOf(row);
  }

  async list(ownerRef: string, workflowId: string): Promise<readonly WorkflowVersion[]> {
    const result = await this.#db.query<VersionRow>(
      `select ${COLUMNS} from workflow_versions
       where owner_ref = $1 and workflow_id = $2
       order by version desc`,
      [ownerRef, workflowId],
    );
    return result.rows.map(versionOf);
  }

  async get(
    ownerRef: string,
    workflowId: string,
    version: number,
  ): Promise<WorkflowVersion | null> {
    const result = await this.#db.query<VersionRow>(
      `select ${COLUMNS} from workflow_versions
       where owner_ref = $1 and workflow_id = $2 and version = $3`,
      [ownerRef, workflowId, version],
    );
    const row = result.rows[0];
    return row === undefined ? null : versionOf(row);
  }

  async latest(ownerRef: string, workflowId: string): Promise<WorkflowVersion | null> {
    const result = await this.#db.query<VersionRow>(
      `select ${COLUMNS} from workflow_versions
       where owner_ref = $1 and workflow_id = $2
       order by version desc
       limit 1`,
      [ownerRef, workflowId],
    );
    const row = result.rows[0];
    return row === undefined ? null : versionOf(row);
  }
}
