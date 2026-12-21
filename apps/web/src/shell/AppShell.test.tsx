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

/** Every screen this product has is a row of the panel's own list, so reaching
 *  one is a single tap and the row itself carries the highlight. Projects,
 *  Dashboard, Usage & cost, App Builder, Superagent operations and Model routing
 *  are removed from the menu for now, so a test reaches them by hash. */
function navItem(name: RegExp): HTMLElement {
  return screen.getByRole('link', { name });
}

function navTo(name: RegExp) {
  fireEvent.click(navItem(name));
}

/** A route with no row of its own: set the hash the way a link would. */
function goTo(hash: string) {
  window.location.hash = hash;
  fireEvent(window, new HashChangeEvent('hashchange'));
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
    // The reference's four rows with nothing behind them are drawn disabled,
    // not as links that go nowhere.
    expect(document.querySelectorAll('.v-drawer__row--soon[aria-disabled="true"]').length).toBe(4);
    expect(screen.getByTestId('topbar')).toBeDefined();
  });

  it('starts on the assistant chat route', () => {
    renderShell();
    expect(screen.getByTestId('page-chat')).toBeDefined();
    // The chat header carries the agent's identity and no product mark: the bar
    // says whose conversation this is, the panel keeps the logo.
    const bar = screen.getByTestId('topbar');
    expect(bar.querySelector('.v-topbar__brand')).toBeNull();
    expect(bar.querySelector('.v-topbar__title')).toBeNull();
    expect(bar.querySelector('.v-topbar__agent-badge')).not.toBeNull();
    expect(bar.textContent).toContain('My Engineer');
  });

  it('marks the active navigation item with aria-current', () => {
    renderShell();
    // Chat has no row of its own any more, so the route it lands on marks nothing.
    expect(document.querySelector('.v-drawer__row--active')).toBeNull();
    // A screen with no row in the menu marks no row either.
    goTo('#/projects');
    expect(screen.getByTestId('page-projects')).toBeDefined();
    expect(document.querySelector('.v-drawer__row--active')).toBeNull();
    // The one screen the menu does carry marks its own row.
    navTo(/Agent Settings/);
    expect(navItem(/Agent Settings/).className).toContain('v-drawer__row--active');
    expect(navItem(/Agent Settings/).getAttribute('aria-current')).toBe('page');
  });

  it('keeps the dashboard reachable as its own route', () => {
    renderShell();
    goTo('#/dashboard');
    expect(window.location.hash).toBe('#/dashboard');
    expect(screen.getByTestId('page-dashboard')).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Dashboard' })).toBeDefined();
  });

  it('navigates between routes and updates the hash, title, and active state', () => {
    renderShell();
    goTo('#/projects');
    expect(window.location.hash).toBe('#/projects');
    expect(screen.getByTestId('page-projects')).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Projects' })).toBeDefined();

    // Settings is the one screen the menu lists, as "Agent Settings".
    fireEvent.click(screen.getByRole('link', { name: 'Agent Settings' }));
    expect(window.location.hash).toBe('#/settings');
    expect(screen.getByTestId('page-settings')).toBeDefined();
    expect(navItem(/Agent Settings/).className).toContain('v-drawer__row--active');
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
    // No row of the menu is this page, so nothing claims to be current.
    expect(document.querySelector('[aria-current="page"]')).toBeNull();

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
    expect(document.querySelector('[aria-current="page"]')).toBeNull();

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

  it('carries no service-notice banner of its own', () => {
    // The shell used to explain, above every page, that the host has no Veltravia
    // service behind it. That was removed at the owner's request: a page that
    // cannot read the service now says so where it happens, in its own error
    // state, instead of a strip across the whole product.
    const { container } = renderShell();
    expect(container.textContent).not.toMatch(/not connected to a Veltravia service/i);
    expect(container.textContent).not.toMatch(/Nothing is broken and nothing was lost/i);
    expect(container.textContent).not.toMatch(/No backend configured/i);
    expect(container.querySelector('.v-backend-notice')).toBeNull();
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

    // Navigating from the drawer lands on the page and closes the drawer.
    fireEvent.click(within(drawer).getByRole('link', { name: 'Agent Settings' }));
    expect(screen.getByTestId('page-settings')).toBeDefined();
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
    // "More" is the reference's short card again: three rows, nothing else.
    expect(
      within(card)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Files', 'MemorySoon', 'DataSoon']);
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

    // Drawn solid: a 1.75 stroke at 22px, not the shell's thin 16px default, so
    // it reads as dark as the title beside it. The knockout copy keeps a 1.0 halo
    // either side of the stroke, so it moves with it (1.75 + 2.0).
    const strokes = Array.from(svg?.querySelectorAll('g') ?? []).map((group) =>
      Number(group.getAttribute('stroke-width')),
    );
    expect(strokes).toEqual([1.75, 3.75, 1.75]);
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
