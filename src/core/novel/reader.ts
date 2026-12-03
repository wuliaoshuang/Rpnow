/**
 * Pure helpers for the novel reader look (batch 2): paper choice, reader
 * preferences, prose paragraphs, the live-writing view and time display.
 *
 * Nothing here touches the DOM or the store, so all of it is unit-tested.
 */

import { SUMMARY_SEPARATOR } from './types.js';

/** The three papers the reader offers. */
export type NovelPaper = 'light' | 'dark' | 'eye';
/** What the user picked: a fixed paper, or follow the app's light/dark theme. */
export type NovelPaperPref = 'auto' | NovelPaper;

export const NOVEL_PAPERS: ReadonlyArray<{ id: NovelPaperPref; label: string }> = [
  { id: 'auto', label: '跟随应用' },
  { id: 'light', label: '浅色' },
  { id: 'dark', label: '深色' },
  { id: 'eye', label: '护眼' },
];

export const READER_FONT = { min: 14, max: 26, fallback: 17 } as const;

/** Stored under `settings.novelReader`. Every field is optional (older data has none). */
export interface NovelReaderPrefsRaw {
  paper?: string;
  fontSize?: number;
}

export interface NovelReaderPrefs {
  paper: NovelPaperPref;
  fontSize: number;
}

export function clampFontSize(n: unknown): number {
  const v = typeof n === 'number' && Number.isFinite(n) ? Math.round(n) : READER_FONT.fallback;
  return Math.min(READER_FONT.max, Math.max(READER_FONT.min, v));
}

/** Read stored reader preferences; anything missing or invalid falls back to the defaults. */
export function resolveReaderPrefs(raw: unknown): NovelReaderPrefs {
  const r = (raw && typeof raw === 'object' ? raw : {}) as NovelReaderPrefsRaw;
  const paper: NovelPaperPref = r.paper === 'light' || r.paper === 'dark' || r.paper === 'eye' ? r.paper : 'auto';
  return { paper, fontSize: clampFontSize(r.fontSize) };
}

/** The paper actually shown: 跟随应用 means dark paper on a dark app theme, light otherwise. */
export function resolvePaper(pref: NovelPaperPref, appIsDark: boolean): NovelPaper {
  if (pref === 'auto') return appIsDark ? 'dark' : 'light';
  return pref;
}

/** Chapter text → paragraphs (blank lines dropped, leading indent characters trimmed). */
export function toParagraphs(text: string): string[] {
  return (text ?? '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^[\s\u3000]+/, '').replace(/\s+$/, ''))
    .filter((l) => l.length > 0);
}

/**
 * Auto-follow rule for the live-writing view: keep following while the reader
 * is within `threshold` px of the bottom; scrolling further up stops it.
 */
export function isNearBottom(scrollTop: number, clientHeight: number, scrollHeight: number, threshold = 56): boolean {
  return scrollHeight - (scrollTop + clientHeight) <= threshold;
}

export interface LiveText {
  /** Title line, once the first line is complete and looks like a title. */
  title: string;
  paragraphs: string[];
  /** True once the model has moved on to the summary (the body is finished). */
  summarizing: boolean;
}

/**
 * Split the raw stream into what the live view shows. Mirrors
 * `parseGeneratedChapter`: a short first line without sentence punctuation is
 * the title. A continuation (`hasTitle = false`) is all body. The summary
 * part is never shown as prose.
 */
export function splitLiveText(text: string, hasTitle: boolean): LiveText {
  const sepAt = text.indexOf(SUMMARY_SEPARATOR);
  const summarizing = sepAt >= 0;
  const body = summarizing ? text.slice(0, sepAt) : text;
  if (!hasTitle) return { title: '', paragraphs: toParagraphs(body), summarizing };
  const nl = body.indexOf('\n');
  // The first line is still being written: do not guess yet whether it is a title.
  if (nl < 0) {
    const first = body.trim();
    const maybeTitle = first.length < 30 && !/[。！？]/.test(first);
    return maybeTitle ? { title: cleanTitle(first), paragraphs: [], summarizing } : { title: '', paragraphs: toParagraphs(body), summarizing };
  }
  const first = body.slice(0, nl).trim();
  if (first && first.length < 30 && !/[。！？]$/.test(first)) {
    return { title: cleanTitle(first), paragraphs: toParagraphs(body.slice(nl + 1)), summarizing };
  }
  return { title: '', paragraphs: toParagraphs(body), summarizing };
}

function cleanTitle(line: string): string {
  return line
    .replace(/^#+\s*/, '')
    .replace(/^第\s*[一二三四五六七八九十百千\d]+\s*章\s*/, '')
    .trim();
}

/**
 * History / deleted-book timestamps, in the DEVICE's local time zone
 * (`M月D日 HH:mm`). Local getters on purpose: a snapshot taken at 10:21 in
 * Shanghai must read 10:21 on a phone in Shanghai.
 */
export function formatSnapshotTime(at: number): string {
  const d = new Date(at);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}月${d.getDate()}日 ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/* ------------------------------------------------------------------ contrast */

/** Relative luminance of a `#rrggbb` colour (WCAG 2.x). */
export function luminance(hex: string): number {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return NaN;
  const n = parseInt(m[1]!, 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
}

/** WCAG contrast ratio between two `#rrggbb` colours. */
export function contrastRatio(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
