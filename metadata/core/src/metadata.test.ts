import { describe, expect, it } from 'vitest';

import {
  AppMetadataError,
  DEFAULT_BRANDING,
  METADATA_LIMITS,
  defaultAppMetadata,
  defaultBranding,
  inheritableBranding,
  mergeAppMetadata,
  metadataForCopy,
  normalizeColor,
  readAppMetadata,
  readInheritableBranding,
  toStoredDocument,
  validateAppMetadataPatch,
} from './index.js';

const stamp = { at: '2026-12-20T09:00:00.000Z', by: 'Ijezie' };

function project(metadata?: unknown) {
  return {
    name: 'Alpha',
    description: 'First project',
    ...(metadata === undefined ? {} : { metadata }),
  };
}

describe('the document an application starts with', () => {
  it('falls back to the project row, and the platform colours', () => {
    const document = readAppMetadata(project());
    expect(document.name).toBe('Alpha');
    expect(document.shortDescription).toBe('First project');
    expect(document.category).toBe('other');
    expect(document.visibility).toBe('private');
    expect(document.branding).toEqual(defaultBranding());
    expect(document.branding.brandColor).toBe(DEFAULT_BRANDING.brandColor);
    expect(document.updatedAt).toBeNull();
  });

  it('keeps a name that exists in the row even when the document has none', () => {
    const document = readAppMetadata(project({ app: { category: 'store' } }));
    expect(document.name).toBe('Alpha');
    expect(document.category).toBe('store');
  });
});

describe('reading a row that is wrong in every way', () => {
  it('never throws, and never invents a value it cannot read', () => {
    for (const metadata of [
      null,
      'a string',
      [],
      { app: null },
      { app: 'nope' },
      { app: { category: 'not-a-category', visibility: 'official', tags: 'nope' } },
      { app: { branding: 'nope' } },
      { app: { branding: { brandColor: 'red', accentColor: '#zzz' } } },
      { app: { custom: ['not', 'an', 'object'] } },
    ]) {
      const document = readAppMetadata(project(metadata));
      expect(document.category).toBe('other');
      expect(document.visibility).toBe('private');
      expect(document.branding.brandColor).toBe(DEFAULT_BRANDING.brandColor);
      expect(document.branding.accentColor).toBe(DEFAULT_BRANDING.accentColor);
      expect(Array.isArray(document.tags)).toBe(true);
    }
  });

  it('drops an asset whose content type is not one we serve', () => {
    const document = readAppMetadata(
      project({
        app: {
          branding: {
            brandColor: '#112233',
            accentColor: '#445566',
            icon: {
              fileId: 'file_abc123',
              contentType: 'image/svg+xml',
              bytes: 10,
              uploadedAt: 'now',
            },
          },
        },
      }),
    );
    expect(document.branding.icon).toBeNull();
    expect(document.branding.brandColor).toBe('#112233');
  });

  it('keeps a stored document readable across a round trip', () => {
    const first = mergeAppMetadata(
      defaultAppMetadata('Alpha'),
      {
        name: 'Beta',
        shortDescription: 'A short line',
        fullDescription: 'A longer description.',
        category: 'dashboard',
        tags: ['one', 'Two'],
        brandColor: '#123456',
        accentColor: '#abcdef',
      },
      stamp,
    ).next;
    const reread = readAppMetadata(project({ app: toStoredDocument(first) }));
    expect(reread.name).toBe('Beta');
    expect(reread.category).toBe('dashboard');
    expect(reread.tags).toEqual(['one', 'Two']);
    expect(reread.branding.accentColor).toBe('#ABCDEF');
    expect(reread.updatedAt).toBe(stamp.at);
    expect(reread.updatedBy).toBe('Ijezie');
  });
});

