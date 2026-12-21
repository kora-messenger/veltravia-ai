import { beforeEach, describe, expect, it, vi } from 'vitest';

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { ThemeProvider } from '../../theme/ThemeProvider';
import { ToastProvider } from '../../components/ui';
import { ApiError } from '../../api/client';
import {
  clearBrandAsset,
  getAppMetadata,
  resetBranding,
  updateAppMetadata,
  uploadBrandAsset,
  type AppMetadataView,
} from '../../api/app-metadata';
import { afterEach } from 'vitest';
import { AppSettingsPage, parseTags, patchFrom } from './AppSettingsPage';

vi.mock('../../api/app-metadata', async () => {
  const actual =
    await vi.importActual<typeof import('../../api/app-metadata')>('../../api/app-metadata');
  return {
    ...actual,
    getAppMetadata: vi.fn(),
    updateAppMetadata: vi.fn(),
    uploadBrandAsset: vi.fn(),
    clearBrandAsset: vi.fn(),
    resetBranding: vi.fn(),
  };
});

const mockedGet = vi.mocked(getAppMetadata);
const mockedUpdate = vi.mocked(updateAppMetadata);
const mockedUpload = vi.mocked(uploadBrandAsset);
const mockedClear = vi.mocked(clearBrandAsset);
const mockedReset = vi.mocked(resetBranding);

function view(overrides: Partial<AppMetadataView> = {}): AppMetadataView {
  return {
    projectId: 'prj-1',
    revision: 4,
    updatedAt: '2026-12-20T09:00:00.000Z',
    name: 'Studio',
    shortDescription: 'A studio app',
    fullDescription: '',
    category: 'other',
    tags: [],
    visibility: 'private',
    custom: {},
    brandColor: '#3950E6',
    accentColor: '#FF773C',
    icon: null,
    cover: null,
    iconUrl: null,
    coverUrl: null,
    ...overrides,
  };
}

function renderPage() {
  return render(
    <ThemeProvider>
      <ToastProvider>
        <AppSettingsPage projectId="prj-1" />
      </ToastProvider>
    </ThemeProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedGet.mockResolvedValue(view());
});

afterEach(cleanup);

/** Types into a field the way a person does: one value change, not a keystroke
 *  storm, because the page saves what is in the field. */
function typeInto(element: HTMLElement, value: string): void {
  fireEvent.change(element, { target: { value } });
}

