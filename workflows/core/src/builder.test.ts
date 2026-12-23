/**
 * The builder's model (Step 73).
 *
 * The point of these tests is that the canvas cannot say something the engine
 * would refuse: every connection rule, every input rule and the order the graph
 * becomes is checked here, because this is the code both the screen and the API
 * run.
 */
import { describe, expect, it } from 'vitest';

import {
  addNode,
  analyseGraph,
  connect,
  connectionIssue,
  disconnect,
  emptyGraph,
  fromDefinition,
  graphEquals,
  moveNode,
  nextNodeId,
  removeNode,
  renameNode,
  setNodeField,
  toDefinition,
  type BuilderGraph,
} from './builder.js';
import { createActionRegistry, type WorkflowActionHandler } from './actions.js';
import { projectReadAction, runNoteAction } from './builtin-actions.js';
import { validateDefinition } from './definition.js';
import { WorkflowError } from './errors.js';

const offline: WorkflowActionHandler = {
  descriptor: {
    id: 'test.offline',
    title: 'Offline action',
    description: 'Registered but not runnable here.',
    permissions: [],
    fields: [],
    chargeable: false,
    available: false,
    unavailableReason: 'Its dependency is not connected.',
  },
  async run() {
    return {};
  },
};

const registry = createActionRegistry([
  runNoteAction(),
  projectReadAction({
    async getProject() {
      return null;
    },
  }),
  offline,
]);

function withNote(text: string): BuilderGraph {
  const one = addNode(emptyGraph(), 'run.note', registry);
  const id = one.nodes[0]?.id as string;
  return setNodeField(one, id, 'text', text);
}

describe('nodes', () => {
  it('adds a node with an id the engine accepts, and no invented input', () => {
    const graph = addNode(emptyGraph(), 'run.note', registry);
    expect(graph.nodes).toHaveLength(1);
    expect(graph.nodes[0]?.id).toBe('note');
    expect(graph.nodes[0]?.input).toEqual({});
    expect(graph.nodes[0]?.label).toBeNull();
  });

  it('derives a unique id when the same action is added twice', () => {
    const one = addNode(emptyGraph(), 'run.note', registry);
    const two = addNode(one, 'run.note', registry);
    expect(two.nodes.map((node) => node.id)).toEqual(['note', 'note-2']);
    expect(nextNodeId(two, 'project.read')).toBe('read');
  });

  it('refuses an action that is not registered', () => {
    expect(() => addNode(emptyGraph(), 'shell.exec', registry)).toThrow(/no action called/);
  });

  it('refuses more nodes than the engine allows', () => {
    let graph = emptyGraph();
    for (let index = 0; index < 25; index += 1) {
      graph = addNode(graph, 'run.note', registry);
    }
    expect(() => addNode(graph, 'run.note', registry)).toThrow(/at most 25/);
  });

  it('removes a node and every line that touched it', () => {
    const one = addNode(emptyGraph(), 'run.note', registry);
    const two = addNode(one, 'run.note', registry);
    const linked = connect(two, 'note', 'note-2');
    expect(linked.ok).toBe(true);
    if (!linked.ok) return;
    const removed = removeNode(linked.graph, 'note-2');
    expect(removed.nodes.map((node) => node.id)).toEqual(['note']);
    expect(removed.edges).toEqual([]);
  });

  it('renames and moves a node without touching anything else', () => {
    const graph = addNode(emptyGraph(), 'run.note', registry);
    const renamed = renameNode(graph, 'note', '  Check the storefront  ');
    expect(renamed.nodes[0]?.label).toBe('Check the storefront');
    const moved = moveNode(renamed, 'note', { x: 320, y: 200 });
    expect(moved.nodes[0]?.position).toEqual({ x: 320, y: 200 });
    expect(moved.nodes[0]?.label).toBe('Check the storefront');
  });

  it('keeps a position inside the canvas', () => {
    const graph = addNode(emptyGraph(), 'run.note', registry);
    const moved = moveNode(graph, 'note', { x: 10_000_000, y: Number.POSITIVE_INFINITY });
    expect(moved.nodes[0]?.position).toEqual({ x: 20_000, y: 0 });
  });
});

