/**
 * Which applications may be turned into a template, and which may be remixed.
 *
 * The rule is written once, here, and both the API and the web read it, so a
 * button can never appear on an application the server would refuse. The list is
 * derived from Step 63's lifecycle states rather than invented alongside it: a
 * state that is on its way out of service, or already out of it, is not a source.
 */

import type { AppLifecycleState } from '@veltravia/app-lifecycle-core';

import { TemplateError } from './errors.js';

/**
 * States an application may be copied FROM.
 *
 *  - `draft`, `active`, `development`, `preview` are ordinary working states.
 *  - `published` is included: a live application is the most common thing to
 *    remix, and nothing about publishing makes its source unreadable.
 *  - `deployment_failed` is included because the application's source is intact;
 *    only its last deployment failed.
 *  - `archived` is included: an archived application is still the owner's, and
 *    "start again from that" is exactly what a remix is for.
 *
 * Refused: `creating` and `deployment_pending`/`deploying` (mid-flight, so the
 * copy would be of an application that does not exist yet in its final shape),
 * `suspended` (withheld for a reason), `deletion_pending` and `deleted` (on the
 * way to Trash or in it - Step 64 owns that path, and a remix must never be a way
 * around a deletion).
 */
export const TEMPLATE_SOURCE_STATES: readonly AppLifecycleState[] = [
  'draft',
  'active',
  'development',
  'preview',
  'published',
  'deployment_failed',
  'archived',
];

/** The reason a state may not be copied, in words a caller can act on. */
const REFUSALS: Partial<Record<AppLifecycleState, string>> = {
  creating: 'this application is still being created',
  deployment_pending: 'this application has a deployment in progress',
  deploying: 'this application is deploying right now',
  suspended: 'this application is suspended',
  deletion_pending: 'this application is being deleted',
  deleted: 'this application is in Trash, so it cannot be copied',
};

export interface SourceEligibility {
  readonly eligible: boolean;
  readonly reason: string | null;
}

/** Eligibility of a lifecycle state, without throwing. */
export function sourceEligibility(state: AppLifecycleState | null): SourceEligibility {
  if (state === null) {
    // An application with no lifecycle row has never been moved anywhere: it is
    // as fresh as `active`, which is the state Step 63 creates for it.
    return { eligible: true, reason: null };
  }
  if (TEMPLATE_SOURCE_STATES.includes(state)) return { eligible: true, reason: null };
  return {
    eligible: false,
    reason: REFUSALS[state] ?? `an application in "${state}" cannot be copied`,
  };
}

/** Eligibility of a lifecycle state, throwing when it may not be copied. */
export function assertSourceEligible(state: AppLifecycleState | null, projectId: string): void {
  const verdict = sourceEligibility(state);
  if (!verdict.eligible) {
    throw new TemplateError('TEMPLATE_SOURCE_INELIGIBLE', verdict.reason ?? 'not eligible', {
      projectId,
      state,
    });
  }
}
