/**
 * Secure app embedding (Step 71).
 *
 * The screen is built for the state this deployment is actually in: embedding is
 * closed because nothing here can prove who an owner is. So the page leads with
 * that reason, keeps every control disabled, and never shows a fabricated "Active"
 * badge or a preview of an application it cannot serve.
 *
 * The whole surface is still here - name, application, approved origins, the
 * generated URL and snippet, the lifecycle controls, the audit trail - because it
 * is the real contract the API already enforces, and it becomes usable the day a
 * trusted identity provider is connected.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import {
  createEmbed,
  getEmbedCapabilities,
  getEmbedHistory,
  listEmbeds,
  setEmbedTransition,
  type CreatedEmbed,
  type EmbedCapabilities,
  type EmbedEventRecord,
  type EmbedRecord,
} from '../api/embeds';
import { Button } from '../components/ui/Button';
import { Input } from '../components/ui/Input';
import { Spinner } from '../components/ui/Spinner';

type LoadState =
  | { kind: 'loading' }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; capabilities: EmbedCapabilities; embeds: readonly EmbedRecord[] };

const STATUS_LABEL: Record<string, string> = {
  pending: 'Pending activation',
  active: 'Active',
  disabled: 'Disabled',
  revoked: 'Revoked',
  expired: 'Expired',
  unavailable: 'Unavailable',
};

/**
 * Status is shown as words, never as colour alone, and `active` is only ever
 * rendered from a backend status the server actually returned.
 */
function statusTone(status: string): string {
  return status === 'active' ? 'v-badge' : 'v-badge v-muted';
}

export interface EmbeddingPageProps {
  readonly projectId: string;
  readonly fetchImpl?: typeof fetch;
}

