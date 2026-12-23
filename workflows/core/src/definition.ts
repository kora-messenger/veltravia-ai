/**
 * Definition validation.
 *
 * A definition is a list of steps, and the list is validated as a whole before a
 * workflow may be activated or edited. The rules exist so that an "active"
 * workflow always means the same thing: every step names an action this process
 * can actually run, with input that action declared, in an order that can finish.
 *
 * Dependencies may only point **backwards**. That single rule removes cycles and
 * forward references without a separate graph walk, and it means the stored order
 * is the execution order: a step never waits for something the engine has not
 * already reached.
 */
import type { WorkflowActionRegistry } from './actions.js';
import { WorkflowError } from './errors.js';
import { looksLikeSecret } from './redaction.js';
import type {
  WorkflowDefinition,
  WorkflowLayout,
  WorkflowLayoutNode,
  WorkflowStep,
} from './types.js';

export const DEFINITION_LIMITS = {
  maxSteps: 25,
  maxDependenciesPerStep: 10,
  maxStepIdLength: 32,
  /** Canvas coordinates are bounded so a stored layout can never be absurd. */
  maxCoordinate: 20_000,
  maxLabelLength: 60,
} as const;

const STEP_ID = /^[a-z][a-z0-9_-]{0,31}$/;

function fail(message: string, detail: Readonly<Record<string, unknown>> = {}): never {
  throw new WorkflowError('WORKFLOW_DEFINITION_INVALID', message, detail);
}

/**
 * @param raw the definition as it arrived (untrusted)
 * @param registry the actions this process can run
 */
export function validateDefinition(
  raw: unknown,
  registry: WorkflowActionRegistry,
): WorkflowDefinition {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    fail('A workflow definition must be an object with a steps list.');
  }
  const source = raw as Record<string, unknown>;
  const unknownKeys = Object.keys(source).filter((key) => key !== 'steps' && key !== 'layout');
  if (unknownKeys.length > 0) {
    fail(`A workflow definition has no field named "${unknownKeys[0]}".`, {
      field: unknownKeys[0],
    });
  }
  const layout = validateLayout(source.layout);
  const rawSteps = source.steps;
  if (!Array.isArray(rawSteps)) {
    fail('A workflow definition needs a steps list.');
  }
  if (rawSteps.length === 0) {
    fail('A workflow needs at least one step.');
  }
  if (rawSteps.length > DEFINITION_LIMITS.maxSteps) {
    fail(`A workflow can hold at most ${DEFINITION_LIMITS.maxSteps} steps.`);
  }

  const steps: WorkflowStep[] = [];
  const seen = new Set<string>();

  for (const [index, rawStep] of rawSteps.entries()) {
    if (typeof rawStep !== 'object' || rawStep === null || Array.isArray(rawStep)) {
      fail(`Step ${index + 1} must be an object.`);
    }
    const step = rawStep as Record<string, unknown>;
    for (const key of Object.keys(step)) {
      if (!['id', 'action', 'input', 'dependsOn'].includes(key)) {
        fail(`Step ${index + 1} has no field named "${key}".`, { field: key });
      }
    }

    const id = step.id;
    if (typeof id !== 'string' || !STEP_ID.test(id)) {
      fail(
        `Step ${index + 1} needs an id of lowercase letters, digits, dashes or underscores (max ${DEFINITION_LIMITS.maxStepIdLength}).`,
      );
    }
    if (seen.has(id)) {
      fail(`Two steps share the id "${id}".`, { step: id });
    }

    const action = step.action;
    if (typeof action !== 'string' || action.trim() === '') {
      fail(`Step "${id}" needs an action.`, { step: id });
    }
    const handler = registry.get(action);
    if (handler === null) {
      throw new WorkflowError(
        'WORKFLOW_ACTION_UNKNOWN',
        `Step "${id}" names the action "${action}", which is not registered here.`,
        { step: id, action },
      );
    }
    if (!handler.descriptor.available) {
      throw new WorkflowError(
        'WORKFLOW_ACTION_UNAVAILABLE',
        `Step "${id}" names the action "${action}", which this deployment cannot run.`,
        { step: id, action },
      );
    }

    const input = registry.validateInput(action, step.input ?? {});

    const rawDependsOn = step.dependsOn ?? [];
    if (!Array.isArray(rawDependsOn)) {
      fail(`Step "${id}" needs dependsOn to be a list of step ids.`, { step: id });
    }
    if (rawDependsOn.length > DEFINITION_LIMITS.maxDependenciesPerStep) {
      fail(`Step "${id}" can depend on at most ${DEFINITION_LIMITS.maxDependenciesPerStep} steps.`);
    }
    const dependsOn: string[] = [];
    for (const dependency of rawDependsOn) {
      if (typeof dependency !== 'string') {
        fail(`Step "${id}" depends on something that is not a step id.`, { step: id });
      }
      if (dependency === id) {
        fail(`Step "${id}" cannot depend on itself.`, { step: id });
      }
      // Backwards only: a forward reference would be a cycle or a wait the engine
      // cannot honour, so it is refused rather than silently reordered.
      if (!seen.has(dependency)) {
        fail(
          `Step "${id}" depends on "${dependency}", which does not appear before it. Dependencies must point at earlier steps.`,
          { step: id, dependency },
        );
      }
      if (!dependsOn.includes(dependency)) dependsOn.push(dependency);
    }

    seen.add(id);
    steps.push({ id, action, input, dependsOn });
  }

  return layout === null ? { steps } : { steps, layout: withLayout(layout, steps) };
}

