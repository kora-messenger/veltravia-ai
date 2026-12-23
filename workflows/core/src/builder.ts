/**
 * The visual builder's model (Step 73).
 *
 * The engine executes an ordered list of steps with backwards-only dependencies.
 * A canvas is the opposite shape: nodes in arbitrary places, joined by lines. This
 * module is the bridge, and it is the only bridge - the builder never invents an
 * execution format, it linearises the graph into exactly the definition Step 72
 * already validates, then hands it to the same persistence path.
 *
 * Everything here is pure. No store, no clock, no I/O, so a screen can run it on
 * every keystroke and the server can run it on the same input to check the answer.
 */
import type { WorkflowActionRegistry } from './actions.js';
import { DEFINITION_LIMITS, validateDefinition } from './definition.js';
import { WorkflowError } from './errors.js';
import { looksLikeSecret } from './redaction.js';
import type { WorkflowDefinition, WorkflowLayoutNode, WorkflowStep } from './types.js';

export interface BuilderPosition {
  readonly x: number;
  readonly y: number;
}

export interface BuilderNode {
  readonly id: string;
  /** A registered action id. The builder cannot introduce one the engine lacks. */
  readonly action: string;
  /** An owner-chosen name for this step, or null to use the action's title. */
  readonly label: string | null;
  /** Untrusted while editing: analysed, never executed as-is. */
  readonly input: Readonly<Record<string, unknown>>;
  readonly position: BuilderPosition;
}

export interface BuilderEdge {
  readonly from: string;
  readonly to: string;
}

export interface BuilderGraph {
  readonly nodes: readonly BuilderNode[];
  readonly edges: readonly BuilderEdge[];
}

export type BuilderIssueCode =
  | 'empty_workflow'
  | 'too_many_steps'
  | 'unknown_action'
  | 'action_unavailable'
  | 'missing_input'
  | 'unknown_input_field'
  | 'invalid_input_type'
  | 'invalid_input_value'
  | 'secret_shaped_input'
  | 'self_connection'
  | 'duplicate_connection'
  | 'unknown_node_connection'
  | 'cycle'
  | 'unreachable_node'
  | 'isolated_node'
  | 'too_many_dependencies';

export interface BuilderIssue {
  readonly code: BuilderIssueCode;
  readonly severity: 'error' | 'warning';
  /** The node the problem is on, when it is on one. */
  readonly nodeId: string | null;
  readonly field: string | null;
  readonly message: string;
  /** What the owner can do about it, in the same words the screen shows. */
  readonly fix: string;
}

export interface BuilderAnalysis {
  /** True only when the graph can be saved and run as it stands. */
  readonly executable: boolean;
  readonly issues: readonly BuilderIssue[];
  /** Execution order, or an empty list when the graph cannot be ordered. */
  readonly order: readonly string[];
  /** The definition that would be saved, or null when it cannot be built. */
  readonly definition: WorkflowDefinition | null;
}

export const BUILDER_LIMITS = {
  maxNodes: DEFINITION_LIMITS.maxSteps,
  maxLabelLength: DEFINITION_LIMITS.maxLabelLength,
  maxInputStringLength: 2_000,
  /** Canvas bounds. Large enough for a real workflow, small enough to store. */
  maxCoordinate: DEFINITION_LIMITS.maxCoordinate,
  nodeWidth: 220,
  nodeHeight: 96,
} as const;

interface FieldSpec {
  readonly name: string;
  readonly type: string;
  readonly required: boolean;
  readonly description?: string;
}

export function emptyGraph(): BuilderGraph {
  return { nodes: [], edges: [] };
}

/** A node id the step validator will accept, derived from the action. */
export function nextNodeId(graph: BuilderGraph, action: string): string {
  const tail = action.split('.').pop() ?? action;
  const base =
    tail
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^[^a-z]+/, '')
      .slice(0, DEFINITION_LIMITS.maxStepIdLength - 4) || 'step';
  const taken = new Set(graph.nodes.map((node) => node.id));
  if (!taken.has(base)) return base;
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