describe('connections', () => {
  function twoNodes(): BuilderGraph {
    return addNode(addNode(emptyGraph(), 'run.note', registry), 'run.note', registry);
  }

  it('connects two nodes', () => {
    const result = connect(twoNodes(), 'note', 'note-2');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.graph.edges).toEqual([{ from: 'note', to: 'note-2' }]);
  });

  it('refuses a node connected to itself', () => {
    const issue = connectionIssue(twoNodes(), 'note', 'note');
    expect(issue?.code).toBe('self_connection');
  });

  it('refuses the same line twice', () => {
    const once = connect(twoNodes(), 'note', 'note-2');
    if (!once.ok) throw new Error('setup failed');
    const again = connect(once.graph, 'note', 'note-2');
    expect(again.ok).toBe(false);
    if (again.ok) return;
    expect(again.issue.code).toBe('duplicate_connection');
  });

  it('refuses a line that closes a two-step loop', () => {
    const once = connect(twoNodes(), 'note', 'note-2');
    if (!once.ok) throw new Error('setup failed');
    const back = connect(once.graph, 'note-2', 'note');
    expect(back.ok).toBe(false);
    if (back.ok) return;
    expect(back.issue.code).toBe('cycle');
  });

  it('refuses a line that closes a longer loop and names it', () => {
    let graph = emptyGraph();
    graph = addNode(graph, 'run.note', registry);
    graph = addNode(graph, 'run.note', registry);
    graph = addNode(graph, 'run.note', registry);
    for (const [from, to] of [
      ['note', 'note-2'],
      ['note-2', 'note-3'],
    ] as const) {
      const step = connect(graph, from, to);
      if (!step.ok) throw new Error('setup failed');
      graph = step.graph;
    }
    const back = connect(graph, 'note-3', 'note');
    expect(back.ok).toBe(false);
    if (back.ok) return;
    expect(back.issue.code).toBe('cycle');
    expect(back.issue.message).toMatch(/note -> note-2 -> note-3|note-3 -> note/);
  });

  it('refuses a connection to a node that is not in the workflow', () => {
    expect(connectionIssue(twoNodes(), 'note', 'ghost')?.code).toBe('unknown_node_connection');
  });

  it('disconnects a line and leaves the nodes alone', () => {
    const once = connect(twoNodes(), 'note', 'note-2');
    if (!once.ok) throw new Error('setup failed');
    const cut = disconnect(once.graph, 'note', 'note-2');
    expect(cut.edges).toEqual([]);
    expect(cut.nodes).toHaveLength(2);
  });
});