describe('validating a change', () => {
  it('keeps only the fields that were sent', () => {
    const patch = validateAppMetadataPatch({ shortDescription: 'Hi' });
    expect(Object.keys(patch)).toEqual(['shortDescription']);
  });

  it('trims text and refuses an empty name', () => {
    expect(validateAppMetadataPatch({ name: '  Alpha  ' }).name).toBe('Alpha');
    expect(() => validateAppMetadataPatch({ name: '   ' })).toThrow(/must not be empty/);
  });

  it('bounds every text field', () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ name: 'a'.repeat(METADATA_LIMITS.nameMax + 1) }, /at most 80 characters/],
      [
        { shortDescription: 'a'.repeat(METADATA_LIMITS.shortDescriptionMax + 1) },
        /at most 160 characters/,
      ],
      [
        { fullDescription: 'a'.repeat(METADATA_LIMITS.fullDescriptionMax + 1) },
        /at most 4000 characters/,
      ],
      [{ tags: ['a'.repeat(METADATA_LIMITS.tagMax + 1)] }, /at most 24 characters/],
      [
        { tags: Array.from({ length: METADATA_LIMITS.tagsMax + 1 }, (_, i) => `t${i}`) },
        /at most 8/,
      ],
    ];
    for (const [input, message] of cases) {
      expect(() => validateAppMetadataPatch(input)).toThrow(message);
    }
  });

  it('refuses markup, link schemes, controls and credentials', () => {
    const bad = [
      '<script>alert(1)</script>',
      'A <b>bold</b> claim',
      'javascript:alert(1)',
      'data:text/html,<b>x</b>',
      'bell\u0007here',
      'zero\u200bwidth',
      'right\u202eto\u202cleft',
      'api_key: sk_live_1234567890abcdef',
      'token=abcdef1234567890abcdef',
    ];
    for (const value of bad) {
      expect(() => validateAppMetadataPatch({ fullDescription: value })).toThrow(AppMetadataError);
    }
  });

  it('allows a plain comparison and ordinary punctuation', () => {
    const patch = validateAppMetadataPatch({
      fullDescription: 'Cheaper than 5 < 6 rivals, "quoted", and 100% honest.',
    });
    expect(patch.fullDescription).toContain('5 < 6');
  });

  it('normalises a colour, and refuses one that cannot be read against the page', () => {
    expect(normalizeColor('c', '#abc')).toBe('#AABBCC');
    expect(validateAppMetadataPatch({ brandColor: '#3950e6' }).brandColor).toBe('#3950E6');
    expect(() => validateAppMetadataPatch({ brandColor: 'blue' })).toThrow(/hex colour/);
    expect(() => validateAppMetadataPatch({ brandColor: '#FFFFFF' })).toThrow(/too light/);
    expect(() => validateAppMetadataPatch({ brandColor: '#000000' })).toThrow(/too dark/);
  });

  it('dedupes tags case-insensitively and keeps the first spelling', () => {
    expect(validateAppMetadataPatch({ tags: ['Store', 'store', 'Web'] }).tags).toEqual([
      'Store',
      'Web',
    ]);
  });

  it('bounds custom metadata keys and values', () => {
    expect(validateAppMetadataPatch({ custom: { 'launch-date': '2026' } }).custom).toEqual({
      'launch-date': '2026',
    });
    expect(() => validateAppMetadataPatch({ custom: { 'Not A Key': 'x' } })).toThrow(
      /short lowercase identifiers/,
    );
    expect(() =>
      validateAppMetadataPatch({
        custom: Object.fromEntries(
          Array.from({ length: METADATA_LIMITS.customKeysMax + 1 }, (_, i) => [`k${i}`, 'v']),
        ),
      }),
    ).toThrow(/at most 8 keys/);
  });

  it('refuses a category or visibility this build does not know', () => {
    expect(() => validateAppMetadataPatch({ category: 'spaceship' })).toThrow(/category must be/);
    expect(() => validateAppMetadataPatch({ visibility: 'official' })).toThrow(
      /visibility must be/,
    );
  });

  it('checks an asset reference rather than trusting it', () => {
    const good = {
      fileId: 'file_abc123',
      contentType: 'image/png',
      bytes: 1024,
      uploadedAt: '2026-12-20T09:00:00.000Z',
    };
    expect(validateAppMetadataPatch({ icon: good }).icon).toEqual(good);
    expect(validateAppMetadataPatch({ icon: null }).icon).toBeNull();
    expect(() =>
      validateAppMetadataPatch({ icon: { ...good, contentType: 'image/svg+xml' } }),
    ).toThrow(/PNG, JPEG or WebP/);
    expect(() =>
      validateAppMetadataPatch({ icon: { ...good, bytes: METADATA_LIMITS.iconMaxBytes + 1 } }),
    ).toThrow(/at most 2048 KiB/);
    expect(() =>
      validateAppMetadataPatch({ cover: { ...good, bytes: METADATA_LIMITS.coverMaxBytes + 1 } }),
    ).toThrow(/at most 5120 KiB/);
    expect(() => validateAppMetadataPatch({ icon: { ...good, fileId: '' } })).toThrow(
      /reference an uploaded file/,
    );
  });
});

