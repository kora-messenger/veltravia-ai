/**
 * @veltravia/app-lifecycle-core
 *
 * Step 63 - Advanced App Lifecycle Management.
 *
 * An application is a project; this package adds the state it is in, the
 * settings it carries, the moves allowed between states, and the audit trail of
 * every change - all decided on the server.
 */

export {
  AppLifecycleError,
  isAppLifecycleError,
  APP_LIFECYCLE_ERROR_CODES,
  type AppLifecycleErrorCode,
} from './errors.js';

export {
  APP_LIFECYCLE_STATES,
  APP_ROLES,
  APP_LIFECYCLE_TRANSITIONS,
  OUT_OF_SERVICE_STATES,
  DEPLOYABLE_STATES,
  allowedTransitions,
  assertTransition,
  canDeployFrom,
  canTransition,
  isAppLifecycleState,
  isOutOfService,
  resolveDeploymentFailure,
  transitionRule,
  type AppLifecycleState,
  type AppRole,
  type TransitionRule,
} from './states.js';

export {
  APP_ENVIRONMENTS,
  APP_ICON_KINDS,
  APP_VISIBILITIES,
  DEFAULT_APP_SETTINGS,
  isNoopPatch,
  isSafeHttpUrl,
  mergeSettings,
  validateSettingsPatch,
  type AppBranding,
  type AppDeploymentPreferences,
  type AppEnvironment,
  type AppIcon,
  type AppIconKind,
  type AppSettings,
  type AppSettingsPatch,
  type AppVisibility,
} from './settings.js';

export {
  InMemoryAppLifecycleStore,
  LifecycleRevisionConflictError,
  type AppDeployment,
  type AppDeploymentStatus,
  type AppLifecycleEvent,
  type AppLifecycleOperation,
  type AppLifecycleRecord,
  type AppLifecycleResult,
  type AppLifecycleStore,
  type LifecycleChangeSet,
} from './store.js';

export {
  DEFAULT_TRASH_RETENTION_DAYS,
  MAX_PURGE_ATTEMPTS,
  MAX_TRASH_RETENTION_DAYS,
  MIN_TRASH_RETENTION_DAYS,
  PURGE_RETRY_BACKOFF_MS,
  TRASH_OPERATIONS,
  TRASH_STATUSES,
  TrashRevisionConflictError,
  assertPurgeable,
  assertRestorable,
  canPurgeEntry,
  canRestoreEntry,
  purgeDeadline,
  purgeRetryAllowed,
  resolveTrashPolicy,
  sortTrashEntries,
  toTrashSummary,
  trashRemaining,
  type AppTrashStore,
  type TrashActions,
  type TrashChangeSet,
  type TrashEntry,
  type TrashEvent,
  type TrashOperation,
  type TrashPolicy,
  type TrashQuery,
  type TrashSort,
  type TrashStatus,
  type TrashSummary,
} from './trash.js';

export { InMemoryAppTrashStore } from './trash-store.js';

export {
  AppLifecycleManager,
  type AppDeploymentPort,
  type AppDetail,
  type AppLifecycleManagerOptions,
  type AppLifecycleProjectsPort,
  type AppLimitPort,
  type AppListQuery,
  type AppSort,
  type AppSummary,
  type DeploymentRequestInput,
  type DeploymentResultInput,
  type PurgeFromTrashInput,
  type PurgeResult,
  type RestoreFromTrashInput,
  type SettingsInput,
  type TransitionInput,
  type TrashDetail,
  type TrashSweepResult,
} from './manager.js';
