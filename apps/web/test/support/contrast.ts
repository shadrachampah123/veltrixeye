/**
 * Contrast helpers for the web test-suite (Stage D, B3-4).
 *
 * Two layers share this module:
 *
 *  - `design-tokens-contrast.test.ts` checks the token sheet itself: every
 *    text tier is AA (4.5:1) against the neutral surfaces it is used on,
 *    the graphics tier is at least 3:1, no class references an undefined
 *    palette step, placeholders use the AA muted tier and form-field
 *    boundaries meet WCAG 1.4.11.
 *  - `authenticated-contrast.test.ts` checks every `text-*` class in the app
 *    against the background it ACTUALLY renders on, resolved by walking the
 *    enclosing JSX elements (`scanTextOccurrences`). A muted caption inside a
 *    `Card` is judged against the card's `bg-ink-800`, not the page.
 *
 * The maths is WCAG 2.x (relative luminance from sRGB, contrast ratio
 * (L1 + 0.05) / (L2 + 0.05)). Alpha tints (`bg-ink-850/50`, `bg-amber-450/10`)
 * are composited in sRGB space, which is what browsers do for
 * `background-color` with an alpha channel.
 *
 * Known limitation: a component whose background lives in ITS OWN file is
 * invisible to the scanner unless it is listed in the `componentBackgrounds`
 * map the test passes in (`Card`, `AppShell`). Unknown components are treated
 * as transparent, i.e. their children are judged against the nearest known
 * ancestor surface — which for this app is the card or the page.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';

export type Rgb = readonly [number, number, number];

const require = createRequire(import.meta.url);

/** `apps/web/` — the test files live in `apps/web/test/`. */
export const WEB_ROOT = new URL('../../', import.meta.url);

