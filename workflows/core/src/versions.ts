/**
 * Workflow versions (Step 74).
 *
 * A version is an immutable snapshot of what a workflow *was*: its name,
 * description and definition, at the revision that produced it. The workflow row
 * stays the current state; a version is history, and history is never rewritten.
 *
 * Three rules make that true rather than aspirational:
 *
 *  1. **A snapshot is taken by content.** A save that changes nothing records
 *     nothing, so the history is a list of real decisions and not of clicks.
 *  2. **Restoring appends.** Going back to an older version writes a *new*
 *     version and a *new* workflow revision, so the state you left is still
 *     readable afterwards. Nothing is deleted to go back.
 *  3. **A gap is healed, not hidden.** If recording a snapshot fails after the
 *     workflow was saved, the next read records the current state as a recovered
 *     version and says so, instead of leaving a workflow with no history.
 */
import type { WorkflowDefinition } from './types.js';
import { looksLikeSecret } from './redaction.js';

export const VERSION_LIMITS = {
  /** History kept per workflow. Old versions are the ones dropped first. */
  maxVersions: 200,
  maxPreviewLength: 200,
} as const;

export type WorkflowVersionSource = 'save' | 'restore' | 'recovered';

export interface WorkflowVersion {
  readonly id: string;
  readonly workflowId: string;
  readonly ownerRef: string;
  readonly projectId: string;
  readonly version: number;
  /** The workflow revision this snapshot was taken at. */
  readonly revision: number;
  readonly name: string;
  readonly description: string;
  readonly definition: WorkflowDefinition;
  readonly checksum: string;
  readonly source: WorkflowVersionSource;
  /** Set on a restore: the version the definition was taken from. */
  readonly restoredFrom: number | null;
  readonly createdBy: string | null;
  readonly createdAt: string;
}

export interface WorkflowVersionPort {
  /** Appends a snapshot. Refuses a version number that already exists. */
  record(version: WorkflowVersion): Promise<WorkflowVersion>;
  list(ownerRef: string, workflowId: string): Promise<readonly WorkflowVersion[]>;
  get(ownerRef: string, workflowId: string, version: number): Promise<WorkflowVersion | null>;
  latest(ownerRef: string, workflowId: string): Promise<WorkflowVersion | null>;
}

/** What a snapshot is of. Content, not metadata: a rename is a change. */
export interface VersionSnapshot {
  readonly name: string;
  readonly description: string;
  readonly definition: WorkflowDefinition;
}

/**
 * A stable fingerprint of a snapshot.
 *
 * Deterministic serialisation with sorted keys, then FNV-1a over it. This is for
 * "did anything change", not for security: nothing is trusted because of it.
 */
export function versionChecksum(snapshot: VersionSnapshot): string {
  const serialised = stableStringify({
    name: snapshot.name,
    description: snapshot.description,
    steps: snapshot.definition.steps.map((step) => ({
      id: step.id,
      action: step.action,
      input: step.input,
      dependsOn: step.dependsOn,
    })),
    layout: (snapshot.definition.layout?.nodes ?? []).map((node) => ({
      id: node.id,
      x: node.x,
      y: node.y,
      label: node.label ?? null,
    })),
  });
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let index = 0; index < serialised.length; index += 1) {
    hash ^= BigInt(serialised.charCodeAt(index));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

/** A workflow or a stored version, both of which carry exactly these three fields. */
export function snapshotOf(source: VersionSnapshot): VersionSnapshot {
  return {
    name: source.name,
    description: source.description,
    definition: source.definition,
  };
}

export function checksumOf(source: VersionSnapshot): string {
  return versionChecksum(snapshotOf(source));
}

export interface VersionStepChange {
  readonly id: string;
  readonly fields: readonly string[];
}

export interface VersionValuePreview {
  readonly field: string;
  readonly from: string | null;
  readonly to: string | null;
}

export interface VersionDiff {
  readonly identical: boolean;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly fromName: string;
  readonly toName: string;
  readonly fromDescription: string;
  readonly toDescription: string;
  readonly nameChanged: boolean;
  readonly descriptionChanged: boolean;
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly VersionStepChange[];
  /** True when the same steps run in a different order. */
  readonly reordered: boolean;
  readonly fromOrder: readonly string[];
  readonly toOrder: readonly string[];
  readonly layoutChanged: boolean;
}

/**
 * Compare two snapshots.
 *
 * Structural on purpose: which steps appeared, which went, what changed on the
 * ones that stayed, and whether the order moved. Values are summarised rather
 * than dumped, and anything credential-shaped is never echoed.
 */
export function compareSnapshots(
  from: { version: number; snapshot: VersionSnapshot },
  to: { version: number; snapshot: VersionSnapshot },
): VersionDiff {
  const fromSteps = new Map(from.snapshot.definition.steps.map((step) => [step.id, step]));
  const toSteps = new Map(to.snapshot.definition.steps.map((step) => [step.id, step]));
  const fromOrder = from.snapshot.definition.steps.map((step) => step.id);
  const toOrder = to.snapshot.definition.steps.map((step) => step.id);

  const added = toOrder.filter((id) => !fromSteps.has(id));
  const removed = fromOrder.filter((id) => !toSteps.has(id));
  const changed: VersionStepChange[] = [];
  for (const [id, before] of fromSteps) {
    const after = toSteps.get(id);
    if (after === undefined) continue;
    const fields: string[] = [];
    if (before.action !== after.action) fields.push('action');
    if (JSON.stringify(before.input) !== JSON.stringify(after.input)) fields.push('input');
    if (JSON.stringify(before.dependsOn) !== JSON.stringify(after.dependsOn)) {
      fields.push('dependsOn');
    }
    if (fields.length > 0) changed.push({ id, fields });
  }

  const layoutOf = (snapshot: VersionSnapshot) =>
    JSON.stringify(
      (snapshot.definition.layout?.nodes ?? []).map((node) => ({
        id: node.id,
        x: node.x,
        y: node.y,
        label: node.label ?? null,
      })),
    );
  const kept = toOrder.filter((id) => fromSteps.has(id));
  const reordered = kept.join('|') !== fromOrder.filter((id) => toSteps.has(id)).join('|');
  const nameChanged = from.snapshot.name !== to.snapshot.name;
  const descriptionChanged = from.snapshot.description !== to.snapshot.description;
  const layoutChanged = layoutOf(from.snapshot) !== layoutOf(to.snapshot);

  return {
    identical:
      !nameChanged &&
      !descriptionChanged &&
      !layoutChanged &&
      !reordered &&
      added.length === 0 &&
      removed.length === 0 &&
      changed.length === 0,
    fromVersion: from.version,
    toVersion: to.version,
    fromName: from.snapshot.name,
    toName: to.snapshot.name,
    fromDescription: from.snapshot.description,
    toDescription: to.snapshot.description,
    nameChanged,
    descriptionChanged,
    added,
    removed,
    changed,
    reordered,
    fromOrder,
    toOrder,
    layoutChanged,
  };
}

/** A field value a person may read: short, and never credential-shaped. */
export function previewValue(value: unknown): string | null {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  if (typeof value !== 'string') return null;
  if (value.length === 0) return null;
  if (looksLikeSecret(value)) return '[redacted]';
  return value.length > VERSION_LIMITS.maxPreviewLength
    ? `${value.slice(0, VERSION_LIMITS.maxPreviewLength)}…`
    : value;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`);
  return `{${entries.join(',')}}`;
}