describe('AppSettingsPage', () => {
  it('loads the saved settings into the fields', async () => {
    renderPage();
    expect(await screen.findByDisplayValue('Studio')).toBeTruthy();
    expect(screen.getByDisplayValue('A studio app')).toBeTruthy();
    expect(screen.getByDisplayValue('#3950E6')).toBeTruthy();
  });

  it('says so when the application cannot be read, and offers a retry', async () => {
    mockedGet.mockRejectedValueOnce(
      new ApiError(404, 'NOT_FOUND', 'that application does not exist'),
    );
    renderPage();
    expect(await screen.findByText('This application is not here')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('saves only what changed, with the revision it read', async () => {
    mockedUpdate.mockResolvedValue(view({ revision: 5, shortDescription: 'A new line' }));
    renderPage();

    const short = await screen.findByDisplayValue('A studio app');
    typeInto(short, 'A new line');

    expect(screen.getByText('Unsaved changes')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(mockedUpdate).toHaveBeenCalledTimes(1));
    expect(mockedUpdate).toHaveBeenCalledWith('prj-1', { shortDescription: 'A new line' }, 4);
    await waitFor(() => expect(screen.queryByText('Unsaved changes')).not.toBeTruthy());
  });

  it('does not send a request when nothing changed', async () => {
    renderPage();
    await screen.findByDisplayValue('Studio');
    const save = screen.getByRole('button', { name: 'Save changes' });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(save);
    expect(mockedUpdate).not.toHaveBeenCalled();
  });

  it('explains a stale revision and keeps the typed text', async () => {
    mockedUpdate.mockRejectedValue(new ApiError(409, 'METADATA_REVISION_CONFLICT', 'conflict'));
    renderPage();

    const name = await screen.findByDisplayValue('Studio');
    typeInto(name, 'Studio Two');
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(await screen.findByText(/changed since you opened it/i)).toBeTruthy();
    // The text is still there: a failed save must not eat it.
    expect(screen.getByDisplayValue('Studio Two')).toBeTruthy();
  });

  it('shows a rejection under the field the server named', async () => {
    mockedUpdate.mockRejectedValue(
      new ApiError(
        422,
        'METADATA_UNSAFE_CONTENT',
        'fullDescription must be plain text, not markup',
        'fullDescription',
      ),
    );
    renderPage();

    const full = await screen.findByLabelText('Full description');
    typeInto(full, 'Some text');
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(await screen.findByText('fullDescription must be plain text, not markup')).toBeTruthy();
  });

  it('refuses a hex colour it cannot send, before asking the server', async () => {
    renderPage();

    const hex = await screen.findByLabelText('Brand colour hex value');
    typeInto(hex, 'purple');
    expect(screen.getByText('Use a hex colour such as #3950E6.')).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('refuses an image that is too large, naming the limit', async () => {
    renderPage();
    await screen.findByDisplayValue('Studio');

    const input = screen.getByLabelText('Choose an icon image');
    const big = new File([new Uint8Array(2 * 1024 * 1024 + 1)], 'big.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [big] } });

    expect(await screen.findByText(/the limit is 2048 KiB/)).toBeTruthy();
    expect(mockedUpload).not.toHaveBeenCalled();
  });

  it('refuses a file that is not an image, before uploading it', async () => {
    renderPage();
    await screen.findByDisplayValue('Studio');

    const input = screen.getByLabelText('Choose a cover image');
    const text = new File(['not a picture'], 'notes.txt', { type: 'text/plain' });
    fireEvent.change(input, { target: { files: [text] } });

    expect(await screen.findByText('Use a PNG, JPEG or WebP image.')).toBeTruthy();
    expect(mockedUpload).not.toHaveBeenCalled();
  });

  it('uploads a valid icon and shows the returned reference', async () => {
    mockedUpload.mockResolvedValue(
      view({
        revision: 5,
        icon: {
          fileId: 'file_abc123',
          contentType: 'image/png',
          bytes: 70,
          uploadedAt: '2026-12-20T09:00:00.000Z',
        },
        iconUrl: '/api/projects/prj-1/metadata/icon',
      }),
    );
    renderPage();
    await screen.findByDisplayValue('Studio');

    const input = screen.getByLabelText('Choose an icon image');
    const png = new File([new Uint8Array(70)], 'icon.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [png] } });

    await waitFor(() => expect(mockedUpload).toHaveBeenCalledTimes(1));
    expect(mockedUpload).toHaveBeenCalledWith('prj-1', 'icon', png, 4);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Replace icon' })).toBeTruthy());
  });

  it('clears an icon through the API and drops the picture', async () => {
    mockedGet.mockResolvedValue(
      view({
        icon: {
          fileId: 'file_abc123',
          contentType: 'image/png',
          bytes: 70,
          uploadedAt: '2026-12-20T09:00:00.000Z',
        },
        iconUrl: '/api/projects/prj-1/metadata/icon',
      }),
    );
    mockedClear.mockResolvedValue(view({ revision: 5 }));
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(mockedClear).toHaveBeenCalledWith('prj-1', 'icon', 4));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Upload icon' })).toBeTruthy());
  });

  it('resets branding and keeps the words in the fields', async () => {
    mockedReset.mockResolvedValue(
      view({ revision: 5, shortDescription: 'Kept', brandColor: '#3950E6' }),
    );
    renderPage();
    await screen.findByDisplayValue('Studio');

    fireEvent.click(screen.getByRole('button', { name: 'Reset branding to default' }));
    await waitFor(() => expect(mockedReset).toHaveBeenCalledWith('prj-1', 4));
    expect(await screen.findByDisplayValue('Kept')).toBeTruthy();
  });

  it('previews the unsaved values rather than the saved ones', async () => {
    renderPage();

    const hex = await screen.findByLabelText('Brand colour hex value');
    typeInto(hex, '#112233');

    const preview = screen.getByLabelText('Branding preview');
    expect(preview.textContent).toContain('Studio');
    // The unsaved name is previewed as soon as it is typed.
    const name = screen.getByDisplayValue('Studio');
    typeInto(name, 'Renamed');
    expect(screen.getByLabelText('Branding preview').textContent).toContain('Renamed');
  });

  it('cancels back to the saved values', async () => {
    renderPage();

    const name = await screen.findByDisplayValue('Studio');
    typeInto(name, 'Changed');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.getByDisplayValue('Studio')).toBeTruthy();
    expect(screen.queryByText('Unsaved changes')).not.toBeTruthy();
  });
});

describe('the form helpers', () => {
  it('splits tags on commas and newlines, and drops blanks', () => {
    expect(parseTags('one, two\nthree,,  ')).toEqual(['one', 'two', 'three']);
  });

  it('builds a patch of only the fields that moved', () => {
    const saved = {
      name: 'Alpha',
      shortDescription: 'A',
      fullDescription: '',
      category: 'other' as const,
      tags: 'one, two',
      visibility: 'private' as const,
      brandColor: '#3950E6',
      accentColor: '#FF773C',
    };
    expect(patchFrom(saved, saved)).toEqual({});
    expect(patchFrom(saved, { ...saved, name: 'Beta', tags: 'one, two' })).toEqual({
      name: 'Beta',
    });
    expect(patchFrom(saved, { ...saved, brandColor: '#3950e6' })).toEqual({});
  });
});