/** The project palette: `--color-*` entries of the `@theme` block in globals.css (hex only). */
export function readThemeTokens(): Record<string, string> {
  const css = readFileSync(new URL('app/globals.css', WEB_ROOT), 'utf8');
  const start = css.indexOf('@theme {');
  const block = css.slice(start, css.indexOf('}', start));
  const tokens: Record<string, string> = {};
  for (const m of block.matchAll(/--color-([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) tokens[m[1]] = m[2].toLowerCase();
  return tokens;
}

/** Tailwind's default palette (oklch) for the few default steps the app uses (amber-500, red-400, …). */
export function readTailwindDefaults(): Record<string, string> {
  const themeCss = readFileSync(require.resolve('tailwindcss/theme.css'), 'utf8');
  const tokens: Record<string, string> = {};
  for (const m of themeCss.matchAll(/--color-([a-z]+-\d+):\s*oklch\(([^)]+)\);/g)) tokens[m[1]] = oklchToHex(m[2]);
  return tokens;
}

export function parseHex(hex: string): Rgb {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHex([r, g, b]: Rgb): string {
  return '#' + [r, g, b].map((c) => Math.round(Math.min(255, Math.max(0, c))).toString(16).padStart(2, '0')).join('');
}

const linear = (c: number): number => {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};

/** WCAG 2.x relative luminance. */
export function relativeLuminance([r, g, b]: Rgb): number {
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** WCAG 2.x contrast ratio (1–21). */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const [l1, l2] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

/** sRGB-space alpha compositing (what a browser does for `rgb(r g b / a)` backgrounds). */
export function composite(fg: Rgb, alpha: number, bg: Rgb): Rgb {
  return [0, 1, 2].map((i) => alpha * fg[i] + (1 - alpha) * bg[i]) as unknown as Rgb;
}

/** OKLCH → sRGB hex (Björn Ottosson's OKLab matrices). */
export function oklchToHex(value: string): string {
  const [L, C, H] = value.trim().split(/\s+/).map((part) => parseFloat(part) / (part.endsWith('%') ? 100 : 1));
  const h = (H * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l_ = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m_ = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s_ = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linearRgb = [
    4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
  ];
  const encode = (v: number): number => {
    const c = Math.min(1, Math.max(0, v));
    return 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
  };
  return rgbToHex(linearRgb.map(encode) as unknown as Rgb);
}

/* -------------------------------------------------------------------------- */
/* JSX scanner                                                                */
/* -------------------------------------------------------------------------- */

export interface TextOccurrence {
  file: string;
  /** 1-based line of the class in the (comment-stripped) source. */
  line: number;
  /** The full utility, e.g. `text-ink-300` or `hover:text-danger-450`. */
  cls: string;
  /** `true` when the utility is a state variant (`hover:`, `placeholder:`, …). */
  variant: boolean;
  /** Palette step, e.g. `ink-300`, `signal-400`, `white`. */
  token: string;
  /** Opacity modifier (`text-red-300/90` → 90), else null. */
  alpha: number | null;
  /** The element carries `aria-hidden="true"` — a decorative glyph, not text. */
  ariaHidden: boolean;
  /** The element is `sr-only` — no visual rendering, so no contrast requirement. */
  srOnly: boolean;
  /** Enclosing surfaces, outermost → innermost, e.g. `Card:bg-ink-800 > div:bg-ink-850`. */
  backgroundNote: string;
  /** Innermost surface step (`ink-800`, `signal-600`, …) or `ink-950` for the page. */
  innermostBackground: string;
  /** The element's first child is `{BRAND.short}` — the brand monogram tile (a logotype). */
  brandMark: boolean;
  background: Rgb;
  foreground: Rgb;
  ratio: number;
}

interface TagSpan {
  name: string;
  attrs: string;
  start: number;
  end: number;
  closing: boolean;
  selfClosing: boolean;
}

const VOID_ELEMENTS = new Set([
  'br', 'hr', 'img', 'input', 'meta', 'link', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon',
  'source', 'area', 'base', 'col', 'embed', 'track', 'wbr', 'use', 'stop', 'ellipse',
]);

/** Replace comments with spaces so line numbers survive (class names in comments are not UI). */
export function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/.*$/gm, (m, prefix: string) => prefix + m.slice(prefix.length).replace(/[^\n]/g, ' '));
}

/**
 * Tolerant JSX tag finder. A tag ends at the first `>` that is outside quotes
 * and outside `{…}` expressions, so `onClick={() => a > b}` does not end it.
 * TypeScript generics (`useState<Foo>`) show up as never-closed tags; they
 * carry no background classes, so they are harmless on the stack.
 */
export function scanTags(source: string): TagSpan[] {
  const tags: TagSpan[] = [];
  const opener = /<(\/?)([A-Za-z][\w.]*)/g;
  let m: RegExpExecArray | null;
  while ((m = opener.exec(source))) {
    let i = opener.lastIndex;
    let depth = 0;
    let quote: string | null = null;
    let selfClosing = false;
    while (i < source.length) {
      const ch = source[i];
      if (quote) {
        if (ch === quote && source[i - 1] !== '\\') quote = null;
      } else if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
      } else if (ch === '>' && depth === 0) {
        selfClosing = source[i - 1] === '/';
        break;
      }
      i++;
    }
    tags.push({ name: m[2], attrs: source.slice(opener.lastIndex, i), start: m.index, end: i + 1, closing: m[1] === '/', selfClosing });
    opener.lastIndex = i;
  }
  return tags;
}

interface BackgroundLayer {
  name: string;
  alpha: number;
  rgb: Rgb | null;
}

function backgroundLayers(attrs: string, palette: Record<string, string>): BackgroundLayer[] {
  const layers: BackgroundLayer[] = [];
  const re = /(?<![\w:-])bg-(?:\[#([0-9a-fA-F]{6})\]|([a-z]+(?:-[a-z0-9]+)*)(?:\/(\d+))?)(?![\w-])/g;
  for (const m of attrs.matchAll(re)) {
    const alpha = m[3] ? Number(m[3]) / 100 : 1;
    if (m[1]) {
      layers.push({ name: '#' + m[1].toLowerCase(), alpha, rgb: parseHex('#' + m[1]) });
      continue;
    }
    const name = m[2];
    if (name === 'transparent' || name === 'inherit' || name === 'current' || name === 'clip-text' || name.startsWith('gradient')) continue;
    if (name === 'white' || name === 'black') {
      layers.push({ name, alpha, rgb: parseHex(name === 'white' ? '#ffffff' : '#000000') });
      continue;
    }
    const hex = palette[name];
    if (hex) layers.push({ name, alpha, rgb: parseHex(hex) });
    else layers.push({ name, alpha, rgb: null }); // unknown step: noted, not composited
  }
  return layers;
}

/**
 * Every `text-<token>` class in `source`, resolved to the background it renders
 * on. `componentBackgrounds` maps a component tag name to the background it
 * renders in its own file (`Card` → `bg-ink-800`).
 */
export function scanTextOccurrences(
  sourceRaw: string,
  file: string,
  palette: Record<string, string>,
  componentBackgrounds: Record<string, string>,
): TextOccurrence[] {
  const source = stripComments(sourceRaw);
  const page: Rgb = parseHex(palette['ink-950']);
  const classRe = /(?<![\w-])((?:[a-z-]+:)*)text-((?:[a-z]+-\d+)|white|black)(?:\/(\d+))?(?![\w-])/g;
  const matches = [...source.matchAll(classRe)];
  const tags = scanTags(source);
  const stack: TagSpan[] = [];
  const line = (index: number) => source.slice(0, index).split('\n').length;

  /** Innermost `'…'` / `"…"` string containing `index` (a ternary branch), else null. */
  const branchAt = (attrs: string, index: number): { text: string; start: number } | null => {
    let found: { text: string; start: number } | null = null;
    for (const q of attrs.matchAll(/'[^'\n]*'|"[^"\n]*"/g)) {
      if (q.index <= index && index < q.index + q[0].length && (!found || q[0].length < found.text.length)) {
        found = { text: q[0].slice(1, -1), start: q.index + 1 };
      }
    }
    return found;
  };

  const resolve = (m: RegExpExecArray, self: TagSpan | null): TextOccurrence => {
    const ancestors: BackgroundLayer[] = [];
    const note: string[] = [];
    for (const ancestor of stack) {
      const own = componentBackgrounds[ancestor.name];
      if (own) note.push(`${ancestor.name}:${own}`);
      for (const layer of backgroundLayers(own ?? ancestor.attrs, palette)) ancestors.push(layer);
    }
    // The element's own background: the branch the text class lives in when it
    // is one alternative of a conditional (`${on ? 'bg-x text-y' : '…'}`), else
    // every unconditional background of the element (worst case). A class
    // outside any tag (a class-string constant such as BUTTON_VARIANTS) is
    // resolved against the background of its own literal, else the page.
    const attrs = self?.attrs ?? '';
    const branch = self ? branchAt(attrs, m.index - (self.start + 1 + self.name.length)) : branchAt(source, m.index);
    let own = backgroundLayers(branch?.text ?? (self ? attrs : ''), palette);
    if (own.length === 0 && branch && self) own = backgroundLayers(attrs, palette);
    const surface = (layers: BackgroundLayer[]) => {
      let background = page;
      let innermost = 'ink-950';
      const trail: string[] = [];
      for (const layer of [...ancestors, ...layers]) {
        if (!layer.rgb) {
          trail.push(`?${layer.name}`);
          continue;
        }
        background = layer.alpha >= 1 ? layer.rgb : composite(layer.rgb, layer.alpha, background);
        innermost = layer.name;
        trail.push(`bg-${layer.name}${layer.alpha < 1 ? '/' + Math.round(layer.alpha * 100) : ''}`);
      }
      return { background, innermost, trail };
    };
    const alternatives = own.length > 0 ? own.map((layer) => surface([layer])) : [surface([])];
    const token = m[2];
    const alpha = m[3] ? Number(m[3]) / 100 : null;
    const hex = token === 'white' ? '#ffffff' : token === 'black' ? '#000000' : palette[token];
    const base: Rgb = hex ? parseHex(hex) : [255, 0, 255];
    // Worst case across alternatives: the lightest surface (all app text is light on dark).
    const worst = alternatives.reduce((a, b) => (relativeLuminance(b.background) > relativeLuminance(a.background) ? b : a));
    const foreground = alpha === null ? base : composite(base, alpha, worst.background);
    note.push(...worst.trail);
    return {
      file,
      line: line(m.index),
      cls: m[0],
      variant: m[1] !== '',
      token,
      alpha: alpha === null ? null : Math.round(alpha * 100),
      ariaHidden: /aria-hidden(?:="true"|\s|>|$)/.test(attrs),
      srOnly: /(?<![\w-])sr-only(?![\w-])/.test(attrs),
      backgroundNote: note.join(' > ') || 'page:ink-950',
      innermostBackground: worst.innermost,
      brandMark: self !== null && /^\s*\{BRAND\.short\}/.test(source.slice(self.end)),
      background: worst.background,
      foreground,
      ratio: hex ? contrastRatio(foreground, worst.background) : Number.NaN,
    };
  };

  const out: TextOccurrence[] = [];
  let next = 0;
  for (const tag of tags) {
    while (next < matches.length && matches[next].index < tag.start) out.push(resolve(matches[next++], null));
    if (!tag.closing) {
      while (next < matches.length && matches[next].index < tag.end) out.push(resolve(matches[next++], tag));
      if (!tag.selfClosing && !VOID_ELEMENTS.has(tag.name)) stack.push(tag);
    } else {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].name === tag.name) {
          stack.length = i;
          break;
        }
      }
    }
  }
  while (next < matches.length) out.push(resolve(matches[next++], null));
  return out;
}

/** Every `.tsx` under `apps/web/app` and `apps/web/components` as `[relativePath, source]`. */
export function readWebSources(): Array<[string, string]> {
  const root = new URL('.', WEB_ROOT).pathname;
  const out: Array<[string, string]> = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (entry.endsWith('.tsx')) out.push([relative(root, full), readFileSync(full, 'utf8')]);
    }
  };
  for (const dir of ['app', 'components']) walk(join(root, dir));
  return out;
}
