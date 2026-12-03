/**
 * 评论区「采纳这条」 (batch 4, item 16): a reader comment becomes (part of) the
 * next chapter's 本章指示. Pure text handling, no model call.
 *
 * The instruction is stored on the book as the OPTIONAL `draftInstruction`
 * field so an adopted comment survives leaving the page or a reload.
 */

import { cleanLine } from './steer.js';
import type { NovelBook } from './types.js';

/** 本章指示 is one line of at most this many characters (same as the input's limit). */
export const INSTRUCTION_MAX = 300;
/** A comment is cut to this before it is offered as an instruction (the user can still edit it). */
export const ADOPT_COMMENT_MAX = 200;

/** The stored 本章指示 draft ('' when none; anything malformed reads as none). */
export function bookInstruction(book: Pick<NovelBook, 'draftInstruction'>): string {
  const raw: unknown = book.draftInstruction;
  return typeof raw === 'string' ? clip(raw.replace(/[\r\n]+/g, ' '), INSTRUCTION_MAX) : '';
}

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? chars.slice(0, max).join('') : text;
}

/** A comment as a one-line instruction proposal: whitespace collapsed, trimmed, capped. */
export function commentAsInstruction(comment: unknown): string {
  return cleanLine(comment, ADOPT_COMMENT_MAX);
}

export interface MergedInstruction {
  text: string;
  /** Something had to be cut to fit the limit. */
  truncated: boolean;
}

/**
 * Put `addition` into the instruction: appended after what is there (joined
 * with a full-width semicolon) or replacing it. An empty addition changes nothing.
 */
export function mergeInstruction(existing: string, addition: string, mode: 'append' | 'replace'): MergedInstruction {
  const add = cleanLine(addition, INSTRUCTION_MAX);
  const base = existing.trim();
  if (!add) return { text: existing, truncated: false };
  if (mode === 'replace' || !base) return { text: add, truncated: false };
  const joined = `${base.replace(/[；;。.，,\s]+$/, '')}；${add}`;
  const text = clip(joined, INSTRUCTION_MAX);
  return { text, truncated: text !== joined };
}
