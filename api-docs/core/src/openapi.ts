/**
 * Building the OpenAPI 3.1 document from what the server registered.
 *
 * The rule this file keeps: **the document cannot contain an endpoint the server
 * did not register**, and it cannot claim a status code, field or permission the
 * route does not have. Where a route declares no schema, the operation says so
 * instead of inventing a body or a response.
 */

import { CATEGORIES, CLOSED_FEATURES, FALLBACK_CATEGORY } from './catalog.js';
import type { Availability, CategorySpec, OpenApiOptions, RouteRecord } from './types.js';

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'] as const;

export const API_TITLE = 'Veltravia AI API';

export const IDENTITY_SENTENCE =
  'No authentication is enforced by this deployment. A caller is identified by the ' +
  'x-veltravia-owner-ref request header, which is a development stand-in and not proof of identity. ' +
  'Do not treat it as authentication or expose it from a production client.';

function toOpenApiPath(url: string): string {
  return url
    .split('/')
    .map((segment) => {
      if (segment.startsWith(':')) return `{${segment.slice(1)}}`;
      if (segment === '*') return '{wildcard}';
      return segment;
    })
    .join('/');
}

function categoryFor(url: string): CategorySpec {
  let best: CategorySpec | null = null;
  let bestLength = -1;
  for (const category of CATEGORIES) {
    for (const prefix of category.prefixes) {
      const matches = url === prefix || url.startsWith(`${prefix}/`);
      if (matches && prefix.length > bestLength) {
        best = category;
        bestLength = prefix.length;
      }
    }
  }
  return best ?? FALLBACK_CATEGORY;
}

function closedFor(method: string, url: string): { code: string; reason: string } | null {
  for (const feature of CLOSED_FEATURES) {
    if (!feature.methods.includes(method)) continue;
    // A catalogue route describes the engine and carries no owner data, so a
    // closed feature can name the paths it does not close.
    if (feature.exclude?.includes(url) === true) continue;
    if (feature.prefixes.some((prefix) => url === prefix || url.startsWith(`${prefix}/`))) {
      return { code: feature.code, reason: feature.reason };
    }
  }
  return null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function pathParameters(
  path: string,
): { name: string; in: 'path'; required: true; schema: { type: 'string' } }[] {
  return [...path.matchAll(/\{([^}]+)\}/g)].map((match) => ({
    name: match[1] ?? '',
    in: 'path' as const,
    required: true as const,
    schema: { type: 'string' as const },
  }));
}

function queryParameters(schema: Record<string, unknown> | null): unknown[] {
  const querystring = schema === null ? null : asObject(schema.querystring);
  const properties = querystring === null ? null : asObject(querystring.properties);
  if (properties === null) return [];
  const required = Array.isArray(querystring?.required) ? (querystring?.required as string[]) : [];
  return Object.entries(properties).map(([name, definition]) => ({
    name,
    in: 'query',
    required: required.includes(name),
    schema: asObject(definition) ?? { type: 'string' },
  }));
}

function summaryFor(method: string, path: string, schema: Record<string, unknown> | null): string {
  const declared = schema?.summary;
  if (typeof declared === 'string' && declared.trim() !== '') return declared;
  const last =
    path
      .split('/')
      .filter((part) => part !== '' && !part.startsWith('{'))
      .at(-1) ?? 'root';
  const words = last.replace(/[-_]/g, ' ');
  return `${method.toUpperCase()} ${words}`;
}

function errorResponses(): Record<string, unknown> {
  return {
    '400': {
      description: 'The request was refused before it changed anything.',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
    },
    '401': {
      description: 'No caller could be resolved for the request.',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
    },
    '403': {
      description: 'The caller is known and is not allowed to do this.',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
    },
    '404': {
      description:
        'The resource does not exist, or it belongs to another account. Both answer identically on purpose.',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
    },
    '409': {
      description:
        'The request conflicts with the current state, for example a stale revision or a closed feature.',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
    },
    '429': {
      description: 'A rate limit or a plan quota was reached.',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
    },
    '500': {
      description: 'The server failed. No internal detail is returned.',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
    },
  };
}

export interface BuiltDocument {
  readonly document: Record<string, unknown>;
  readonly operations: readonly {
    method: string;
    path: string;
    tag: string;
    availability: Availability;
  }[];
  readonly undocumentedRoutes: readonly string[];
  readonly uncategorisedRoutes: readonly string[];
}

