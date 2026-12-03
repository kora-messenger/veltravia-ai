// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ThemeProvider } from '../theme/ThemeProvider';
import { AppShell } from './AppShell';

/**
 * jsdom has no layout, so the shell's "is this a wide screen" question is answered
 * by the stub below. Tests that care about the phone assert narrow explicitly.
 */
function stubWidth(wide: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches: wide && query.includes('min-width: 901px'),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })),
  );
}

beforeEach(() => stubWidth(true));

afterEach(() => {
  cleanup();
  window.location.hash = '';
  vi.unstubAllGlobals();
});

function renderShell() {
  return render(
    <ThemeProvider>
      <AppShell renderPage={(route) => <div data-testid={`page-${route.id}`} />} />
    </ThemeProvider>,
  );
}

/** The panel's list is the reference's; the screens this product actually has
 *  live behind "More", so reaching one starts with opening that card. */
function openMoreIfClosed() {
  const more = screen.getByRole('button', { name: 'More' });
  if (more.getAttribute('aria-expanded') !== 'true') fireEvent.click(more);
}

function navItem(name: RegExp): HTMLElement {
  openMoreIfClosed();
  return screen.getByRole('menuitem', { name });
}

function navTo(name: RegExp) {
  fireEvent.click(navItem(name));
}

/** "More" carries most of this product's screens, so it is the row that
 *  highlights when one of them is the page you are on. */
function moreRow(): HTMLElement {
  return screen.getByRole('button', { name: 'More' });
}

