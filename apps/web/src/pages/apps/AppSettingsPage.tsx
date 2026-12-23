/**
 * App settings: metadata and branding (Step 66).
 *
 * The screen is a form, and a form that lies is worse than one that is plain.
 * Three rules it keeps:
 *
 *  1. WHAT IS SAVED IS WHAT IS SHOWN. The preview is drawn from the values in
 *     the fields, not from the saved record, so a colour you have not saved is
 *     visible as unsaved (the bar says so) rather than appearing to be live.
 *  2. EVERY FAILURE HAS A PLACE. A rejected field says which field and why; a
 *     stale revision says the application changed and offers to reload; a
 *     network failure says it could not save and keeps the text.
 *  3. NOTHING IS SILENTLY DROPPED. Uploading an oversized or wrong-type image
 *     is refused with the limit named, before the request is made, and a
 *     failed save leaves every field exactly as typed.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { navigateToHash } from '../../shell/useHashRoute';
import { useAsyncResource } from '../../api/use-async-resource';
import { ApiError, errorMessage } from '../../api/client';
import {
  APP_CATEGORY_OPTIONS,
  clearBrandAsset,
  getAppMetadata,
  resetBranding,
  updateAppMetadata,
  uploadBrandAsset,
  type AppMetadataPatch,
  type AppMetadataView,
  type AppCategory,
} from '../../api/app-metadata';
import {
  Badge,
  Button,
  ErrorState,
  Input,
  Select,
  Spinner,
  Textarea,
  useToast,
} from '../../components/ui';
import { OwnershipTransferPanel } from './OwnershipTransferPanel';
import { SharingPanel } from './SharingPanel';
import { CollaboratorsPanel } from './CollaboratorsPanel';
import './app-settings.css';

const ICON_MAX_BYTES = 2 * 1024 * 1024;
const COVER_MAX_BYTES = 5 * 1024 * 1024;
const ACCEPTED = ['image/png', 'image/jpeg', 'image/webp'];

interface FormState {
  readonly name: string;
  readonly shortDescription: string;
  readonly fullDescription: string;
  readonly category: AppCategory;
  readonly tags: string;
  readonly visibility: 'private' | 'public';
  readonly brandColor: string;
  readonly accentColor: string;
}

function formFrom(view: AppMetadataView): FormState {
  return {
    name: view.name,
    shortDescription: view.shortDescription,
    fullDescription: view.fullDescription,
    category: view.category,
    tags: view.tags.join(', '),
    visibility: view.visibility,
    brandColor: view.brandColor,
    accentColor: view.accentColor,
  };
}

/** Splits the tag field the way the server will: comma or newline, trimmed. */
export function parseTags(raw: string): string[] {
  return raw
    .split(/[,\n]/)
    .map((tag) => tag.trim())
    .filter((tag) => tag !== '');
}

/** The patch a form produces. Only changed fields travel, so a save cannot
 *  overwrite a field this build does not render. */
export function patchFrom(saved: FormState, form: FormState): AppMetadataPatch {
  const patch: Record<string, unknown> = {};
  if (form.name !== saved.name) patch.name = form.name;
  if (form.shortDescription !== saved.shortDescription)
    patch.shortDescription = form.shortDescription;
  if (form.fullDescription !== saved.fullDescription) patch.fullDescription = form.fullDescription;
  if (form.category !== saved.category) patch.category = form.category;
  if (form.visibility !== saved.visibility) patch.visibility = form.visibility;
  const savedTags = parseTags(saved.tags);
  const formTags = parseTags(form.tags);
  if (savedTags.join('\u0000') !== formTags.join('\u0000')) patch.tags = formTags;
  if (form.brandColor.toUpperCase() !== saved.brandColor.toUpperCase())
    patch.brandColor = form.brandColor;
  if (form.accentColor.toUpperCase() !== saved.accentColor.toUpperCase())
    patch.accentColor = form.accentColor;
  return patch as AppMetadataPatch;
}