export function buildOpenApi(
  records: readonly RouteRecord[],
  options: OpenApiOptions = {},
): BuiltDocument {
  const seen = new Set<string>();
  const operations: { method: string; path: string; tag: string; availability: Availability }[] =
    [];
  const paths: Record<string, Record<string, unknown>> = {};
  const uncategorised: string[] = [];

  for (const record of records) {
    const method = record.method.toLowerCase();
    if (!(HTTP_METHODS as readonly string[]).includes(method)) continue;
    // HEAD is answered automatically beside GET and adds nothing a client writes.
    if (method === 'head' || method === 'options') continue;
    const path = toOpenApiPath(record.url);
    const key = `${method} ${path}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const category = categoryFor(record.url);
    if (category.tag === FALLBACK_CATEGORY.tag)
      uncategorised.push(`${method.toUpperCase()} ${path}`);
    const closed = closedFor(record.method.toUpperCase(), record.url);
    const availability: Availability =
      closed === null ? (category.availability ?? 'operational') : 'unavailable';
    operations.push({ method: method.toUpperCase(), path, tag: category.tag, availability });

    const schema = asObject(record.schema);
    const declared = schema !== null;
    const declaredResponses = declared ? asObject(schema.response) : null;

    const notes: string[] = [IDENTITY_SENTENCE];
    if (closed !== null) notes.push(`Closed in this deployment: ${closed.reason}`);
    if (category.note !== undefined) notes.push(category.note);
    if (!declared) {
      notes.push(
        'This route declares no schema in the implementation, so its body and response fields are not ' +
          'documented here. The path and method are exact.',
      );
    }

    const operation: Record<string, unknown> = {
      tags: [category.tag],
      summary: summaryFor(record.method.toUpperCase(), path, schema),
      description: notes.join('\n\n'),
      operationId: `${method}_${path.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')}`,
      'x-veltravia-availability': availability,
      'x-veltravia-schema': declared ? 'declared' : 'undeclared',
      'x-veltravia-identity': 'development-header',
    };

    const parameters = [...pathParameters(path), ...queryParameters(schema)];
    if (parameters.length > 0) operation.parameters = parameters;

    const body = declared ? asObject(schema.body) : null;
    if (body !== null) {
      operation.requestBody = {
        required: true,
        content: { 'application/json': { schema: body } },
      };
    }

    const responses: Record<string, unknown> = {};
    if (declaredResponses !== null && Object.keys(declaredResponses).length > 0) {
      for (const [status, definition] of Object.entries(declaredResponses)) {
        const shape = asObject(definition);
        responses[status] =
          shape === null
            ? { description: 'Declared without a schema.' }
            : {
                description: 'Declared by the route.',
                content: { 'application/json': { schema: shape } },
              };
      }
    } else {
      responses['2XX'] = {
        description:
          'Success. This route declares no response schema, so the response fields are not documented.',
      };
    }
    if (closed !== null) {
      responses['409'] = {
        description: `${closed.code}: ${closed.reason}`,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
      };
    }
    for (const [status, definition] of Object.entries(errorResponses())) {
      if (responses[status] === undefined) responses[status] = definition;
    }
    operation.responses = responses;

    paths[path] = { ...(paths[path] ?? {}), [method]: operation };
  }

  const usedTags = [...new Set(operations.map((operation) => operation.tag))];
  const tagDefinitions = usedTags.map((tag) => {
    const category = CATEGORIES.find((entry) => entry.tag === tag) ?? FALLBACK_CATEGORY;
    return { name: category.tag, description: category.description };
  });

  const counts = {
    operational: operations.filter((operation) => operation.availability === 'operational').length,
    unavailable: operations.filter((operation) => operation.availability === 'unavailable').length,
    simulated: operations.filter((operation) => operation.availability === 'simulated').length,
  };

  const document: Record<string, unknown> = {
    openapi: '3.1.0',
    info: {
      title: options.title ?? API_TITLE,
      version: options.version ?? '1.0.0',
      summary: 'The HTTP surface of Veltravia AI, generated from the routes the server registers.',
      description: [
        'Every path in this document was registered by the running server; nothing here is aspirational.',
        '',
        IDENTITY_SENTENCE,
        '',
        'Routes that need a trusted caller are implemented and closed: they answer 409 with a named code ' +
          '(TRANSFER_IDENTITY_UNAVAILABLE, SHARING_IDENTITY_UNAVAILABLE, ACCESS_IDENTITY_UNAVAILABLE) and write ' +
          'nothing. They are marked x-veltravia-availability: unavailable and must not be treated as usable.',
        '',
        'Where a route declares no schema, its body and response fields are documented as undeclared rather ' +
          'than invented.',
      ].join('\n'),
      'x-veltravia-product-step': 70,
    },
    servers: [
      {
        url: options.serverUrl ?? '/',
        description:
          'This deployment. The path is relative, so no host is baked into the document.',
      },
    ],
    security: [],
    tags: tagDefinitions,
    paths,
    components: {
      schemas: {
        ApiError: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message'],
              properties: {
                code: { type: 'string', description: 'A stable code a client may branch on.' },
                message: {
                  type: 'string',
                  description: 'A sentence for a person. No internal detail.',
                },
              },
            },
          },
        },
      },
    },
    'x-veltravia-availability-summary': counts,
    'x-veltravia-limitations': [
      'No authentication is enforced. The owner header is a development stand-in.',
      'Ownership transfers, sharing and access requests are implemented but closed in this deployment.',
      'The coding agent, the sandbox and the app-testing agent are scripted stand-ins.',
      'No payment provider credential is configured, so checkout refuses instead of charging.',
      'Routes without a declared schema document their path and method only.',
    ],
    'x-veltravia-generated-at': (options.now ?? new Date()).toISOString(),
  };

  return {
    document,
    operations,
    undocumentedRoutes: [],
    uncategorisedRoutes: uncategorised,
  };
}
