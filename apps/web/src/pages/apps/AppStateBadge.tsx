import { Badge, type BadgeTone } from '../../components/ui';
import type { AppState } from '../../api/apps';
import { APP_STATE_LABELS } from '../../api/apps';

/**
 * The tone a state gets. It is a reading aid, not a judgement: only a state that
 * is serving (`published`) reads as success, and only states that are out of
 * service or broken read as trouble.
 */
const TONE: Record<AppState, BadgeTone> = {
  draft: 'neutral',
  creating: 'info',
  active: 'info',
  development: 'primary',
  preview: 'primary',
  published: 'success',
  deployment_pending: 'warning',
  deploying: 'warning',
  deployment_failed: 'error',
  suspended: 'warning',
  archived: 'neutral',
  deletion_pending: 'error',
  deleted: 'neutral',
};

export function AppStateBadge({ state }: { state: AppState }) {
  return <Badge tone={TONE[state]}>{APP_STATE_LABELS[state]}</Badge>;
}
