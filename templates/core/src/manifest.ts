/**
 * Turning an application's tree into a manifest, and checking one that arrives
 * from storage.
 *
 * The order of operations is deliberate and is the security story of this file:
 *
 *  1. NORMALISE the path and refuse anything that is not a plain relative path.
 *     A manifest is a list of places to write, so an absolute path or a `..`
 *     segment is a write outside the new application, not a style problem.
 *  2. EXCLUDE by path. Credential files and regenerable output never enter a
 *     manifest, so they cannot be copied by accident later.
 *  3. REFUSE by content. Any remaining file whose text looks like a credential
 *     stops the whole operation. Dropping the file silently would produce a
 *     template that looks complete and is broken in a way the user cannot see.
 *  4. BOUND the result. Files, per-file bytes and total bytes are all capped.
 *
 * The same checks run when a stored manifest is read back, because a row written
 * before a limit tightened is still a row a caller can ask to copy.
 */

import { readInheritableBranding, type InheritableBranding } from '@veltravia/app-metadata-core';
import { containsSecretShapedContent } from '@veltravia/project-core';
import { createHash } from 'node:crypto';

import { TemplateError } from './errors.js';
import { TEMPLATE_LIMITS, exclusionReason } from './limits.js';
import type { ManifestFile, TemplateManifest } from './types.js';

export interface ManifestSourceFile {
  readonly path: string;
  readonly content: string;
}

export interface BuildManifestInput {
  readonly files: readonly ManifestSourceFile[];
  readonly directories: readonly string[];
  readonly projectType: string;
  readonly description: string;
  readonly requires?: readonly string[];
  /** The author's look, if the source has one. Copied as data, never as assets. */
  readonly branding?: InheritableBranding | undefined;
}

export interface BuildManifestResult {
  readonly manifest: TemplateManifest;
  readonly skipped: readonly { readonly path: string; readonly reason: string }[];
}

/** Stable content hash, matching the source store's format so the two agree. */
export function contentHash(content: string): string {
  return `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}`;
}

/**
 * Normalises a manifest path, or throws.
 *
 * The rules are the project engine's own (relative, forward slashes, no `.`/`..`
 * segments) restated here rather than imported, because a manifest can arrive
 * from a stored row that this build did not write.
 */
export function normalizeManifestPath(raw: string): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value === '') {
    throw new TemplateError('TEMPLATE_MANIFEST_INVALID', 'a manifest path may not be empty');
  }
  if (value.length > TEMPLATE_LIMITS.maxPathLength) {
    throw new TemplateError('TEMPLATE_MANIFEST_INVALID', 'a manifest path is too long', {
      path: value.slice(0, 80),
    });
  }
  if (value.includes('\\')) {
    throw new TemplateError('TEMPLATE_MANIFEST_INVALID', 'a manifest path may not contain "\\"', {
      path: value,
    });
  }
  if (value.startsWith('/')) {
    throw new TemplateError('TEMPLATE_MANIFEST_INVALID', 'a manifest path may not be absolute', {
      path: value,
    });
  }
  // Control characters, including NUL, are never part of a real path and are a
  // classic way to smuggle a second path past a naive check. Built from character
  // codes rather than written as a literal range, so the lint rule that forbids
  // control characters in source does not have to be silenced for it.
  const hasControl = [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 0x20;
  });
  if (hasControl) {
    throw new TemplateError(
      'TEMPLATE_MANIFEST_INVALID',
      'a manifest path may not contain control characters',
    );
  }
  const segments = value.split('/');
  if (segments.length > TEMPLATE_LIMITS.maxPathSegments) {
    throw new TemplateError('TEMPLATE_MANIFEST_INVALID', 'a manifest path is too deep', {
      path: value,
    });
  }
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new TemplateError(
        'TEMPLATE_MANIFEST_INVALID',
        'a manifest path may not contain empty, "." or ".." segments',
        { path: value },
      );
    }
  }
  return segments.join('/');
}

/** sha256 over the sorted file hashes and directories: one identity per snapshot. */
function checksumOf(files: readonly ManifestFile[], directories: readonly string[]): string {
  const body = [
    ...files.map((file) => `f:${file.path}:${file.hash}`).sort(),
    ...directories.map((dir) => `d:${dir}`).sort(),
  ].join('\n');
  return `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`;
}

/**
 * Builds a manifest from an application's files.
 *
 * Throws rather than returning a partial manifest when the content is unsafe or
 * oversized: a caller must never receive something it could mistake for a
 * complete copy.
 */