export function addNode(
  graph: BuilderGraph,
  action: string,
  registry: WorkflowActionRegistry,
  options: { readonly id?: string; readonly position?: BuilderPosition } = {},
): BuilderGraph {
  if (graph.nodes.length >= BUILDER_LIMITS.maxNodes) {
    throw new Error(`A workflow can hold at most ${BUILDER_LIMITS.maxNodes} steps.`);
  }
  if (registry.get(action) === null) {
    throw new Error(`There is no action called "${action}" here.`);
  }
  const id = options.id ?? nextNodeId(graph, action);
  if (graph.nodes.some((node) => node.id === id)) {
    throw new Error(`A step with the id "${id}" already exists.`);
  }
  // New nodes land under the last one, so a click never stacks two on one spot.
  const position =
    options.position ??
    (graph.nodes.length === 0
      ? { x: 40, y: 40 }
      : {
          x: 40,
          y: Math.max(...graph.nodes.map((node) => node.position.y)) + 140,
        });
  return {
    nodes: [
      ...graph.nodes,
      {
        id,
        action,
        label: null,
        input: defaultInputFor(registry, action),
        position: clampPosition(position),
      },
    ],
    edges: graph.edges,
  };
}

export function removeNode(graph: BuilderGraph, id: string): BuilderGraph {
  return {
    nodes: graph.nodes.filter((node) => node.id !== id),
    // A line to a node that no longer exists is not a line.
    edges: graph.edges.filter((edge) => edge.from !== id && edge.to !== id),
  };
}

export function moveNode(graph: BuilderGraph, id: string, position: BuilderPosition): BuilderGraph {
  return {
    nodes: graph.nodes.map((node) =>
      node.id === id ? { ...node, position: clampPosition(position) } : node,
    ),
    edges: graph.edges,
  };
}

export function renameNode(graph: BuilderGraph, id: string, label: string): BuilderGraph {
  const trimmed = label.trim().slice(0, BUILDER_LIMITS.maxLabelLength);
  return {
    nodes: graph.nodes.map((node) =>
      node.id === id ? { ...node, label: trimmed === '' ? null : trimmed } : node,
    ),
    edges: graph.edges,
  };
}

export function setNodeInput(
  graph: BuilderGraph,
  id: string,
  input: Readonly<Record<string, unknown>>,
): BuilderGraph {
  return {
    nodes: graph.nodes.map((node) => (node.id === id ? { ...node, input } : node)),
    edges: graph.edges,
  };
}

export function setNodeField(
  graph: BuilderGraph,
  id: string,
  field: string,
  value: unknown,
): BuilderGraph {
  const node = graph.nodes.find((candidate) => candidate.id === id);
  if (node === undefined) return graph;
  const next: Record<string, unknown> = { ...node.input };
  if (value === undefined || value === null || value === '') delete next[field];
  else next[field] = value;
  return setNodeInput(graph, id, next);
}

export function setNodeAction(
  graph: BuilderGraph,
  id: string,
  action: string,
  registry: WorkflowActionRegistry,
): BuilderGraph {
  if (registry.get(action) === null) {
    throw new Error(`There is no action called "${action}" here.`);
  }
  return {
    nodes: graph.nodes.map((node) =>
      node.id === id ? { ...node, action, input: defaultInputFor(registry, action) } : node,
    ),
    edges: graph.edges,
  };
}

export type ConnectResult =
  | { readonly ok: true; readonly graph: BuilderGraph }
  | { readonly ok: false; readonly issue: BuilderIssue };

/**
 * Connect one node to another.
 *
 * Refused at the point of the click, not only at save: a line that would create a
 * cycle or a duplicate is never drawn, so the canvas cannot show something the
 * engine would reject. The same checks run again in `analyseGraph`, which is what
 * the server calls, so a hand-made request gets the same answer.
 */
export function connect(graph: BuilderGraph, from: string, to: string): ConnectResult {
  const issue = connectionIssue(graph, from, to);
  if (issue !== null) return { ok: false, issue };
  return { ok: true, graph: { nodes: graph.nodes, edges: [...graph.edges, { from, to }] } };
}

export function connectionIssue(
  graph: BuilderGraph,
  from: string,
  to: string,
): BuilderIssue | null {
  const ids = new Set(graph.nodes.map((node) => node.id));
  if (!ids.has(from) || !ids.has(to)) {
    return issue(
      'unknown_node_connection',
      'error',
      null,
      null,
      'A connection names a step that is not in this workflow.',
      'Refresh the builder and try again.',
    );
  }
  if (from === to) {
    return issue(
      'self_connection',
      'error',
      from,
      null,
      `"${from}" cannot connect to itself.`,
      'Connect it to a different step.',
    );
  }
  if (graph.edges.some((edge) => edge.from === from && edge.to === to)) {
    return issue(
      'duplicate_connection',
      'error',
      to,
      null,
      `"${from}" is already connected to "${to}".`,
      'Remove the existing line instead of adding a second one.',
    );
  }
  if (graph.edges.some((edge) => edge.from === to && edge.to === from)) {
    return issue(
      'cycle',
      'error',
      to,
      null,
      `"${to}" already runs before "${from}", so this line would close a loop.`,
      'Remove the other line, or connect the steps the other way round.',
    );
  }
  // A longer path back to `from` is the same mistake one step further away.
  const path = findPath(graph, to, from);
  if (path !== null) {
    return issue(
      'cycle',
      'error',
      to,
      null,
      `This line would create a loop: ${[...path, from].join(' -> ')}.`,
      'A workflow runs in one direction, so remove one of the lines in that loop.',
    );
  }
  return null;
}