describe('analysis', () => {
  it('reports an empty workflow as an error, not as executable', () => {
    const analysis = analyseGraph(emptyGraph(), registry);
    expect(analysis.executable).toBe(false);
    expect(analysis.issues.map((issue) => issue.code)).toContain('empty_workflow');
    expect(analysis.definition).toBeNull();
  });

  it('accepts a filled step and builds the definition the engine expects', () => {
    const analysis = analyseGraph(withNote('hello'), registry);
    expect(analysis.issues).toEqual([]);
    expect(analysis.executable).toBe(true);
    expect(analysis.order).toEqual(['note']);
    expect(analysis.definition?.steps).toEqual([
      { id: 'note', action: 'run.note', input: { text: 'hello' }, dependsOn: [] },
    ]);
    // The layout travels with the definition, so the canvas survives a reload.
    expect(analysis.definition?.layout?.nodes).toHaveLength(1);
  });

  it('reports a missing required input and says how to fix it', () => {
    const graph = addNode(emptyGraph(), 'run.note', registry);
    const analysis = analyseGraph(graph, registry);
    expect(analysis.executable).toBe(false);
    const missing = analysis.issues.find((issue) => issue.code === 'missing_input');
    expect(missing?.nodeId).toBe('note');
    expect(missing?.field).toBe('text');
    expect(missing?.fix).toMatch(/Fill in "text"/);
  });

  it('reports an unknown input field', () => {
    const graph = setNodeField(withNote('hi'), 'note', 'token', 'abc');
    const analysis = analyseGraph(graph, registry);
    expect(analysis.issues.map((issue) => issue.code)).toContain('unknown_input_field');
  });

  it('reports a wrong value type', () => {
    const graph = setNodeField(withNote('hi'), 'note', 'text', 42);
    const analysis = analyseGraph(graph, registry);
    expect(analysis.issues.map((issue) => issue.code)).toContain('invalid_input_type');
  });

  it('refuses credential-shaped input, in a value and in a name', () => {
    const inValue = setNodeField(withNote('hi'), 'note', 'text', 'sk-live-abcdef1234567890');
    expect(analyseGraph(inValue, registry).issues.map((issue) => issue.code)).toContain(
      'secret_shaped_input',
    );
    const inName = renameNode(withNote('hi'), 'note', 'token=abcdef123456');
    expect(analyseGraph(inName, registry).issues.map((issue) => issue.code)).toContain(
      'secret_shaped_input',
    );
  });

  it('reports an action this deployment cannot run', () => {
    const graph = addNode(emptyGraph(), 'test.offline', registry);
    const analysis = analyseGraph(graph, registry);
    const issue = analysis.issues.find((candidate) => candidate.code === 'action_unavailable');
    expect(issue?.nodeId).toBe('offline');
    expect(issue?.message).toMatch(/dependency is not connected/);
  });

  it('reports an action that is not registered at all', () => {
    const graph: BuilderGraph = {
      nodes: [
        {
          id: 'x',
          action: 'shell.exec',
          label: null,
          input: {},
          position: { x: 0, y: 0 },
        },
      ],
      edges: [],
    };
    expect(analyseGraph(graph, registry).issues.map((issue) => issue.code)).toContain(
      'unknown_action',
    );
  });

  it('warns about an isolated node but still accepts it', () => {
    let graph = addNode(emptyGraph(), 'run.note', registry);
    graph = addNode(graph, 'run.note', registry);
    graph = setNodeField(graph, 'note', 'text', 'one');
    graph = setNodeField(graph, 'note-2', 'text', 'two');
    const analysis = analyseGraph(graph, registry);
    expect(analysis.executable).toBe(true);
    expect(analysis.issues.every((issue) => issue.severity === 'warning')).toBe(true);
    expect(analysis.issues.map((issue) => issue.code)).toEqual(['isolated_node', 'isolated_node']);
  });

  it('orders a chain and carries the dependency through', () => {
    let graph = addNode(emptyGraph(), 'run.note', registry);
    graph = addNode(graph, 'run.note', registry);
    const linked = connect(graph, 'note', 'note-2');
    if (!linked.ok) throw new Error('setup failed');
    graph = setNodeField(
      setNodeField(linked.graph, 'note', 'text', 'one'),
      'note-2',
      'text',
      'two',
    );
    const analysis = analyseGraph(graph, registry);
    expect(analysis.order).toEqual(['note', 'note-2']);
    expect(analysis.definition?.steps[1]?.dependsOn).toEqual(['note']);
  });

  it('refuses a stored graph that already contains a loop', () => {
    const graph: BuilderGraph = {
      nodes: [
        {
          id: 'a',
          action: 'run.note',
          label: null,
          input: { text: 'a' },
          position: { x: 0, y: 0 },
        },
        {
          id: 'b',
          action: 'run.note',
          label: null,
          input: { text: 'b' },
          position: { x: 0, y: 0 },
        },
      ],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'a' },
      ],
    };
    const analysis = analyseGraph(graph, registry);
    expect(analysis.executable).toBe(false);
    expect(analysis.issues.map((issue) => issue.code)).toContain('cycle');
    expect(analysis.definition).toBeNull();
  });
});