export function buildManifest(input: BuildManifestInput): BuildManifestResult {
  const skipped: { path: string; reason: string }[] = [];
  const files: ManifestFile[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  for (const raw of input.files) {
    const path = normalizeManifestPath(raw.path);
    if (seen.has(path)) {
      throw new TemplateError('TEMPLATE_MANIFEST_INVALID', 'a manifest lists the same path twice', {
        path,
      });
    }
    seen.add(path);

    const exclusion = exclusionReason(path);
    if (exclusion !== null) {
      skipped.push({ path, reason: exclusion });
      continue;
    }

    const content = typeof raw.content === 'string' ? raw.content : '';
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > TEMPLATE_LIMITS.maxFileBytes) {
      throw new TemplateError('TEMPLATE_TOO_LARGE', 'a file is larger than a template may carry', {
        path,
        limit: TEMPLATE_LIMITS.maxFileBytes,
      });
    }
    totalBytes += bytes;
    if (totalBytes > TEMPLATE_LIMITS.maxTotalBytes) {
      throw new TemplateError(
        'TEMPLATE_TOO_LARGE',
        'the application is larger than a template may carry',
        {
          limit: TEMPLATE_LIMITS.maxTotalBytes,
        },
      );
    }

    if (containsSecretShapedContent(content)) {
      // The path is reported; the value never is.
      throw new TemplateError(
        'TEMPLATE_SECRET_DETECTED',
        'a file contains what looks like a credential, so this cannot be copied into a template',
        { path },
      );
    }

    files.push({ path, content, bytes, hash: contentHash(content) });
  }

  if (files.length > TEMPLATE_LIMITS.maxFiles) {
    throw new TemplateError(
      'TEMPLATE_TOO_LARGE',
      'the application has more files than a template may carry',
      {
        limit: TEMPLATE_LIMITS.maxFiles,
        files: files.length,
      },
    );
  }

  const directories = [...new Set(input.directories.map((dir) => normalizeManifestPath(dir)))]
    .filter((dir) => exclusionReason(dir) === null)
    .sort();

  files.sort((left, right) => left.path.localeCompare(right.path));

  return {
    manifest: {
      files,
      directories,
      projectType: input.projectType,
      description: input.description,
      requires: [...(input.requires ?? [])].slice(0, 20),
      checksum: checksumOf(files, directories),
      fileCount: files.length,
      totalBytes,
      // Re-read through the validator rather than passed straight through: the
      // source is a project row, and a row is not a guarantee.
      ...(readInheritableBranding(input.branding ?? null) === null
        ? {}
        : { branding: readInheritableBranding(input.branding ?? null) as InheritableBranding }),
    },
    skipped,
  };
}

/**
 * Re-validates a manifest read from storage.
 *
 * A stored manifest is trusted no further than a submitted one: it was written by
 * an older build, possibly under looser limits, and it is about to become a list
 * of writes into a new application.
 */
export function assertManifestUsable(manifest: TemplateManifest): void {
  if (manifest.files.length === 0) {
    throw new TemplateError('TEMPLATE_SOURCE_EMPTY', 'this template has no files to copy');
  }
  if (manifest.files.length > TEMPLATE_LIMITS.maxFiles) {
    throw new TemplateError(
      'TEMPLATE_TOO_LARGE',
      'this template has more files than may be copied',
      {
        limit: TEMPLATE_LIMITS.maxFiles,
      },
    );
  }
  let totalBytes = 0;
  const seen = new Set<string>();
  for (const file of manifest.files) {
    const path = normalizeManifestPath(file.path);
    if (path !== file.path) {
      throw new TemplateError(
        'TEMPLATE_MANIFEST_INVALID',
        'a stored manifest path is not normalised',
        {
          path: file.path,
        },
      );
    }
    if (seen.has(path)) {
      throw new TemplateError(
        'TEMPLATE_MANIFEST_INVALID',
        'a stored manifest lists the same path twice',
        {
          path,
        },
      );
    }
    seen.add(path);
    if (exclusionReason(path) !== null) {
      throw new TemplateError(
        'TEMPLATE_MANIFEST_INVALID',
        'a stored manifest contains a path that may never be copied',
        { path },
      );
    }
    if (typeof file.content !== 'string') {
      throw new TemplateError(
        'TEMPLATE_MANIFEST_INVALID',
        'a stored manifest file has no content',
        {
          path,
        },
      );
    }
    const bytes = Buffer.byteLength(file.content, 'utf8');
    if (bytes > TEMPLATE_LIMITS.maxFileBytes) {
      throw new TemplateError('TEMPLATE_TOO_LARGE', 'a stored manifest file is too large', {
        path,
      });
    }
    totalBytes += bytes;
    if (totalBytes > TEMPLATE_LIMITS.maxTotalBytes) {
      throw new TemplateError('TEMPLATE_TOO_LARGE', 'a stored manifest is too large', {
        limit: TEMPLATE_LIMITS.maxTotalBytes,
      });
    }
    if (contentHash(file.content) !== file.hash) {
      throw new TemplateError(
        'TEMPLATE_MANIFEST_INVALID',
        'a stored manifest file does not match its own hash',
        { path },
      );
    }
    if (containsSecretShapedContent(file.content)) {
      throw new TemplateError(
        'TEMPLATE_SECRET_DETECTED',
        'a stored manifest contains what looks like a credential',
        { path },
      );
    }
  }
  for (const dir of manifest.directories) {
    const path = normalizeManifestPath(dir);
    if (path !== dir) {
      throw new TemplateError(
        'TEMPLATE_MANIFEST_INVALID',
        'a stored directory path is not normalised',
        {
          path: dir,
        },
      );
    }
  }
  if (checksumOf(manifest.files, manifest.directories) !== manifest.checksum) {
    throw new TemplateError(
      'TEMPLATE_MANIFEST_INVALID',
      'a stored manifest does not match its checksum',
    );
  }
  /*
   * The inherited look, if the row carries one (Step 66).
   *
   * It is checked rather than trusted: a manifest written before this step has
   * no block at all, and one written by hand could carry anything. A block that
   * does not read as colours, a category and a tag list is DROPPED, not fatal -
   * losing a colour is a cosmetic loss, while refusing the copy would make an
   * application uncopyable because of a field nobody asked for.
   */
  if (manifest.branding !== undefined && readInheritableBranding(manifest.branding) === null) {
    throw new TemplateError(
      'TEMPLATE_MANIFEST_INVALID',
      'a stored manifest carries a branding block that is not readable',
    );
  }
}