/**
 * Canvas layout as it arrived (Step 73). Presentation only, so it can be absent,
 * but when it is present it must describe this workflow and nothing else: a
 * position for a node that does not exist would be a way to smuggle data past the
 * step validator, which refuses unknown fields.
 */
export function validateLayout(raw: unknown): WorkflowLayout | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    fail('A workflow layout must be an object with a nodes list.');
  }
  const source = raw as Record<string, unknown>;
  const unknownKeys = Object.keys(source).filter((key) => key !== 'nodes');
  if (unknownKeys.length > 0) {
    fail(`A workflow layout has no field named "${unknownKeys[0]}".`, { field: unknownKeys[0] });
  }
  const rawNodes = source.nodes;
  if (!Array.isArray(rawNodes)) fail('A workflow layout needs a nodes list.');
  if (rawNodes.length > DEFINITION_LIMITS.maxSteps) {
    fail(`A workflow layout can hold at most ${DEFINITION_LIMITS.maxSteps} nodes.`);
  }

  const nodes: WorkflowLayoutNode[] = [];
  const seen = new Set<string>();
  for (const [index, rawNode] of rawNodes.entries()) {
    if (typeof rawNode !== 'object' || rawNode === null || Array.isArray(rawNode)) {
      fail(`Layout node ${index + 1} must be an object.`);
    }
    const node = rawNode as Record<string, unknown>;
    for (const key of Object.keys(node)) {
      if (!['id', 'x', 'y', 'label'].includes(key)) {
        fail(`Layout node ${index + 1} has no field named "${key}".`, { field: key });
      }
    }
    const id = node.id;
    if (typeof id !== 'string' || !STEP_ID.test(id)) {
      fail(`Layout node ${index + 1} needs a step id.`);
    }
    if (seen.has(id)) fail(`Two layout nodes share the id "${id}".`, { step: id });
    const x = node.x;
    const y = node.y;
    for (const [axis, value] of [
      ['x', x],
      ['y', y],
    ] as const) {
      if (
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        Math.abs(value) > DEFINITION_LIMITS.maxCoordinate
      ) {
        fail(`Layout node "${id}" needs a finite ${axis} position.`, { step: id, field: axis });
      }
    }
    const label = node.label;
    if (label !== undefined && label !== null) {
      if (typeof label !== 'string' || label.length > DEFINITION_LIMITS.maxLabelLength) {
        fail(`Layout node "${id}" has a label that is too long.`, { step: id, field: 'label' });
      }
      if (looksLikeSecret(label)) {
        throw new WorkflowError(
          'WORKFLOW_SECRET_REJECTED',
          `Layout node "${id}" has a label that looks like a credential.`,
          { step: id },
        );
      }
    }
    seen.add(id);
    nodes.push(
      typeof label === 'string' && label.trim() !== ''
        ? { id, x: x as number, y: y as number, label: label.trim() }
        : { id, x: x as number, y: y as number },
    );
  }
  return { nodes };
}

/** Drops a position for a node that is not in this workflow. */
function withLayout(layout: WorkflowLayout, steps: readonly WorkflowStep[]): WorkflowLayout {
  const ids = new Set(steps.map((step) => step.id));
  const nodes = layout.nodes.filter((node) => ids.has(node.id));
  return nodes.length === 0 ? { nodes: [] } : { nodes };
}

/** The ids a definition touches, for an audit line that carries no values. */
export function definitionSummary(definition: WorkflowDefinition): {
  readonly stepCount: number;
  readonly actions: readonly string[];
} {
  const actions: string[] = [];
  for (const step of definition.steps) {
    if (!actions.includes(step.action)) actions.push(step.action);
  }
  return { stepCount: definition.steps.length, actions };
}

/** Names and descriptions are stored text, and never a credential. */
export function validateWorkflowText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string') {
    throw new WorkflowError('WORKFLOW_INVALID_REQUEST', `A workflow needs a ${field}.`);
  }
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length === 0) {
    throw new WorkflowError('WORKFLOW_INVALID_REQUEST', `A workflow needs a ${field}.`);
  }
  if (text.length > maxLength) {
    throw new WorkflowError(
      'WORKFLOW_INVALID_REQUEST',
      `The ${field} must be at most ${maxLength} characters.`,
    );
  }
  if (looksLikeSecret(text)) {
    throw new WorkflowError(
      'WORKFLOW_SECRET_REJECTED',
      `The ${field} looks like it contains a credential. Workflows never store secrets.`,
      { field },
    );
  }
  return text;
}