describe('definition round trip', () => {
  it('builds a definition the engine validator accepts, and reads it back', () => {
    let graph = addNode(emptyGraph(), 'run.note', registry);
    graph = addNode(graph, 'run.note', registry);
    const linked = connect(graph, 'note', 'note-2');
    if (!linked.ok) throw new Error('setup failed');
    graph = setNodeField(
      setNodeField(linked.graph, 'note', 'text', 'one'),
      'note-2',
      'text',
      'two',
    );

    const definition = toDefinition(graph, registry);
    expect(() => validateDefinition(definition, registry)).not.toThrow();

    const back = fromDefinition(definition);
    expect(back.nodes.map((node) => node.id)).toEqual(['note', 'note-2']);
    expect(back.edges).toEqual([{ from: 'note', to: 'note-2' }]);
    expect(graphEquals(graph, back)).toBe(true);
  });

  it('lays out a definition that has no saved canvas', () => {
    const graph = fromDefinition({
      steps: [
        { id: 'a', action: 'run.note', input: { text: 'a' }, dependsOn: [] },
        { id: 'b', action: 'run.note', input: { text: 'b' }, dependsOn: ['a'] },
      ],
    });
    expect(graph.nodes[0]?.position.x).toBeLessThan(graph.nodes[1]?.position.x as number);
    expect(graph.nodes[0]?.position.y).toBe(40);
  });

  it('refuses to build a definition from a graph with an error', () => {
    expect(() => toDefinition(addNode(emptyGraph(), 'run.note', registry), registry)).toThrow(
      WorkflowError,
    );
  });

  it('never lets a nested value reach a step input', () => {
    const graph = setNodeField(withNote('hi'), 'note', 'text', { nested: true });
    const analysis = analyseGraph(graph, registry);
    expect(analysis.executable).toBe(false);
  });
});

describe('definition layout validation', () => {
  const steps = [{ id: 'note', action: 'run.note', input: { text: 'hi' }, dependsOn: [] }];

  it('accepts a layout that describes the workflow', () => {
    const definition = validateDefinition(
      { steps, layout: { nodes: [{ id: 'note', x: 10, y: 20, label: 'First' }] } },
      registry,
    );
    expect(definition.layout?.nodes).toEqual([{ id: 'note', x: 10, y: 20, label: 'First' }]);
  });

  it('accepts a definition with no layout', () => {
    expect(validateDefinition({ steps }, registry).layout).toBeUndefined();
  });

  it('drops a position for a node that does not exist', () => {
    const definition = validateDefinition(
      { steps, layout: { nodes: [{ id: 'ghost', x: 1, y: 2 }] } },
      registry,
    );
    expect(definition.layout?.nodes).toEqual([]);
  });

  it('refuses an unknown layout field', () => {
    expect(() => validateDefinition({ steps, layout: { nodes: [], extra: 1 } }, registry)).toThrow(
      /no field named "extra"/,
    );
  });

  it('refuses a non-finite position', () => {
    expect(() =>
      validateDefinition(
        { steps, layout: { nodes: [{ id: 'note', x: Number.POSITIVE_INFINITY, y: 0 }] } },
        registry,
      ),
    ).toThrow(/finite x position/);
  });

  it('refuses a credential-shaped label', () => {
    expect(() =>
      validateDefinition(
        {
          steps,
          layout: { nodes: [{ id: 'note', x: 0, y: 0, label: 'sk-live-abcdef1234567890' }] },
        },
        registry,
      ),
    ).toThrow(WorkflowError);
  });

  it('refuses a duplicate position', () => {
    expect(() =>
      validateDefinition(
        {
          steps,
          layout: {
            nodes: [
              { id: 'note', x: 0, y: 0 },
              { id: 'note', x: 1, y: 1 },
            ],
          },
        },
        registry,
      ),
    ).toThrow(/share the id/);
  });
});
