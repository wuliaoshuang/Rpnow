import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  READER_FONT,
  clampFontSize,
  contrastRatio,
  formatSnapshotTime,
  isNearBottom,
  resolvePaper,
  resolveReaderPrefs,
  splitLiveText,
  toParagraphs,
} from './reader.js';
import { SUMMARY_SEPARATOR, parseGeneratedChapter } from './types.js';

describe('reader preferences', () => {
  it('falls back to 跟随应用 + default size when nothing is stored (old data)', () => {
    expect(resolveReaderPrefs(undefined)).toEqual({ paper: 'auto', fontSize: READER_FONT.fallback });
    expect(resolveReaderPrefs(null)).toEqual({ paper: 'auto', fontSize: READER_FONT.fallback });
    expect(resolveReaderPrefs({})).toEqual({ paper: 'auto', fontSize: READER_FONT.fallback });
  });

  it('keeps valid stored values', () => {
    expect(resolveReaderPrefs({ paper: 'eye', fontSize: 20 })).toEqual({ paper: 'eye', fontSize: 20 });
    expect(resolveReaderPrefs({ paper: 'dark' })).toEqual({ paper: 'dark', fontSize: READER_FONT.fallback });
    expect(resolveReaderPrefs({ paper: 'light', fontSize: 14 })).toEqual({ paper: 'light', fontSize: 14 });
  });

  it('ignores junk instead of breaking', () => {
    expect(resolveReaderPrefs({ paper: 'neon', fontSize: 'big' })).toEqual({ paper: 'auto', fontSize: READER_FONT.fallback });
    expect(resolveReaderPrefs('dark')).toEqual({ paper: 'auto', fontSize: READER_FONT.fallback });
    expect(resolveReaderPrefs({ fontSize: Number.NaN }).fontSize).toBe(READER_FONT.fallback);
  });

  it('clamps the font size to the supported range', () => {
    expect(clampFontSize(3)).toBe(READER_FONT.min);
    expect(clampFontSize(99)).toBe(READER_FONT.max);
    expect(clampFontSize(18.4)).toBe(18);
    expect(resolveReaderPrefs({ fontSize: 400 }).fontSize).toBe(READER_FONT.max);
  });
});

describe('paper resolution', () => {
  it('跟随应用 follows the app theme', () => {
    expect(resolvePaper('auto', true)).toBe('dark');
    expect(resolvePaper('auto', false)).toBe('light');
  });

  it('a picked paper wins over the app theme', () => {
    expect(resolvePaper('eye', true)).toBe('eye');
    expect(resolvePaper('light', true)).toBe('light');
    expect(resolvePaper('dark', false)).toBe('dark');
  });
});

describe('toParagraphs', () => {
  it('splits on newlines, drops blank lines and leading indent', () => {
    expect(toParagraphs('第一段。\n\n\u3000\u3000第二段。\r\n  第三段。  \n')).toEqual(['第一段。', '第二段。', '第三段。']);
  });

  it('empty text gives no paragraphs', () => {
    expect(toParagraphs('')).toEqual([]);
    expect(toParagraphs('  \n \n')).toEqual([]);
  });
});

describe('live view auto-follow', () => {
  it('follows while at (or close to) the bottom', () => {
    expect(isNearBottom(1000, 600, 1600)).toBe(true);
    expect(isNearBottom(960, 600, 1600)).toBe(true);
  });

  it('stops following once the reader scrolls up past the threshold', () => {
    expect(isNearBottom(900, 600, 1600)).toBe(false);
    expect(isNearBottom(0, 600, 1600)).toBe(false);
  });

  it('short content that does not scroll always counts as following', () => {
    expect(isNearBottom(0, 600, 300)).toBe(true);
  });
});

