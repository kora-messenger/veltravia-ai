/**
 * Capability-based tool authorization (Step 79).
 *
 * Three sets, and the rule is that each must be a subset of the one before it:
 *
 *   agent declaration  ⊆  caller allowance  ⊆  platform catalogue
 *
 * A sub-agent cannot expand its own permissions, because nothing in the plan can name a tool
 * that the caller did not allow; the worst a compromised plan can do is ask for less. Tools
 * that change something outside the orchestration are marked as needing approval, and the
 * platform refuses to execute them until the owner's consent is on record (Step 46).
 */

import {
  AGENT_TOOL_CATALOGUE,
  APPROVAL_REQUIRED_TOOLS,
  type AgentDescriptor,
  type AgentTool,
  type DelegatedTask,
} from './types.js';

export interface AuthorizationInput {
  readonly tasks: readonly DelegatedTask[];
  readonly descriptors: readonly AgentDescriptor[];
  readonly allowedTools: readonly AgentTool[];
}

export interface AuthorizationDecision {
  readonly tasks: readonly DelegatedTask[];
  readonly withheld: readonly {
    readonly taskId: string;
    readonly tool: string;
    readonly reason: string;
  }[];
  readonly approvals: readonly {
    readonly taskId: string;
    readonly agentId: string;
    readonly tool: AgentTool;
    readonly reason: string;
  }[];
  readonly refused: readonly { readonly code: string; readonly message: string }[];
}

export function authorizeDelegation(input: AuthorizationInput): AuthorizationDecision {
  const catalogue = new Set<string>(AGENT_TOOL_CATALOGUE);
  const allowance = new Set<string>(input.allowedTools);
  const descriptors = new Map(input.descriptors.map((descriptor) => [descriptor.id, descriptor]));
  const withheld: { taskId: string; tool: string; reason: string }[] = [];
  const approvals: {
    taskId: string;
    agentId: string;
    tool: AgentTool;
    reason: string;
  }[] = [];
  const refused: { code: string; message: string }[] = [];
  const tasks: DelegatedTask[] = [];

  for (const task of input.tasks) {
    const descriptor = descriptors.get(task.agentId);
    if (descriptor === undefined) {
      refused.push({
        code: 'AGENT_UNKNOWN',
        message: `Task ${task.id} names agent ${task.agentId}, which this platform does not know.`,
      });
      continue;
    }
    if (!descriptor.available) {
      refused.push({
        code: 'AGENT_UNAVAILABLE',
        message: `Agent ${task.agentId} is not available, and no stand-in will be used.`,
      });
      continue;
    }
    const declared = new Set<string>(descriptor.tools);
    const granted: AgentTool[] = [];
    for (const tool of task.requiredTools) {
      if (!catalogue.has(tool)) {
        withheld.push({ taskId: task.id, tool, reason: 'not in the platform tool catalogue' });
        continue;
      }
      if (!allowance.has(tool)) {
        withheld.push({ taskId: task.id, tool, reason: 'the caller did not allow this tool' });
        continue;
      }
      if (!declared.has(tool)) {
        withheld.push({
          taskId: task.id,
          tool,
          reason: `agent ${task.agentId} does not declare it`,
        });
        continue;
      }
      granted.push(tool);
    }
    const needsApproval = granted.filter((tool) => APPROVAL_REQUIRED_TOOLS.includes(tool));
    for (const tool of needsApproval) {
      approvals.push({
        taskId: task.id,
        agentId: task.agentId,
        tool,
        reason: 'This tool changes the project or runs code, so it needs your approval.',
      });
    }
    tasks.push({
      ...task,
      requiredTools: granted,
      requiresApproval: needsApproval.length > 0,
    });
  }

  return { tasks, withheld, approvals, refused };
}

/**
 * Re-check immediately before a side effect. Authorization decided at planning time is
 * evidence about the past; this is the check that matters at the moment of acting.
 */
export function revalidateTaskExecution(input: {
  readonly task: DelegatedTask;
  readonly descriptor: AgentDescriptor;
  readonly allowedTools: readonly AgentTool[];
  readonly approvedTools: readonly AgentTool[];
}): { readonly ok: boolean; readonly reason: string | null } {
  if (!input.descriptor.available) {
    return { ok: false, reason: `Agent ${input.descriptor.id} is no longer available.` };
  }
  const allowance = new Set<string>(input.allowedTools);
  const approved = new Set<string>(input.approvedTools);
  for (const tool of input.task.requiredTools) {
    if (!allowance.has(tool)) {
      return { ok: false, reason: `Tool ${tool} is no longer allowed for this request.` };
    }
    if (!input.descriptor.tools.includes(tool)) {
      return { ok: false, reason: `Agent ${input.descriptor.id} no longer declares ${tool}.` };
    }
    if (APPROVAL_REQUIRED_TOOLS.includes(tool) && !approved.has(tool)) {
      return { ok: false, reason: `Tool ${tool} needs the owner's approval before it runs.` };
    }
  }
  return { ok: true, reason: null };
}