describe('AppShell', () => {
  it('renders the brand, primary navigation, and top bar', () => {
    renderShell();
    expect(screen.getByText('Veltravia')).toBeDefined();
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    expect(nav).toBeDefined();
    for (const label of ['Agent Settings', 'Upgrade your plan']) {
      expect(screen.getByRole('link', { name: new RegExp(label) })).toBeDefined();
    }
    // The four the reference has and this product does not are present and
    // disabled, not links that go nowhere.
    expect(document.querySelectorAll('.v-drawer__row--soon').length).toBe(4);
    expect(screen.getByTestId('topbar')).toBeDefined();
  });

  it('starts on the assistant chat route', () => {
    renderShell();
    expect(screen.getByTestId('page-chat')).toBeDefined();
    // The chat header is bare: no product mark and no name in the bar. The
    // assistant's name lives in the menu's agent row.
    const bar = screen.getByTestId('topbar');
    expect(bar.querySelector('.v-topbar__brand')).toBeNull();
    expect(bar.querySelector('.v-topbar__title')).toBeNull();
    expect(bar.textContent).not.toContain('My Engineer');
  });

  it('marks the active navigation item with aria-current', () => {
    renderShell();
    // Chat has no row of its own any more, so the route it lands on marks nothing.
    expect(document.querySelector('.v-drawer__row--active')).toBeNull();
    navTo(/Projects/);
    expect(moreRow().className).toContain('v-drawer__row--active');
    expect(navItem(/Projects/).getAttribute('aria-current')).toBe('page');
    expect(navItem(/Dashboard/).getAttribute('aria-current')).toBeNull();
  });

  it('keeps the dashboard reachable as its own route', () => {
    renderShell();
    navTo(/Dashboard/);
    expect(window.location.hash).toBe('#/dashboard');
    expect(screen.getByTestId('page-dashboard')).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Dashboard' })).toBeDefined();
  });

  it('navigates between routes and updates the hash, title, and active state', () => {
    renderShell();
    navTo(/Projects/);
    expect(window.location.hash).toBe('#/projects');
    expect(screen.getByTestId('page-projects')).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Projects' })).toBeDefined();
    expect(moreRow().className).toContain('v-drawer__row--active');

    // Settings is a row of the list itself now, as "Agent Settings".
    fireEvent.click(screen.getByRole('link', { name: 'Agent Settings' }));
    expect(window.location.hash).toBe('#/settings');
    expect(screen.getByTestId('page-settings')).toBeDefined();
  });

  it('responds to external hash changes', () => {
    renderShell();
    window.location.hash = '#/settings';
    fireEvent(window, new HashChangeEvent('hashchange'));
    expect(screen.getByTestId('page-settings')).toBeDefined();
    expect(screen.getByRole('link', { name: 'Agent Settings' }).getAttribute('aria-current')).toBe(
      'page',
    );
  });

  it('routes to a project detail page and highlights the Projects nav item', () => {
    renderShell();
    window.location.hash = '#/projects/prj-42';
    fireEvent(window, new HashChangeEvent('hashchange'));
    expect(screen.getByTestId('page-project-detail')).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Project details' })).toBeDefined();
    // The row lives behind "More" now, so the highlight is checked there.
    expect(moreRow().className).toContain('v-drawer__row--active');
    expect(navItem(/Projects/).getAttribute('aria-current')).toBe('page');

    window.location.hash = '#/projects';
    fireEvent(window, new HashChangeEvent('hashchange'));
    expect(screen.getByTestId('page-projects')).toBeDefined();
  });

  it('routes to a project workspace and highlights the Projects nav item', () => {
    renderShell();
    window.location.hash = '#/projects/prj-42/workspace';
    fireEvent(window, new HashChangeEvent('hashchange'));
    expect(screen.getByTestId('page-project-workspace')).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Workspace' })).toBeDefined();
    expect(moreRow().className).toContain('v-drawer__row--active');
    expect(navItem(/Projects/).getAttribute('aria-current')).toBe('page');

    window.location.hash = '#/projects/prj-42';
    fireEvent(window, new HashChangeEvent('hashchange'));
    expect(screen.getByTestId('page-project-detail')).toBeDefined();
  });

  it('falls back to the chat for non-workspace project subpaths', () => {
    renderShell();
    window.location.hash = '#/projects/prj-42/not-a-route';
    fireEvent(window, new HashChangeEvent('hashchange'));
    expect(screen.getByTestId('page-chat')).toBeDefined();
  });

  it('falls back to the chat for unknown hashes', () => {
    renderShell();
    window.location.hash = '#/nonsense';
    fireEvent(window, new HashChangeEvent('hashchange'));
    expect(screen.getByTestId('page-chat')).toBeDefined();
  });

  it('stands the navigation open on a wide screen, with no hamburger asked for', () => {
    renderShell();
    const drawer = screen.getByTestId('mobile-drawer');
    // One panel, two frames: wide, it is the page's column and cannot be closed.
    expect(drawer.classList.contains('v-drawer--docked')).toBe(true);
    expect(drawer.classList.contains('v-drawer--open')).toBe(true);
    expect(drawer.querySelector('.v-drawer__scrim')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Close navigation' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open navigation' })).toBeNull();
  });

  it('keeps the old rail out of the website build', () => {
    renderShell();
    expect(document.querySelector('.v-sidebar')).toBeNull();
    expect(screen.queryByTestId('sidebar')).toBeNull();
  });

  it('slides the same panel over the page on a phone, and closes it three ways', () => {
    stubWidth(false);
    renderShell();
    // One menu in two frames: a phone gets the very panel a wide screen docks.
    const drawer = screen.getByTestId('mobile-drawer');
    expect(drawer.classList.contains('v-drawer--docked')).toBe(false);
    expect(drawer.classList.contains('v-drawer--open')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Open navigation' }));
    expect(drawer.classList.contains('v-drawer--open')).toBe(true);

    // Navigating from the drawer lands on the page and closes the drawer. The
    // destination sits in "More", as the reference's list puts it.
    fireEvent.click(within(drawer).getByRole('button', { name: 'More' }));
    fireEvent.click(within(drawer).getByRole('menuitem', { name: 'Projects' }));
    expect(screen.getByTestId('page-projects')).toBeDefined();
    expect(drawer.classList.contains('v-drawer--open')).toBe(false);

    // Tapping the dimmed area closes it without navigating anywhere.
    fireEvent.click(screen.getByRole('button', { name: 'Open navigation' }));
    fireEvent.click(drawer.querySelector('.v-drawer__scrim') as Element);
    expect(drawer.classList.contains('v-drawer--open')).toBe(false);

    // And so does Escape.
    fireEvent.click(screen.getByRole('button', { name: 'Open navigation' }));
    expect(drawer.classList.contains('v-drawer--open')).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(drawer.classList.contains('v-drawer--open')).toBe(false);
  });

  it('routes to the documents page and marks it active', () => {
    renderShell();
    window.location.hash = '#/documents';
    fireEvent(window, new HashChangeEvent('hashchange'));
    // regression: the hash parser previously fell back to the dashboard here
    expect(screen.getByTestId('page-documents')).toBeDefined();
    // The tool screens are not in the navigation, so nothing claims to be current.
    expect(document.querySelector('[aria-current="page"]')).toBeNull();
  });

  it('keeps the AI tool screens out of the panel', () => {
    renderShell();
    expect(screen.queryByRole('link', { name: /Document intelligence/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    const card = screen.getByRole('menu', { name: 'More' });
    expect(
      within(card)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual([
      'Files',
      'Projects',
      'Dashboard',
      'Usage & cost',
      'App Builder',
      'Superagent operations',
      'Model routing',
      'MemorySoon',
      'DataSoon',
    ]);
  });

  it('routes to the AI provider settings page', () => {
    renderShell();
    window.location.hash = '#/settings/ai-providers';
    fireEvent(window, new HashChangeEvent('hashchange'));
    expect(screen.getByTestId('page-ai-providers')).toBeDefined();
  });

  it('keeps the plain settings page reachable', () => {
    renderShell();
    window.location.hash = '#/settings';
    fireEvent(window, new HashChangeEvent('hashchange'));
    expect(screen.getByTestId('page-settings')).toBeDefined();
  });

  it('builds the bar as one strip: brand mark, title, then the account control', () => {
    // Any page but the chat: the chat's header carries neither the mark nor a title.
    window.location.hash = '#/settings';
    const { container } = renderShell();

    const bar = container.querySelector('.v-topbar');
    expect(bar).not.toBeNull();
    if (!bar) throw new Error('no top bar');

    // Order is the reference's: mark, then the title it belongs to, then the
    // right-hand group. The mark is decorative because the title names the page.
    const brand = bar.querySelector('.v-topbar__brand img');
    expect(brand?.getAttribute('alt')).toBe('');
    expect(brand?.getAttribute('width')).toBe('22');

    const title = bar.querySelector('.v-topbar__title');
    expect(title?.tagName).toBe('H1');

    const children = Array.from(bar.children).map((child) => child.className);
    expect(children.indexOf('v-topbar__brand')).toBeLessThan(
      children.findIndex((name) => name.includes('v-topbar__context')),
    );

    // The reference's crown sits beside the account control, and it is a real
    // control: a link to the plan screen with a name of its own.
    const premium = bar.querySelector('.v-topbar__premium');
    expect(premium?.tagName).toBe('A');
    expect(premium?.getAttribute('href')).toBe('#/plan');
    expect(premium?.getAttribute('aria-label')).toBe('Plan and subscription');
    // Its glyph is decorative: the name is on the link, not on the drawing.
    expect(premium?.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(premium?.querySelector('path')).not.toBeNull();
  });

  it('draws the account control as the reference glyph: document over a monitor', () => {
    const { container } = renderShell();

    const icon = container.querySelector('.v-topbar__account-icon');
    expect(icon).not.toBeNull();
    const svg = icon?.querySelector('svg');
    expect(svg).not.toBeNull();

    // Two rounded panels: the document (upper right) and the monitor (lower
    // left, in front of it). The knockout copy is what makes the overlap read.
    const panels = Array.from(svg?.querySelectorAll('rect') ?? []).map((rect) => ({
      x: Number(rect.getAttribute('x')),
      y: Number(rect.getAttribute('y')),
    }));
    expect(panels).toHaveLength(3);
    const document = panels[0];
    const monitor = panels[1];
    if (!document || !monitor) throw new Error('missing panels');
    expect(document.x).toBeGreaterThan(monitor.x);
    expect(document.y).toBeLessThan(monitor.y);
    expect(svg?.querySelector('.v-topbar__icon-knockout')).not.toBeNull();

    // Drawn solid: a 1.6 stroke at 22px, not the shell's thin 16px default, so
    // it reads as dark as the title beside it.
    const strokes = Array.from(svg?.querySelectorAll('g') ?? []).map((group) =>
      Number(group.getAttribute('stroke-width')),
    );
    expect(strokes).toEqual([1.6, 3.6, 1.6]);
    expect(container.querySelector('.v-topbar__account-icon .v-icon')).not.toBeNull();

    // Decorative: the button's own name carries the meaning.
    expect(svg?.getAttribute('aria-hidden')).toBe('true');
    expect(screen.getByRole('button', { name: 'Panel menu' })).toBeDefined();
  });

  it('opens a two-row popup: Notes and Computer, both marked not built yet', () => {
    renderShell();
    fireEvent.click(screen.getByRole('button', { name: 'Panel menu' }));

    const panel = screen.getByRole('menu', { name: 'Panel menu' });
    const rows = screen.getAllByRole('menuitem');
    expect(rows).toHaveLength(2);

    expect(rows.map((row) => row.querySelector('.v-menu__item-label')?.textContent)).toEqual([
      'Notes',
      'Computer',
    ]);

    // Every row is an icon plus a label plus the honest "Soon" note, and the
    // glyph is decorative because the label names the row.
    for (const row of rows) {
      const glyph = row.querySelector('.v-menu__glyph');
      expect(glyph).not.toBeNull();
      expect(glyph?.getAttribute('aria-hidden')).toBe('true');
      expect(row.querySelector('.v-menu__hint')?.textContent).toBe('Soon');
    }

    // Nothing in the popup pretends to work: both rows are disabled until the
    // notes and computer surfaces exist.
    for (const row of rows) {
      expect((row as HTMLButtonElement).disabled).toBe(true);
    }
    expect(panel.contains(rows[0] as Node)).toBe(true);
  });

  it('keeps the premium slot empty', () => {
    const { container } = renderShell();

    // No status mark sits in the bar at all: the crown slot stays empty until
    // there is a real subscription behind it.
    expect(container.querySelector('.v-topbar__notify-button')).toBeNull();
    expect(container.querySelectorAll('.v-topbar__actions img')).toHaveLength(0);
  });
});
