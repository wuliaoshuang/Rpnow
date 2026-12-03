/**
 * Live reading view while a chapter is being written (batch 2, U3).
 *
 * Replaces the short grey preview box: a full-height reading sheet in reader
 * typography that streams the text as it arrives.
 *
 *   - Follows the newest line, unless the reader scrolls up; then a
 *     「回到最新」 pill appears and following resumes when it is tapped (or
 *     when the reader scrolls back to the bottom).
 *   - Shows which chapter is being written and a running word count.
 *   - 停止 keeps what was written as an unfinished chapter (batch 1).
 *   - 暂停 (batch 3) stops the stream but stays here: the text so far is kept,
 *     the reader types 「接下来往这边写」 and taps 接着写, or leaves the half
 *     chapter as it is. 接着写 is one more request, sent only on that tap.
 *   - 收起 goes back to the chapter list without stopping the writing.
 *
 * While writing: 暂停 and 停止 side by side. While paused: one primary
 * action, 接着写.
 */

import * as React from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, ChevronDown, Pause, Play, Square } from 'lucide-react';
import { isNearBottom, splitLiveText, toParagraphs } from '@/core/novel/reader.js';
import { STEER_LIMITS } from '@/core/novel/steer.js';
import { countWords } from '@/core/novel/types.js';
import { paperProps, useNovelPaper } from './paper.js';