export function disconnect(graph: BuilderGraph, from: string, to: string): BuilderGraph {
  return {
    nodes: graph.nodes,
    edges: graph.edges.filter((edge) => !(edge.from === from && edge.to === to)),
  };
}

/** True when the graph has unsaved changes worth guarding. */
export function graphEquals(left: BuilderGraph, right: BuilderGraph): boolean {
  if (left.nodes.length !== right.nodes.length || left.edges.length !== right.edges.length) {
    return false;
  }
  const nodesMatch = left.nodes.every((node) => {
    const other = right.nodes.find((candidate) => candidate.id === node.id);
    return (
      other !== undefined &&
      other.action === node.action &&
      other.label === node.label &&
      other.position.x === node.position.x &&
      other.position.y === node.position.y &&
      JSON.stringify(other.input) === JSON.stringify(node.input)
    );
  });
  if (!nodesMatch) return false;
  return left.edges.every((edge) =>
    right.edges.some((candidate) => candidate.from === edge.from && candidate.to === edge.to),
  );
}

/**
 * Analyse a graph against the actions this process can run.
 *
 * This is the single validator: the screen calls it for indicators, the API calls
 * it to check a connection, and `toDefinition` refuses to build from a graph it
 * has not passed.
 */
export function analyseGraph(
  graph: BuilderGraph,
  registry: WorkflowActionRegistry,
): BuilderAnalysis {
  const issues: BuilderIssue[] = [];
  const ids = new Set<string>();

  if (graph.nodes.length === 0) {
    issues.push(
      issue(
        'empty_workflow',
        'error',
        null,
        null,
        'This workflow has no steps yet.',
        'Add a step from the actions list to begin.',
      ),
    );
  }
  if (graph.nodes.length > BUILDER_LIMITS.maxNodes) {
    issues.push(
      issue(
        'too_many_steps',
        'error',
        null,
        null,
        `A workflow can hold at most ${BUILDER_LIMITS.maxNodes} steps.`,
        'Remove a step or split the workflow in two.',
      ),
    );
  }

  for (const node of graph.nodes) {
    ids.add(node.id);
    if (!isFinitePosition(node.position)) {
      issues.push(
        issue(
          'invalid_input_value',
          'error',
          node.id,
          null,
          `"${node.id}" is outside the canvas.`,
          'Move the step back onto the canvas.',
        ),
      );
    }
    if (node.label !== null && looksLikeSecret(node.label)) {
      issues.push(
        issue(
          'secret_shaped_input',
          'error',
          node.id,
          'label',
          `The name of "${node.id}" looks like a credential.`,
          'Use a plain name such as "Check the storefront".',
        ),
      );
    }
    issues.push(...nodeIssues(node, registry));
  }

  const inbound = new Map<string, string[]>();
  for (const node of graph.nodes) inbound.set(node.id, []);
  const seenEdges = new Set<string>();
  for (const edge of graph.edges) {
    if (!ids.has(edge.from) || !ids.has(edge.to)) {
      issues.push(
        issue(
          'unknown_node_connection',
          'error',
          null,
          null,
          `A connection names "${!ids.has(edge.from) ? edge.from : edge.to}", which is not in this workflow.`,
          'Remove the line, or add the step it points at.',
        ),
      );
      continue;
    }
    if (edge.from === edge.to) {
      issues.push(
        issue(
          'self_connection',
          'error',
          edge.from,
          null,
          `"${edge.from}" connects to itself.`,
          'Remove the line and connect two different steps.',
        ),
      );
      continue;
    }
    const key = `${edge.from}->${edge.to}`;
    if (seenEdges.has(key)) {
      issues.push(
        issue(
          'duplicate_connection',
          'error',
          edge.to,
          null,
          `"${edge.from}" is connected to "${edge.to}" twice.`,
          'Remove one of the lines.',
        ),
      );
      continue;
    }
    seenEdges.add(key);
    inbound.get(edge.to)?.push(edge.from);
  }

  for (const node of graph.nodes) {
    const dependencies = inbound.get(node.id) ?? [];
    if (dependencies.length > DEFINITION_LIMITS.maxDependenciesPerStep) {
      issues.push(
        issue(
          'too_many_dependencies',
          'error',
          node.id,
          null,
          `"${node.id}" waits for ${dependencies.length} steps, and the limit is ${DEFINITION_LIMITS.maxDependenciesPerStep}.`,
          'Combine the earlier steps, or split the workflow in two.',
        ),
      );
    }
    if (
      graph.nodes.length > 1 &&
      dependencies.length === 0 &&
      !graph.edges.some((edge) => edge.from === node.id)
    ) {
      issues.push(
        issue(
          'isolated_node',
          'warning',
          node.id,
          null,
          `"${node.id}" is not connected to anything, so it runs on its own at the start.`,
          'Connect it to the step it should follow, or leave it as an independent first step.',
        ),
      );
    }
  }

  const order = topologicalOrder(graph);
  if (order === null) {
    const cycle = findCycle(graph);
    issues.push(
      issue(
        'cycle',
        'error',
        cycle?.[0] ?? null,
        null,
        cycle === null
          ? 'The steps form a loop, so the workflow could never finish.'
          : `The steps form a loop: ${[...cycle, cycle[0]].join(' -> ')}.`,
        'Remove one of the lines in the loop. A workflow runs in one direction.',
      ),
    );
  } else {
    for (const node of graph.nodes) {
      if (!order.includes(node.id)) {
        issues.push(
          issue(
            'unreachable_node',
            'error',
            node.id,
            null,
            `"${node.id}" can never run, because nothing leads to it.`,
            'Connect it to the flow, or remove it.',
          ),
        );
      }
    }
  }

  const hasError = issues.some((candidate) => candidate.severity === 'error');
  const definition = hasError || order === null ? null : buildDefinition(graph, order);
  return {
    executable: definition !== null,
    issues,
    order: order ?? [],
    definition,
  };
}

