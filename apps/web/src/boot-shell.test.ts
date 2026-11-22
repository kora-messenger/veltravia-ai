import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The first-paint frame in index.html, pinned against the files it imitates.
 *
 * It exists because the page used to be blank until the bundle and the runtime
 * configuration had both arrived. A frame that quietly drifts from the real shell
 * (other colours, another storage key, a bar of different height) would flash and
 * jump when React replaces it, so the numbers it repeats are checked here.
 *
 * The frame's content is a loading state, not a picture of the app: it says it is
 * thinking, in the same words and type as the chat's own thinking row, and it
 * says so plainly when the connection it needs is missing.
 */

const read = (relative: string) => readFileSync(resolve(__dirname, relative), 'utf8');
const html = read('../index.html');
const tokens = read('./design/tokens.css');

/** The static frame in index.html: markup only, no stylesheet and no script. */
function frameMarkup(): string {
  const start = html.indexOf('<div class="vb"');
  const end = html.indexOf('<script', start);
  return html.slice(start, end === -1 ? html.indexOf('</body>') : end);
}

/** The frame's stylesheet, which is all of the first-paint styling there is. */
function frameStyles(): string {
  return html.slice(html.indexOf('<style data-boot>'), html.indexOf('</style>'));
}

/** What a person (or a screen reader) reads, with tags and the dot spans removed. */
function plainText(markup: string): string {
  return markup
    .replace(/<i>\.<\/i>/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function block(source: string, selector: string): string {
  const start = source.indexOf(selector);
  expect(start, `${selector} not found`).toBeGreaterThan(-1);
  return source.slice(start, source.indexOf('}', start));
}

describe('the first-paint frame', () => {
  it('sits inside #root, so the first React commit replaces it', () => {
    const root = html.indexOf('<div id="root">');
    const frame = html.indexOf('data-boot', root);
    const script = html.indexOf('type="module"');
    expect(root).toBeGreaterThan(-1);
    expect(frame).toBeGreaterThan(root);
    expect(frame).toBeLessThan(script);
  });

  it('says it is thinking, and nothing else', () => {
    const frame = frameMarkup();
    const row = /<p class="vb__thinking"[\s\S]*?<\/p>/.exec(frame)?.[0] ?? '';
    // Three animated periods, and the word on its own for a screen reader.
    expect(row.match(/<i>\.<\/i>/g)).toHaveLength(3);
    expect(plainText(row)).toBe('Thinking');
    // A live status, so the wait is announced instead of an empty page.
    expect(row).toContain('role="status"');
    expect(row).toContain('aria-live="polite"');
    expect(row).toContain('aria-busy="true"');
    // Nothing here may be read as an answer, an account, a balance or a name.
    expect(plainText(frame)).toBe('Thinking Veltravia AI needs a connection to load. Try again');
  });

  it('puts no agent mark or avatar beside the words', () => {
    const row = /<p class="vb__thinking"[\s\S]*?<\/p>/.exec(frameMarkup())?.[0] ?? '';
    // The reference's blue eye mark is deliberately absent: the wait is the
    // words alone, not a brand per turn.
    expect(row).not.toContain('<img');
    expect(row).not.toContain('<svg');
    expect(row).not.toMatch(/avatar|brand/i);
  });

  it('matches the chat thinking row it stands in for', () => {
    const chat = read('./pages/chat/chat.css');
    const styles = frameStyles();
    const row = block(chat, '.v-chat__thinking {');

    // 14px muted text, one line, no card: the same row the thread draws.
    expect(row).toContain('font-size: var(--v-text-md)');
    expect(row).toContain('color: var(--v-text-muted)');
    expect(tokens).toContain('--v-text-md: 0.875rem');
    expect(styles).toMatch(/\.vb__thinking\s*{[^}]*font-size:\s*14px/);
    expect(styles).toMatch(/\.vb__thinking\s*{[^}]*color:\s*var\(--vb-muted\)/);

    // The thread's gutter: 32/16/24 with a 720px column, 16/12 on a phone.
    expect(block(chat, '.v-chat__scroll {')).toContain(
      'padding: var(--v-space-6) var(--v-space-4) var(--v-space-5)',
    );
    expect(chat).toMatch(/max-width: 560px\)[\s\S]*?\.v-chat__scroll\s*{[^}]*padding:/);
    expect(styles).toMatch(/\.vb__body\s*{[^}]*padding:\s*32px 16px 24px/);
    expect(styles).toMatch(/max-width: 560px\)\s*{\s*\.vb__body\s*{[^}]*padding:\s*16px 12px/);
    expect(styles).toMatch(/\.vb__thread\s*{[^}]*max-inline-size:\s*720px/);
    expect(block(chat, '.v-chat__thread {')).toContain('max-width: 720px');
  });

  it('repeats the colours tokens.css defines', () => {
    const styles = frameStyles();
    expect(tokens).toContain('--v-neutral-600: #5f5852');
    expect(tokens).toContain('--v-text-muted: #a9a29b');
    expect(tokens).toContain('--v-brand-600: #5a4bd3');
    expect(tokens).toContain('--v-brand-400: #8d7fe9');
    expect(styles).toContain('--vb-muted: #5f5852');
    expect(styles).toContain('--vb-muted: #a9a29b');
    expect(styles).toContain('--vb-accent: #5a4bd3');
    expect(styles).toContain('--vb-accent: #8d7fe9');
  });

  it('names the connection it needs, and offers one way forward', () => {
    const frame = frameMarkup();
    const styles = frameStyles();
    const offline = frame.slice(frame.indexOf('class="vb__offline"'));
    expect(offline).toContain('needs a connection to load');
    expect(offline).toContain('role="alert"');
    // Hidden until something actually went wrong, then swapped for the wait.
    expect(offline).toContain('hidden');
    expect(offline).toContain('class="vb__retry"');
    // A reload is the only honest retry for a bundle that never arrived.
    expect(html).toContain('window.location.reload()');
    expect(html).toContain("addEventListener('offline'");
    expect(html).toContain("addEventListener('online'");
    expect(html).toMatch(/GRACE_MS = \d+/);
    // The two states never show at once.
    expect(styles).toMatch(/\.vb__thinking\[hidden\]\s*{[^}]*display:\s*none/);
    expect(styles).toMatch(/\.vb__offline\[hidden\]\s*{[^}]*display:\s*none/);
  });

  it('reads the same theme preference the ThemeProvider writes', () => {
    const provider = read('./theme/ThemeProvider.tsx');
    const key = provider.match(/STORAGE_KEY = '([^']+)'/)?.[1];
    expect(key).toBe('veltravia.theme-preference');
    expect(html).toContain(`getItem('${key}')`);
    expect(html).toContain("setAttribute('data-theme'");
  });

  it('repeats the real light and dark surface colours', () => {
    const light = block(tokens, ':root {');
    const dark = block(tokens, "[data-theme='dark'] {");
    const styles = frameStyles();

    expect(light).toContain('--v-chat-canvas: #faf9fc');
    expect(light).toContain('--v-drawer-surface: #f8f6f4');
    expect(styles).toContain('--vb-drawer: #f8f6f4');
    expect(styles).toContain('--vb-bg: #faf9fc');
    expect(styles).toContain('--vb-surface: #ffffff');
    expect(styles).toContain('--vb-line: #e7e2dd');
    expect(styles).toContain('--vb-bone-a: #f3f1ef');
    expect(styles).toContain('--vb-bone-b: #e9e5df');

    expect(dark).toContain('--v-surface: #171512');
    expect(dark).toContain('--v-border: #2a2828');
    expect(styles).toContain('--vb-surface: #171512');
    expect(styles).toContain('--vb-drawer: #171512');
    expect(styles).toContain('--vb-line: #2a2828');
    expect(dark).toContain('--v-chat-canvas: #141312');
    expect(styles).toContain('--vb-bg: #141312');
  });

  it('matches the shell geometry it stands in for', () => {
    const shell = read('./shell/shell.css');
    const drawer = read('./shell/mobile-drawer.css');
    const styles = frameStyles();

    // Top bar: 56px tall (3.5rem), 12px left and 14px right padding.
    expect(block(shell, '.v-topbar {')).toContain('height: 3.5rem');
    expect(styles).toMatch(/\.vb__bar\s*{[^}]*block-size:\s*56px/);
    expect(styles).toMatch(/\.vb__bar\s*{[^}]*padding:\s*0 14px 0 12px/);

    // Docked navigation column: 83% up to 300px, from 901px, head rule 47px down.
    expect(drawer).toContain('@media (min-width: 901px)');
    expect(drawer).toMatch(/\.v-drawer--docked\s*{[^}]*max-inline-size:\s*300px/);
    expect(styles).toContain('@media (min-width: 901px)');
    expect(styles).toMatch(/\.vb__nav\s*{[^}]*inline-size:\s*83%/);
    expect(styles).toMatch(/\.vb__nav\s*{[^}]*max-inline-size:\s*300px/);
    expect(styles).toMatch(/\.vb__nav-head\s*{[^}]*min-block-size:\s*47px/);

    // Navigation row pitch 41dp (a 37dp pill plus 2dp either side), the
    // reference's rhythm; message box 100dp tall, 16px radius, 720px wide.
    expect(block(drawer, '.v-drawer__row {')).toContain('min-height: 37px');
    expect(block(drawer, '.v-drawer__list > li {')).toContain('padding-block: 2px');
    expect(styles).toMatch(/\.vb__row\s*{[^}]*min-block-size:\s*41px/);
    const chat = read('./pages/chat/chat.css');
    expect(block(chat, '.v-chat-composer {')).toContain('max-width: 720px');
    expect(block(chat, '.v-chat-composer {')).toContain('border-radius: 16px');
    expect(styles).toMatch(/\.vb__box\s*{[^}]*max-inline-size:\s*720px/);
    expect(styles).toMatch(/\.vb__box\s*{[^}]*block-size:\s*100px/);
    expect(styles).toMatch(/\.vb__box\s*{[^}]*border-radius:\s*16px/);
  });

  it('stops moving for visitors who ask for less motion', () => {
    const styles = frameStyles();
    expect(styles).toMatch(
      /prefers-reduced-motion: reduce\)\s*{[^}]*\.vb__bone\s*{[^}]*animation:\s*none/,
    );
    // The dots settle into a plain ellipsis rather than pulsing.
    expect(styles).toMatch(
      /prefers-reduced-motion: reduce\)[\s\S]*?\.vb__dots i\s*{[^}]*animation:\s*none/,
    );
  });
});

describe('the hand-off', () => {
  it('removes the frame stylesheet only after React has committed', () => {
    const main = read('./main.tsx');
    const render = main.indexOf('.render(');
    const remove = main.indexOf("style[data-boot]')?.remove()");
    expect(render).toBeGreaterThan(-1);
    expect(remove).toBeGreaterThan(render);
    // Two animation frames: the commit paints first, then the dead rules go.
    expect(main.match(/requestAnimationFrame/g)?.length).toBe(2);
  });
});
