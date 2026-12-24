/**
 * The memory screen (Step 78).
 *
 * This page tells someone what is stored about them, and it has to be honest in every
 * direction: no invented records, no claimed save that did not happen, no percentage of a
 * process that does not exist, and a plain refusal when the deployment cannot prove who is
 * asking. Three things are deliberately distinguished in the interface:
 *
 *   - **Saved memory**: rows that exist, with their category, confidence and source.
 *   - **Proposed memory**: candidates the assistant suggested, which are NOT used in
 *     answers until accepted. They are shown separately so the difference is visible.
 *   - **Not stored**: the empty states say so, rather than implying something was kept.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import {
  MEMORY_CATEGORIES,
  MEMORY_CATEGORY_LABELS,
  clearMemoryScope,
  correctMemory,
  decideCandidate,
  fetchMemoryCapabilities,
  fetchMemoryHistory,
  fetchMemorySettings,
  fetchMemoryStats,
  forgetMemory,
  listMemories,
  rememberMemory,
  updateMemory,
  updateMemorySettings,
  type AssistantMemoryRecord,
  type MemoryCapabilitiesView,
  type MemoryCategory,
  type MemoryEventView,
  type MemorySettingsView,
  type MemoryStatsView,
} from '../api/assistant-memory';
import { Button } from '../components/ui/Button';
import { Spinner } from '../components/ui/Spinner';
import './assistant-memory.css';

export interface MemoryPageProps {
  readonly fetchImpl?: typeof fetch;
  /** The project in view, when the page is opened from one. */
  readonly projectId?: string | null;
}

type Phase = 'loading' | 'unavailable' | 'error' | 'ready';

const STATUS_LABEL: Record<string, string> = {
  active: 'Saved',
  candidate: 'Proposed',
  archived: 'Archived',
  superseded: 'Replaced',
  deleted: 'Deleted',
};

function when(value: string | null): string {
  return value === null ? 'not set' : new Date(value).toLocaleString();
}

function retentionText(memory: AssistantMemoryRecord): string {
  if (memory.pinned) return 'Pinned, kept until you unpin it';
  if (memory.retention.expiresAt === null) return 'Kept until you delete it';
  return `Expires ${when(memory.retention.expiresAt)}`;
}