function isHex(value: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(value.trim());
}

export function AppSettingsPage({ projectId }: { projectId: string | null }) {
  const id = projectId ?? '';
  const resource = useAsyncResource(() => getAppMetadata(id), [id]);
  const { toast } = useToast();

  const [view, setView] = useState<AppMetadataView | null>(null);
  const [saved, setSaved] = useState<FormState | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState<'icon' | 'cover' | null>(null);
  const [fieldError, setFieldError] = useState<{ field: string; message: string } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const iconInput = useRef<HTMLInputElement>(null);
  const coverInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (resource.state !== 'ready' || resource.data === null) return;
    setView(resource.data);
    const next = formFrom(resource.data);
    setSaved(next);
    setForm(next);
  }, [resource.state, resource.data]);

  const dirty = useMemo(() => {
    if (saved === null || form === null) return false;
    return Object.keys(patchFrom(saved, form)).length > 0;
  }, [saved, form]);

  const colorsValid = form !== null && isHex(form.brandColor) && isHex(form.accentColor);

  if (resource.state === 'loading' && form === null) {
    return (
      <div
        className="v-settings v-settings--pending"
        role="status"
        aria-label="Loading app settings"
      >
        <Spinner />
      </div>
    );
  }

  if (resource.state === 'error' || view === null || form === null || saved === null) {
    const notFound = resource.error instanceof ApiError && resource.error.status === 404;
    return (
      <div className="v-settings">
        <ErrorState
          title={notFound ? 'This application is not here' : 'App settings could not load'}
          description={
            notFound
              ? 'It may have been deleted, or it belongs to another account.'
              : errorMessage(resource.error)
          }
          retry={{ label: 'Try again', onClick: resource.reload }}
        />
      </div>
    );
  }

  const set = <K extends keyof FormState>(key: K, value: FormState[K]): void => {
    setForm((previous) => (previous === null ? previous : { ...previous, [key]: value }));
    setFieldError(null);
    setFormError(null);
  };

  const applyView = (next: AppMetadataView): void => {
    setView(next);
    const fresh = formFrom(next);
    setSaved(fresh);
    setForm(fresh);
    setConflict(false);
  };

  async function save(): Promise<void> {
    if (form === null || saved === null || view === null) return;
    if (!isHex(form.brandColor) || !isHex(form.accentColor)) {
      setFieldError({ field: 'brandColor', message: 'Use a hex colour such as #3950E6.' });
      return;
    }
    const patch = patchFrom(saved, form);
    if (Object.keys(patch).length === 0) return;
    setSaving(true);
    setFormError(null);
    setFieldError(null);
    try {
      applyView(await updateAppMetadata(id, patch, view.revision));
      toast('Saved. This application has been updated.', { tone: 'success' });
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        setConflict(true);
        setFormError('This application changed since you opened it. Reload to see the latest.');
      } else if (error instanceof ApiError && error.field !== undefined) {
        setFieldError({ field: error.field, message: error.message });
      } else {
        setFormError(errorMessage(error));
      }
    } finally {
      setSaving(false);
    }
  }

  async function upload(kind: 'icon' | 'cover', file: File | undefined): Promise<void> {
    if (file === undefined || view === null) return;
    const limit = kind === 'icon' ? ICON_MAX_BYTES : COVER_MAX_BYTES;
    if (!ACCEPTED.includes(file.type)) {
      setFieldError({ field: kind, message: 'Use a PNG, JPEG or WebP image.' });
      return;
    }
    if (file.size > limit) {
      setFieldError({
        field: kind,
        message: `That image is ${Math.ceil(file.size / 1024)} KiB; the limit is ${limit / 1024} KiB.`,
      });
      return;
    }
    setUploading(kind);
    setFieldError(null);
    try {
      applyView(await uploadBrandAsset(id, kind, file, view.revision));
      toast(kind === 'icon' ? 'Icon updated.' : 'Cover updated.', { tone: 'success' });
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) setConflict(true);
      setFieldError({ field: kind, message: errorMessage(error) });
    } finally {
      setUploading(null);
    }
  }

  async function clear(kind: 'icon' | 'cover'): Promise<void> {
    if (view === null) return;
    setUploading(kind);
    try {
      applyView(await clearBrandAsset(id, kind, view.revision));
    } catch (error) {
      setFieldError({ field: kind, message: errorMessage(error) });
    } finally {
      setUploading(null);
    }
  }

  async function reset(): Promise<void> {
    if (view === null) return;
    setSaving(true);
    try {
      applyView(await resetBranding(id, view.revision));
      toast('Branding reset to the default look.', { tone: 'success' });
    } catch (error) {
      setFormError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  }

  const iconUrl = view.iconUrl;
  const coverUrl = view.coverUrl;

  return (
    <div className="v-settings">
      <header className="v-settings__head">
        <div className="v-settings__heading">
          <h1 className="v-heading-2">App settings</h1>
          <p className="v-muted">
            How this application is named, described and shown. Changes save to the application
            itself, so every card and detail page follows.
          </p>
        </div>
        <div className="v-settings__head-actions">
          <Button variant="ghost" onClick={() => navigateToHash(`#/projects/${id}`)}>
            Back to application
          </Button>
        </div>
      </header>

      {formError !== null && (
        <div className="v-settings__banner" role="alert">
          <span>{formError}</span>
          {conflict && (
            <Button size="sm" onClick={resource.reload}>
              Reload
            </Button>
          )}
        </div>
      )}

      <div className="v-settings__columns">
        <div className="v-settings__form">
          <section className="v-settings__section" aria-labelledby="general-heading">
            <h2 className="v-heading-3" id="general-heading">
              General
            </h2>
            <Input
              label="Application name"
              name="name"
              value={form.name}
              maxLength={80}
              onChange={(event) => set('name', event.target.value)}
              error={fieldError?.field === 'name' ? fieldError.message : undefined}
              hint={`${form.name.length}/80`}
            />
            <Input
              label="Short description"
              name="shortDescription"
              value={form.shortDescription}
              maxLength={160}
              onChange={(event) => set('shortDescription', event.target.value)}
              error={fieldError?.field === 'shortDescription' ? fieldError.message : undefined}
              hint="One line, shown on cards. Up to 160 characters."
            />
            <Textarea
              label="Full description"
              name="fullDescription"
              value={form.fullDescription}
              maxLength={4000}
              rows={6}
              onChange={(event) => set('fullDescription', event.target.value)}
              error={fieldError?.field === 'fullDescription' ? fieldError.message : undefined}
              hint={`${form.fullDescription.length}/4000`}
            />
          </section>

          <section className="v-settings__section" aria-labelledby="category-heading">
            <h2 className="v-heading-3" id="category-heading">
              Category and tags
            </h2>
            <Select
              label="Category"
              name="category"
              value={form.category}
              options={APP_CATEGORY_OPTIONS.map((option) => ({
                value: option.value,
                label: option.label,
              }))}
              onChange={(event) => set('category', event.target.value as AppCategory)}
            />
            <Input
              label="Tags"
              name="tags"
              value={form.tags}
              onChange={(event) => set('tags', event.target.value)}
              error={fieldError?.field === 'tags' ? fieldError.message : undefined}
              hint="Comma separated, up to 8. Each up to 24 characters."
            />
            <Select
              label="Visibility"
              name="visibility"
              value={form.visibility}
              options={[
                { value: 'private', label: 'Private, only you' },
                { value: 'public', label: 'Public, listed for other accounts' },
              ]}
              onChange={(event) => set('visibility', event.target.value as 'private' | 'public')}
              hint="Visibility is a listing rule, not a password. Nothing here makes an app run."
            />
          </section>

          <section className="v-settings__section" aria-labelledby="branding-heading">
            <h2 className="v-heading-3" id="branding-heading">
              Branding
            </h2>
            <div className="v-settings__assets">
              <div className="v-settings__asset">
                <span className="v-label">Icon</span>
                <div className="v-settings__asset-row">
                  <span
                    className="v-settings__icon-preview"
                    style={{ background: form.brandColor }}
                    aria-hidden="true"
                  >
                    {iconUrl === null ? (
                      <span>{form.name.trim().slice(0, 1).toUpperCase() || 'A'}</span>
                    ) : (
                      <img src={iconUrl} alt="" />
                    )}
                  </span>
                  <div className="v-settings__asset-actions">
                    <input
                      ref={iconInput}
                      type="file"
                      accept={ACCEPTED.join(',')}
                      className="v-visually-hidden"
                      aria-label="Choose an icon image"
                      onChange={(event) => {
                        void upload('icon', event.target.files?.[0]);
                        event.target.value = '';
                      }}
                    />
                    <Button
                      size="sm"
                      onClick={() => iconInput.current?.click()}
                      disabled={uploading !== null}
                    >
                      {uploading === 'icon'
                        ? 'Uploading…'
                        : iconUrl === null
                          ? 'Upload icon'
                          : 'Replace icon'}
                    </Button>
                    {iconUrl !== null && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => void clear('icon')}
                        disabled={uploading !== null}
                      >
                        Remove
                      </Button>
                    )}
                  </div>
                </div>
                <p className="v-muted v-settings__hint">PNG, JPEG or WebP, up to 2 MiB.</p>
                {fieldError?.field === 'icon' && (
                  <p className="v-field__error" role="alert">
                    {fieldError.message}
                  </p>
                )}
              </div>

              <div className="v-settings__asset">
                <span className="v-label">Cover image</span>
                <div
                  className="v-settings__cover-preview"
                  style={{ background: form.accentColor }}
                  data-empty={coverUrl === null ? 'true' : undefined}
                >
                  {coverUrl === null ? <span>No cover image</span> : <img src={coverUrl} alt="" />}
                </div>
                <div className="v-settings__asset-actions">
                  <input
                    ref={coverInput}
                    type="file"
                    accept={ACCEPTED.join(',')}
                    className="v-visually-hidden"
                    aria-label="Choose a cover image"
                    onChange={(event) => {
                      void upload('cover', event.target.files?.[0]);
                      event.target.value = '';
                    }}
                  />
                  <Button
                    size="sm"
                    onClick={() => coverInput.current?.click()}
                    disabled={uploading !== null}
                  >
                    {uploading === 'cover'
                      ? 'Uploading…'
                      : coverUrl === null
                        ? 'Upload cover'
                        : 'Replace cover'}
                  </Button>
                  {coverUrl !== null && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void clear('cover')}
                      disabled={uploading !== null}
                    >
                      Remove
                    </Button>
                  )}
                </div>
                <p className="v-muted v-settings__hint">PNG, JPEG or WebP, up to 5 MiB.</p>
                {fieldError?.field === 'cover' && (
                  <p className="v-field__error" role="alert">
                    {fieldError.message}
                  </p>
                )}
              </div>
            </div>

            <div className="v-settings__colors">
              <div className="v-settings__color">
                <label className="v-label" htmlFor="brand-color">
                  Brand colour
                </label>
                <div className="v-settings__color-row">
                  <input
                    id="brand-color"
                    type="color"
                    value={isHex(form.brandColor) ? form.brandColor : '#3950E6'}
                    onChange={(event) => set('brandColor', event.target.value.toUpperCase())}
                    aria-label="Brand colour picker"
                  />
                  <input
                    className="v-input v-settings__hex"
                    name="brandColor"
                    value={form.brandColor}
                    onChange={(event) => set('brandColor', event.target.value)}
                    aria-label="Brand colour hex value"
                    spellCheck={false}
                  />
                </div>
                {!isHex(form.brandColor) && (
                  <p className="v-field__error">Use a hex colour such as #3950E6.</p>
                )}
                {fieldError?.field === 'brandColor' && (
                  <p className="v-field__error" role="alert">
                    {fieldError.message}
                  </p>
                )}
              </div>
              <div className="v-settings__color">
                <label className="v-label" htmlFor="accent-color">
                  Accent colour
                </label>
                <div className="v-settings__color-row">
                  <input
                    id="accent-color"
                    type="color"
                    value={isHex(form.accentColor) ? form.accentColor : '#FF773C'}
                    onChange={(event) => set('accentColor', event.target.value.toUpperCase())}
                    aria-label="Accent colour picker"
                  />
                  <input
                    className="v-input v-settings__hex"
                    name="accentColor"
                    value={form.accentColor}
                    onChange={(event) => set('accentColor', event.target.value)}
                    aria-label="Accent colour hex value"
                    spellCheck={false}
                  />
                </div>
                {!isHex(form.accentColor) && (
                  <p className="v-field__error">Use a hex colour such as #FF773C.</p>
                )}
                {fieldError?.field === 'accentColor' && (
                  <p className="v-field__error" role="alert">
                    {fieldError.message}
                  </p>
                )}
              </div>
            </div>

            <div className="v-settings__reset">
              <Button variant="ghost" size="sm" onClick={() => void reset()} disabled={saving}>
                Reset branding to default
              </Button>
              <p className="v-muted v-settings__hint">
                Colours and pictures only. The name, descriptions, category and tags stay.
              </p>
            </div>
          </section>

          <SharingPanel projectId={id} />
          <CollaboratorsPanel projectId={id} />

          <OwnershipTransferPanel projectId={id} />

          <div className="v-settings__actions">
            <Button
              variant="primary"
              onClick={() => void save()}
              disabled={!dirty || saving || !colorsValid}
            >
              {saving ? 'Saving…' : 'Save changes'}
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                setForm(saved);
                setFieldError(null);
                setFormError(null);
              }}
              disabled={!dirty || saving}
            >
              Cancel
            </Button>
            {dirty && <span className="v-settings__dirty">Unsaved changes</span>}
          </div>
        </div>

        <aside className="v-settings__preview" aria-label="Branding preview">
          <h2 className="v-heading-3">Preview</h2>
          <div className="v-preview-card" style={{ borderColor: form.brandColor }}>
            <div className="v-preview-card__cover" style={{ background: form.accentColor }}>
              {coverUrl !== null && <img src={coverUrl} alt="" />}
            </div>
            <div className="v-preview-card__body">
              <span className="v-preview-card__icon" style={{ background: form.brandColor }}>
                {iconUrl === null ? (
                  <span>{form.name.trim().slice(0, 1).toUpperCase() || 'A'}</span>
                ) : (
                  <img src={iconUrl} alt="" />
                )}
              </span>
              <div>
                <p className="v-preview-card__name">{form.name || 'Untitled application'}</p>
                <p className="v-preview-card__short">
                  {form.shortDescription || 'No short description yet.'}
                </p>
              </div>
            </div>
            <div className="v-preview-card__meta">
              <Badge tone="neutral">
                {APP_CATEGORY_OPTIONS.find((option) => option.value === form.category)?.label ??
                  'Other'}
              </Badge>
              {parseTags(form.tags)
                .slice(0, 3)
                .map((tag) => (
                  <span className="v-preview-card__tag" key={tag}>
                    {tag}
                  </span>
                ))}
            </div>
          </div>

          <div className="v-preview-nav" style={{ background: form.brandColor }}>
            <span className="v-preview-nav__dot" style={{ background: form.accentColor }} />
            <span>{form.name || 'Application'}</span>
          </div>
          <p className="v-muted v-settings__hint">
            This is how the application appears on a card, in its details and in the navigation
            strip. Unsaved changes are shown here but are not live anywhere else until you save.
          </p>
        </aside>
      </div>
    </div>
  );
}
