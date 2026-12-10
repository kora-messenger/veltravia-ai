import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The chat surface is matched to a reference, so its values are pinned here the
 * same way the drawer's are. Every number was read from that theme; changing one
 * is a decision, and this test makes it a visible one.
 */
const tokens = readFileSync(resolve(__dirname, '../../design/tokens.css'), 'utf8');
const [lightBlock, darkBlock] = tokens.split("[data-theme='dark']");
const css = readFileSync(resolve(__dirname, './chat.css'), 'utf8');
const shell = readFileSync(resolve(__dirname, '../../shell/shell.css'), 'utf8');

/** The whole body of the first rule for a selector, braces included. */
function rule(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start === -1) return '';
  const end = css.indexOf('}', start);
  return end === -1 ? '' : css.slice(start, end + 1);
}

function token(block: string, name: string): string | null {
  const match = block.match(new RegExp(`--${name}:\\s*([^;]+);`));
  return match ? match[1].trim() : null;
}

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
  'v-chat-canvas': '#f8f6f4',
  'v-chat-surface': '#ffffff',
  'v-chat-line': '#e9e6e0',
  'v-chat-muted': '#f1eeea',
  'v-chat-ink': '#0f0e0e',
  'v-chat-secondary': '#5d5d5d',
  'v-chat-placeholder': '#99928b',
  'v-chat-faint': '#929292',
  'v-chat-focus': '#ff773c',
  'v-chat-badge': '#3950e6',
};

describe('chat surface tokens', () => {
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

  it('keeps words above AA on the canvas and inside the white composer', () => {
    expect(contrast(EXPECTED['v-chat-ink'], EXPECTED['v-chat-canvas'])).toBeGreaterThan(4.5);
    expect(contrast(EXPECTED['v-chat-ink'], EXPECTED['v-chat-surface'])).toBeGreaterThan(4.5);
    expect(contrast(EXPECTED['v-chat-secondary'], EXPECTED['v-chat-canvas'])).toBeGreaterThan(4.5);
    expect(contrast(EXPECTED['v-chat-secondary'], EXPECTED['v-chat-surface'])).toBeGreaterThan(4.5);
    // A placeholder is exempt from AA, but it still has to be readable enough to
    // invite typing rather than look disabled.
    expect(contrast(EXPECTED['v-chat-placeholder'], EXPECTED['v-chat-surface'])).toBeGreaterThan(
      2.5,
    );
  });

  it('separates the composer from the canvas with a visible hairline', () => {
    expect(contrast(EXPECTED['v-chat-line'], EXPECTED['v-chat-canvas'])).toBeGreaterThan(1.1);
  });

  it('draws the page, the composer and the header from those tokens', () => {
    // The canvas is the milk, not a cool near-white.
    expect(css).toContain('background: var(--v-chat-canvas)');
    expect(shell).toContain('background: var(--v-chat-canvas)');
    expect(shell.slice(shell.indexOf('.v-topbar {'))).toContain(
      'border-bottom: 1px solid var(--v-chat-line)',
    );
    const composer = rule(css, '.v-chat-composer');
    expect(composer).toContain('border: 1px solid var(--v-chat-line)');
    expect(composer).toContain('background: var(--v-chat-surface)');
  });

  it('keeps the two filled controls at the reference size', () => {
    for (const selector of ['.v-chat-composer__send', '.v-chat-composer__voice']) {
      const block = rule(css, selector);
      expect(block, selector).toContain('width: 36px');
      expect(block, selector).toContain('height: 36px');
      expect(block, selector).toContain('border-radius: 8px');
      expect(block, selector).toContain('background: var(--v-chat-ink)');
    }
  });
});
