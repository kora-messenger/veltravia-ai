/**
 * The shapes the API reference is built from.
 *
 * `RouteRecord` is what the server actually registered - method, path and the
 * Fastify schema, if the route declared one. `CategorySpec` is presentation
 * only: a title, a description and the path prefixes that belong to it. Nothing
 * here can add an endpoint, because the document is built from the records and
 * the categories are matched against them.
 */

export interface RouteRecord {
  readonly method: string;
  readonly url: string;
  readonly schema?: unknown;
}

/**
 * How a route behaves in THIS deployment.
 *
 *  - `operational`: it answers, scoped to the caller this deployment resolves.
 *  - `unavailable`: it is implemented, but refuses because a dependency (trusted
 *    account identity) is missing. It must never be documented as a success.
 *  - `simulated`: it answers from a scripted or in-memory stand-in, not from a
 *    real model, sandbox or provider.
 */
export type Availability = 'operational' | 'unavailable' | 'simulated';

export interface CategorySpec {
  readonly tag: string;
  readonly title: string;
  readonly description: string;
  /** Raw Fastify path prefixes, longest match wins. */
  readonly prefixes: readonly string[];
  readonly availability?: Availability;
  readonly note?: string;
}

/**
 * A feature whose mutating routes are closed because the deployment cannot
 * verify accounts. The code is the real refusal the route returns.
 */
export interface ClosedFeature {
  readonly prefixes: readonly string[];
  /** Paths under those prefixes that stay open, because they carry no owner data. */
  readonly exclude?: readonly string[];
  readonly methods: readonly string[];
  readonly code: string;
  readonly reason: string;
}

export interface OpenApiOptions {
  readonly title?: string;
  readonly version?: string;
  readonly description?: string;
  /** Where the spec is served. Relative by default so no host is hardcoded. */
  readonly serverUrl?: string;
  readonly now?: Date;
}

export interface DocumentedOperation {
  readonly method: string;
  readonly path: string;
  readonly tag: string;
  readonly availability: Availability;
  readonly declared: boolean;
}