export function EmbeddingPage({ projectId, fetchImpl }: EmbeddingPageProps) {
  const options = useMemo(() => (fetchImpl === undefined ? {} : { fetchImpl }), [fetchImpl]);
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [history, setHistory] = useState<readonly EmbedEventRecord[]>([]);
  const [created, setCreated] = useState<CreatedEmbed | null>(null);
  const [name, setName] = useState('Website');
  const [originText, setOriginText] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState<'url' | 'snippet' | null>(null);

  const load = useCallback(async () => {
    setState({ kind: 'loading' });
    try {
      const capabilities = await getEmbedCapabilities(options);
      if (!capabilities.enabled) {
        setState({
          kind: 'unavailable',
          reason:
            capabilities.reason ??
            'Embedding needs a trusted account identity, and this deployment has none.',
        });
        return;
      }
      setState({ kind: 'ready', capabilities, embeds: await listEmbeds(projectId, options) });
    } catch (error) {
      setState({
        kind: 'error',
        message:
          error instanceof Error ? error.message : 'The embedding service could not be reached.',
      });
    }
  }, [options, projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  const origins = originText
    .split(/[\s,]+/)
    .map((value) => value.trim())
    .filter((value) => value !== '');

  async function onCreate() {
    setNotice(null);
    try {
      const result = await createEmbed({ projectId, name, origins, activate: false }, options);
      setCreated(result);
      setOriginText('');
      await load();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'The embed was not created.');
    }
  }

  async function onTransition(
    embed: EmbedRecord,
    transition: 'activate' | 'disable' | 'enable' | 'revoke',
  ) {
    setNotice(null);
    try {
      await setEmbedTransition(
        { embedId: embed.id, revision: embed.revision, transition },
        options,
      );
      setHistory(await getEmbedHistory(embed.id, options));
      await load();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'That change was refused.');
    }
  }

  async function onCopy(value: string, kind: 'url' | 'snippet') {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(kind);
      window.setTimeout(() => setCopied(null), 2000);
    } catch {
      setNotice('This browser would not let the page copy to the clipboard.');
    }
  }

  if (state.kind === 'loading') {
    return (
      <div className="v-loading" role="status">
        <Spinner aria-label="Loading embedding settings" />
      </div>
    );
  }

  if (state.kind === 'error') {
    return (
      <section className="v-page" aria-labelledby="embedding-title">
        <h1 id="embedding-title">Embedding</h1>
        <div className="v-card" role="alert">
          <p>{state.message}</p>
          <Button variant="secondary" onClick={() => void load()}>
            Try again
          </Button>
        </div>
      </section>
    );
  }

  if (state.kind === 'unavailable') {
    return (
      <section className="v-page" aria-labelledby="embedding-title">
        <h1 id="embedding-title">Embedding</h1>
        <div className="v-card" role="status">
          <h2>Embedding is closed on this deployment</h2>
          <p>{state.reason}</p>
          <p className="v-muted">
            The configuration, the approved-origin allowlist, the token handling and the audit trail
            are built and tested. Nothing can be created or activated until an owner can be
            verified, so no control here pretends to work.
          </p>
        </div>
      </section>
    );
  }

  return (
    <section className="v-page" aria-labelledby="embedding-title">
      <header className="v-page-head">
        <h1 id="embedding-title">Embedding</h1>
        <p className="v-muted">
          Let named websites frame this application. The browser enforces the list; a site that is
          not on it cannot frame anything.
        </p>
      </header>

      {notice !== null ? (
        <div className="v-card" role="alert">
          <p>{notice}</p>
        </div>
      ) : null}

      <div className="v-card">
        <h2>New embed</h2>
        <Input
          label="Name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Website"
        />
        <Input
          label="Approved origins"
          value={originText}
          onChange={(event) => setOriginText(event.target.value)}
          placeholder="https://example.com, https://partner.example.org"
        />
        <p className="v-muted">
          Exact origins only. Subdomains and other schemes are separate entries, and a wildcard is
          refused. Up to {state.capabilities.maxOrigins} origins.
        </p>
        {state.capabilities.publicUrlConfigured ? null : (
          <p className="v-muted" role="note">
            No public embed host is configured for this deployment, so no embed URL or iframe
            snippet can be generated yet. Deploy the API, then set its public https address.
          </p>
        )}
        <Button
          onClick={() => void onCreate()}
          disabled={origins.length === 0 || !state.capabilities.publicUrlConfigured}
        >
          Create embed
        </Button>
      </div>

      {created !== null ? (
        <div className="v-card">
          <h2>Token, shown once</h2>
          <p className="v-muted">
            This is the only time the token is shown. It is stored as a hash, so it cannot be
            recovered, only replaced.
          </p>
          <Input label="Embed URL" readOnly value={created.embedUrl} />
          <Button variant="secondary" onClick={() => void onCopy(created.embedUrl, 'url')}>
            {copied === 'url' ? 'Copied' : 'Copy URL'}
          </Button>
          <label htmlFor="embed-snippet">iframe snippet</label>
          <textarea id="embed-snippet" readOnly rows={4} value={created.iframeSnippet} />
          <Button variant="secondary" onClick={() => void onCopy(created.iframeSnippet, 'snippet')}>
            {copied === 'snippet' ? 'Copied' : 'Copy snippet'}
          </Button>
          <p className="v-muted">
            Preview is not offered: this deployment does not serve the application runtime to
            third-party pages, so a preview would be a picture of something that is not there.
          </p>
        </div>
      ) : null}

      {state.embeds.length === 0 ? (
        <div className="v-card">
          <h2>No embeds yet</h2>
          <p className="v-muted">
            An embed stays pending, and frames nothing, until it is activated.
          </p>
        </div>
      ) : (
        <ul className="v-list">
          {state.embeds.map((embed) => (
            <li key={embed.id} className="v-card">
              <div className="v-row">
                <h2>{embed.name}</h2>
                <span className={statusTone(embed.status)}>
                  {STATUS_LABEL[embed.status] ?? embed.status}
                </span>
              </div>
              <p className="v-muted">
                Token {embed.tokenHint} · revision {embed.revision}
              </p>
              <p className="v-muted">Created {new Date(embed.createdAt).toLocaleString()}</p>
              <p className="v-muted">Updated {new Date(embed.updatedAt).toLocaleString()}</p>
              <ul>
                {embed.origins.map((origin) => (
                  <li key={origin}>
                    <code>{origin}</code>
                  </li>
                ))}
              </ul>
              <div className="v-row">
                {embed.status === 'pending' ? (
                  <Button onClick={() => void onTransition(embed, 'activate')}>Activate</Button>
                ) : null}
                {embed.status === 'active' ? (
                  <Button variant="secondary" onClick={() => void onTransition(embed, 'disable')}>
                    Disable
                  </Button>
                ) : null}
                {embed.status === 'disabled' ? (
                  <Button onClick={() => void onTransition(embed, 'enable')}>Re-enable</Button>
                ) : null}
                {embed.status !== 'revoked' ? (
                  <Button variant="danger" onClick={() => void onTransition(embed, 'revoke')}>
                    Revoke
                  </Button>
                ) : null}
                <Button
                  variant="ghost"
                  onClick={() => void getEmbedHistory(embed.id, options).then(setHistory)}
                >
                  History
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {history.length > 0 ? (
        <div className="v-card">
          <h2>Audit history</h2>
          <ul>
            {history.map((event) => (
              <li key={event.id}>
                <code>{event.kind}</code> · {new Date(event.occurredAt).toLocaleString()}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
