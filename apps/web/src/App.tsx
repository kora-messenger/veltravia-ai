import { AppShell } from './shell/AppShell';
import { AgentProfileProvider } from './agent/AgentProfileProvider';
import { ThemeProvider } from './theme/ThemeProvider';
import { Spinner, ToastProvider } from './components/ui';
import { AppErrorBoundary } from './components/AppErrorBoundary';
import { lazy, Suspense } from 'react';
import { ChatPage } from './pages/chat/ChatPage';

/**
 * Every other screen is loaded when it is opened, not with the chat.
 *
 * The bundle was one file of about 900KB: on a slow phone the first screen
 * waited for the builder, the testing agent and thirty screens nobody had
 * asked for. The chat is the landing screen and stays in the entry chunk; the
 * rest arrive on the click that needs them.
 */
const DashboardPage = lazy(() =>
  import('./pages/DashboardPage').then((module) => ({ default: module.DashboardPage })),
);
const FilesPage = lazy(() =>
  import('./pages/FilesPage').then((module) => ({ default: module.FilesPage })),
);
const AudioPage = lazy(() =>
  import('./pages/AudioPage').then((module) => ({ default: module.AudioPage })),
);
const ImagePage = lazy(() =>
  import('./pages/ImagePage').then((module) => ({ default: module.ImagePage })),
);
const IntegrationsPage = lazy(() =>
  import('./pages/IntegrationsPage').then((module) => ({ default: module.IntegrationsPage })),
);
const ProjectsPage = lazy(() =>
  import('./pages/ProjectsPage').then((module) => ({ default: module.ProjectsPage })),
);
const ProjectDetailPage = lazy(() =>
  import('./pages/ProjectDetailPage').then((module) => ({ default: module.ProjectDetailPage })),
);
const ProjectWorkspacePage = lazy(() =>
  import('./pages/ProjectWorkspacePage').then((module) => ({
    default: module.ProjectWorkspacePage,
  })),
);
const SettingsPage = lazy(() =>
  import('./pages/SettingsPage').then((module) => ({ default: module.SettingsPage })),
);
const VideoPage = lazy(() =>
  import('./pages/VideoPage').then((module) => ({ default: module.VideoPage })),
);
const DocumentsPage = lazy(() =>
  import('./pages/DocumentsPage').then((module) => ({ default: module.DocumentsPage })),
);
const ConnectionsPage = lazy(() =>
  import('./pages/ConnectionsPage').then((module) => ({ default: module.ConnectionsPage })),
);
const IntelligencePage = lazy(() =>
  import('./pages/IntelligencePage').then((module) => ({ default: module.IntelligencePage })),
);
const ReasoningPage = lazy(() =>
  import('./pages/ReasoningPage').then((module) => ({ default: module.ReasoningPage })),
);
const AiProvidersPage = lazy(() =>
  import('./pages/AiProvidersPage').then((module) => ({ default: module.AiProvidersPage })),
);
const ModelRoutingPage = lazy(() =>
  import('./pages/ModelRoutingPage').then((module) => ({ default: module.ModelRoutingPage })),
);
const BuilderPage = lazy(() =>
  import('./pages/BuilderPage').then((module) => ({ default: module.BuilderPage })),
);
const ExecutePage = lazy(() =>
  import('./pages/ExecutePage').then((module) => ({ default: module.ExecutePage })),
);
const OperationsPage = lazy(() =>
  import('./pages/operations/OperationsPage').then((module) => ({
    default: module.OperationsPage,
  })),
);
const UsageHistoryPage = lazy(() =>
  import('./pages/usage/UsageHistoryPage').then((module) => ({ default: module.UsageHistoryPage })),
);
const SubscriptionPlanPage = lazy(() =>
  import('./pages/plan/SubscriptionPlanPage').then((module) => ({
    default: module.SubscriptionPlanPage,
  })),
);
const BillingPage = lazy(() =>
  import('./pages/billing/BillingPage').then((module) => ({ default: module.BillingPage })),
);
const FrontendBuilderPage = lazy(() =>
  import('./pages/builder/FrontendBuilderPage').then((module) => ({
    default: module.FrontendBuilderPage,
  })),
);
const BackendBuilderPage = lazy(() =>
  import('./pages/backend/BackendBuilderPage').then((module) => ({
    default: module.BackendBuilderPage,
  })),
);
const TestingPage = lazy(() =>
  import('./pages/testing/TestingPage').then((module) => ({ default: module.TestingPage })),
);
const ExportPage = lazy(() =>
  import('./pages/export/ExportPage').then((module) => ({ default: module.ExportPage })),
);
const SyncPage = lazy(() =>
  import('./pages/sync/SyncPage').then((module) => ({ default: module.SyncPage })),
);
const TrashPage = lazy(() => import('./pages/TrashPage').then((m) => ({ default: m.TrashPage })));
const WorkflowBuilderPage = lazy(() =>
  import('./pages/WorkflowBuilderPage').then((module) => ({
    default: module.WorkflowBuilderPage,
  })),
);
const WorkflowsPage = lazy(() =>
  import('./pages/WorkflowsPage').then((module) => ({ default: module.WorkflowsPage })),
);
const SchedulesPage = lazy(() =>
  import('./pages/SchedulesPage').then((module) => ({ default: module.SchedulesPage })),
);
const BackgroundJobsPage = lazy(() =>
  import('./pages/BackgroundJobsPage').then((module) => ({
    default: module.BackgroundJobsPage,
  })),
);
const MemoryPage = lazy(() =>
  import('./pages/MemoryPage').then((module) => ({ default: module.MemoryPage })),
);
const AgentMonitoringPage = lazy(() =>
  import('./pages/AgentMonitoringPage').then((module) => ({
    default: module.AgentMonitoringPage,
  })),
);

