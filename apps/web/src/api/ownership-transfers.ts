/**
 * The ownership-transfer API surface for the settings page.
 *
 * The screen never decides who owns an application. It asks the server what this
 * deployment can do (`capabilities`), what the application's state allows
 * (`eligible`) and whether a request is already waiting (`pending`), and it
 * offers the actions the answer permits. A deployment without trusted identity
 * answers `enabled: false`, and the panel says why instead of showing a form that
 * could only ever be refused.
 */
import { apiRequest } from './client';

export interface TransferCapabilities {
  readonly enabled: boolean;
  readonly reason: string | null;
  readonly verification: 'unavailable' | 'trusted';
  readonly expiryDays: number;
}

export interface AppTransfer {
  readonly id: string;
  readonly projectId: string;
  readonly applicationName: string;
  readonly fromOwnerRef: string;
  readonly toOwnerRef: string;
  readonly status: 'pending' | 'accepted' | 'declined' | 'cancelled' | 'expired';
  readonly revision: number;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly decidedAt: string | null;
  readonly decidedBy: string | null;
  readonly reason: string | null;
}

export interface TransferView {
  readonly transfer: AppTransfer;
  readonly events: readonly {
    readonly id: string;
    readonly kind: string;
    readonly actor: string;
    readonly occurredAt: string;
    readonly detail: Readonly<Record<string, unknown>>;
  }[];
}

export interface TransferPanelView {
  readonly projectId: string;
  readonly applicationName: string;
  readonly currentOwnerRef: string;
  readonly status: string;
  readonly eligible: boolean;
  readonly reason: string | null;
  readonly capabilities: TransferCapabilities;
  readonly pending: AppTransfer | null;
  readonly history: readonly TransferView[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Reads the panel payload, refusing anything this build does not understand. */
export function readPanelView(raw: unknown): TransferPanelView {
  if (!isObject(raw) || !isObject(raw['capabilities'])) {
    throw new Error('The transfer settings could not be read.');
  }
  const capabilities = raw['capabilities'] as Record<string, unknown>;
  if (typeof capabilities['enabled'] !== 'boolean') {
    throw new Error('The transfer settings could not be read.');
  }
  const pending = raw['pending'];
  const history = Array.isArray(raw['history']) ? raw['history'] : [];
  return {
    projectId: String(raw['projectId'] ?? ''),
    applicationName: String(raw['applicationName'] ?? ''),
    currentOwnerRef: String(raw['currentOwnerRef'] ?? ''),
    status: String(raw['status'] ?? ''),
    eligible: raw['eligible'] === true,
    reason: typeof raw['reason'] === 'string' ? raw['reason'] : null,
    capabilities: {
      enabled: capabilities['enabled'],
      reason: typeof capabilities['reason'] === 'string' ? capabilities['reason'] : null,
      verification: capabilities['verification'] === 'trusted' ? 'trusted' : 'unavailable',
      expiryDays: Number(capabilities['expiryDays'] ?? 7),
    },
    pending: isObject(pending) ? (pending as unknown as AppTransfer) : null,
    history: history as unknown as TransferView[],
  };
}

export async function getTransferPanel(
  projectId: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<TransferPanelView> {
  const raw = await apiRequest<unknown>(`/api/projects/${projectId}/transfers`, {
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  return readPanelView(raw);
}

export async function requestTransfer(
  projectId: string,
  input: { recipient: string; reason?: string },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<TransferView> {
  const raw = await apiRequest<unknown>(`/api/projects/${projectId}/transfers`, {
    method: 'POST',
    body: input,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  return raw as TransferView;
}

export async function answerTransfer(
  transferId: string,
  action: 'accept' | 'decline' | 'cancel',
  options: { fetchImpl?: typeof fetch; reason?: string } = {},
): Promise<TransferView> {
  const raw = await apiRequest<unknown>(`/api/transfers/${transferId}/${action}`, {
    method: 'POST',
    body: options.reason === undefined ? {} : { reason: options.reason },
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  return raw as TransferView;
}
