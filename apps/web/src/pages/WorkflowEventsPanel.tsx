/**
 * Event automation for one workflow (Step 75).
 *
 * The panel keeps three things apart on purpose: what this build can emit (a closed
 * catalogue, readable without an identity), what is subscribed (owner data, so it is
 * closed here), and what actually happened (delivery history, also owner data). A
 * reader can always see the first, and is told plainly why the other two are closed
 * rather than being shown an empty list that looks like "nothing subscribed".
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import {
  listWorkflowDeliveries,
  listWorkflowEvents,
  listWorkflowTriggers,
  type EventDeliveryRecord,
  type WorkflowEventType,
  type WorkflowTriggerRecord,
} from '../api/workflows';
import { Button } from '../components/ui/Button';
import { Spinner } from '../components/ui/Spinner';
import './workflow-events.css';

export interface WorkflowEventsPanelProps {
  readonly workflowId: string;
  /** False in this deployment: triggers cannot be read or changed without identity. */
  readonly writesEnabled: boolean;
  readonly fetchImpl?: typeof fetch;
}

type Phase = 'loading' | 'ready' | 'error';

const REASONS: Record<string, string> = {
  started: 'The event matched and a run started.',
  no_condition_met: 'The event did not meet this trigger’s conditions.',
  unknown_event_type: 'The event type is not registered.',
  payload_invalid: 'The payload did not match the event’s declared fields.',
  trigger_paused: 'The trigger was paused when the event arrived.',
  workflow_not_active: 'The workflow was not active, so the event was not run.',
  duplicate_delivery: 'This event was already delivered to this trigger.',
  run_refused: 'The engine refused to start the run.',
  mapping_failed: 'The payload could not be mapped onto this workflow’s steps.',
};

export function WorkflowEventsPanel({
  workflowId,
  writesEnabled,
  fetchImpl,
}: WorkflowEventsPanelProps): React.JSX.Element {
  const options = useMemo(
    () => ({ ...(fetchImpl === undefined ? {} : { fetchImpl }) }),
    [fetchImpl],
  );
  const [phase, setPhase] = useState<Phase>('loading');
  const [events, setEvents] = useState<readonly WorkflowEventType[]>([]);
  const [triggers, setTriggers] = useState<readonly WorkflowTriggerRecord[]>([]);
  const [deliveries, setDeliveries] = useState<readonly EventDeliveryRecord[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setPhase('loading');
    setError(null);
    try {
      // The catalogue is open, so it is always fetched. Subscriptions and history
      // are owner data: asked for only when this deployment can prove who is asking.
      const catalogue = await listWorkflowEvents(options);
      setEvents(catalogue);
      if (writesEnabled) {
        setTriggers(await listWorkflowTriggers(workflowId, options));
        setDeliveries(await listWorkflowDeliveries(workflowId, options));
      } else {
        setTriggers([]);
        setDeliveries([]);
      }
      setPhase('ready');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'The event catalogue could not be read.');
      setPhase('error');
    }
  }, [options, workflowId, writesEnabled]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <section
      className="v-card v-events"
      aria-labelledby="events-heading"
      data-testid="events-panel"
    >
      <header className="v-events__head">
        <div>
          <h2 id="events-heading">Event automation</h2>
          <p className="v-muted">
            A trigger runs this workflow when a registered event arrives, if its conditions match.
          </p>
        </div>
        <Button variant="ghost" size="sm" onClick={() => void load()}>
          Refresh
        </Button>
      </header>

      {phase === 'loading' ? (
        <p className="v-events__state" role="status">
          <Spinner /> Reading the event catalogue…
        </p>
      ) : null}

      {phase === 'error' ? (
        <div role="alert" className="v-events__state">
          <p>{error}</p>
          <Button size="sm" onClick={() => void load()}>
            Try again
          </Button>
        </div>
      ) : null}

      {phase === 'ready' ? (
        <>
          <h3>Events this build can emit</h3>
          {events.length === 0 ? (
            <p className="v-muted">No event types are registered in this build.</p>
          ) : (
            <ul className="v-events__types">
              {events.map((event) => (
                <li key={event.type} data-testid={`event-type-${event.type}`}>
                  <div className="v-events__typerow">
                    <strong>{event.title}</strong>
                    <code>{event.type}</code>
                    <span className={event.emitted ? 'v-events__live' : 'v-events__planned'}>
                      {event.emitted ? 'Emitted by the platform' : 'No source connected yet'}
                    </span>
                  </div>
                  <p className="v-muted">{event.description}</p>
                  <p className="v-muted">
                    Fields: {event.fields.map((field) => field.name).join(', ') || 'none'}
                  </p>
                </li>
              ))}
            </ul>
          )}

          <h3>Subscriptions</h3>
          {writesEnabled ? (
            triggers.length === 0 ? (
              <p className="v-muted">Nothing is subscribed yet.</p>
            ) : (
              <ul className="v-events__triggers">
                {triggers.map((trigger) => (
                  <li key={trigger.id} data-testid={`trigger-${trigger.id}`}>
                    <strong>{trigger.eventType}</strong>
                    <span>{trigger.status === 'active' ? 'Armed' : 'Paused'}</span>
                    <span className="v-muted">
                      {trigger.conditions.length} condition
                      {trigger.conditions.length === 1 ? '' : 's'}, {trigger.mapping.length} mapped
                      field{trigger.mapping.length === 1 ? '' : 's'}
                    </span>
                  </li>
                ))}
              </ul>
            )
          ) : (
            <p className="v-muted" data-testid="triggers-closed">
              Subscriptions are closed in this deployment: reading or changing one needs proof of
              who is asking, and this build identifies a caller by a request header.
            </p>
          )}

          <h3>Delivery history</h3>
          {writesEnabled ? (
            deliveries.length === 0 ? (
              <p className="v-muted">No event has been delivered to this workflow yet.</p>
            ) : (
              <ul className="v-events__deliveries">
                {deliveries.map((delivery) => (
                  <li key={delivery.id} data-testid={`delivery-${delivery.id}`}>
                    <div className="v-events__typerow">
                      <strong>{delivery.eventType}</strong>
                      <span className={`v-events__status v-events__status--${delivery.status}`}>
                        {delivery.status}
                      </span>
                    </div>
                    <p className="v-muted">
                      {REASONS[delivery.reason] ?? delivery.reason}
                      {delivery.runId === null ? '' : ` Run ${delivery.runId}.`}
                    </p>
                  </li>
                ))}
              </ul>
            )
          ) : (
            <p className="v-muted" data-testid="deliveries-closed">
              Delivery history is closed for the same reason: it belongs to an owner.
            </p>
          )}
        </>
      ) : null}
    </section>
  );
}
