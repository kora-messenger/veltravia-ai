/**
 * Alerts (Step 80).
 *
 * The tests that matter: a condition below its threshold says nothing, the same condition inside
 * its cooldown is not raised twice, and every candidate carries the numbers it came from.
 */
import { describe, expect, it } from 'vitest';

import { countSuppressed, DEFAULT_THRESHOLDS, evaluateAlerts } from './alerts.js';

const NOW = '2026-12-25T08:00:00.000Z';

function run(id: string, status: string, minutesAgo: number, durationMinutes: number | null) {
  const created = new Date(Date.parse(NOW) - minutesAgo * 60_000).toISOString();
  return {
    id,
    status,
    createdAt: created,
    finishedAt:
      durationMinutes === null
        ? null
        : new Date(Date.parse(created) + durationMinutes * 60_000).toISOString(),
  };
}

function task(agentId: string, status: string, attempt = 1, error: string | null = null) {
  return { orchestrationId: 'orch_1', agentId, status, attempt, error };
}

const HEALTHY = { engineConfigured: true, engineReachable: true, providerConfigured: true };

describe('evaluateAlerts', () => {
  it('says nothing when nothing crossed a threshold', () => {
    const candidates = evaluateAlerts({
      now: NOW,
      runs: [run('orch_1', 'completed', 5, 2)],
      tasks: [task('research', 'completed')],
      health: HEALTHY,
    });
    expect(candidates).toEqual([]);
  });

  it('raises an orchestration failure alert once failures reach the threshold', () => {
    const candidates = evaluateAlerts({
      now: NOW,
      runs: [run('a', 'failed', 10, 1), run('b', 'failed', 9, 1), run('c', 'failed', 8, 1)],
      tasks: [],
      health: HEALTHY,
    });
    const failure = candidates.find((entry) => entry.type === 'orchestration_failure');
    expect(failure?.metadata['failures']).toBe(3);
    expect(failure?.severity).toBe('critical');
  });

  it('ignores failures older than the window', () => {
    const candidates = evaluateAlerts({
      now: NOW,
      runs: [run('a', 'failed', 600, 1), run('b', 'failed', 590, 1), run('c', 'failed', 580, 1)],
      tasks: [],
      health: HEALTHY,
    });
    expect(candidates.some((entry) => entry.type === 'orchestration_failure')).toBe(false);
  });

  it('raises an agent failure streak per agent, not in aggregate', () => {
    const candidates = evaluateAlerts({
      now: NOW,
      runs: [],
      tasks: [
        task('coding', 'failed'),
        task('coding', 'failed'),
        task('coding', 'failed'),
        task('writing', 'failed'),
      ],
      health: HEALTHY,
    });
    const streak = candidates.filter((entry) => entry.type === 'agent_failure_streak');
    expect(streak).toHaveLength(1);
    expect(streak[0]?.dedupeKey).toBe('agent_failure_streak:coding');
  });

  it('raises retry exhaustion only for failures after a retry', () => {
    const withRetry = evaluateAlerts({
      now: NOW,
      runs: [],
      tasks: [task('coding', 'failed', 2, 'ProviderUnavailable')],
      health: HEALTHY,
    });
    expect(withRetry.some((entry) => entry.type === 'retry_exhausted')).toBe(true);

    const firstTry = evaluateAlerts({
      now: NOW,
      runs: [],
      tasks: [task('coding', 'failed', 1, 'ProviderUnavailable')],
      health: HEALTHY,
    });
    expect(firstTry.some((entry) => entry.type === 'retry_exhausted')).toBe(false);
  });

  it('raises a slow orchestration with the measured duration', () => {
    const candidates = evaluateAlerts({
      now: NOW,
      runs: [run('orch_slow', 'completed', 30, 25)],
      tasks: [],
      health: HEALTHY,
    });
    const slow = candidates.find((entry) => entry.type === 'slow_orchestration');
    expect(slow?.metadata['duration_ms']).toBe(25 * 60_000);
    expect(slow?.dedupeKey).toBe('slow_orchestration:orch_slow');
  });

  it('does not measure a run that has not finished', () => {
    const candidates = evaluateAlerts({
      now: NOW,
      runs: [run('orch_open', 'running', 60, null)],
      tasks: [],
      health: HEALTHY,
    });
    expect(candidates.some((entry) => entry.type === 'slow_orchestration')).toBe(false);
  });

  it('raises an engine alert when the engine is configured but unreachable', () => {
    const candidates = evaluateAlerts({
      now: NOW,
      runs: [],
      tasks: [],
      health: { engineConfigured: true, engineReachable: false, providerConfigured: true },
    });
    expect(candidates.some((entry) => entry.type === 'engine_unreachable')).toBe(true);
  });

  it('does not blame the engine when nothing is configured', () => {
    const candidates = evaluateAlerts({
      now: NOW,
      runs: [],
      tasks: [],
      health: { engineConfigured: false, engineReachable: null, providerConfigured: true },
    });
    expect(candidates.some((entry) => entry.type === 'engine_unreachable')).toBe(false);
  });

  it('says the provider is unavailable when none is configured', () => {
    const candidates = evaluateAlerts({
      now: NOW,
      runs: [],
      tasks: [],
      health: { engineConfigured: true, engineReachable: true, providerConfigured: false },
    });
    expect(candidates.some((entry) => entry.type === 'provider_unavailable')).toBe(true);
  });

  it('suppresses a candidate still inside its cooldown', () => {
    const candidates = evaluateAlerts({
      now: NOW,
      runs: [],
      tasks: [],
      health: { engineConfigured: true, engineReachable: true, providerConfigured: false },
      open: [
        {
          id: 'alert_1',
          ownerRef: 'acct_owner',
          type: 'provider_unavailable',
          severity: 'warning',
          dedupeKey: 'provider_unavailable',
          message: 'No model provider is configured.',
          metadata: {},
          status: 'open',
          occurrences: 2,
          firstSeenAt: new Date(Date.parse(NOW) - 10 * 60_000).toISOString(),
          lastSeenAt: new Date(Date.parse(NOW) - 5 * 60_000).toISOString(),
          acknowledgedAt: null,
        },
      ],
    });
    expect(candidates).toEqual([]);
  });

  it('raises again once the cooldown has passed', () => {
    const candidates = evaluateAlerts({
      now: NOW,
      runs: [],
      tasks: [],
      health: { engineConfigured: true, engineReachable: true, providerConfigured: false },
      open: [
        {
          id: 'alert_1',
          ownerRef: 'acct_owner',
          type: 'provider_unavailable',
          severity: 'warning',
          dedupeKey: 'provider_unavailable',
          message: 'No model provider is configured.',
          metadata: {},
          status: 'acknowledged',
          occurrences: 1,
          firstSeenAt: new Date(Date.parse(NOW) - 120 * 60_000).toISOString(),
          lastSeenAt: new Date(Date.parse(NOW) - 90 * 60_000).toISOString(),
          acknowledgedAt: new Date(Date.parse(NOW) - 90 * 60_000).toISOString(),
        },
      ],
    });
    expect(candidates.some((entry) => entry.type === 'provider_unavailable')).toBe(true);
  });

  it('honours a custom threshold', () => {
    const candidates = evaluateAlerts({
      now: NOW,
      thresholds: { agentFailureStreak: 2 },
      runs: [],
      tasks: [task('coding', 'failed'), task('coding', 'failed')],
      health: HEALTHY,
    });
    expect(candidates.some((entry) => entry.type === 'agent_failure_streak')).toBe(true);
  });

  it('counts what the cooldown suppressed', () => {
    const open = [
      {
        id: 'alert_1',
        ownerRef: 'acct_owner',
        type: 'provider_unavailable' as const,
        severity: 'warning' as const,
        dedupeKey: 'provider_unavailable',
        message: 'x',
        metadata: {},
        status: 'open' as const,
        occurrences: 1,
        firstSeenAt: NOW,
        lastSeenAt: new Date().toISOString(),
        acknowledgedAt: null,
      },
    ];
    const suppressed = countSuppressed(
      [
        {
          type: 'provider_unavailable',
          severity: 'warning',
          dedupeKey: 'provider_unavailable',
          message: 'x',
          metadata: {},
        },
      ],
      open,
    );
    expect(suppressed).toBe(1);
  });

  it('keeps a sensible default cooldown', () => {
    expect(DEFAULT_THRESHOLDS.cooldownMinutes).toBeGreaterThan(0);
    expect(DEFAULT_THRESHOLDS.failureCount).toBeGreaterThan(1);
  });
});
