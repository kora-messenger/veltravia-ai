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
 * The frame's content is a loading state, not a picture of the app: the same ring
 * the chat turns while it thinks, drawn on its own with no words and no mark, and
 * a plain sentence when the connection it needs is missing.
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

/** What a person (or a screen reader) reads, with the tags removed. */
function plainText(markup: string): string {
  return markup
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function block(source: string, selector: string): string {
  const start = source.indexOf(selector);
  expect(start, `${selector} not found`).toBeGreaterThan(-1);
  return source.slice(start, source.indexOf('}', start));
}

/** One element's markup, by its class, so a test never has to guess at offsets. */
function element(markup: string, tag: string, className: string): string {
  const match = new RegExp(`<${tag} class="${className}"[\\s\\S]*?</${tag}>`).exec(markup);
  return match?.[0] ?? '';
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

  it('shows one spinner and no words', () => {
    const frame = frameMarkup();
    const svg = element(frame, 'svg', 'vb__spinner');
    expect(svg).toContain('viewBox="0 0 24 24"');
    expect(svg.match(/<circle/g)).toHaveLength(2);
    expect(svg).toContain('r="9"');
    // Decorative: the words beside it carry the meaning for a screen reader.
    expect(svg).toContain('aria-hidden="true"');
    // Nothing readable on the page. The labels are clipped or still hidden.
    expect(plainText(frame)).toBe(
      'Loading Veltravia AI This is taking longer than usual. Try again Veltravia AI could not start on this browser. Try again Veltravia AI needs a connection to load. Try again',
    );
    expect(element(frame, 'span', 'vb__sr')).toBe(
      '<span class="vb__sr">Loading Veltravia AI</span>',
    );
    expect(frameStyles()).toContain('.vb__sr {');
  });

  it('announces the wait instead of an empty page', () => {
    const loading = element(frameMarkup(), 'div', 'vb__loading');
    expect(loading).toContain('role="status"');
    expect(loading).toContain('aria-live="polite"');
    expect(loading).toContain('aria-busy="true"');
    expect(loading).toContain('Loading Veltravia AI');
  });

  it('puts no agent mark or avatar beside the spinner', () => {
    const frame = frameMarkup();
    const loading = element(frame, 'div', 'vb__loading');
    // The reference's blue eye mark is deliberately absent: the wait is the ring
    // alone, not a brand per turn.
    expect(loading).not.toContain('<img');
    expect(loading).not.toMatch(/avatar|brand/i);
    // And no second loading treatment left behind from the words-only version.
    expect(frame).not.toContain('vb__thinking');
    expect(frame).not.toContain('vb__dots');
  });

  it("turns the app's own ring, at the app's own speed", () => {
    const styles = frameStyles();
    const spinner = read('./components/ui/Spinner.tsx');
    const ui = read('./components/ui/ui.css');

    // Same geometry as the component the chat draws.
    expect(spinner).toContain('const STROKE_WIDTH = 3');
    expect(spinner).toContain('r={12 - STROKE_WIDTH}');
    expect(spinner).toContain('strokeDasharray="42"');
    expect(spinner).toContain('strokeDashoffset="28"');
    expect(styles).toMatch(/\.vb__spinner circle\s*{[^}]*stroke-width:\s*3/);
    expect(styles).toMatch(/\.vb__spinner \.vb__arc\s*{[^}]*stroke-dasharray:\s*42/);
    expect(styles).toMatch(/\.vb__spinner \.vb__arc\s*{[^}]*stroke-dashoffset:\s*28/);

    // And the same turn: 0.9s linear, forever.
    expect(ui).toMatch(/\.v-spinner\s*{[^}]*animation:\s*v-spin 0\.9s linear infinite/);
    expect(styles).toMatch(/\.vb__spinner\s*{[^}]*animation:\s*vb-spin 0\.9s linear infinite/);
    expect(styles).toMatch(/@keyframes vb-spin\s*{\s*to\s*{\s*transform:\s*rotate\(360deg\)/);

    // 20px: the component's medium box.
    expect(spinner).toContain('md: 20');
    expect(styles).toMatch(/\.vb__spinner\s*{[^}]*inline-size:\s*20px/);
  });

  it("stands in the chat's own column", () => {
    const chat = read('./pages/chat/chat.css');
    const styles = frameStyles();
    // The thread's gutter: 32/16/24 with a 720px column, 16/12 on a phone.
    expect(block(chat, '.v-chat__scroll {')).toContain(
      'padding: var(--v-space-6) var(--v-space-4) var(--v-space-5)',
    );
    expect(chat).toMatch(/max-width: 560px\)[\s\S]*?\.v-chat__scroll\s*{[^}]*padding:/);
    expect(styles).toMatch(/\.vb__body\s*{[^}]*padding:\s*32px 16px 24px/);
    expect(styles).toMatch(/max-width: 560px\)\s*{\s*\.vb__body\s*{[^}]*padding:\s*16px 12px/);
    expect(styles).toMatch(/\.vb__thread\s*{[^}]*max-inline-size:\s*720px/);
    // The ring sits in the middle of the empty content area, not pinned under
    // the top bar: the body is the column and the loading block fills it.
    expect(styles).toMatch(/\.vb__body\s*{[^}]*display:\s*flex/);
    expect(styles).toMatch(/\.vb__body\s*{[^}]*flex-direction:\s*column/);
    expect(styles).toMatch(/\.vb__loading\s*{[^}]*flex:\s*1/);
    expect(styles).toMatch(/\.vb__loading\s*{[^}]*align-items:\s*center/);
    expect(styles).toMatch(/\.vb__loading\s*{[^}]*justify-content:\s*center/);
    expect(block(chat, '.v-chat__thread {')).toContain('max-width: 720px');
  });

  it('repeats the colours tokens.css defines', () => {
    const styles = frameStyles();
    expect(tokens).toContain('--v-neutral-600: #5f5852');
    expect(tokens).toContain('--v-text-muted: #a9a29b');
    expect(tokens).toContain('--v-brand-600: #5a4bd3');
    expect(tokens).toContain('--v-brand-400: #8d7fe9');
    expect(tokens).toContain('--v-neutral-300: #d5d0c9');
    expect(tokens).toContain('--v-border-strong: #3b3835');
    // The arc is the brand colour, the track the hairline the app's ring uses.
    expect(styles).toContain('--vb-accent: #5a4bd3');
    expect(styles).toContain('--vb-accent: #8d7fe9');
    expect(styles).toContain('--vb-track: #d5d0c9');
    expect(styles).toContain('--vb-track: #3b3835');
    expect(styles).toMatch(/\.vb__spinner \.vb__arc\s*{[^}]*stroke:\s*var\(--vb-accent\)/);
    expect(styles).toMatch(/\.vb__spinner \.vb__track\s*{[^}]*stroke:\s*var\(--vb-track\)/);
  });

  it('names the connection it needs, and offers one way forward', () => {
    const frame = frameMarkup();
    const styles = frameStyles();
    const offline = element(frame, 'p', 'vb__offline');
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
    // The three states never show at once.
    expect(styles).toMatch(/\.vb__loading\[hidden\]\s*{[^}]*display:\s*none/);
    expect(styles).toMatch(/\.vb__offline\[hidden\]\s*{[^}]*display:\s*none/);
    expect(styles).toMatch(/\.vb__slow\[hidden\]\s*{[^}]*display:\s*none/);
  });

  it('does not call a slow load a missing connection', () => {
    const frame = frameMarkup();
    const slow = element(frame, 'p', 'vb__slow');
    // A slow load keeps the ring and says it is slow; only the browser's own
    // offline report turns into the connection sentence.
    expect(slow).toContain('taking longer than usual');
    expect(slow).toContain('class="vb__retry"');
    expect(slow).toContain('hidden');
    expect(slow).not.toContain('needs a connection');
    // The watchdog picks the message from the browser's own report.
    expect(html).toMatch(/if \(navigator\.onLine === false\) showOffline\(\);/);
    expect(html).toMatch(/else showSlow\(\);/);
    // Every state offers the same reload, and none of them is a dead end.
    expect(frame.match(/class="vb__retry"/g)).toHaveLength(3);
  });

  it('says a failure is a failure, not a slow connection', () => {
    const frame = frameMarkup();
    const failed = element(frame, 'p', 'vb__failed');
    expect(failed).toContain('could not start');
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('class="vb__detail"');
    expect(failed).toContain('hidden');
    // A bundle that never arrives or throws while starting takes this path,
    // and it hides the two wait states rather than sitting beside them.
    expect(html).toContain("window.addEventListener('unhandledrejection'");
    expect(html).toMatch(/target\.tagName === 'SCRIPT'/);
    expect(html).toMatch(/function showFailed\(detail\)[\s\S]*?offline\.hidden = true/);
    // It is announced, and it never claims the connection is at fault.
    expect(failed).not.toContain('needs a connection');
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
    expect(styles).toMatch(/\.vb__nav\s*{[^}]*max-inline-size:\s*340px/);
    expect(styles).toMatch(/\.vb__nav-head\s*{[^}]*min-block-size:\s*47px/);

    // Navigation row pitch 45dp (a 41dp pill plus 2dp either side), the
    // reference's rhythm as measured on the 2026-12-03 capture; message box
    // 100dp tall, 16px radius, 720px wide.
    expect(block(drawer, '.v-drawer__row {')).toContain('min-height: 41px');
    expect(block(drawer, '.v-drawer__list > li {')).toContain('padding-block: 2px');
    expect(styles).toMatch(/\.vb__row\s*{[^}]*min-block-size:\s*45px/);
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
    // The ring holds still rather than turning forever.
    expect(styles).toMatch(
      /prefers-reduced-motion: reduce\)[\s\S]*?\.vb__spinner\s*{[^}]*animation:\s*none/,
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
