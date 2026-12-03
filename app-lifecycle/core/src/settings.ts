/**
 * Per-application settings: the shape, the validation, and the one rule that
 * matters most - **a settings change is metadata, never a secret store.**
 *
 * Everything here is validated on the server. The frontend may render a form,
 * but a value only exists because this file accepted it. Two properties are
 * enforced by construction:
 *
 *  1. No secrets. Keys and values that look like credentials are refused by the
 *     same detector the Project Engine uses for project metadata, so a token
 *     cannot be smuggled into an application's settings and then echoed back in
 *     a listing.
 *  2. No dangerous URLs. An icon or logo may be an http(s) URL; `data:`,
 *     `javascript:` and friends are refused, and so is a URL carrying a
 *     username/password in its authority.
 */

import { findSecretLikeFields } from '@veltravia/project-core';

import { AppLifecycleError } from './errors.js';

export const APP_VISIBILITIES = ['private', 'unlisted', 'public'] as const;
export type AppVisibility = (typeof APP_VISIBILITIES)[number];

export const APP_ENVIRONMENTS = ['development', 'preview', 'production'] as const;
export type AppEnvironment = (typeof APP_ENVIRONMENTS)[number];

export const APP_ICON_KINDS = ['glyph', 'url'] as const;
export type AppIconKind = (typeof APP_ICON_KINDS)[number];

export interface AppIcon {
  readonly kind: AppIconKind;
  readonly value: string;
}

export interface AppBranding {
  /** Six-digit hex, `#rrggbb`. */
  readonly accent: string | null;
  /** http(s) only. */
  readonly logoUrl: string | null;
}

export interface AppDeploymentPreferences {
  readonly autoDeployOnCheckpoint: boolean;
  readonly productionRequiresApproval: boolean;
}

export interface AppSettings {
  readonly name: string;
  readonly description: string;
  readonly icon: AppIcon | null;
  readonly branding: AppBranding;
  readonly visibility: AppVisibility;
  readonly defaultEnvironment: AppEnvironment;
  readonly deployment: AppDeploymentPreferences;
  readonly customDomain: string | null;
  /** Plain, secret-free metadata (validated here, on every write). */
  readonly metadata: Readonly<Record<string, unknown>>;
}

/** A patch: only the fields present are changed. */
export type AppSettingsPatch = Partial<AppSettings>;

export const DEFAULT_APP_SETTINGS: AppSettings = Object.freeze({
  name: '',
  description: '',
  icon: null,
  branding: Object.freeze({ accent: null, logoUrl: null }),
  visibility: 'private',
  defaultEnvironment: 'development',
  deployment: Object.freeze({ autoDeployOnCheckpoint: false, productionRequiresApproval: true }),
  customDomain: null,
  metadata: Object.freeze({}),
});

const NAME_MAX = 128;
const DESCRIPTION_MAX = 2000;
const METADATA_MAX_BYTES = 8192;
const HOSTNAME = /^(?!-)[a-z0-9-]{1,63}(?:\.(?!-)[a-z0-9-]{1,63})+$/i;
const HEX_COLOUR = /^#[0-9a-f]{6}$/i;

function invalid(fields: Record<string, string>): never {
  const names = Object.keys(fields).join(', ');
  throw new AppLifecycleError(
    'LIFECYCLE_SETTINGS_INVALID',
    `These settings are not valid: ${names}.`,
    fields,
  );
}

/** True when a URL is a plain http(s) URL with no credentials in it. */
export function isSafeHttpUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username !== '' || url.password !== '') return false;
  return url.hostname.length > 0;
}

/**
 * Validates a settings patch and returns the values to write.
 *
 * Unknown keys are refused rather than dropped: silently ignoring a field a
 * client believes it saved is how a UI ends up lying about state.
 */
