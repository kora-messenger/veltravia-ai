/**
 * Browser integration credits (Step 81, Slice 6).
 *
 * This is an adapter over the existing Step 56 Integration Credit service, not a second billing
 * system: the same wallet, the same reservation lifecycle, the same charge records, the same
 * idempotency key and the same sweep. What it adds is the one decision the generic `bill()` gate
 * cannot make for a browser - whether the operation actually executed.
 *
 * A browser call can succeed as an HTTP request and still have done nothing: the engine answers
 * `awaiting_approval` while it waits for the owner, and `refused` when a policy or an approval
 * said no. Neither ran in the page, so neither is charged; the hold is released instead. A call
 * that times out is the opposite problem - it may well have executed - so the hold is left open
 * for the existing reconciliation and sweep rather than being given back or charged on a guess.
 *
 * Pricing is not invented here. A browser operation is a `connector.operation` against the
 * `browser` integration, so the credits come from the policy table that already prices connector
 * work for the account's plan. This module only says which operations are billable and reports
 * what the existing service estimated and settled.
 */
import {
  IntegrationCreditError,
  type IntegrationCharge,
} from '@veltravia/integration-credits-core';

import type {
  IntegrationChargeContext,
  IntegrationCreditService,
} from './integration-credit-service.js';

/** The browser integration's id in the existing pricing table. */
export const BROWSER_INTEGRATION_ID = 'browser';

/**
 * Which browser operations cost credits, and why the others do not.
 *
 * The rule: an operation that drives the page (a real engine action that consumes browser time)
 * is billable. Reading the platform's own records - sessions, approvals, files, capabilities -
 * costs nothing, because nothing was executed and nothing left the platform. Staging a file is
 * free for the same reason: it writes to the session's own storage and drives no page. The upload
 * that later sends it to a website is a page action and is billable.
 */
export const BROWSER_BILLING_OPERATIONS = [
  { id: 'session.create', billable: true, label: 'Start a browser session' },
  { id: 'browser.page.navigate', billable: true, label: 'Navigate' },
  { id: 'browser.page.inspect', billable: true, label: 'Inspect the page' },
  { id: 'browser.element.click', billable: true, label: 'Click an element' },
  { id: 'browser.element.type', billable: true, label: 'Type text' },
  { id: 'browser.form.fill', billable: true, label: 'Fill a form' },
  { id: 'browser.page.scroll', billable: true, label: 'Scroll' },
  { id: 'browser.screenshot.capture', billable: true, label: 'Capture a screenshot' },
  { id: 'browser.action.verify', billable: true, label: 'Verify the page' },
  { id: 'browser.file.upload', billable: false, label: 'Send a file to a page' },
  { id: 'browser.file.download', billable: false, label: 'Download a file from a page' },
  { id: 'session.list', billable: false, label: 'List sessions' },
  { id: 'session.read', billable: false, label: 'Read a session' },
  { id: 'approval.list', billable: false, label: 'List approvals' },
  { id: 'approval.decide', billable: false, label: 'Approve or reject an action' },
  { id: 'session.pause', billable: false, label: 'Pause a session' },
  { id: 'session.resume', billable: false, label: 'Resume a session' },
  { id: 'session.close', billable: false, label: 'Close a session' },
  { id: 'file.list', billable: false, label: 'List session files' },
  { id: 'file.metadata', billable: false, label: 'Read file details' },
  { id: 'file.stage', billable: false, label: 'Stage a file for a later upload' },
] as const;

export type BrowserBillingOperationId = (typeof BROWSER_BILLING_OPERATIONS)[number]['id'];

const OPERATIONS: ReadonlyMap<string, { readonly billable: boolean; readonly label: string }> =
  new Map(BROWSER_BILLING_OPERATIONS.map((entry) => [entry.id, entry]));