describe('splitLiveText', () => {
  it('treats a short first line as the title once the line is complete', () => {
    const live = splitLiveText('雨夜来客\n他推开门。\n屋里没有人。', true);
    expect(live).toEqual({ title: '雨夜来客', paragraphs: ['他推开门。', '屋里没有人。'], summarizing: false });
  });

  it('shows a title-looking first line as the title while it is still arriving', () => {
    expect(splitLiveText('雨夜', true)).toEqual({ title: '雨夜', paragraphs: [], summarizing: false });
  });

  it('a first line that is already a sentence is body, not a title', () => {
    expect(splitLiveText('他推开门。', true)).toEqual({ title: '', paragraphs: ['他推开门。'], summarizing: false });
    expect(splitLiveText('他推开门。\n屋里没有人。', true).title).toBe('');
  });

  it('strips markdown and 第N章 prefixes from the title like the final parser', () => {
    expect(splitLiveText('## 第三章 雨夜来客\n正文。', true).title).toBe('雨夜来客');
  });

  it('never shows the summary as prose, and flags that the body is finished', () => {
    const live = splitLiveText(`标题\n正文一。\n${SUMMARY_SEPARATOR}\n这是摘要`, true);
    expect(live.paragraphs).toEqual(['正文一。']);
    expect(live.summarizing).toBe(true);
  });

  it('a continuation has no title line', () => {
    expect(splitLiveText('接上去的半句\n下一段。', false)).toEqual({ title: '', paragraphs: ['接上去的半句', '下一段。'], summarizing: false });
  });

  it('agrees with the final chapter parser on finished text', () => {
    const text = `新章标题1\n这是正文。雨一直下。\n第二段内容。\n${SUMMARY_SEPARATOR}\n模型摘要`;
    const parsed = parseGeneratedChapter(text, 0);
    const live = splitLiveText(text, true);
    expect(live.title).toBe(parsed.title);
    expect(live.paragraphs).toEqual(toParagraphs(parsed.content));
  });
});

describe('formatSnapshotTime (device local time)', () => {
  const original = process.env.TZ;
  afterEach(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });
  // 2026-12-03 02:21 UTC = 10:21 in Shanghai = 2026-12-02 18:21 in Los Angeles.
  const at = Date.UTC(2026, 11, 3, 2, 21, 0);

  it('shows Shanghai time on a device in Shanghai', () => {
    process.env.TZ = 'Asia/Shanghai';
    expect(formatSnapshotTime(at)).toBe('12月3日 10:21');
  });

  it('shows UTC only when the device itself is on UTC (the headless test browser)', () => {
    process.env.TZ = 'UTC';
    expect(formatSnapshotTime(at)).toBe('12月3日 02:21');
  });

  it('crosses the date line correctly', () => {
    process.env.TZ = 'America/Los_Angeles';
    expect(formatSnapshotTime(at)).toBe('12月2日 18:21');
  });

  it('pads hours and minutes', () => {
    process.env.TZ = 'Asia/Shanghai';
    expect(formatSnapshotTime(Date.UTC(2026, 0, 4, 17, 5, 0))).toBe('1月5日 01:05');
  });
});

/* ------------------------------------------------------------------ the real stylesheet */

const css = readFileSync(fileURLToPath(new URL('../../pages/novel/novel.css', import.meta.url)), 'utf8');

/** Variables declared in one rule block, by selector. */
function block(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  expect(start, `selector ${selector}`).toBeGreaterThanOrEqual(0);
  const end = css.indexOf('}', start);
  const out: Record<string, string> = {};
  for (const m of css.slice(start, end).matchAll(/(--[\w-]+):\s*([^;]+);/g)) out[m[1]!] = m[2]!.trim();
  return out;
}

const base = block('.nv-root');
const PAPERS: Record<string, Record<string, string>> = {
  light: base,
  dark: { ...base, ...block(".nv-root[data-nv-paper='dark']") },
  eye: { ...base, ...block(".nv-root[data-nv-paper='eye']") },
};

