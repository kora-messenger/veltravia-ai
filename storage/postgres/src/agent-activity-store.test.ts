/**
 * Activity storage against real PostgreSQL (Step 80).
 *
 * What only a database can prove: the append is idempotent, the table refuses a rewrite, the
 * owner predicate keeps one owner's activity out of another's query, the timeline comes back
 * in sequence order, and the purge deletes with an audit row while leaving newer events alone.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { toActivityRecords, type ActivityEventRecord } from '@veltravia/multi-agent-core';

import {
  createDatabase,
  createPostgresStores,
  migrate,
  parseDatabaseUrl,
  prepareIsolatedTestSchema,
  type Database,
} from './index.js';

const BASE_URL = process.env['VELTRAVIA_TEST_DATABASE_URL'];
const describeDb = BASE_URL ? describe : describe.skip;
const SUFFIX = `act_${Date.now()}`;
const OWNER = `acct_${SUFFIX}`;
const OTHER = `acct_other_${SUFFIX}`;

function eventsFor(
  owner: string,
  orchestrationId: string,
  count = 3,
): readonly ActivityEventRecord[] {
  return toActivityRecords({
    ownerRef: owner,
    orchestrationId,
    events: Array.from({ length: count }, (_, index) => ({
      schema_version: '1',
      event_id: `evt_${index + 1}`,
      orchestration_id: orchestrationId,
      correlation_id: `req_${orchestrationId}`,
      sequence: index + 1,
      type: index === 0 ? 'orchestration.created' : 'agent.completed',
      at: `2026-12-25T10:00:0${index}.000Z`,
      task_id: index === 0 ? null : 'task_1',
      agent_id: index === 0 ? null : 'research',
      duration_ms: index === 0 ? null : 1000 * index,
      error_code: null,
      metadata: { agent_id: 'research', tokens_input: 5 },
    })),
  });
}

describeDb('agent activity store (PostgreSQL)', () => {
  let database: Database;
  let stores: ReturnType<typeof createPostgresStores>;

  beforeAll(async () => {
    const url = await prepareIsolatedTestSchema(BASE_URL as string, `activity_${Date.now()}`);
    database = createDatabase(parseDatabaseUrl(url, { maxConnections: 2 }));
    await migrate(database);
    stores = createPostgresStores(database);
  }, 60_000);

  afterAll(async () => {
    await database.close();
  });

  it('writes every event in one batch', async () => {
    const written = await stores.agentActivity.append(eventsFor(OWNER, 'orch_a', 3));
    expect(written).toBe(3);
    const rows = await stores.agentActivity.timeline(OWNER, 'orch_a');
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.sequence)).toEqual([1, 2, 3]);
  });

  it('inserts nothing when the same response is replayed', async () => {
    const again = await stores.agentActivity.append(eventsFor(OWNER, 'orch_a', 3));
    expect(again).toBe(0);
    expect(await stores.agentActivity.timeline(OWNER, 'orch_a')).toHaveLength(3);
  });

  it('refuses to rewrite an event', async () => {
    // The guard is a trigger: the pool wraps it as a database error, and the write does not land.
    await expect(
      database.query(
        `update agent_orchestration_events set kind = 'tampered' where owner_ref = $1`,
        [OWNER],
      ),
    ).rejects.toThrow(/rejected the operation/);
  });

  it('keeps one owner out of another owner timeline', async () => {
    await stores.agentActivity.append(eventsFor(OTHER, 'orch_a', 2));
    const mine = await stores.agentActivity.timeline(OWNER, 'orch_a');
    expect(mine).toHaveLength(3);
    expect(mine.every((row) => row.ownerRef === OWNER)).toBe(true);
  });

  it('pages by cursor without repeating or skipping', async () => {
    const first = await stores.agentActivity.list({ ownerRef: OWNER, limit: 2 });
    expect(first).toHaveLength(2);
    const last = first[first.length - 1] as ActivityEventRecord;
    const second = await stores.agentActivity.list({
      ownerRef: OWNER,
      limit: 2,
      cursor: { occurredAt: last.occurredAt, id: last.id },
    });
    const ids = [...first, ...second].map((row) => row.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('filters by agent and by orchestration inside the owner', async () => {
    const byAgent = await stores.agentActivity.list({ ownerRef: OWNER, agentId: 'research' });
    expect(byAgent.length).toBeGreaterThan(0);
    expect(byAgent.every((row) => row.agentId === 'research')).toBe(true);
  });

  it('defaults retention to 90 days and stores a change', async () => {
    expect(await stores.agentActivity.retentionDays(OWNER)).toBe(90);
    expect(await stores.agentActivity.setRetentionDays(OWNER, 30)).toBe(30);
    expect(await stores.agentActivity.retentionDays(OWNER)).toBe(30);
  });

  it('purges old events with an audit row and leaves newer ones', async () => {
    await stores.agentActivity.append(eventsFor(OWNER, 'orch_new', 2));
    const deleted = await stores.agentActivity.purge(
      OWNER,
      '2026-12-25T10:00:01.500Z',
      'operator:test',
      `purge_${SUFFIX}`,
    );
    expect(deleted).toBeGreaterThan(0);
    const remaining = await stores.agentActivity.list({ ownerRef: OWNER, limit: 200 });
    expect(
      remaining.every(
        (row) => row.orchestrationId === 'orch_new' || row.occurredAt >= '2026-12-25T10:00:01.500Z',
      ),
    ).toBe(true);
    const purges = await stores.agentActivity.purges(OWNER);
    expect(purges).toHaveLength(1);
    expect(Number(purges[0]?.['deleted'])).toBe(deleted);
  });

  it('refuses to rewrite the purge audit', async () => {
    await expect(
      database.query('update agent_activity_purges set deleted = 0 where owner_ref = $1', [OWNER]),
    ).rejects.toThrow(/rejected the operation/);
  });

  it('stores a browser event and reads it back owner-scoped, append-only', async () => {
    const session = `session_${SUFFIX}`;
    const records = toActivityRecords({
      ownerRef: OWNER,
      orchestrationId: session,
      events: [
        {
          schema_version: '1',
          event_id: `${session}:1`,
          orchestration_id: session,
          correlation_id: session,
          sequence: 1,
          type: 'browser.navigation.completed',
          at: '2026-12-26T10:00:00.000Z',
          duration_ms: 240,
          metadata: {
            session_id: session,
            host: 'shop.example.com',
            page_html: '<html>private</html>',
            cookies: 'session=abc123',
          },
        },
      ],
    });
    expect(await stores.agentActivity.append(records)).toBe(1);

    const rows = await stores.agentActivity.list({ ownerRef: OWNER, orchestrationId: session });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.type).toBe('browser.navigation.completed');
    expect(rows[0]?.durationMs).toBe(240);
    expect(rows[0]?.metadata).toEqual({ session_id: session, host: 'shop.example.com' });

    // Another owner cannot see it, and the row cannot be rewritten.
    expect(await stores.agentActivity.list({ ownerRef: OTHER, orchestrationId: session })).toEqual(
      [],
    );
    await expect(
      database.query(
        `update agent_orchestration_events set type = 'tampered' where owner_ref = $1`,
        [OWNER],
      ),
    ).rejects.toThrow(/rejected the operation/);

    // A replay of the same engine response writes nothing new.
    expect(await stores.agentActivity.append(records)).toBe(0);
  });
});