export function validateSettingsPatch(raw: unknown): AppSettingsPatch {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    invalid({ settings: 'must be an object' });
  }
  const input = raw as Record<string, unknown>;
  const known = new Set([
    'name',
    'description',
    'icon',
    'branding',
    'visibility',
    'defaultEnvironment',
    'deployment',
    'customDomain',
    'metadata',
  ]);
  const unknown = Object.keys(input).filter((key) => !known.has(key));
  if (unknown.length > 0) {
    invalid(Object.fromEntries(unknown.map((key) => [key, 'is not a setting'])));
  }

  const fields: Record<string, string> = {};
  const patch: { -readonly [K in keyof AppSettings]?: AppSettings[K] } = {};

  if (input['name'] !== undefined) {
    const name = input['name'];
    if (typeof name !== 'string' || name.trim().length === 0) {
      fields['name'] = 'must be a non-empty string';
    } else if (name.length > NAME_MAX) {
      fields['name'] = `must be ${NAME_MAX} characters or fewer`;
    } else {
      patch.name = name.trim();
    }
  }

  if (input['description'] !== undefined) {
    const description = input['description'];
    if (typeof description !== 'string') fields['description'] = 'must be a string';
    else if (description.length > DESCRIPTION_MAX)
      fields['description'] = `must be ${DESCRIPTION_MAX} characters or fewer`;
    else patch.description = description;
  }

  if (input['icon'] !== undefined) {
    const icon = input['icon'];
    if (icon === null) {
      patch.icon = null;
    } else if (typeof icon !== 'object' || icon === null) {
      fields['icon'] = 'must be null or an object';
    } else {
      const { kind, value } = icon as Record<string, unknown>;
      if (!APP_ICON_KINDS.includes(kind as AppIconKind)) {
        fields['icon.kind'] = 'must be "glyph" or "url"';
      } else if (typeof value !== 'string' || value.trim().length === 0) {
        fields['icon.value'] = 'must be a non-empty string';
      } else if (kind === 'url' && !isSafeHttpUrl(value)) {
        fields['icon.value'] = 'must be an http(s) URL';
      } else if (kind === 'glyph' && value.length > 8) {
        fields['icon.value'] = 'a glyph is 8 characters or fewer';
      } else {
        patch.icon = { kind: kind as AppIconKind, value: value.trim() };
      }
    }
  }

  if (input['branding'] !== undefined) {
    const branding = input['branding'];
    if (typeof branding !== 'object' || branding === null || Array.isArray(branding)) {
      fields['branding'] = 'must be an object';
    } else {
      const { accent, logoUrl } = branding as Record<string, unknown>;
      let ok = true;
      if (accent !== undefined && accent !== null) {
        if (typeof accent !== 'string' || !HEX_COLOUR.test(accent)) {
          fields['branding.accent'] = 'must be a #rrggbb colour';
          ok = false;
        }
      }
      if (logoUrl !== undefined && logoUrl !== null) {
        if (typeof logoUrl !== 'string' || !isSafeHttpUrl(logoUrl)) {
          fields['branding.logoUrl'] = 'must be an http(s) URL';
          ok = false;
        }
      }
      if (ok) {
        patch.branding = {
          accent: typeof accent === 'string' ? accent.toLowerCase() : null,
          logoUrl: typeof logoUrl === 'string' ? logoUrl : null,
        };
      }
    }
  }

  if (input['visibility'] !== undefined) {
    const visibility = input['visibility'];
    if (!APP_VISIBILITIES.includes(visibility as AppVisibility)) {
      fields['visibility'] = `must be one of ${APP_VISIBILITIES.join(', ')}`;
    } else {
      patch.visibility = visibility as AppVisibility;
    }
  }

  if (input['defaultEnvironment'] !== undefined) {
    const environment = input['defaultEnvironment'];
    if (!APP_ENVIRONMENTS.includes(environment as AppEnvironment)) {
      fields['defaultEnvironment'] = `must be one of ${APP_ENVIRONMENTS.join(', ')}`;
    } else {
      patch.defaultEnvironment = environment as AppEnvironment;
    }
  }

  if (input['deployment'] !== undefined) {
    const deployment = input['deployment'];
    if (typeof deployment !== 'object' || deployment === null || Array.isArray(deployment)) {
      fields['deployment'] = 'must be an object';
    } else {
      const { autoDeployOnCheckpoint, productionRequiresApproval } = deployment as Record<
        string,
        unknown
      >;
      let ok = true;
      for (const [key, value] of [
        ['deployment.autoDeployOnCheckpoint', autoDeployOnCheckpoint],
        ['deployment.productionRequiresApproval', productionRequiresApproval],
      ] as const) {
        if (value !== undefined && typeof value !== 'boolean') {
          fields[key] = 'must be true or false';
          ok = false;
        }
      }
      if (ok) {
        patch.deployment = {
          autoDeployOnCheckpoint: autoDeployOnCheckpoint === true,
          // Approval defaults ON: a production deploy is the one action that
          // should never become automatic by omission.
          productionRequiresApproval: productionRequiresApproval !== false,
        };
      }
    }
  }

  if (input['customDomain'] !== undefined) {
    const domain = input['customDomain'];
    if (domain === null) {
      patch.customDomain = null;
    } else if (typeof domain !== 'string' || !HOSTNAME.test(domain) || domain.length > 253) {
      fields['customDomain'] = 'must be a hostname such as app.example.com, or null';
    } else {
      patch.customDomain = domain.toLowerCase();
    }
  }

  if (input['metadata'] !== undefined) {
    const metadata = input['metadata'];
    if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
      fields['metadata'] = 'must be an object';
    } else {
      const record = metadata as Record<string, unknown>;
      if (JSON.stringify(record).length > METADATA_MAX_BYTES) {
        fields['metadata'] = `must be under ${METADATA_MAX_BYTES} bytes`;
      } else {
        const secretKeys = findSecretLikeFields(record);
        if (secretKeys.length > 0) {
          // The KEY is named; the value never is, and never leaves this frame.
          throw new AppLifecycleError(
            'LIFECYCLE_SECRET_REJECTED',
            'Application settings cannot store credentials.',
            Object.fromEntries(secretKeys.map((key) => [key, 'looks like a credential'])),
          );
        }
        patch.metadata = record;
      }
    }
  }

  if (Object.keys(fields).length > 0) invalid(fields);
  return patch;
}

/** Applies a validated patch over existing settings. */
export function mergeSettings(current: AppSettings, patch: AppSettingsPatch): AppSettings {
  return Object.freeze({
    name: patch.name ?? current.name,
    description: patch.description ?? current.description,
    icon: patch.icon === undefined ? current.icon : patch.icon,
    branding: patch.branding ?? current.branding,
    visibility: patch.visibility ?? current.visibility,
    defaultEnvironment: patch.defaultEnvironment ?? current.defaultEnvironment,
    deployment: patch.deployment ?? current.deployment,
    customDomain: patch.customDomain === undefined ? current.customDomain : patch.customDomain,
    metadata: patch.metadata ?? current.metadata,
  });
}

/** True when a patch would change nothing (used to keep the audit trail quiet). */
export function isNoopPatch(current: AppSettings, patch: AppSettingsPatch): boolean {
  const merged = mergeSettings(current, patch);
  return JSON.stringify(merged) === JSON.stringify(current);
}