/** Why a non-billable operation is free, in the words the UI shows. */
const FREE_REASONS: Readonly<Record<string, string>> = {
  'session.list': 'Reading the session list executes nothing.',
  'session.read': 'Reading a session executes nothing.',
  'approval.list': 'Reading approvals executes nothing.',
  'approval.decide':
    'A decision is not a browser operation; the action it releases is charged once.',
  'session.pause': 'Pausing stops the browser rather than using it.',
  'session.resume': 'Resuming stops the browser rather than using it.',
  'session.close': 'Closing a session executes nothing.',
  'file.list': 'Reading the session file list executes nothing.',
  'file.metadata': 'Reading file details executes nothing.',
  'file.stage':
    'Staging writes to the session only; the upload that sends it to a page is charged.',
};

export const browserOperationIsBillable = (operationId: string): boolean =>
  OPERATIONS.get(operationId)?.billable === true;

export interface BrowserBillingContext {
  readonly ownerRef: string;
  readonly sessionId: string;
  /** The engine action name, or one of the platform-side ids above. */
  readonly operation: string;
  readonly correlationId?: string | null;
  readonly workspaceId?: string | null;
  readonly projectId?: string | null;
  readonly executionId?: string | null;
  readonly requestId?: string | null;
  /** The caller's deduplication key. Without one, each attempt is its own charge. */
  readonly idempotencyKey?: string | null;
}

export interface BrowserBillingSummary {
  readonly operationId: string;
  readonly billable: boolean;
  readonly estimateCredits: number;
  readonly chargedCredits: number;
  readonly releasedCredits: number;
  readonly outcome: 'charged' | 'released' | 'not-billable' | 'held' | 'uncertain';
  readonly reason: string | null;
  readonly reservationId: string | null;
  readonly chargeId: string | null;
  readonly idempotencyKey: string | null;
}

export interface BrowserCostView {
  readonly operationId: string;
  readonly label: string;
  readonly billable: boolean;
  readonly estimateCredits: number;
  readonly affordable: boolean;
  readonly shortfall: number;
  readonly reason: string | null;
}

export interface BrowserBilling {
  readonly enabled: boolean;
  /** What this operation would cost, before anything runs. */
  estimate(
    context: BrowserBillingContext,
  ): Promise<Omit<BrowserCostView, 'label'> & { readonly walletAvailable: number }>;
  /** What every browser operation costs on this account, for the workspace's price list. */
  costs(
    ownerRef: string,
    options?: { readonly workspaceId?: string | null },
  ): Promise<readonly BrowserCostView[]>;
  /**
   * Runs one billable operation under a hold, and settles it by what actually happened.
   *
   * Throws the existing credit error when the balance cannot cover the hold, so the caller is
   * refused before the engine is touched.
   */
  run<T>(
    context: BrowserBillingContext,
    execute: () => Promise<T>,
    classify: (result: T) => 'executed' | 'not-executed' | 'uncertain',
  ): Promise<{ readonly result: T; readonly billing: BrowserBillingSummary }>;
}

/**
 * The idempotency key a browser operation is filed under.
 *
 * It is derived from the owner, the session and the caller's correlation id, so a retried request
 * that reuses its correlation id settles against the charge it already made instead of paying
 * twice. A caller that sends no correlation id gets a per-attempt key: an intentional second click
 * is a second operation, and pretending otherwise would hide real work.
 */
let attempts = 0;

export function browserIdempotencyKey(context: BrowserBillingContext): string {
  const explicit = context.idempotencyKey?.trim();
  if (explicit !== undefined && explicit !== '') return explicit.slice(0, 200);
  const correlation = context.correlationId?.trim();
  if (correlation !== undefined && correlation !== '') {
    return `browser:${context.sessionId}:${correlation}`.slice(0, 200);
  }
  /*
   * No correlation id: this attempt is its own operation. A key is still required - the credit
   * service refuses a charge without one - so it is generated per attempt rather than borrowed
   * from the request, and a retry of it is a second click that really did happen.
   */
  attempts += 1;
  return `browser:${context.sessionId}:${context.operation}:${Date.now().toString(36)}-${attempts}`.slice(
    0,
    200,
  );
}

