/**
 * Browser activity vocabulary (Step 81, Slice 3A).
 *
 * The property under test is not that a list is long enough. It is that browser activity can be
 * recorded in the Step 80 stream without turning monitoring into a copy of the page: a host may
 * be stored, a URL may not; a risk level may be stored, a form value may not.
 */
import { describe, expect, it } from 'vitest';

import {
  ACTIVITY_EVENT_TYPES,
  BROWSER_ACTIVITY_EVENT_TYPES,
  browserTargetMetadata,
  isActivityEventType,
  isBrowserActivityEventType,
  redactActivityMetadata,
  toActivityRecords,
  type EngineActivityEvent,
} from './activity.js';

const OWNER = 'owner_a';
const RUN = 'browser_run_1';

function engineEvent(overrides: Partial<EngineActivityEvent> = {}): EngineActivityEvent {
  return {
    schema_version: '1',
    event_id: `${RUN}:1`,
    orchestration_id: RUN,
    correlation_id: 'corr_1',
    sequence: 1,
    type: 'browser.navigation.completed',
    at: '2026-12-26T10:00:00.000Z',
    metadata: {},
    ...overrides,
  };
}

describe('browser activity vocabulary', () => {
  it('accepts every browser event type', () => {
    for (const type of BROWSER_ACTIVITY_EVENT_TYPES) {
      expect(isActivityEventType(type)).toBe(true);
      expect(isBrowserActivityEventType(type)).toBe(true);
    }
  });

  it('keeps the browser subset inside the closed vocabulary', () => {
    const all = new Set<string>(ACTIVITY_EVENT_TYPES);
    for (const type of BROWSER_ACTIVITY_EVENT_TYPES) {
      expect(all.has(type)).toBe(true);
    }
    expect(new Set(BROWSER_ACTIVITY_EVENT_TYPES).size).toBe(BROWSER_ACTIVITY_EVENT_TYPES.length);
  });

  it('rejects an event type nobody declared', () => {
    expect(isActivityEventType('browser.element.hovered')).toBe(false);
    expect(isActivityEventType('browser')).toBe(false);
    expect(isActivityEventType('')).toBe(false);
    expect(isBrowserActivityEventType('agent.started')).toBe(false);
  });

  it('leaves the pre-existing event types working', () => {
    for (const type of ['orchestration.created', 'agent.failed', 'credits.committed']) {
      expect(isActivityEventType(type)).toBe(true);
      expect(isBrowserActivityEventType(type)).toBe(false);
    }
  });

  it('reuses the approval trio rather than inventing a browser one', () => {
    expect(isActivityEventType('approval.requested')).toBe(true);
    expect(isActivityEventType('approval.granted')).toBe(true);
    expect(isActivityEventType('approval.rejected')).toBe(true);
    expect(isBrowserActivityEventType('approval.requested')).toBe(false);
  });
});

describe('browser activity privacy', () => {
  it('stores only the host of a URL, never its path or query', () => {
    const metadata = browserTargetMetadata(
      'https://shop.example.com/account/reset?token=secret-token&email=someone@example.com',
    );
    expect(metadata).toEqual({
      scheme: 'https',
      host: 'shop.example.com',
      path_length: '/account/reset'.length,
      query_present: true,
    });
    expect(JSON.stringify(metadata)).not.toContain('secret-token');
    expect(JSON.stringify(metadata)).not.toContain('someone@example.com');
  });

  it('drops credentials embedded in a URL', () => {
    const metadata = browserTargetMetadata('https://user:password@example.com/x');
    expect(metadata['host']).toBe('example.com');
    expect(JSON.stringify(metadata)).not.toContain('password');
  });

  it('does not pretend a non-http scheme has a host', () => {
    expect(browserTargetMetadata('file:///etc/passwd')).toEqual({ scheme: 'file' });
    expect(browserTargetMetadata('not a url')).toEqual({ scheme: 'invalid' });
    expect(browserTargetMetadata(null)).toEqual({});
  });

  it('drops page content, form values, cookies and headers from metadata', () => {
    const cleaned = redactActivityMetadata({
      session_id: 'session_1',
      action: 'browser.form.fill',
      risk: 'critical',
      host: 'shop.example.com',
      page_html: '<html><body>private</body></html>',
      page_text: 'private page words',
      password: 'hunter2',
      form_values: '{"email":"someone@example.com"}',
      cookies: 'session=abc123',
      authorization: 'Bearer abcdefghijkl',
      file_contents: 'binary',
      url: 'https://shop.example.com/?token=secret-token',
    });

    expect(cleaned).toEqual({
      session_id: 'session_1',
      action: 'browser.form.fill',
      risk: 'critical',
      host: 'shop.example.com',
    });
    const serialised = JSON.stringify(cleaned);
    for (const forbidden of [
      'private',
      'hunter2',
      'someone@example.com',
      'abc123',
      'secret-token',
    ]) {
      expect(serialised).not.toContain(forbidden);
    }
  });

  it('redacts a credential that hides inside an allowed key', () => {
    const cleaned = redactActivityMetadata({ reason: 'used api_key: sk-live-abcdef123456' });
    expect(cleaned['reason']).toBe('[redacted]');
  });

  it('records a browser event with safe metadata only', () => {
    const records = toActivityRecords({
      ownerRef: OWNER,
      orchestrationId: RUN,
      events: [
        engineEvent({
          metadata: {
            session_id: 'session_1',
            action: 'browser.navigate',
            host: 'shop.example.com',
            page_html: '<html>private</html>',
          },
        }),
      ],
    });

    expect(records).toHaveLength(1);
    expect(records[0]?.type).toBe('browser.navigation.completed');
    expect(records[0]?.ownerRef).toBe(OWNER);
    expect(records[0]?.metadata).toEqual({
      session_id: 'session_1',
      action: 'browser.navigate',
      host: 'shop.example.com',
    });
  });

  it('drops a browser event whose type was never declared', () => {
    const records = toActivityRecords({
      ownerRef: OWNER,
      orchestrationId: RUN,
      events: [engineEvent({ type: 'browser.element.hovered' })],
    });
    expect(records).toEqual([]);
  });

  it('keeps browser events in sequence order with their correlation id', () => {
    const records = toActivityRecords({
      ownerRef: OWNER,
      orchestrationId: RUN,
      events: [
        engineEvent({ sequence: 3, type: 'browser.session.closed' }),
        engineEvent({ sequence: 1, type: 'browser.session.created' }),
        engineEvent({ sequence: 2, type: 'browser.navigation.completed' }),
      ],
    });
    expect(records.map((record) => record.sequence)).toEqual([1, 2, 3]);
    expect(records.map((record) => record.type)).toEqual([
      'browser.session.created',
      'browser.navigation.completed',
      'browser.session.closed',
    ]);
    expect(records.every((record) => record.correlationId === 'corr_1')).toBe(true);
  });

  it('carries a duration and a stable error code through a refusal', () => {
    const records = toActivityRecords({
      ownerRef: OWNER,
      orchestrationId: RUN,
      events: [
        engineEvent({
          type: 'browser.policy.refused',
          duration_ms: 12,
          error_code: 'BROWSER_PRIVATE_NETWORK_REFUSED',
          metadata: { host: '169.254.169.254' },
        }),
      ],
    });
    expect(records[0]?.durationMs).toBe(12);
    expect(records[0]?.errorCode).toBe('BROWSER_PRIVATE_NETWORK_REFUSED');
  });
});
