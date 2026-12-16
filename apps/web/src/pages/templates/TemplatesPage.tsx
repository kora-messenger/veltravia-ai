/**
 * Templates (Step 65): the catalogue, one template in detail, and the two ways a
 * person starts something new from one.
 *
 * Three states are shown honestly rather than implied: a template that cannot be
 * used says WHY (a draft is not published; an archived one is withdrawn), a copy
 * that fails says what failed and leaves nothing behind, and a template that is
 * somebody else's is only ever readable, never editable.
 *
 * Nothing here decides a permission for itself: every button is drawn from the
 * `actions` the server sent, so a control that appears is one the server would
 * accept.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';

import { errorMessage } from '../../api/client';
import { listProjects, type ProjectView } from '../../api/projects';
import {
  TEMPLATE_CATEGORIES,
  TEMPLATE_CATEGORY_LABELS,
  TEMPLATE_SORTS,
  TEMPLATE_SORT_LABELS,
  archiveTemplate,
  createTemplateFromProject,
  getTemplate,
  listTemplates,
  newCopyKey,
  publishTemplate,
  remixProject,
  useTemplate,
  type TemplateCategory,
  type TemplatePage,
  type TemplateSort,
  type TemplateView,
} from '../../api/templates';
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  Input,
  Select,
  Spinner,
  Textarea,
} from '../../components/ui';
import { navigateToHash } from '../../shell/useHashRoute';
import './templates.css';

const CATEGORY_OPTIONS: { value: TemplateCategory | 'all'; label: string }[] = [
  { value: 'all', label: 'Every category' },
  ...TEMPLATE_CATEGORIES.map((id) => ({ value: id, label: TEMPLATE_CATEGORY_LABELS[id] })),
];

const SORT_OPTIONS: { value: TemplateSort; label: string }[] = TEMPLATE_SORTS.map((id) => ({
  value: id,
  label: TEMPLATE_SORT_LABELS[id],
}));

type LoadState =
  | { readonly state: 'loading' }
  | { readonly state: 'error'; readonly message: string }
  | { readonly state: 'ready'; readonly page: TemplatePage };

function statusTone(status: TemplateView['status']): 'success' | 'neutral' | 'warning' {
  if (status === 'published') return 'success';
  if (status === 'archived') return 'warning';
  return 'neutral';
}

function statusLabel(template: TemplateView): string {
  if (template.status === 'archived') return 'Archived';
  if (template.status === 'draft') return template.isOwned ? 'Draft' : 'Not available';
  return template.visibility === 'official' ? 'Official' : 'Published';
}

export function TemplatesPage() {
  const [load, setLoad] = useState<LoadState>({ state: 'loading' });
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState<TemplateCategory | 'all'>('all');
  const [sort, setSort] = useState<TemplateSort>('recent');
  const [includeDrafts, setIncludeDrafts] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selected, setSelected] = useState<TemplateView | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const [projects, setProjects] = useState<readonly ProjectView[]>([]);
  const [sourceId, setSourceId] = useState('');
  const [templateName, setTemplateName] = useState('');
  const [templateDescription, setTemplateDescription] = useState('');
  const [newCategory, setNewCategory] = useState<TemplateCategory>('starter');

  const [copyName, setCopyName] = useState('');

  const reload = useCallback(async () => {
    setLoad({ state: 'loading' });
    try {
      const page = await listTemplates({
        search: search.trim() === '' ? undefined : search.trim(),
        category: category === 'all' ? undefined : category,
        sort,
        includeDrafts,
      });
      setLoad({ state: 'ready', page });
    } catch (error) {
      setLoad({ state: 'error', message: errorMessage(error) });
    }
  }, [search, category, sort, includeDrafts]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    let cancelled = false;
    void listProjects()
      .then((items) => {
        if (!cancelled) setProjects(items);
      })
      .catch(() => {
        if (!cancelled) setProjects([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const openDetail = useCallback(async (templateId: string) => {
    setSelectedId(templateId);
    setSelected(null);
    setDetailError(null);
    setCopyName('');
    try {
      const template = await getTemplate(templateId);
      if (template === null) {
        setDetailError('That template is no longer available.');
        return;
      }
      setSelected(template);
      setCopyName(`${template.name} copy`);
    } catch (error) {
      setDetailError(errorMessage(error));
    }
  }, []);

  const page = load.state === 'ready' ? load.page : null;
  const templates = page?.templates ?? [];

  const categoryOptions = useMemo(() => {
    if (page === null || page.categories.length === 0) return CATEGORY_OPTIONS;
    const counts = new Map(page.categories.map((entry) => [entry.id, entry.count]));
    return CATEGORY_OPTIONS.map((option) => {
      if (option.value === 'all') return option;
      const count = counts.get(option.value);
      return count === undefined ? option : { ...option, label: `${option.label} (${count})` };
    });
  }, [page]);

  async function startFromTemplate(template: TemplateView) {
    setBusy(true);
    setNotice(null);
    try {
      const outcome = await useTemplate(template.id, {
        name: copyName.trim() === '' ? `${template.name} copy` : copyName.trim(),
        idempotencyKey: newCopyKey(),
      });
      setNotice(
        `Created ${outcome.fileCount} file${outcome.fileCount === 1 ? '' : 's'}. Opening it.`,
      );
      navigateToHash(`#/projects/${outcome.projectId}`);
    } catch (error) {
      setDetailError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function saveAsTemplate() {
    setBusy(true);
    setNotice(null);
    try {
      const created = await createTemplateFromProject({
        projectId: sourceId,
        name: templateName.trim(),
        description: templateDescription.trim(),
        category: newCategory,
      });
      setTemplateName('');
      setTemplateDescription('');
      setNotice(
        created === null
          ? 'The template was created.'
          : `"${created.name}" saved as a draft. Publish it when you are ready to use it.`,
      );
      await reload();
      if (created !== null) await openDetail(created.id);
    } catch (error) {
      setNotice(null);
      setDetailError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function remix(sourceProjectId: string) {
    setBusy(true);
    setNotice(null);
    try {
      const project = projects.find((entry) => entry.id === sourceProjectId);
      const outcome = await remixProject({
        sourceProjectId,
        name: `${project?.name ?? 'Application'} (remix)`,
        idempotencyKey: newCopyKey(),
      });
      setNotice(`Remixed into ${outcome.fileCount} file${outcome.fileCount === 1 ? '' : 's'}.`);
      navigateToHash(`#/projects/${outcome.projectId}`);
    } catch (error) {
      setDetailError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function publish(template: TemplateView) {
    setBusy(true);
    try {
      const updated = await publishTemplate(template.id, template.revision);
      if (updated !== null) setSelected(updated);
      await reload();
    } catch (error) {
      setDetailError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function archive(template: TemplateView) {
    setBusy(true);
    try {
      const updated = await archiveTemplate(template.id, template.revision);
      if (updated !== null) setSelected(updated);
      await reload();
    } catch (error) {
      setDetailError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="v-templates">
      <header className="v-templates__header">
        <div>
          <h1 className="v-page-header__title">Templates</h1>
          <p className="v-page-header__description">
            Start a new application from a template, or save one of yours so it can be reused. A
            template is a frozen snapshot: editing the application afterwards does not change it.
          </p>
        </div>
      </header>

      {notice !== null && (
        <p className="v-templates__notice" role="status">
          {notice}
        </p>
      )}

      <section className="v-templates__toolbar" aria-label="Filter templates">
        <label className="v-templates__field">
          <span className="v-templates__field-label">Search</span>
          <Input
            name="templateSearch"
            value={search}
            placeholder="Name, description or tag"
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <label className="v-templates__field">
          <span className="v-templates__field-label">Category</span>
          <Select
            name="templateCategory"
            value={category}
            options={categoryOptions.map((option) => ({
              value: option.value,
              label: option.label,
            }))}
            onChange={(event) => setCategory(event.target.value as TemplateCategory | 'all')}
          />
        </label>
        <label className="v-templates__field">
          <span className="v-templates__field-label">Sort</span>
          <Select
            name="templateSort"
            value={sort}
            options={SORT_OPTIONS.map((option) => ({ value: option.value, label: option.label }))}
            onChange={(event) => setSort(event.target.value as TemplateSort)}
          />
        </label>
        <label className="v-templates__toggle">
          <input
            type="checkbox"
            checked={includeDrafts}
            onChange={(event) => setIncludeDrafts(event.target.checked)}
          />
          <span>Include my drafts</span>
        </label>
      </section>

      {load.state === 'loading' && (
        <p className="v-templates__loading">
          <Spinner size="sm" aria-label="Loading templates" /> Loading templates
        </p>
      )}

      {load.state === 'error' && (
        <ErrorState
          title="Templates could not be loaded"
          description={load.message}
          retry={{ onClick: () => void reload() }}
        />
      )}

      {load.state === 'ready' && templates.length === 0 && (
        <EmptyState
          title="No templates yet"
          description={
            search.trim() === ''
              ? 'Save one of your applications as a template, and it will appear here.'
              : 'No template matches that search. Try a different word or category.'
          }
        />
      )}

      {templates.length > 0 && (
        <ul className="v-templates__grid">
          {templates.map((template) => (
            <li key={template.id} className="v-templates__card">
              <button
                type="button"
                className="v-templates__card-open"
                onClick={() => void openDetail(template.id)}
                aria-label={`Open ${template.name}`}
              >
                <span className="v-templates__card-top">
                  <span className="v-templates__card-name">{template.name}</span>
                  <Badge tone={statusTone(template.status)}>{statusLabel(template)}</Badge>
                </span>
                <span className="v-templates__card-category">
                  {TEMPLATE_CATEGORY_LABELS[template.category]}
                </span>
                {template.description !== '' && (
                  <span className="v-templates__card-description">{template.description}</span>
                )}
                <span className="v-templates__card-meta">
                  {template.latestRevision === null
                    ? 'No content yet'
                    : `Revision ${template.latestRevision}`}
                  {template.useCount > 0 && ` · used ${template.useCount}×`}
                </span>
                {template.tags.length > 0 && (
                  <span className="v-templates__tags">
                    {template.tags.map((tag) => (
                      <span key={tag} className="v-templates__tag">
                        {tag}
                      </span>
                    ))}
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}

      {selectedId !== null && (
        <section className="v-templates__detail" aria-label="Template details">
          {detailError !== null && (
            <p className="v-templates__error" role="alert">
              {detailError}
            </p>
          )}
          {selected === null && detailError === null && (
            <p className="v-templates__loading">
              <Spinner size="sm" aria-label="Loading template" /> Loading
            </p>
          )}
          {selected !== null && (
            <>
              <header className="v-templates__detail-head">
                <h2 className="v-templates__detail-title">{selected.name}</h2>
                <Badge tone={statusTone(selected.status)}>{statusLabel(selected)}</Badge>
              </header>
              <p className="v-templates__detail-description">
                {selected.description === ''
                  ? 'No description was given for this template.'
                  : selected.description}
              </p>
              <dl className="v-templates__facts">
                <div>
                  <dt>Category</dt>
                  <dd>{TEMPLATE_CATEGORY_LABELS[selected.category]}</dd>
                </div>
                <div>
                  <dt>Revision</dt>
                  <dd>{selected.latestRevision ?? 'none'}</dd>
                </div>
                <div>
                  <dt>Used</dt>
                  <dd>{selected.useCount} times</dd>
                </div>
                <div>
                  <dt>Author</dt>
                  <dd>{selected.authorName === '' ? 'unknown' : selected.authorName}</dd>
                </div>
              </dl>

              {selected.actions.use ? (
                <div className="v-templates__use">
                  <label className="v-templates__field">
                    <span className="v-templates__field-label">Name for the new application</span>
                    <Input
                      name="copyName"
                      value={copyName}
                      onChange={(event) => setCopyName(event.target.value)}
                    />
                  </label>
                  <Button disabled={busy} onClick={() => void startFromTemplate(selected)}>
                    Start with this template
                  </Button>
                </div>
              ) : (
                <p className="v-templates__unusable">
                  {selected.unusableReason ?? 'This template cannot be used right now.'}
                </p>
              )}

              {selected.isOwned && (
                <div className="v-templates__owner-actions">
                  {selected.actions.publish && (
                    <Button
                      variant="secondary"
                      disabled={busy}
                      onClick={() => void publish(selected)}
                    >
                      Publish
                    </Button>
                  )}
                  {selected.actions.archive && (
                    <Button
                      variant="secondary"
                      disabled={busy}
                      onClick={() => void archive(selected)}
                    >
                      Archive
                    </Button>
                  )}
                  {selected.sourceProjectId !== null && (
                    <Button
                      variant="secondary"
                      onClick={() => navigateToHash(`#/projects/${selected.sourceProjectId}`)}
                    >
                      Open the source application
                    </Button>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      )}

      <section className="v-templates__panel" aria-label="Save an application as a template">
        <h2 className="v-templates__panel-title">Save an application as a template</h2>
        <p className="v-templates__panel-note">
          Only the application&apos;s source files are copied. Credential files, dependencies and
          build output are left out, and a file that looks like it holds a secret stops the save
          rather than being quietly dropped.
        </p>
        {projects.length === 0 ? (
          <p className="v-templates__unusable">
            You have no applications to save yet. Create one first.
          </p>
        ) : (
          <div className="v-templates__form">
            <label className="v-templates__field">
              <span className="v-templates__field-label">Application</span>
              <Select
                name="templateSource"
                value={sourceId}
                placeholder="Choose an application"
                options={projects.map((project) => ({ value: project.id, label: project.name }))}
                onChange={(event) => setSourceId(event.target.value)}
              />
            </label>
            <label className="v-templates__field">
              <span className="v-templates__field-label">Template name</span>
              <Input
                name="templateName"
                value={templateName}
                placeholder="Studio starter"
                onChange={(event) => setTemplateName(event.target.value)}
              />
            </label>
            <label className="v-templates__field">
              <span className="v-templates__field-label">Category</span>
              <Select
                name="templateNewCategory"
                value={newCategory}
                options={TEMPLATE_CATEGORIES.map((id) => ({
                  value: id,
                  label: TEMPLATE_CATEGORY_LABELS[id],
                }))}
                onChange={(event) => setNewCategory(event.target.value as TemplateCategory)}
              />
            </label>
            <label className="v-templates__field v-templates__field--wide">
              <span className="v-templates__field-label">Description</span>
              <Textarea
                name="templateDescription"
                value={templateDescription}
                rows={2}
                placeholder="What this template gives you"
                onChange={(event) => setTemplateDescription(event.target.value)}
              />
            </label>
            <Button
              disabled={busy || sourceId === '' || templateName.trim().length < 2}
              onClick={() => void saveAsTemplate()}
            >
              Save as template
            </Button>
          </div>
        )}
      </section>

      <section className="v-templates__panel" aria-label="Remix an application">
        <h2 className="v-templates__panel-title">Remix one of your applications</h2>
        <p className="v-templates__panel-note">
          A remix is a separate application with its own files. The original is untouched, and the
          copy records which application it came from without granting access to it.
        </p>
        {projects.length === 0 ? (
          <p className="v-templates__unusable">You have no applications to remix yet.</p>
        ) : (
          <ul className="v-templates__remix-list">
            {projects.map((project) => (
              <li key={project.id} className="v-templates__remix-row">
                <span className="v-templates__remix-name">{project.name}</span>
                <Button variant="secondary" disabled={busy} onClick={() => void remix(project.id)}>
                  Remix
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
