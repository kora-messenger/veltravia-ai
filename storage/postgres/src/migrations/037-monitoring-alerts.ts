/**
 * Monitoring alerts (Step 80).
 *
 * Two tables. `agent_monitoring_alerts` holds one row per open or acknowledged alert, keyed by
 * a dedupe key so the same condition cannot become a storm; `agent_monitoring_alert_events` is
 * the append-only history of what was raised and acknowledged, so an acknowledgement can never
 * be quietly rewritten.
 */

import type { Migration } from '../migrations.js';

export const migration037: Migration = {
  version: '037',
  name: 'agent-monitoring-alerts',
  sql: [
    `create table agent_monitoring_alerts (
       id text primary key,
       owner_ref text not null,
       type text not null,
       dedupe_key text not null,
       severity text not null,
       message text not null,
       metadata jsonb not null default '{}',
       status text not null default 'open',
       occurrences integer not null default 1,
       first_seen_at timestamptz not null,
       last_seen_at timestamptz not null,
       acknowledged_at timestamptz,
       acknowledged_by text,
       constraint agent_monitoring_alerts_status
         check (status in ('open', 'acknowledged')),
       constraint agent_monitoring_alerts_severity
         check (severity in ('warning', 'critical')),
       constraint agent_monitoring_alerts_dedupe unique (owner_ref, dedupe_key)
     )`,
    `create index agent_monitoring_alerts_open_idx
       on agent_monitoring_alerts (owner_ref, status, last_seen_at desc)`,
    `create table agent_monitoring_alert_events (
       id text primary key,
       owner_ref text not null,
       alert_id text not null,
       action text not null,
       detail jsonb not null default '{}',
       occurred_at timestamptz not null
     )`,
    `create index agent_monitoring_alert_events_idx
       on agent_monitoring_alert_events (owner_ref, occurred_at desc)`,
    `create function agent_monitoring_alert_events_append_only() returns trigger as $$
       begin
         raise exception 'agent_monitoring_alert_events is append-only';
       end;
       $$ language plpgsql`,
    `create trigger agent_monitoring_alert_events_no_rewrite
       before update or delete on agent_monitoring_alert_events
       for each row execute function agent_monitoring_alert_events_append_only()`,
  ].join(';\n\n'),
};