export function LiveWriting({
  label,
  text,
  hasTitle,
  base,
  paused,
  canPause = true,
  onStop,
  onPause,
  onResume,
  onLeave,
  onCollapse,
}: {
  /** e.g. 正在写第 7 章（本次第 2 / 3 章） */
  label: string;
  /** Raw stream so far. */
  text: string;
  /** False for 接着写 (the reply has no title line). */
  hasTitle: boolean;
  /** Text that is already kept for this chapter (接着写 / after a pause); shown above the live text. */
  base?: { title: string; content: string };
  /** Paused mid-chapter: the stream is stopped, the kept text is in `base`. */
  paused?: boolean;
  /** False hides 暂停改方向 (再写一条路: one request, no steering mid-way). */
  canPause?: boolean;
  onStop: () => void;
  onPause: () => void;
  /** 接着写 with the (possibly empty) steer. Sends one request. */
  onResume: (steer: string) => void;
  /** Keep the half chapter and go back. */
  onLeave: () => void;
  onCollapse: () => void;
}) {
  const paper = useNovelPaper();
  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const followRef = React.useRef(true);
  const [following, setFollowing] = React.useState(true);
  const [steer, setSteer] = React.useState('');
  const live = React.useMemo(() => {
    const now = splitLiveText(paused ? '' : text, hasTitle && !base);
    if (!base) return now;
    // The kept text first; a continuation that does not start a new line joins the last kept paragraph.
    const kept = toParagraphs(base.content);
    const more = [...now.paragraphs];
    if (kept.length && more.length && !/^\s*\n/.test(text) && !/\n\s*$/.test(base.content)) {
      kept[kept.length - 1] = `${kept[kept.length - 1]}${more.shift()}`;
    }
    return { ...now, title: base.title, paragraphs: [...kept, ...more] };
  }, [text, hasTitle, base, paused]);
  const words = countWords(live.paragraphs.join(''));

  React.useEffect(() => {
    if (!paused) setSteer('');
  }, [paused]);

  const setFollow = (v: boolean) => {
    followRef.current = v;
    setFollowing(v);
  };

  // Where we last put the scroll position ourselves. If the reader is above
  // it, they moved (a scroll event may not have reached us yet): stop
  // following instead of yanking them back down.
  const lastTopRef = React.useRef(0);
  const movedUp = (el: HTMLDivElement) => el.scrollTop < lastTopRef.current - 4;

  // Keep the newest line in view while following.
  React.useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !followRef.current) return;
    if (movedUp(el)) {
      setFollow(false);
      return;
    }
    el.scrollTop = el.scrollHeight;
    lastTopRef.current = el.scrollTop;
  }, [text, paused]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (followRef.current) {
      if (movedUp(el)) setFollow(false);
      return;
    }
    if (isNearBottom(el.scrollTop, el.clientHeight, el.scrollHeight)) {
      lastTopRef.current = el.scrollTop;
      setFollow(true);
    }
  };

  const toLatest = () => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      lastTopRef.current = el.scrollTop;
    }
    setFollow(true);
  };

  return createPortal(
    <div
      role="dialog"
      aria-label="正在写"
      data-novel-live
      data-following={following}
      data-live-paused={paused ? 'true' : 'false'}
      {...paperProps(paper, 'fixed inset-0 z-50 flex flex-col')}
    >
      <div className="shrink-0 border-b border-[var(--nv-rule)] bg-[var(--nv-paper-raised)] pl-[env(safe-area-inset-left,0px)] pr-[env(safe-area-inset-right,0px)] pt-[env(safe-area-inset-top,0px)]">
        <div className="flex items-center gap-1 px-1.5 py-1">
          {paused ? (
            <span className="w-3 shrink-0" />
          ) : (
            <button
              type="button"
              aria-label="收起，回到目录（不会停止）"
              onClick={onCollapse}
              className="nv-tap nv-pressable flex cursor-pointer items-center justify-center rounded-full text-[var(--nv-ink)]"
            >
              <ChevronDown className="size-5" aria-hidden="true" />
            </button>
          )}
          <p className="min-w-0 flex-1 truncate text-[14px] font-medium" data-live-label>
            {paused ? '暂停了，等你说往哪写' : label}
          </p>
          <p className="shrink-0 pr-3 text-[13px] tabular-nums text-[var(--nv-ink-muted)]" data-live-words>
            {words.toLocaleString()} 字
          </p>
        </div>
      </div>

      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          onScroll={onScroll}
          data-novel-stream
          className="rp-scroll h-full overflow-y-auto overflow-x-hidden pb-10 pl-[calc(env(safe-area-inset-left,0px)+24px)] pr-[calc(env(safe-area-inset-right,0px)+24px)] pt-7"
        >
          <article className="nv-prose" aria-live="off">
            {live.title && <h2 className="mb-6 text-[1.45em] font-semibold leading-snug">{live.title}</h2>}
            {live.paragraphs.length > 0 ? (
              live.paragraphs.map((p, i) => <p key={i}>{p}</p>)
            ) : (
              <p style={{ textIndent: 0 }} className="text-[var(--nv-ink-muted)]">
                {paused ? '还没写出字。' : '等模型开口……'}
              </p>
            )}
            {live.summarizing && (
              <div className="nv-meta mt-6" style={{ fontFamily: 'var(--nv-font-ui)' }} data-live-summarizing>
                正文写完了，正在写本章摘要……
              </div>
            )}
          </article>
        </div>
        {!following && (
          <button
            type="button"
            data-live-latest
            onClick={toLatest}
            className="nv-tap nv-pressable absolute bottom-3 left-1/2 flex -translate-x-1/2 cursor-pointer items-center gap-1 rounded-full border border-[var(--nv-rule-strong)] bg-[var(--nv-paper-raised)] px-4 text-[13px] text-[var(--nv-ink)] shadow-[var(--nv-shadow)]"
          >
            <ArrowDown className="size-4" aria-hidden="true" /> 回到最新
          </button>
        )}
      </div>

      <div className="shrink-0 border-t border-[var(--nv-rule)] bg-[var(--nv-paper-raised)] pb-[calc(env(safe-area-inset-bottom,0px)+12px)] pl-[calc(env(safe-area-inset-left,0px)+16px)] pr-[calc(env(safe-area-inset-right,0px)+16px)] pt-3">
        {paused ? (
          <div className="space-y-2" data-live-steer>
            <label htmlFor="nv-live-steer" className="block text-[14px] font-medium text-[var(--nv-ink)]">
              接下来往这边写（可不填）
            </label>
            <input
              id="nv-live-steer"
              value={steer}
              maxLength={STEER_LIMITS.steerChars}
              placeholder="比如：别让他们和好，让她转身就走"
              onChange={(e) => setSteer(e.target.value)}
              className="h-11 w-full rounded-xl border border-[var(--nv-rule-strong)] bg-[var(--nv-paper)] px-3 text-[15px] text-[var(--nv-ink)] outline-none placeholder:text-[var(--nv-ink-subtle)] focus-visible:border-[var(--nv-accent)]"
            />
            <button
              type="button"
              data-live-resume
              onClick={() => onResume(steer)}
              className="nv-tap nv-pressable flex h-12 w-full cursor-pointer items-center justify-center gap-2 rounded-full bg-[var(--nv-accent)] text-[15px] font-medium text-[var(--nv-accent-fg)]"
            >
              <Play className="size-4" aria-hidden="true" /> 接着写
            </button>
            <button
              type="button"
              data-live-leave
              onClick={onLeave}
              className="nv-tap nv-pressable flex w-full cursor-pointer items-center justify-center rounded-full text-[14px] text-[var(--nv-ink-muted)]"
            >
              先留着，回目录
            </button>
            <p className="nv-meta text-center">已写的 {words.toLocaleString()} 字都在。接着写会再调用一次模型，从断的地方往下写。</p>
          </div>
        ) : (
          <>
            <div className="flex gap-2">
              {canPause && <button
                type="button"
                data-live-pause
                onClick={onPause}
                className="nv-tap nv-pressable flex h-12 min-w-0 flex-1 cursor-pointer items-center justify-center gap-2 rounded-full border border-[var(--nv-ink)] text-[15px] font-medium text-[var(--nv-ink)]"
              >
                <Pause className="size-4" aria-hidden="true" /> 暂停改方向
              </button>}
              <button
                type="button"
                onClick={onStop}
                className="nv-tap nv-pressable flex h-12 min-w-0 flex-1 cursor-pointer items-center justify-center gap-2 rounded-full border border-[var(--nv-rule-strong)] text-[15px] text-[var(--nv-ink)]"
              >
                <Square className="size-4" aria-hidden="true" /> 停止
              </button>
            </div>
            <p className="nv-meta mt-2 text-center">
              {canPause ? '暂停可以说一句往哪写再接着写。停下后，已写的部分会留成「未写完」的一章。' : '停下后，已写的部分会留成一条没写完的路；原来的这一章不会动。'}
            </p>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
