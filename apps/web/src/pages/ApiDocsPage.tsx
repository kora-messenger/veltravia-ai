/**
 * API documentation, inside the application (Step 70).
 *
 * The reference itself is served by the API at /api/docs and needs nothing from
 * this build. This screen is the developer's entry point: what the API covers,
 * how many endpoints are open, closed or simulated, and a search over the real
 * specification the server publishes. It renders the server's answer, so a
 * deployment without an API host says so instead of showing an empty catalogue.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { errorMessage } from '../api/client';
import { getApiSpec, type ApiSpecSummary, type Availability } from '../api/api-docs';
import { Badge, Button, Card, EmptyState, ErrorState, Input, Spinner } from '../components/ui';

const TONE: Record<Availability, 'neutral' | 'warning' | 'error'> = {
  operational: 'neutral',
  simulated: 'warning',
  unavailable: 'error',
};

export function ApiDocsPage({ fetchImpl }: { fetchImpl?: typeof fetch } = {}) {
  const [spec, setSpec] = useState<ApiSpecSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      setSpec(await getApiSpec(fetchImpl === undefined ? {} : { fetchImpl }));
    } catch (error) {
      setLoadError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }, [fetchImpl]);

  useEffect(() => {
    void load();
  }, [load]);

  const shown = useMemo(() => {
    if (spec === null) return [];
    const needle = query.trim().toLowerCase();
    return spec.operations
      .filter((operation) => (category === '' ? true : operation.tag === category))
      .filter((operation) =>
        needle === ''
          ? true
          : `${operation.method} ${operation.path} ${operation.summary}`
              .toLowerCase()
              .includes(needle),
      )
      .slice(0, 200);
  }, [spec, query, category]);

  if (loading) {
    return (
      <section className="v-page" aria-labelledby="api-docs-heading">
        <h1 className="v-heading-2" id="api-docs-heading">
          API documentation
        </h1>
        <div className="v-settings__pending" role="status">
          <Spinner /> Reading the specification from the API…
        </div>
      </section>
    );
  }

  if (loadError !== null || spec === null) {
    return (
      <section className="v-page" aria-labelledby="api-docs-heading">
        <h1 className="v-heading-2" id="api-docs-heading">
          API documentation
        </h1>
        <ErrorState
          title="The API reference could not be loaded"
          description={`${loadError ?? 'The API published nothing.'} The reference is served by the API itself at /api/docs, so it needs a reachable API host; this deployment does not configure one for the web build.`}
          retry={{ label: 'Try again', onClick: () => void load() }}
        />
      </section>
    );
  }

  return (
    <section className="v-page" aria-labelledby="api-docs-heading">
      <h1 className="v-heading-2" id="api-docs-heading">
        API documentation
      </h1>
      <p className="v-settings__hint">
        {spec.title} {spec.version} · OpenAPI {spec.openapi}. Every endpoint below was registered by
        the server; nothing here is aspirational.
      </p>

      <div className="v-sharing__stats">
        <Badge>{spec.counts.operational} operational</Badge>
        <Badge tone={TONE.simulated}>{spec.counts.simulated} simulated</Badge>
        <Badge tone={TONE.unavailable}>{spec.counts.unavailable} closed</Badge>
      </div>

      <Card>
        <h2 className="v-heading-3">This deployment does not authenticate callers</h2>
        <p className="v-settings__hint">
          A caller is identified by the <code>x-veltravia-owner-ref</code> header, which is a
          development stand-in, not proof of identity. Endpoints marked <em>closed</em> are
          implemented but refuse with a named 409 code because trusted identity is missing.
        </p>
        <p className="v-settings__hint">
          The full interactive reference, with request and response detail, is served by the API at{' '}
          <code>/api/docs</code>, and its machine-readable specification at{' '}
          <code>/api/docs/openapi.json</code>.
        </p>
        <Button variant="ghost" size="sm" onClick={() => void load()}>
          Refresh specification
        </Button>
      </Card>

      <div className="v-sharing__filters">
        <Input
          label="Search endpoints"
          placeholder="Path, method or summary"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <label className="v-field">
          <span className="v-field__label">Category</span>
          <select
            className="v-input"
            value={category}
            aria-label="Filter by category"
            onChange={(event) => setCategory(event.target.value)}
          >
            <option value="">All categories</option>
            {spec.categories.map((entry) => (
              <option key={entry.tag} value={entry.tag}>
                {entry.tag} ({entry.count})
              </option>
            ))}
          </select>
        </label>
      </div>

      {shown.length === 0 ? (
        <EmptyState
          title="No endpoint matches that search"
          description="Try a shorter phrase, or clear the category filter."
          action={{
            label: 'Clear filters',
            onClick: () => {
              setQuery('');
              setCategory('');
            },
          }}
        />
      ) : (
        <ul className="v-sharing__list" aria-label="Endpoints">
          {shown.map((operation) => (
            <li key={`${operation.method} ${operation.path}`} className="v-sharing__row">
              <span className="v-badge">{operation.method}</span>
              <code className="v-sharing__path">{operation.path}</code>
              <span className="v-settings__hint">{operation.summary}</span>
              <Badge tone={TONE[operation.availability]}>{operation.availability}</Badge>
            </li>
          ))}
        </ul>
      )}
      <p className="v-settings__hint">
        Showing {shown.length} of {spec.operations.length} endpoints.
        {spec.limitations.length > 0 ? ` ${spec.limitations[0]}` : ''}
      </p>
    </section>
  );
}