export function MemoryPage({ fetchImpl, projectId = null }: MemoryPageProps) {
  const [phase, setPhase] = useState<Phase>('loading');
  const [capabilities, setCapabilities] = useState<MemoryCapabilitiesView | null>(null);
  const [settings, setSettings] = useState<MemorySettingsView | null>(null);
  const [stats, setStats] = useState<MemoryStatsView | null>(null);
  const [memories, setMemories] = useState<readonly AssistantMemoryRecord[]>([]);
  const [text, setText] = useState('');
  const [category, setCategory] = useState<MemoryCategory | 'all'>('all');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [historyFor, setHistoryFor] = useState<string | null>(null);
  const [history, setHistory] = useState<readonly MemoryEventView[]>([]);
  const [newTitle, setNewTitle] = useState('');
  const [newContent, setNewContent] = useState('');
  const [newCategory, setNewCategory] = useState<MemoryCategory>('user');
  const options = useMemo(() => (fetchImpl === undefined ? {} : { fetchImpl }), [fetchImpl]);

  const load = useCallback(async () => {
    setPhase('loading');
    try {
      const state = await fetchMemoryCapabilities(options);
      setCapabilities(state);
      if (!state.enabled) {
        setPhase('unavailable');
        return;
      }
      const [nextStats, nextSettings, rows] = await Promise.all([
        fetchMemoryStats(options),
        fetchMemorySettings(options),
        listMemories({ limit: 50 }, options),
      ]);
      setStats(nextStats);
      setSettings(nextSettings);
      setMemories(rows);
      setMessage('');
      setPhase('ready');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Your memory could not be read.');
      setPhase('error');
    }
  }, [options]);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    const needle = text.trim().toLowerCase();
    return memories.filter((memory) => {
      if (category !== 'all' && memory.category !== category) return false;
      if (needle === '') return true;
      return `${memory.title}\n${memory.content}`.toLowerCase().includes(needle);
    });
  }, [memories, category, text]);

  const saved = filtered.filter((memory) => memory.status === 'active');
  const proposed = filtered.filter((memory) => memory.status === 'candidate');

  async function run(key: string, work: () => Promise<void>) {
    setBusy(key);
    try {
      await work();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The change was refused.');
    } finally {
      setBusy(null);
    }
  }

  const refresh = async () => {
    const [nextStats, rows] = await Promise.all([
      fetchMemoryStats(options),
      listMemories({ limit: 50 }, options),
    ]);
    setStats(nextStats);
    setMemories(rows);
  };

  return (
    <section className="v-memory" data-testid="memory-page">
      <header className="v-memory__head">
        <div>
          <h1>Memory</h1>
          <p className="v-muted">
            What the assistant remembers about you, where each memory came from, and how long it
            keeps it. Nothing here is used as an instruction, and nothing is remembered unless you
            allow it.
          </p>
        </div>
        <Button onClick={() => void load()} disabled={phase === 'loading'}>
          Refresh
        </Button>
      </header>

      {phase === 'loading' ? (
        <div className="v-memory__state" data-testid="memory-loading">
          <Spinner /> <span>Reading your memory…</span>
        </div>
      ) : null}

      {phase === 'unavailable' ? (
        <div className="v-card v-memory__state" role="alert" data-testid="memory-unavailable">
          <h2>Memory is closed in this deployment</h2>
          <p className="v-muted">{capabilities?.reason}</p>
          <p className="v-muted">
            The engine is built and tested: six categories, provenance, confidence, versions,
            retention, deletion that clears the content and its derived copies, and an audit trail
            that outlives the record. What is missing is proof of who is asking, and reading
            somebody&apos;s remembered details without that would mean reading them on trust.
          </p>
        </div>
      ) : null}

      {phase === 'error' ? (
        <div className="v-card v-memory__state" role="alert" data-testid="memory-error">
          <h2>Your memory could not be read</h2>
          <p className="v-muted">{message}</p>
          <Button onClick={() => void load()}>Try again</Button>
        </div>
      ) : null}

      {message !== '' && phase === 'ready' ? (
        <div className="v-card" role="alert">
          <p>{message}</p>
        </div>
      ) : null}

      {phase === 'ready' ? (
        <>
          <div className="v-card v-memory__overview" data-testid="memory-overview">
            <h2>Overview</h2>
            <dl className="v-memory__facts">
              <div>
                <dt>Saved</dt>
                <dd>{stats?.active ?? 0}</dd>
              </div>
              <div>
                <dt>Proposed</dt>
                <dd>{stats?.candidates ?? 0}</dd>
              </div>
              <div>
                <dt>Expiring within a week</dt>
                <dd>{stats?.expiringSoon ?? 0}</dd>
              </div>
              <div>
                <dt>Total records</dt>
                <dd>{stats?.total ?? 0}</dd>
              </div>
            </dl>
            <ul className="v-memory__by-category">
              {MEMORY_CATEGORIES.map((entry) => (
                <li key={entry}>
                  <strong>{MEMORY_CATEGORY_LABELS[entry]}</strong>{' '}
                  <span className="v-muted">{stats?.byCategory[entry] ?? 0}</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="v-card v-memory__controls">
            <label>
              <span>Search</span>
              <input
                aria-label="Search memory"
                value={text}
                onChange={(event) => setText(event.target.value)}
              />
            </label>
            <label>
              <span>Category</span>
              <select
                aria-label="Filter by category"
                value={category}
                onChange={(event) => setCategory(event.target.value as MemoryCategory | 'all')}
              >
                <option value="all">All categories</option>
                {MEMORY_CATEGORIES.map((entry) => (
                  <option key={entry} value={entry}>
                    {MEMORY_CATEGORY_LABELS[entry]}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {proposed.length > 0 ? (
            <div className="v-card v-memory__proposed" data-testid="memory-proposed">
              <h2>Proposed, not used yet</h2>
              <p className="v-muted">
                The assistant suggested these. They are not used in answers until you accept them.
              </p>
              <ul>
                {proposed.map((memory) => (
                  <li key={memory.id} data-testid="memory-proposed-row">
                    <div>
                      <strong>{memory.title}</strong>
                      <p className="v-muted">{memory.content}</p>
                      <p className="v-muted">
                        {MEMORY_CATEGORY_LABELS[memory.category]} · confidence {memory.confidence} ·
                        from {memory.source.origin}
                      </p>
                    </div>
                    <div className="v-memory__actions">
                      <Button
                        onClick={() =>
                          void run(memory.id, async () => {
                            await decideCandidate(memory.id, 'accept', memory.revision, options);
                            await refresh();
                          })
                        }
                        disabled={busy === memory.id}
                      >
                        Accept
                      </Button>
                      <Button
                        onClick={() =>
                          void run(memory.id, async () => {
                            await decideCandidate(memory.id, 'reject', memory.revision, options);
                            await refresh();
                          })
                        }
                        disabled={busy === memory.id}
                      >
                        Reject
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <div className="v-card v-memory__new">
            <h2>Remember something</h2>
            <div className="v-memory__controls">
              <label>
                <span>Category</span>
                <select
                  aria-label="New memory category"
                  value={newCategory}
                  onChange={(event) => setNewCategory(event.target.value as MemoryCategory)}
                >
                  {MEMORY_CATEGORIES.map((entry) => (
                    <option key={entry} value={entry}>
                      {MEMORY_CATEGORY_LABELS[entry]}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <span>Title</span>
                <input
                  aria-label="Memory title"
                  value={newTitle}
                  onChange={(event) => setNewTitle(event.target.value)}
                />
              </label>
            </div>
            <label>
              <span>What should be remembered?</span>
              <textarea
                aria-label="Memory content"
                rows={3}
                value={newContent}
                onChange={(event) => setNewContent(event.target.value)}
              />
            </label>
            <div className="v-memory__actions">
              <Button
                onClick={() =>
                  void run('new', async () => {
                    await rememberMemory(
                      {
                        category: newCategory,
                        title: newTitle,
                        content: newContent,
                        ...(projectId === null ? {} : { projectId }),
                      },
                      options,
                    );
                    setNewTitle('');
                    setNewContent('');
                    setMessage('');
                    await refresh();
                  })
                }
                disabled={busy === 'new' || newTitle.trim() === '' || newContent.trim() === ''}
              >
                Save to memory
              </Button>
            </div>
          </div>

          {saved.length === 0 ? (
            <div className="v-card v-memory__state" data-testid="memory-empty">
              <h2>Nothing is stored yet</h2>
              <p className="v-muted">
                {text.trim() === '' && category === 'all'
                  ? 'The assistant has not been asked to remember anything. Conversations are not saved to memory automatically unless you switch that on below.'
                  : 'No saved memory matches that search.'}
              </p>
            </div>
          ) : (
            <ul className="v-memory__list">
              {saved.map((memory) => (
                <li key={memory.id} className="v-card v-memory__item" data-testid="memory-row">
                  <div className="v-memory__row">
                    <div>
                      <h2>{memory.title}</h2>
                      <p>{memory.content}</p>
                    </div>
                    <span className={`v-memory__badge v-memory__badge--${memory.status}`}>
                      {STATUS_LABEL[memory.status] ?? memory.status}
                    </span>
                  </div>

                  <dl className="v-memory__facts">
                    <div>
                      <dt>Category</dt>
                      <dd>{MEMORY_CATEGORY_LABELS[memory.category]}</dd>
                    </div>
                    <div>
                      <dt>Confidence</dt>
                      <dd>{memory.confidence}</dd>
                    </div>
                    <div>
                      <dt>Verification</dt>
                      <dd>{memory.verification}</dd>
                    </div>
                    <div>
                      <dt>Source</dt>
                      <dd data-testid="memory-source">
                        {memory.source.label ?? memory.source.origin}
                        {memory.source.referenceId === null
                          ? ''
                          : ` (${memory.source.referenceId})`}
                      </dd>
                    </div>
                    <div>
                      <dt>Retention</dt>
                      <dd>{retentionText(memory)}</dd>
                    </div>
                    <div>
                      <dt>Updated</dt>
                      <dd>{when(memory.updatedAt)}</dd>
                    </div>
                  </dl>

                  <div className="v-memory__actions">
                    <Button
                      onClick={() => {
                        setEditing(editing === memory.id ? null : memory.id);
                        setDraft(memory.content);
                      }}
                    >
                      {editing === memory.id ? 'Cancel edit' : 'Edit'}
                    </Button>
                    <Button
                      onClick={() =>
                        void run(memory.id, async () => {
                          await updateMemory(
                            memory.id,
                            { expectedRevision: memory.revision, pinned: !memory.pinned },
                            options,
                          );
                          await refresh();
                        })
                      }
                      disabled={busy === memory.id}
                    >
                      {memory.pinned ? 'Unpin' : 'Pin'}
                    </Button>
                    <Button
                      onClick={() =>
                        void run(memory.id, async () => {
                          await forgetMemory(memory.id, options);
                          await refresh();
                        })
                      }
                      disabled={busy === memory.id}
                    >
                      Delete
                    </Button>
                    <Button
                      onClick={() =>
                        void run(memory.id, async () => {
                          if (historyFor === memory.id) {
                            setHistoryFor(null);
                            return;
                          }
                          setHistoryFor(memory.id);
                          setHistory(await fetchMemoryHistory(memory.id, options));
                        })
                      }
                    >
                      {historyFor === memory.id ? 'Hide history' : 'History'}
                    </Button>
                  </div>

                  {editing === memory.id ? (
                    <div className="v-memory__edit">
                      <label>
                        <span>Correct this memory</span>
                        <textarea
                          aria-label="Corrected memory content"
                          rows={3}
                          value={draft}
                          onChange={(event) => setDraft(event.target.value)}
                        />
                      </label>
                      <Button
                        onClick={() =>
                          void run(memory.id, async () => {
                            // A correction supersedes rather than overwrites: the old text stays
                            // readable in history, and the new one carries the provenance.
                            await correctMemory(
                              memory.id,
                              { expectedRevision: memory.revision, content: draft },
                              options,
                            );
                            setEditing(null);
                            await refresh();
                          })
                        }
                        disabled={busy === memory.id || draft.trim() === ''}
                      >
                        Save correction
                      </Button>
                    </div>
                  ) : null}

                  {historyFor === memory.id ? (
                    history.length === 0 ? (
                      <p className="v-muted">Nothing recorded yet.</p>
                    ) : (
                      <ul className="v-memory__history" data-testid="memory-history">
                        {history.map((event) => (
                          <li key={event.id}>
                            <span>{when(event.occurredAt)}</span>
                            <strong>{event.kind}</strong>
                          </li>
                        ))}
                      </ul>
                    )
                  ) : null}
                </li>
              ))}
            </ul>
          )}

          <div className="v-card v-memory__settings" data-testid="memory-settings">
            <h2>Retention and automatic memory</h2>
            <p className="v-muted">
              Automatic memory is off unless you switch it on. When it is on, the assistant may
              propose memories, and a proposal is never used in answers until you accept it.
            </p>
            <label className="v-memory__switch">
              <input
                type="checkbox"
                aria-label="Allow automatic memory proposals"
                checked={settings?.automaticMemoryEnabled ?? false}
                onChange={(event) =>
                  void run('settings', async () => {
                    const next = await updateMemorySettings(
                      { automaticMemoryEnabled: event.target.checked },
                      options,
                    );
                    setSettings(next);
                  })
                }
              />
              <span>Let the assistant propose memories</span>
            </label>
            <label className="v-memory__switch">
              <input
                type="checkbox"
                aria-label="Accept proposals without review"
                checked={settings?.autoAcceptCandidates ?? false}
                onChange={(event) =>
                  void run('settings', async () => {
                    const next = await updateMemorySettings(
                      { autoAcceptCandidates: event.target.checked },
                      options,
                    );
                    setSettings(next);
                  })
                }
              />
              <span>Accept proposals without asking me</span>
            </label>
            <label>
              <span>Keep conversation memory for (days)</span>
              <input
                type="number"
                min={1}
                max={3650}
                aria-label="Conversation retention days"
                value={settings?.conversationRetentionDays ?? ''}
                onChange={(event) => {
                  const value = Number(event.target.value);
                  if (!Number.isFinite(value) || value <= 0) return;
                  void run('settings', async () => {
                    const next = await updateMemorySettings(
                      { conversationRetentionDays: value },
                      options,
                    );
                    setSettings(next);
                  });
                }}
              />
            </label>
            <div className="v-memory__actions">
              <Button
                onClick={() =>
                  void run('clear-conversation', async () => {
                    await clearMemoryScope({ category: 'conversation' }, options);
                    await refresh();
                  })
                }
                disabled={busy === 'clear-conversation'}
              >
                Clear conversation memory
              </Button>
              {projectId === null ? null : (
                <Button
                  onClick={() =>
                    void run('clear-project', async () => {
                      await clearMemoryScope({ projectId }, options);
                      await refresh();
                    })
                  }
                  disabled={busy === 'clear-project'}
                >
                  Clear this project&apos;s memory
                </Button>
              )}
            </div>
          </div>
        </>
      ) : null}
    </section>
  );
}
