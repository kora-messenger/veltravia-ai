/**
 * How an application looks, in the small amount a card or a header needs.
 *
 * This lives apart from `projects.ts` on purpose. The data API module is mocked
 * wholesale in tests, and a pure reading helper that components import directly
 * should not have to be stubbed by every one of them. It also keeps the rule in
 * one place: what a surface may draw with is a colour, an accent and two
 * pictures, never the metadata document.
 */

export interface ProjectBrandingSummary {
  readonly brandColor: string;
  readonly accentColor: string;
  readonly iconUrl: string | null;
  readonly coverUrl: string | null;
}

const HEX = /^#[0-9a-fA-F]{6}$/;

/** The look of an application nobody has branded: the platform's own tokens. */
export const DEFAULT_BRANDING_SUMMARY: ProjectBrandingSummary = {
  brandColor: '#3950E6',
  accentColor: '#FF773C',
  iconUrl: null,
  coverUrl: null,
};

function fileIdOf(value: unknown): string | null {
  if (value === null || typeof value !== 'object') return null;
  const fileId = (value as Record<string, unknown>).fileId;
  return typeof fileId === 'string' && fileId !== '' ? fileId : null;
}

/**
 * Reads the branding summary out of a project row, whatever is there.
 *
 * Defensive by design: a row written before Step 66, or by a hand edit, still
 * produces a usable look rather than throwing inside a card. The file route is
 * the same one the file screens already use, and it is the server that decides
 * whether the caller may read those bytes.
 */
export function toBrandingSummary(metadata: unknown, projectId: string): ProjectBrandingSummary {
  if (metadata === null || typeof metadata !== 'object') return DEFAULT_BRANDING_SUMMARY;
  const app = (metadata as Record<string, unknown>).app;
  if (app === null || typeof app !== 'object') return DEFAULT_BRANDING_SUMMARY;
  const branding = (app as Record<string, unknown>).branding;
  if (branding === null || typeof branding !== 'object') return DEFAULT_BRANDING_SUMMARY;
  const record = branding as Record<string, unknown>;
  const iconFileId = fileIdOf(record.icon);
  const coverFileId = fileIdOf(record.cover);
  return {
    brandColor:
      typeof record.brandColor === 'string' && HEX.test(record.brandColor)
        ? record.brandColor
        : DEFAULT_BRANDING_SUMMARY.brandColor,
    accentColor:
      typeof record.accentColor === 'string' && HEX.test(record.accentColor)
        ? record.accentColor
        : DEFAULT_BRANDING_SUMMARY.accentColor,
    // The application's own routes, not a file URL: the same owner rule that
    // guards the settings guards the picture, and no storage reference reaches
    // the page.
    iconUrl:
      iconFileId === null ? null : `/api/projects/${encodeURIComponent(projectId)}/metadata/icon`,
    coverUrl:
      coverFileId === null ? null : `/api/projects/${encodeURIComponent(projectId)}/metadata/cover`,
  };
}

/**
 * The branding a component may draw with, whatever it was handed.
 *
 * A card or a detail header should never fail to render because a field is
 * missing: the name is the meaning, and the colour is decoration.
 */
export function brandingOf(project: {
  readonly branding?: ProjectBrandingSummary;
}): ProjectBrandingSummary {
  return project.branding ?? DEFAULT_BRANDING_SUMMARY;
}
