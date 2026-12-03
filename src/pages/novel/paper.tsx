/**
 * Novel paper + reader preferences (batch 2, U1).
 *
 * `useNovelPaper()` resolves which paper is showing and exposes the two
 * stored reader preferences (paper, body font size). They live in the app's
 * existing settings record (`settings.novelReader`), so nothing is written
 * into the books themselves and old data opens unchanged.
 *
 * `NovelRoot` is the wrapper every novel page uses; overlays that are
 * portaled to <body> spread `paperProps()` on their own root instead, because
 * a portal sits outside the page wrapper.
 */

import * as React from 'react';
import { useApp } from '@/state/store.js';
import { BUILTIN_THEMES, THEME_MAP } from '@/core/defaults/themes.js';
import {
  READER_FONT,
  clampFontSize,
  resolvePaper,
  resolveReaderPrefs,
  type NovelPaper,
  type NovelPaperPref,
} from '@/core/novel/reader.js';
import { cn } from '@/lib/utils.js';
import './novel.css';

export interface NovelPaperState {
  /** The paper showing right now. */
  paper: NovelPaper;
  /** What the user picked (may be 跟随应用). */
  pref: NovelPaperPref;
  fontSize: number;
  setPaper: (p: NovelPaperPref) => void;
  setFontSize: (n: number) => void;
}

export function useNovelPaper(): NovelPaperState {
  const raw = useApp((s) => s.settings.novelReader);
  const themeId = useApp((s) => s.settings.themeId);
  const setSettings = useApp((s) => s.setSettings);
  const prefs = React.useMemo(() => resolveReaderPrefs(raw), [raw]);
  const appIsDark = (THEME_MAP.get(themeId) ?? BUILTIN_THEMES[0])?.mode === 'dark';
  const paper = resolvePaper(prefs.paper, appIsDark);

  const setPaper = React.useCallback(
    (p: NovelPaperPref) => {
      const cur = resolveReaderPrefs(useApp.getState().settings.novelReader);
      setSettings({ novelReader: { ...cur, paper: p } });
    },
    [setSettings],
  );
  const setFontSize = React.useCallback(
    (n: number) => {
      const cur = resolveReaderPrefs(useApp.getState().settings.novelReader);
      setSettings({ novelReader: { ...cur, fontSize: clampFontSize(n) } });
    },
    [setSettings],
  );

  return { paper, pref: prefs.paper, fontSize: prefs.fontSize, setPaper, setFontSize };
}

/** Props that put an element on the novel paper (class + paper attribute + font size). */
export function paperProps(state: Pick<NovelPaperState, 'paper' | 'fontSize'>, className?: string) {
  return {
    className: cn('nv-root', className),
    'data-nv-paper': state.paper,
    style: { '--nv-font-size': `${state.fontSize}px` } as React.CSSProperties,
  };
}

/** Page wrapper: everything inside sits on the paper; nothing outside is touched. */
export function NovelRoot({ className, children, ...rest }: React.HTMLAttributes<HTMLDivElement>) {
  const state = useNovelPaper();
  const p = paperProps(state, className);
  return (
    <div {...rest} {...p} data-nv-root>
      {children}
    </div>
  );
}

/** A textarea that grows with its text (so the page scrolls, not the box). */
export const AutoTextarea = React.forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement> & { minRows?: number }>(
  function AutoTextarea({ minRows = 3, value, style, onChange, ...rest }, ref) {
    const innerRef = React.useRef<HTMLTextAreaElement | null>(null);
    const fit = React.useCallback(() => {
      const el = innerRef.current;
      if (!el) return;
      el.style.height = 'auto';
      el.style.height = `${el.scrollHeight}px`;
    }, []);
    React.useLayoutEffect(fit, [fit, value]);
    React.useEffect(() => {
      window.addEventListener('resize', fit);
      return () => window.removeEventListener('resize', fit);
    }, [fit]);
    return (
      <textarea
        {...rest}
        ref={(el) => {
          innerRef.current = el;
          if (typeof ref === 'function') ref(el);
          else if (ref) ref.current = el;
        }}
        rows={minRows}
        value={value}
        onChange={onChange}
        style={{ overflow: 'hidden', ...style }}
      />
    );
  },
);

export { READER_FONT };