/** The definition this graph would save, or null when it is not executable. */
export function toDefinition(
  graph: BuilderGraph,
  registry: WorkflowActionRegistry,
): WorkflowDefinition {
  const analysis = analyseGraph(graph, registry);
  if (analysis.definition === null) {
    const first = analysis.issues.find((candidate) => candidate.severity === 'error');
    // A code, not just a sentence: the caller maps it to an HTTP status, and a
    // screen can point at the node the way the analysis does.
    throw new WorkflowError(
      'WORKFLOW_DEFINITION_INVALID',
      first?.message ?? 'This workflow cannot be saved as it stands.',
      first?.nodeId === null || first?.nodeId === undefined
        ? {}
        : { step: first.nodeId, ...(first.field === null ? {} : { field: first.field }) },
    );
  }
  // The engine's own validator has the final word, so a builder bug cannot reach
  // the database as a definition the engine would refuse.
  return validateDefinition(analysis.definition, registry);
}

/** A graph for a stored definition: saved positions where they exist, laid out otherwise. */
export function fromDefinition(definition: WorkflowDefinition): BuilderGraph {
  const saved = new Map<string, WorkflowLayoutNode>(
    (definition.layout?.nodes ?? []).map((node) => [node.id, node]),
  );
  const depth = depthOf(definition);
  const rows = new Map<number, number>();
  const nodes: BuilderNode[] = definition.steps.map((step, index) => {
    const level = depth.get(step.id) ?? 0;
    const row = rows.get(level) ?? 0;
    rows.set(level, row + 1);
    const position = saved.get(step.id);
    return {
      id: step.id,
      action: step.action,
      label: position?.label ?? null,
      input: { ...step.input },
      position:
        position === undefined
          ? { x: 40 + level * 280, y: 40 + row * 140 + index * 0 }
          : { x: position.x, y: position.y },
    };
  });
  return {
    nodes,
    edges: definition.steps.flatMap((step) =>
      step.dependsOn.map((dependency) => ({ from: dependency, to: step.id })),
    ),
  };
}

/* ----------------------------------------------------------------- internals */

function issue(
  code: BuilderIssueCode,
  severity: 'error' | 'warning',
  nodeId: string | null,
  field: string | null,
  message: string,
  fix: string,
): BuilderIssue {
  return { code, severity, nodeId, field, message, fix };
}

