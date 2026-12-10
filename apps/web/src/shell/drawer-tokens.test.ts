import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The drawer is matched to a reference, not to taste, so its values are pinned
 * here rather than left to whichever edit touched the file last. Every number
 * below was read from the reference's own theme; a change to one of them is a
 * decision, and this test makes it a visible one.
 */
const tokens = readFileSync(resolve(__dirname, '../design/tokens.css'), 'utf8');
const [lightBlock, darkBlock] = tokens.split("[data-theme='dark']");

function token(block: string, name: string): string | null {
  const match = block.match(new RegExp(`--${name}:\\s*([^;]+);`));
  return match ? match[1].trim() : null;
}

/** WCAG relative luminance, so the ratios below are measured rather than felt. */
function luminance(hex: string): number {
  const value = hex.replace('#', '');
  const channels = [0, 2, 4].map((offset) => parseInt(value.slice(offset, offset + 2), 16) / 255);
  const [r, g, b] = channels.map((channel) =>
    channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

const EXPECTED: Record<string, string> = {
  'v-drawer-surface': '#f8f6f4',
  'v-drawer-hover': '#f1eeea',
  'v-drawer-muted': '#e9e6e0',
  'v-drawer-line': '#e9e6e0',
  'v-drawer-edge': '#e9e6e0',
  'v-drawer-rule-strong': '#ddd8d2',
  'v-drawer-border-strong': '#c9c3bc',
  'v-drawer-ink': '#0f0e0e',
  'v-drawer-secondary': '#5d5d5d',
  'v-drawer-placeholder': '#99928b',
  'v-drawer-disabled': '#929292',
  'v-drawer-plate': '#eceae6',
  'v-crown': '#ff6a00',
  'v-drawer-brand-blue': '#3950e6',
};

describe('drawer tokens', () => {
  it('carries the reference values in the light theme', () => {
    for (const [name, value] of Object.entries(EXPECTED)) {
      expect(token(lightBlock, name), `--${name}`).toBe(value);
    }
  });

  it('redefines every one of them for the dark theme, so none leaks through', () => {
    for (const name of Object.keys(EXPECTED)) {
      expect(token(darkBlock, name), `--${name} in dark`).not.toBeNull();
    }
  });

  it('keeps the text tiers above AA on the panel it sits on', () => {
    const panel = EXPECTED['v-drawer-surface'];
    // Body copy and labels: 4.5:1.
    expect(contrast(EXPECTED['v-drawer-ink'], panel)).toBeGreaterThan(4.5);
    expect(contrast(EXPECTED['v-drawer-secondary'], panel)).toBeGreaterThan(4.5);
    // A selected row is a surface of its own, and the secondary tier has to
    // survive on it too, not only on the panel behind it.
    expect(contrast(EXPECTED['v-drawer-secondary'], EXPECTED['v-drawer-muted'])).toBeGreaterThan(
      4.5,
    );
  });

  it('keeps icons and labels on the same ink, which is the point of the change', () => {
    const css = readFileSync(resolve(__dirname, './mobile-drawer.css'), 'utf8');
    for (const selector of [
      '.v-drawer__close',
      '.v-drawer__chats-chevron',
      '.v-drawer__chat-menu',
      '.v-drawer__bell',
    ]) {
      const rule = css.slice(css.indexOf(`${selector} {`));
      expect(rule.slice(0, 320), selector).toContain('color: var(--v-drawer-ink)');
    }
    // Nothing in the drawer reaches for the app's softer body ink any more.
    expect(css).not.toContain('color: var(--v-text-muted)');
  });
});