describe('novel.css paper tokens', () => {
  it.each(Object.keys(PAPERS))('%s: defines every colour token as a hex colour', (name) => {
    const p = PAPERS[name]!;
    for (const key of ['--nv-paper', '--nv-paper-raised', '--nv-paper-sunken', '--nv-ink', '--nv-ink-muted', '--nv-ink-subtle', '--nv-rule', '--nv-accent', '--nv-accent-fg', '--nv-danger', '--nv-ok', '--nv-warn']) {
      expect(p[key], `${name} ${key}`).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  it.each(Object.keys(PAPERS))('%s: body text is at least 4.5:1 on the paper and on raised surfaces', (name) => {
    const p = PAPERS[name]!;
    for (const bg of ['--nv-paper', '--nv-paper-raised']) {
      expect(contrastRatio(p['--nv-ink']!, p[bg]!), `${name} ink on ${bg}`).toBeGreaterThanOrEqual(7);
      expect(contrastRatio(p['--nv-ink-muted']!, p[bg]!), `${name} muted on ${bg}`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(p['--nv-ink-subtle']!, p[bg]!), `${name} subtle on ${bg}`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(p['--nv-accent']!, p[bg]!), `${name} accent on ${bg}`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(p['--nv-danger']!, p[bg]!), `${name} danger on ${bg}`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(p['--nv-ok']!, p[bg]!), `${name} ok on ${bg}`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(p['--nv-warn']!, p[bg]!), `${name} warn on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrastRatio(p['--nv-ink']!, p['--nv-paper-sunken']!), `${name} ink on sunken`).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(p['--nv-accent-fg']!, p['--nv-accent']!), `${name} text on accent`).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#ffffff', p['--nv-danger-solid']!), `${name} white on danger button`).toBeGreaterThanOrEqual(4.5);
  });

  it('dark paper has no pure white ink and no pure black paper', () => {
    expect(PAPERS.dark!['--nv-ink']!.toLowerCase()).not.toBe('#ffffff');
    expect(contrastRatio(PAPERS.dark!['--nv-ink']!, '#000000')).toBeLessThan(15);
    expect(PAPERS.dark!['--nv-paper']!.toLowerCase()).not.toBe('#000000');
  });

  it.each(Object.keys(PAPERS))('%s: removed rows lean red and added rows lean green', (name) => {
    const p = PAPERS[name]!;
    const rgba = (v: string) => (v.match(/[\d.]+/g) ?? []).map(Number);
    const [dr, dg] = rgba(p['--nv-diff-del']!);
    const [ar, ag] = rgba(p['--nv-diff-add']!);
    expect(dr!).toBeGreaterThan(dg!);
    expect(ag!).toBeGreaterThan(ar!);
    // the inline highlight is stronger than the row tint
    expect(rgba(p['--nv-diff-del-mark']!)[3]!).toBeGreaterThan(rgba(p['--nv-diff-del']!)[3]!);
    expect(rgba(p['--nv-diff-add-mark']!)[3]!).toBeGreaterThan(rgba(p['--nv-diff-add']!)[3]!);
  });

  it('uses system font stacks only (no web font is loaded)', () => {
    expect(css).not.toMatch(/@font-face|@import|url\(/);
    expect(base['--nv-font-body']).toContain('Songti SC');
    expect(base['--nv-font-body']).toMatch(/serif$/);
    expect(base['--nv-font-ui']).toMatch(/sans-serif$/);
  });

  it('every rule is scoped to the novel wrapper, so nothing leaks into the rest of the app', () => {
    const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const selectors = [...noComments.matchAll(/(^|\})\s*([^{}@]+)\{/g)].map((m) => m[2]!.trim()).filter(Boolean);
    expect(selectors.length).toBeGreaterThan(10);
    for (const sel of selectors) {
      for (const part of sel.split(',')) expect(part.trim().startsWith('.nv-root'), `selector "${part.trim()}"`).toBe(true);
    }
  });

  it('honours reduced motion', () => {
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
  });
});