describe('merging a change', () => {
  it('leaves absent fields alone and clears null ones', () => {
    const start = mergeAppMetadata(
      defaultAppMetadata('Alpha'),
      { fullDescription: 'Body', brandColor: '#112233' },
      stamp,
    ).next;
    const cleared = mergeAppMetadata(start, { brandColor: undefined }, stamp).next;
    expect(cleared.fullDescription).toBe('Body');
    expect(cleared.branding.brandColor).toBe('#112233');

    const asset = mergeAppMetadata(
      start,
      {
        icon: {
          fileId: 'file_abc123',
          contentType: 'image/png',
          bytes: 10,
          uploadedAt: stamp.at,
        },
      },
      stamp,
    ).next;
    expect(asset.branding.icon).not.toBeNull();
    expect(mergeAppMetadata(asset, { icon: null }, stamp).next.branding.icon).toBeNull();
  });

  it('names exactly the fields that changed, and nothing else', () => {
    const start = defaultAppMetadata('Alpha', 'First project');
    const { changed } = mergeAppMetadata(start, { name: 'Beta', brandColor: '#112233' }, stamp);
    expect(changed.sort()).toEqual(['brandColor', 'name']);
  });

  it('reports no change when the values are the same', () => {
    const start = defaultAppMetadata('Alpha', 'First project');
    const { changed } = mergeAppMetadata(start, { name: 'Alpha' }, stamp);
    expect(changed).toEqual([]);
  });
});

describe('what a copy may inherit', () => {
  it('takes the colours, the category and the tags, and never an asset', () => {
    const document = mergeAppMetadata(
      defaultAppMetadata('Alpha'),
      {
        category: 'store',
        tags: ['shop'],
        brandColor: '#112233',
        accentColor: '#445566',
        icon: { fileId: 'file_abc123', contentType: 'image/png', bytes: 10, uploadedAt: stamp.at },
        cover: { fileId: 'file_def456', contentType: 'image/png', bytes: 20, uploadedAt: stamp.at },
      },
      stamp,
    ).next;
    const inherited = inheritableBranding(document);
    expect(inherited).toEqual({
      brandColor: '#112233',
      accentColor: '#445566',
      category: 'store',
      tags: ['shop'],
    });
    expect(JSON.stringify(inherited)).not.toContain('file_abc123');
  });

  it('writes only that block into a copy, keeping the caller provenance', () => {
    const metadata = metadataForCopy(
      { remix: { kind: 'template', templateId: 'tpl_1' } },
      {
        brandColor: '#112233',
        accentColor: '#445566',
        category: 'store',
        tags: ['shop'],
      },
      stamp,
    );
    expect(metadata.remix).toEqual({ kind: 'template', templateId: 'tpl_1' });
    const document = metadata.app as Record<string, unknown>;
    expect(document.category).toBe('store');
    expect(document.tags).toEqual(['shop']);
    expect(document.branding).toEqual({
      brandColor: '#112233',
      accentColor: '#445566',
      icon: null,
      cover: null,
    });
    // Nothing the source owner typed as text crosses over.
    expect(document.name).toBeUndefined();
    expect(document.fullDescription).toBeUndefined();
  });

  it('leaves the provenance untouched when there is nothing to inherit', () => {
    const metadata = metadataForCopy({ remix: { kind: 'remix' } }, null, stamp);
    expect(metadata).toEqual({ remix: { kind: 'remix' } });
  });

  it('reads an inherited block defensively', () => {
    expect(readInheritableBranding(null)).toBeNull();
    expect(readInheritableBranding('nope')).toBeNull();
    expect(readInheritableBranding({ brandColor: 'red', category: 'spaceship' })).toEqual({
      brandColor: DEFAULT_BRANDING.brandColor,
      accentColor: DEFAULT_BRANDING.accentColor,
      category: 'other',
      tags: [],
    });
  });
});
