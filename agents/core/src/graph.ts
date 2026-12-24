/**
 * The delegation graph (Step 79).
 *
 * Delegation is a directed acyclic graph, and this module is where that is decided rather
 * than hoped for. Cycles, unknown dependencies, duplicate ids, depth beyond the limit and
 * too many agents are refused before anything is dispatched, so a malformed plan cannot
 * spend credits discovering it has no order.
 */

import { LimitError } from './limits.js';
import type { DelegatedTask, OrchestrationLimits } from './types.js';

export type GraphProblemCode =
  | 'DUPLICATE_TASK'
  | 'UNKNOWN_DEPENDENCY'
  | 'SELF_DEPENDENCY'
  | 'CYCLE'
  | 'DEPTH_LIMIT_REACHED'
  | 'AGENT_LIMIT_REACHED';

export interface GraphProblem {
  readonly code: GraphProblemCode;
  readonly message: string;
  readonly taskIds: readonly string[];
}

export interface DelegationGraph {
  readonly tasks: readonly DelegatedTask[];
  readonly order: readonly string[];
  readonly depth: number;
  readonly agentIds: readonly string[];
  readonly problems: readonly GraphProblem[];
}

/** Topological order with a deterministic tie-break, plus every structural problem found. */
export function buildDelegationGraph(
  tasks: readonly DelegatedTask[],
  limits: OrchestrationLimits,
): DelegationGraph {
  const problems: GraphProblem[] = [];
  const byId = new Map<string, DelegatedTask>();
  for (const task of tasks) {
    if (byId.has(task.id)) {
      problems.push({
        code: 'DUPLICATE_TASK',
        message: `Task ${task.id} appears more than once.`,
        taskIds: [task.id],
      });
      continue;
    }
    byId.set(task.id, task);
  }
  for (const task of tasks) {
    for (const dependency of task.dependsOn) {
      if (dependency === task.id) {
        problems.push({
          code: 'SELF_DEPENDENCY',
          message: `Task ${task.id} depends on itself.`,
          taskIds: [task.id],
        });
      } else if (!byId.has(dependency)) {
        problems.push({
          code: 'UNKNOWN_DEPENDENCY',
          message: `Task ${task.id} depends on ${dependency}, which is not in the plan.`,
          taskIds: [task.id, dependency],
        });
      }
    }
  }

  const order: string[] = [];
  const done = new Set<string>();
  const visiting = new Set<string>();
  const cycleTasks = new Set<string>();

  const visit = (taskId: string): void => {
    if (done.has(taskId) || cycleTasks.has(taskId)) return;
    if (visiting.has(taskId)) {
      cycleTasks.add(taskId);
      return;
    }
    const task = byId.get(taskId);
    if (task === undefined) return;
    visiting.add(taskId);
    for (const dependency of [...task.dependsOn].sort()) {
      if (byId.has(dependency)) visit(dependency);
    }
    visiting.delete(taskId);
    if (!cycleTasks.has(taskId)) {
      done.add(taskId);
      order.push(taskId);
    }
  };

  for (const taskId of [...byId.keys()].sort()) visit(taskId);

  if (cycleTasks.size > 0) {
    problems.push({
      code: 'CYCLE',
      message: `Delegation is circular: ${[...cycleTasks].sort().join(' -> ')}.`,
      taskIds: [...cycleTasks].sort(),
    });
  }

  const depth = depthOf(byId, cycleTasks);
  if (depth > limits.maxDepth) {
    problems.push({
      code: 'DEPTH_LIMIT_REACHED',
      message: `Delegation depth ${depth} exceeds the limit of ${limits.maxDepth}.`,
      taskIds: [],
    });
  }

  const agentIds = [...new Set(tasks.map((task) => task.agentId))].sort();
  if (agentIds.length > limits.maxAgents) {
    problems.push({
      code: 'AGENT_LIMIT_REACHED',
      message: `${agentIds.length} agents exceeds the limit of ${limits.maxAgents}.`,
      taskIds: [],
    });
  }

  return {
    tasks,
    order: cycleTasks.size > 0 ? [] : order,
    depth,
    agentIds,
    problems,
  };
}

function depthOf(
  byId: ReadonlyMap<string, DelegatedTask>,
  cycleTasks: ReadonlySet<string>,
): number {
  const memo = new Map<string, number>();
  const compute = (taskId: string, guard: ReadonlySet<string> = new Set()): number => {
    if (cycleTasks.has(taskId)) return 0;
    const cached = memo.get(taskId);
    if (cached !== undefined) return cached;
    if (guard.has(taskId)) return 0;
    const task = byId.get(taskId);
    if (task === undefined) return 0;
    const parents = task.dependsOn.filter((dependency) => byId.has(dependency));
    const value =
      parents.length === 0
        ? task.depth
        : Math.max(...parents.map((parent) => compute(parent, new Set([...guard, taskId]))));
    memo.set(taskId, value);
    return value;
  };
  let depth = 0;
  for (const taskId of byId.keys()) depth = Math.max(depth, compute(taskId));
  return depth;
}

/** Tasks whose dependencies have all finished successfully, in plan order. */
export function readyTasks(
  tasks: readonly DelegatedTask[],
  finished: Readonly<Record<string, 'completed' | 'failed' | 'cancelled' | 'skipped'>>,
): readonly DelegatedTask[] {
  return tasks.filter((task) => {
    if (finished[task.id] !== undefined) return false;
    return task.dependsOn.every((dependency) => finished[dependency] === 'completed');
  });
}

/** Tasks that can never run because something they need did not complete. */
export function blockedTasks(
  tasks: readonly DelegatedTask[],
  finished: Readonly<Record<string, 'completed' | 'failed' | 'cancelled' | 'skipped'>>,
): readonly DelegatedTask[] {
  return tasks.filter((task) => {
    if (finished[task.id] !== undefined) return false;
    return task.dependsOn.some((dependency) => {
      const status = finished[dependency];
      return status !== undefined && status !== 'completed';
    });
  });
}

export function assertValidGraph(graph: DelegationGraph): void {
  const blocking = graph.problems.filter(
    (problem) => problem.code !== 'AGENT_LIMIT_REACHED' || graph.agentIds.length > 0,
  );
  if (blocking.length > 0) {
    const first = blocking[0]!;
    throw new LimitError('maxDepth', `${first.code}: ${first.message}`);
  }
}