const BrowserWorkspacePage = lazy(() =>
  import('./pages/BrowserWorkspacePage').then((module) => ({
    default: module.BrowserWorkspacePage,
  })),
);

const OrchestrationsPage = lazy(() =>
  import('./pages/OrchestrationsPage').then((module) => ({
    default: module.OrchestrationsPage,
  })),
);
const ApiDocsPage = lazy(() =>
  import('./pages/ApiDocsPage').then((module) => ({ default: module.ApiDocsPage })),
);
const AccessRequestsPage = lazy(() =>
  import('./pages/AccessRequestsPage').then((module) => ({ default: module.AccessRequestsPage })),
);
const GroupsPage = lazy(() =>
  import('./pages/GroupsPage').then((module) => ({ default: module.GroupsPage })),
);
const TemplatesPage = lazy(() =>
  import('./pages/templates/TemplatesPage').then((m) => ({ default: m.TemplatesPage })),
);
const EmbeddingPage = lazy(() =>
  import('./pages/EmbeddingPage').then((module) => ({ default: module.EmbeddingPage })),
);
const AppSettingsPage = lazy(() =>
  import('./pages/apps/AppSettingsPage').then((module) => ({ default: module.AppSettingsPage })),
);
const AppLifecyclePage = lazy(() =>
  import('./pages/AppLifecyclePage').then((module) => ({ default: module.AppLifecyclePage })),
);
const UnifiedAppPage = lazy(() =>
  import('./pages/unified/UnifiedAppPage').then((module) => ({ default: module.UnifiedAppPage })),
);

/**
 * What a screen shows while its own code is on the way.
 *
 * It is the same row the chat draws while it thinks, in the same column, so a
 * lazy screen does not flash a different kind of loading than the app already
 * uses. It is not a dead end: the chunk arrives or the shell reports the
 * failure.
 */
function PagePending() {
  return (
    <div className="v-loading" role="status">
      <Spinner aria-label="Loading this screen" />
    </div>
  );
}

export function App() {
  return (
    <ThemeProvider>
      <AgentProfileProvider>
        <ToastProvider>
          <AppShell
            renderPage={(route) => (
              <AppErrorBoundary>
                <Suspense fallback={<PagePending />}>
                  {(() => {
                    switch (route.id) {
                      case 'chat':
                        return <ChatPage />;
                      case 'dashboard':
                        return <DashboardPage />;
                      case 'projects':
                        return <ProjectsPage />;
                      case 'templates':
                        return <TemplatesPage />;
                      case 'trash':
                        return <TrashPage />;
                      case 'project-embedding':
                        return route.projectId === null ? (
                          <ProjectsPage />
                        ) : (
                          <EmbeddingPage projectId={route.projectId} />
                        );
                      case 'access-requests':
                        return <AccessRequestsPage />;
                      case 'workflows':
                        return <WorkflowsPage />;
                      case 'schedules':
                        return <SchedulesPage />;
                      case 'background-jobs':
                        return <BackgroundJobsPage />;
                      case 'memory':
                        return <MemoryPage />;
                      case 'orchestrations':
                        return <OrchestrationsPage />;
                      case 'agent-monitoring':
                        return <AgentMonitoringPage />;
                      case 'browser':
                        return <BrowserWorkspacePage />;
                      case 'workflow-builder':
                        return (
                          <WorkflowBuilderPage
                            workflowId={route.workflowId ?? null}
                            projectId={route.projectId}
                          />
                        );
                      case 'api-docs':
                        return <ApiDocsPage />;
                      case 'groups':
                        return <GroupsPage />;
                      case 'integrations':
                        return <IntegrationsPage />;
                      case 'files':
                        return <FilesPage />;
                      case 'audio':
                        return <AudioPage />;
                      case 'video':
                        return <VideoPage />;
                      case 'image':
                        return <ImagePage />;
                      case 'documents':
                        return <DocumentsPage />;
                      case 'connections':
                        return <ConnectionsPage />;
                      case 'intelligence':
                        return <IntelligencePage />;
                      case 'project-detail':
                        return <ProjectDetailPage projectId={route.projectId} />;
                      case 'project-workspace':
                        return <ProjectWorkspacePage projectId={route.projectId} />;
                      case 'project-builder':
                        return <FrontendBuilderPage projectId={route.projectId} />;
                      case 'project-backend':
                        return <BackendBuilderPage projectId={route.projectId} />;
                      case 'project-testing':
                        return <TestingPage projectId={route.projectId} />;
                      case 'project-export':
                        return <ExportPage projectId={route.projectId} />;
                      case 'project-github':
                        return <SyncPage projectId={route.projectId} />;
                      case 'project-settings':
                        return <AppSettingsPage projectId={route.projectId} />;
                      case 'project-lifecycle':
                        return <AppLifecyclePage projectId={route.projectId ?? ''} />;
                      case 'project-app':
                        return <UnifiedAppPage projectId={route.projectId} />;
                      case 'reasoning':
                        return <ReasoningPage />;
                      case 'ai-providers':
                        return <AiProvidersPage />;
                      case 'builder':
                        return <BuilderPage />;
                      case 'model-routing':
                        return <ModelRoutingPage />;
                      case 'execute':
                        return <ExecutePage />;
                      case 'operations':
                        return <OperationsPage />;
                      case 'usage':
                        return <UsageHistoryPage />;
                      case 'plan':
                        return <SubscriptionPlanPage />;
                      case 'billing':
                        return <BillingPage />;
                      case 'settings':
                        return <SettingsPage />;
                      default:
                        return <ChatPage />;
                    }
                  })()}
                </Suspense>
              </AppErrorBoundary>
            )}
          />
        </ToastProvider>
      </AgentProfileProvider>
    </ThemeProvider>
  );
}
