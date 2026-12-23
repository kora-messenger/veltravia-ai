/**
 * The API reference, as the web application reads it.
 *
 * It asks the API for the specification it publishes, so the screen can never
 * describe a different API than the server serves. A payload that is not an
 * OpenAPI 3.1 document becomes a typed error rather than a half-filled page.
 */
import { apiRequest } from './client';

export type Availability = 'operational' | 'unavailable' | 'simulated';

export interface ApiOperation {
  readonly method: string;
  readonly path: string;
  readonly summary: string;
  readonly tag: string;
  readonly availability: Availability;
  readonly declared: boolean;
}

export interface ApiSpecSummary {
  readonly title: string;
  readonly version: string;
  readonly openapi: string;
  readonly description: string;
  readonly counts: Readonly<Record<Availability, number>>;
  readonly categories: readonly { tag: string; description: string; count: number }[];
  readonly operations: readonly ApiOperation[];
  readonly limitations: readonly string[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function summariseSpec(raw: unknown): ApiSpecSummary {
  const document = asRecord(raw);
  const info = asRecord(document?.info);
  const paths = asRecord(document?.paths);
  if (document === null || info === null || paths === null) {
    throw new Error('The API published a specification this screen cannot read.');
  }
  if (document.openapi !== '3.1.0') {
    throw new Error('The API published a specification that is not OpenAPI 3.1.');
  }
  const tags = new Map<string, string>();
  for (const entry of Array.isArray(document.tags) ? document.tags : []) {
    const tag = asRecord(entry);
    if (tag !== null && typeof tag.name === 'string') {
      tags.set(tag.name, typeof tag.description === 'string' ? tag.description : '');
    }
  }
  const operations: ApiOperation[] = [];
  for (const [path, methods] of Object.entries(paths)) {
    const map = asRecord(methods);
    if (map === null) continue;
    for (const [method, raw_] of Object.entries(map)) {
      const operation = asRecord(raw_);
      if (operation === null) continue;
      const tagsOf = Array.isArray(operation.tags) ? operation.tags : [];
      const availability = operation['x-veltravia-availability'];
      operations.push({
        method: method.toUpperCase(),
        path,
        summary: typeof operation.summary === 'string' ? operation.summary : '',
        tag: typeof tagsOf[0] === 'string' ? tagsOf[0] : 'other',
        availability:
          availability === 'unavailable' || availability === 'simulated'
            ? availability
            : 'operational',
        declared: operation['x-veltravia-schema'] === 'declared',
      });
    }
  }
  const counts: Record<Availability, number> = { operational: 0, unavailable: 0, simulated: 0 };
  for (const operation of operations) counts[operation.availability] += 1;
  const categories = [...tags.entries()]
    .map(([tag, description]) => ({
      tag,
      description,
      count: operations.filter((operation) => operation.tag === tag).length,
    }))
    .filter((category) => category.count > 0)
    .sort((a, b) => b.count - a.count);
  return {
    title: typeof info.title === 'string' ? info.title : 'Veltravia AI API',
    version: typeof info.version === 'string' ? info.version : '',
    openapi: document.openapi,
    description: typeof info.description === 'string' ? info.description : '',
    counts,
    categories,
    operations: operations.sort((a, b) => a.path.localeCompare(b.path)),
    limitations: (Array.isArray(document['x-veltravia-limitations'])
      ? document['x-veltravia-limitations']
      : []
    ).filter((entry): entry is string => typeof entry === 'string'),
  };
}

export async function getApiSpec(
  options: { fetchImpl?: typeof fetch } = {},
): Promise<ApiSpecSummary> {
  const raw = await apiRequest<unknown>('/api/docs/openapi.json', {
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  return summariseSpec(raw);
}
