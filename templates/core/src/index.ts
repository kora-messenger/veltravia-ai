/**
 * Veltravia app remixing and templates (Step 65).
 *
 * The domain lives here: what a template is, which applications may become one,
 * what a manifest may contain, who may see it, and which revision a copy uses.
 * The API service owns the project engine and performs the copy; this package
 * decides whether there is a copy to perform.
 */
export * from './types.js';
export * from './errors.js';
export * from './limits.js';
export * from './manifest.js';
export * from './eligibility.js';
export * from './store.js';
export * from './manager.js';