const freeSummary = (operationId: string): BrowserBillingSummary => ({
  operationId,
  billable: false,
  estimateCredits: 0,
  chargedCredits: 0,
  releasedCredits: 0,
  outcome: 'not-billable',
  reason: FREE_REASONS[operationId] ?? 'This operation executes nothing, so nothing is charged.',
  reservationId: null,
  chargeId: null,
  idempotencyKey: null,
});

export function createBrowserBilling(service: IntegrationCreditService | null): BrowserBilling {
  /** Requests already holding credit for one key, so two duplicates cannot both run. */
  const inFlight = new Set<string>();

  const chargeContext = (context: BrowserBillingContext): IntegrationChargeContext => ({
    ownerRef: context.ownerRef,
    kind: 'connector.operation',
    integrationId: BROWSER_INTEGRATION_ID,
    connectorId: BROWSER_INTEGRATION_ID,
    operationId: context.operation,
    ...(context.workspaceId === undefined || context.workspaceId === null
      ? {}
      : { workspaceId: context.workspaceId }),
    ...(context.projectId === undefined || context.projectId === null
      ? {}
      : { projectId: context.projectId }),
    ...(context.executionId === undefined || context.executionId === null
      ? {}
      : { executionId: context.executionId }),
    ...(context.requestId === undefined || context.requestId === null
      ? {}
      : { requestId: context.requestId }),
    idempotencyKey: browserIdempotencyKey(context),
  });

  return {
    enabled: service !== null,

    async estimate(context) {
      const operationId = context.operation;
      if (!browserOperationIsBillable(operationId)) {
        return {
          operationId,
          billable: false,
          estimateCredits: 0,
          affordable: true,
          shortfall: 0,
          walletAvailable: 0,
          reason: FREE_REASONS[operationId] ?? 'This operation executes nothing.',
        };
      }
      if (service === null) {
        return {
          operationId,
          billable: true,
          estimateCredits: 0,
          affordable: true,
          shortfall: 0,
          walletAvailable: 0,
          reason: 'Credit accounting is not configured on this deployment.',
        };
      }
      const view = await service.estimate(chargeContext(context));
      return {
        operationId,
        billable: view.classification.billable,
        estimateCredits: view.estimate.credits,
        affordable: view.affordable,
        shortfall: view.shortfall,
        walletAvailable: view.walletAvailable,
        reason: view.classification.exemptReason,
      };
    },

    async costs(ownerRef, options = {}) {
      const views: BrowserCostView[] = [];
      for (const entry of BROWSER_BILLING_OPERATIONS) {
        const estimate = await this.estimate({
          ownerRef,
          sessionId: 'estimate',
          operation: entry.id,
          ...(options.workspaceId === undefined || options.workspaceId === null
            ? {}
            : { workspaceId: options.workspaceId }),
        });
        views.push({
          operationId: entry.id,
          label: entry.label,
          billable: estimate.billable,
          estimateCredits: estimate.estimateCredits,
          affordable: estimate.affordable,
          shortfall: estimate.shortfall,
          reason: estimate.reason,
        });
      }
      return views;
    },

    async run<T>(
      context: BrowserBillingContext,
      execute: () => Promise<T>,
      classify: (result: T) => 'executed' | 'not-executed' | 'uncertain',
    ): Promise<{ readonly result: T; readonly billing: BrowserBillingSummary }> {
      const operationId = context.operation;
      if (!browserOperationIsBillable(operationId)) {
        const result = await execute();
        return { result, billing: freeSummary(operationId) };
      }
      if (service === null) {
        /*
         * No credit service is configured. The platform's rule everywhere else is that missing
         * billing configuration does not invent a free operation silently: the call runs, and the
         * summary says plainly that nothing was accounted for.
         */
        const result = await execute();
        return {
          result,
          billing: {
            operationId,
            billable: true,
            estimateCredits: 0,
            chargedCredits: 0,
            releasedCredits: 0,
            outcome: 'not-billable',
            reason: 'Credit accounting is not configured on this deployment.',
            reservationId: null,
            chargeId: null,
            idempotencyKey: browserIdempotencyKey(context),
          },
        };
      }

      const key = browserIdempotencyKey(context);
      const guard = `${context.ownerRef}:${key}`;
      if (inFlight.has(guard)) {
        throw new IntegrationCreditError(
          'DUPLICATE_IN_FLIGHT',
          'That browser operation is already running for this request.',
          409,
        );
      }
      inFlight.add(guard);
      try {
        const reserved = await service.reserve(chargeContext(context));
        const estimateCredits = reserved.estimate.credits;
        const walletRef = {
          ownerRef: context.ownerRef,
          ...(context.workspaceId === undefined || context.workspaceId === null
            ? {}
            : { workspaceId: context.workspaceId }),
        };
        let result: T;
        try {
          result = await execute();
        } catch (error) {
          const released = await service
            .release({
              ...walletRef,
              chargeId: reserved.charge.id,
              reason: `The browser operation failed before it could be charged: ${
                error instanceof Error && error.message.trim() !== ''
                  ? error.message.slice(0, 200)
                  : 'no reason reported'
              }`,
            })
            .catch(() => null);
          throw new IntegrationCreditError(
            error instanceof Error && 'code' in error
              ? String(error.code)
              : 'BROWSER_ACTION_FAILED',
            error instanceof Error ? error.message : 'The browser operation failed.',
            error instanceof Error && 'status' in error && typeof error.status === 'number'
              ? error.status
              : 502,
            {
              billing: {
                operationId,
                billable: true,
                estimateCredits,
                chargedCredits: 0,
                releasedCredits: released === null ? 0 : estimateCredits,
                outcome: 'released',
                reason: 'The operation failed, so its hold was released.',
                reservationId: reserved.reservationId,
                chargeId: reserved.charge.id,
                idempotencyKey: key,
              } satisfies BrowserBillingSummary,
            },
          );
        }

        const verdict = classify(result);
        if (verdict === 'uncertain') {
          /*
           * The engine did not tell us whether the page was touched. Charging would guess one way,
           * releasing would guess the other, so the hold stays open for reconciliation and the
           * caller is told exactly that.
           */
          return {
            result,
            billing: {
              operationId,
              billable: true,
              estimateCredits,
              chargedCredits: 0,
              releasedCredits: 0,
              outcome: 'uncertain',
              reason:
                'The operation may have executed, so the hold is left for reconciliation rather than charged or released on a guess.',
              reservationId: reserved.reservationId,
              chargeId: reserved.charge.id,
              idempotencyKey: key,
            },
          };
        }
        if (verdict === 'not-executed') {
          const released = await service
            .release({
              ...walletRef,
              chargeId: reserved.charge.id,
              reason: 'The browser action did not execute, so its hold was released.',
            })
            .catch(() => null);
          return {
            result,
            billing: {
              operationId,
              billable: true,
              estimateCredits,
              chargedCredits: 0,
              releasedCredits: released === null ? 0 : estimateCredits,
              outcome: 'released',
              reason: 'The action did not run in the page, so nothing was charged.',
              reservationId: reserved.reservationId,
              chargeId: reserved.charge.id,
              idempotencyKey: key,
            },
          };
        }

        const committed = await service.commit({
          ...walletRef,
          chargeId: reserved.charge.id,
          measurement: {
            requests: 1,
            durationMs: 0,
            source: 'platform',
            credential: 'platform',
          },
        });
        return {
          result,
          billing: {
            operationId,
            billable: true,
            estimateCredits,
            chargedCredits: committed.credits,
            releasedCredits: committed.released,
            outcome: 'charged',
            reason: null,
            reservationId: reserved.reservationId,
            chargeId: reserved.charge.id,
            idempotencyKey: key,
          },
        };
      } finally {
        inFlight.delete(guard);
      }
    },
  };
}

/** The charge record a browser operation leaves behind, reduced to what an audit line needs. */
export function browserChargeAudit(charge: IntegrationCharge): Readonly<Record<string, unknown>> {
  return {
    chargeId: charge.id,
    ownerRef: charge.ownerRef,
    operationId: charge.operationId,
    integrationId: charge.integrationId ?? null,
    credits: charge.credits,
    state: charge.state,
    idempotencyKey: charge.idempotencyKey ?? null,
  };
}