function fieldsOf(registry: WorkflowActionRegistry, action: string): readonly FieldSpec[] {
  const handler = registry.get(action);
  if (handler === null) return [];
  return (handler.descriptor.fields ?? []) as readonly FieldSpec[];
}

/**
 * A new node starts empty on purpose.
 *
 * Pre-filling an example would put a value in a step the owner never chose, and a
 * plausible-looking default is the easiest way to save a workflow that quietly
 * does the wrong thing. An empty field is reported as missing until it is filled.
 */
function defaultInputFor(
  _registry: WorkflowActionRegistry,
  _action: string,
): Record<string, unknown> {
  return {};
}

function clampPosition(position: BuilderPosition): BuilderPosition {
  const bound = BUILDER_LIMITS.maxCoordinate;
  const clamp = (value: number) =>
    Number.isFinite(value) ? Math.min(bound, Math.max(-bound, Math.round(value))) : 0;
  return { x: clamp(position.x), y: clamp(position.y) };
}

function isFinitePosition(position: BuilderPosition): boolean {
  return Number.isFinite(position.x) && Number.isFinite(position.y);
}

function nodeIssues(node: BuilderNode, registry: WorkflowActionRegistry): BuilderIssue[] {
  const issues: BuilderIssue[] = [];
  const handler = registry.get(node.action);
  if (handler === null) {
    issues.push(
      issue(
        'unknown_action',
        'error',
        node.id,
        'action',
        `"${node.id}" uses "${node.action}", which this deployment does not have.`,
        'Choose a different action for this step.',
      ),
    );
    return issues;
  }
  if (!handler.descriptor.available) {
    issues.push(
      issue(
        'action_unavailable',
        'error',
        node.id,
        'action',
        `"${node.id}" uses "${node.action}", which cannot run here${
          handler.descriptor.unavailableReason === null
            ? ''
            : `: ${handler.descriptor.unavailableReason}`
        }.`,
        'Choose an action that is available in this deployment.',
      ),
    );
    return issues;
  }

  const fields = fieldsOf(registry, node.action);
  const declared = new Set(fields.map((field) => field.name));
  for (const key of Object.keys(node.input)) {
    if (!declared.has(key)) {
      issues.push(
        issue(
          'unknown_input_field',
          'error',
          node.id,
          key,
          `"${node.id}" sets "${key}", which the action "${node.action}" does not take.`,
          `Remove "${key}" from this step.`,
        ),
      );
    }
  }

  for (const field of fields) {
    const value = node.input[field.name];
    const empty = value === undefined || value === null || value === '';
    if (empty) {
      if (field.required) {
        issues.push(
          issue(
            'missing_input',
            'error',
            node.id,
            field.name,
            `"${node.id}" needs a value for "${field.name}".`,
            field.description === undefined
              ? `Fill in "${field.name}".`
              : `Fill in "${field.name}": ${field.description}`,
          ),
        );
      }
      continue;
    }
    const wrongType =
      (field.type === 'string' && typeof value !== 'string') ||
      (field.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) ||
      (field.type === 'boolean' && typeof value !== 'boolean');
    if (wrongType) {
      issues.push(
        issue(
          'invalid_input_type',
          'error',
          node.id,
          field.name,
          `"${node.id}" needs "${field.name}" to be ${field.type === 'number' ? 'a number' : field.type === 'boolean' ? 'true or false' : 'text'}.`,
          `Change "${field.name}" to ${field.type === 'number' ? 'a number' : field.type === 'boolean' ? 'true or false' : 'text'}.`,
        ),
      );
      continue;
    }
    if (typeof value === 'string') {
      if (value.length > BUILDER_LIMITS.maxInputStringLength) {
        issues.push(
          issue(
            'invalid_input_value',
            'error',
            node.id,
            field.name,
            `"${field.name}" is longer than ${BUILDER_LIMITS.maxInputStringLength} characters.`,
            `Shorten "${field.name}".`,
          ),
        );
      } else if (looksLikeSecret(value)) {
        issues.push(
          issue(
            'secret_shaped_input',
            'error',
            node.id,
            field.name,
            `"${field.name}" looks like a credential, so it will not be stored.`,
            'Remove the key or token. Secrets belong in the connection settings, not in a step.',
          ),
        );
      }
    }
  }
  return issues;
}

