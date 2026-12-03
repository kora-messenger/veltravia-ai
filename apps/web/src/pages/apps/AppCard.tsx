import { Badge, Button, Menu } from '../../components/ui';
import { formatTimestamp } from '../../api/projects';
import {
  APP_STATE_LABELS,
  describeDeployment,
  type AppAction,
  type AppSummaryView,
} from '../../api/apps';
import { AppStateBadge } from './AppStateBadge';

export interface AppCardProps {
  app: AppSummaryView;
  onOpen(app: AppSummaryView): void;
  onManage(app: AppSummaryView): void;
  onAction(app: AppSummaryView, action: AppAction): void;
}

/** The label a menu item carries for a move. The server sends the verb. */
export function actionLabel(action: AppAction): string {
  return action.action
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

/**
 * One application in the list: what it is, what state it is in, where its last
 * deployment stands, and the moves this account may make from here.
 *
 * The actions are the server's, not the UI's: a menu built from `app.actions`
 * cannot offer a transition the API would refuse.
 */
export function AppCard({ app, onOpen, onManage, onAction }: AppCardProps) {
  const items = [
    ...app.actions.map((action) => ({
      id: action.to,
      label: actionLabel(action),
      onSelect: () => onAction(app, action),
    })),
    { id: 'manage', label: 'Settings & history', onSelect: () => onManage(app) },
  ];

  return (
    <article className="v-project-card" aria-label={`Application ${app.name}`}>
      <div className="v-project-card__header">
        <h3 className="v-project-card__name">{app.name}</h3>
        <AppStateBadge state={app.state} />
      </div>
      {app.description !== '' && <p className="v-project-card__description">{app.description}</p>}
      <div className="v-project-card__meta">
        <Badge tone="neutral">{app.projectType}</Badge>
        <span className="v-project-card__updated">{describeDeployment(app.lastDeployment)}</span>
      </div>
      <div className="v-project-card__meta">
        <span className="v-project-card__updated">
          {app.servingProduction ? 'Serving production' : 'Not serving production'}
        </span>
        <span className="v-project-card__updated">
          Changed {formatTimestamp(app.stateChangedAt)}
        </span>
      </div>
      <div className="v-project-card__footer">
        <Button size="sm" onClick={() => onOpen(app)}>
          Open
        </Button>
        <Menu
          triggerLabel={`More actions for ${app.name}`}
          trigger={<span aria-hidden="true">⋯</span>}
          items={items}
        />
      </div>
      <p className="v-visually-hidden">
        {app.name} is {APP_STATE_LABELS[app.state].toLowerCase()}.
      </p>
    </article>
  );
}