/** Nodes reachable from a root, in a stable order. Null when the graph has a cycle. */
function topologicalOrder(graph: BuilderGraph): readonly string[] | null {
  const index = new Map(graph.nodes.map((node, position) => [node.id, position]));
  const inbound = new Map<string, number>();
  for (const node of graph.nodes) inbound.set(node.id, 0);
  for (const edge of graph.edges) {
    if (edge.from === edge.to || !index.has(edge.from) || !index.has(edge.to)) continue;
    inbound.set(edge.to, (inbound.get(edge.to) ?? 0) + 1);
  }
  const ready = graph.nodes
    .filter((node) => (inbound.get(node.id) ?? 0) === 0)
    .map((node) => node.id)
    .sort((left, right) => (index.get(left) ?? 0) - (index.get(right) ?? 0));

  const order: string[] = [];
  while (ready.length > 0) {
    const id = ready.shift() as string;
    order.push(id);
    const next: string[] = [];
    for (const edge of graph.edges) {
      if (edge.from !== id) continue;
      const remaining = (inbound.get(edge.to) ?? 0) - 1;
      inbound.set(edge.to, remaining);
      if (remaining === 0) next.push(edge.to);
    }
    for (const id of next.sort((left, right) => (index.get(left) ?? 0) - (index.get(right) ?? 0))) {
      if (!ready.includes(id)) ready.push(id);
    }
    ready.sort((left, right) => (index.get(left) ?? 0) - (index.get(right) ?? 0));
  }
  return order.length === graph.nodes.length ? order : null;
}

function adjacency(graph: BuilderGraph): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const node of graph.nodes) map.set(node.id, []);
  for (const edge of graph.edges) map.get(edge.from)?.push(edge.to);
  return map;
}

/** A path from `start` to `target`, or null. */
function findPath(graph: BuilderGraph, start: string, target: string): string[] | null {
  const map = adjacency(graph);
  const queue: string[][] = [[start]];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const path = queue.shift() as string[];
    const tail = path[path.length - 1] as string;
    if (tail === target) return path;
    if (seen.has(tail)) continue;
    seen.add(tail);
    for (const next of map.get(tail) ?? []) queue.push([...path, next]);
  }
  return null;
}

function findCycle(graph: BuilderGraph): string[] | null {
  const map = adjacency(graph);
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];

  function walk(id: string): string[] | null {
    state.set(id, 'visiting');
    stack.push(id);
    for (const next of map.get(id) ?? []) {
      const mark = state.get(next);
      if (mark === 'visiting') {
        const start = stack.indexOf(next);
        return stack.slice(start);
      }
      if (mark === undefined) {
        const found = walk(next);
        if (found !== null) return found;
      }
    }
    stack.pop();
    state.set(id, 'done');
    return null;
  }

  for (const node of graph.nodes) {
    if (state.get(node.id) === undefined) {
      const found = walk(node.id);
      if (found !== null) return found;
    }
  }
  return null;
}

/** Longest path from any root, used to lay out a graph that has no saved canvas. */
function depthOf(definition: WorkflowDefinition): Map<string, number> {
  const depth = new Map<string, number>();
  for (const step of definition.steps) {
    const parents = step.dependsOn
      .map((dependency) => depth.get(dependency) ?? 0)
      .filter((value) => Number.isFinite(value));
    depth.set(step.id, parents.length === 0 ? 0 : Math.max(...parents) + 1);
  }
  return depth;
}

function buildDefinition(graph: BuilderGraph, order: readonly string[]): WorkflowDefinition {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const steps: WorkflowStep[] = [];
  for (const id of order) {
    const node = byId.get(id);
    if (node === undefined) continue;
    const dependsOn = graph.edges
      .filter((edge) => edge.to === id && order.indexOf(edge.from) < order.indexOf(id))
      .map((edge) => edge.from);
    steps.push({ id: node.id, action: node.action, input: asInput(node.input), dependsOn });
  }
  const layout: WorkflowLayoutNode[] = order.flatMap((id) => {
    const node = byId.get(id);
    if (node === undefined) return [];
    return [
      node.label === null
        ? { id: node.id, x: node.position.x, y: node.position.y }
        : { id: node.id, x: node.position.x, y: node.position.y, label: node.label },
    ];
  });
  const definition: WorkflowDefinition = { steps };
  return { ...definition, layout: { nodes: layout } };
}

/**
 * Only the value kinds an action field can declare survive this, so a builder
 * payload cannot carry an object, an array or a function into a definition.
 */
function asInput(
  input: Readonly<Record<string, unknown>>,
): Record<string, string | number | boolean> {
  const result: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      result[key] = value;
    }
  }
  return result;
}
