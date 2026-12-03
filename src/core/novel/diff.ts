/**
 * Text diff for the novel version history (git-style unified view).
 *
 * Pure module, no dependency:
 *   1. line diff (novel paragraphs are long lines, so "line" = paragraph);
 *   2. inside each changed line pair, a character diff by grapheme, so one
 *      changed word inside a long Chinese paragraph is highlighted instead of
 *      the whole paragraph;
 *   3. long unchanged runs are folded into expandable gaps.
 *
 * The core is Myers' O(ND) algorithm. It is guarded: inputs that are too big
 * or too different fall back to "common prefix / everything else changed /
 * common suffix", which is always correct, just less fine-grained.
 */

export type DiffOpType = 'eq' | 'del' | 'ins';

export interface DiffOp {
  type: DiffOpType;
  /** Index in the old sequence (eq / del), otherwise -1. */
  a: number;
  /** Index in the new sequence (eq / ins), otherwise -1. */
  b: number;
}

export interface DiffGuard {
  /** Give up on the exact diff when more than this many edits are needed. */
  maxEdits?: number;
  /** Give up when old + new (after trimming common ends) exceed this size. */
  maxSize?: number;
}

export const LINE_DIFF_GUARD = { maxEdits: 2000, maxSize: 40000 } as const;
export const CHAR_DIFF_GUARD = { maxEdits: 800, maxSize: 12000 } as const;

/**
 * Shortest edit script between two sequences.
 * `exact` is false when the size guard kicked in and the coarse fallback was used.
 */
export function diffSequences(
  a: readonly string[],
  b: readonly string[],
  guard: DiffGuard = LINE_DIFF_GUARD,
): { ops: DiffOp[]; exact: boolean } {
  const maxEdits = guard.maxEdits ?? LINE_DIFF_GUARD.maxEdits;
  const maxSize = guard.maxSize ?? LINE_DIFF_GUARD.maxSize;

  // Common prefix / suffix never need the expensive part.
  let start = 0;
  const minLen = Math.min(a.length, b.length);
  while (start < minLen && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < start; i++) ops.push({ type: 'eq', a: i, b: i });

  const n = endA - start;
  const m = endB - start;
  let exact = true;
  if (n === 0) {
    for (let j = 0; j < m; j++) ops.push({ type: 'ins', a: -1, b: start + j });
  } else if (m === 0) {
    for (let i = 0; i < n; i++) ops.push({ type: 'del', a: start + i, b: -1 });
  } else {
    const mid = n + m <= maxSize ? myers(a, b, start, n, m, maxEdits) : null;
    if (mid) {
      for (const op of mid) ops.push(op);
    } else {
      exact = false;
      for (let i = 0; i < n; i++) ops.push({ type: 'del', a: start + i, b: -1 });
      for (let j = 0; j < m; j++) ops.push({ type: 'ins', a: -1, b: start + j });
    }
  }

  for (let i = endA, j = endB; i < a.length; i++, j++) ops.push({ type: 'eq', a: i, b: j });
  return { ops, exact };
}

/** Myers O(ND) on the window a[start, start+n) vs b[start, start+m). `null` = too many edits. */
function myers(
  a: readonly string[],
  b: readonly string[],
  start: number,
  n: number,
  m: number,
  maxEdits: number,
): DiffOp[] | null {
  const limit = Math.min(n + m, maxEdits);
  const off = limit + 1;
  const v = new Int32Array(2 * limit + 3);
  // trace[d] = the part of `v` that round d reads: diagonals -d-1 … d+1 before round d.
  const trace: Int32Array[] = [];
  let found = -1;

  outer: for (let d = 0; d <= limit; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!)) x = v[off + k + 1]!;
      else x = v[off + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[start + x] === b[start + y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break outer;
      }
    }
  }
  if (found < 0) return null;

  const rev: DiffOp[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const t = trace[d]!;
    // t[i] holds diagonal (i - d - 1).
    const at = (k: number) => t[k + d + 1]!;
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      rev.push({ type: 'eq', a: start + x, b: start + y });
    }
    if (down) {
      y--;
      rev.push({ type: 'ins', a: -1, b: start + y });
    } else {
      x--;
      rev.push({ type: 'del', a: start + x, b: -1 });
    }
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    rev.push({ type: 'eq', a: start + x, b: start + y });
  }
  return rev.reverse();
}

// ------------------------------------------------------------ characters

type SegmenterLike = { segment(input: string): Iterable<{ segment: string }> };
let segmenter: SegmenterLike | null | undefined;

/**
 * Split into user-perceived characters. Uses `Intl.Segmenter` when the
 * runtime has it (keeps emoji / combining marks whole) and falls back to code
 * points, which is already right for CJK (never splits a surrogate pair).
 */
export function splitGraphemes(text: string): string[] {
  if (segmenter === undefined) {
    try {
      const Seg = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => SegmenterLike }).Segmenter;
      segmenter = Seg ? new Seg(undefined, { granularity: 'grapheme' }) : null;
    } catch {
      segmenter = null;
    }
  }
  if (!segmenter) return Array.from(text);
  const out: string[] = [];
  for (const s of segmenter.segment(text)) out.push(s.segment);
  return out;
}

export interface DiffPart {
  text: string;
  /** True = this piece was removed (old side) or added (new side). */
  changed: boolean;
}

function pushPart(parts: DiffPart[], text: string, changed: boolean): void {
  const last = parts[parts.length - 1];
  if (last && last.changed === changed) last.text += text;
  else parts.push({ text, changed });
}

/** Character-level diff of one changed line pair. */
export function diffChars(
  oldLine: string,
  newLine: string,
  guard: DiffGuard = CHAR_DIFF_GUARD,
): { oldParts: DiffPart[]; newParts: DiffPart[]; exact: boolean; same: number } {
  const a = splitGraphemes(oldLine);
  const b = splitGraphemes(newLine);
  const { ops, exact } = diffSequences(a, b, guard);
  const oldParts: DiffPart[] = [];
  const newParts: DiffPart[] = [];
  let same = 0;
  for (const op of ops) {
    if (op.type === 'eq') {
      same++;
      pushPart(oldParts, a[op.a]!, false);
      pushPart(newParts, b[op.b]!, false);
    } else if (op.type === 'del') pushPart(oldParts, a[op.a]!, true);
    else pushPart(newParts, b[op.b]!, true);
  }
  return { oldParts, newParts, exact, same };
}

// ------------------------------------------------------------ lines

export interface DiffRow {
  type: 'same' | 'del' | 'add';
  /** 1-based line number in the old text (same / del). */
  oldNo?: number;
  /** 1-based line number in the new text (same / add). */
  newNo?: number;
  text: string;
  /** Intra-line pieces, only on rows that were paired with a similar line. */
  parts?: DiffPart[];
}

export interface LineDiff {
  rows: DiffRow[];
  added: number;
  removed: number;
  /** False when the size guard fell back to the coarse diff. */
  exact: boolean;
}

/** Split text into lines. Empty text has no lines (not one empty line). */
export function splitLines(text: string): string[] {
  if (text === '') return [];
  return text.split(/\r?\n/);
}

/** Cheap similarity in 0…1 (Dice coefficient over character bigrams). */
export function similarity(x: string, y: string): number {
  if (x === y) return 1;
  const a = Array.from(x);
  const b = Array.from(y);
  if (a.length < 2 || b.length < 2) {
    if (!a.length || !b.length) return 0;
    const short = a.length <= b.length ? a : b;
    const long = a.length <= b.length ? b : a;
    return long.includes(short[0]!) ? 1 / long.length : 0;
  }
  const grams = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const g = a[i]! + a[i + 1]!;
    grams.set(g, (grams.get(g) ?? 0) + 1);
  }
  let hit = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const g = b[i]! + b[i + 1]!;
    const c = grams.get(g) ?? 0;
    if (c > 0) {
      hit++;
      grams.set(g, c - 1);
    }
  }
  return (2 * hit) / (a.length - 1 + (b.length - 1));
}

/** Lines less alike than this are shown as plain removed / added lines. */
export const PAIR_SIMILARITY = 0.3;
const PAIR_MATRIX_LIMIT = 2500;

/**
 * Pair removed lines with added lines inside one change block, keeping
 * order, maximising total similarity. Returns `pair[i] = j` or -1.
 */
export function pairLines(dels: readonly string[], adds: readonly string[]): number[] {
  const k = dels.length;
  const m = adds.length;
  const pair = new Array<number>(k).fill(-1);
  if (!k || !m) return pair;
  if (k * m > PAIR_MATRIX_LIMIT) {
    for (let i = 0; i < Math.min(k, m); i++) {
      if (similarity(dels[i]!, adds[i]!) >= PAIR_SIMILARITY) pair[i] = i;
    }
    return pair;
  }
  const sim: number[][] = dels.map((d) => adds.map((a) => similarity(d, a)));
  // best[i][j] = best total for dels[i..] vs adds[j..]
  const best: number[][] = Array.from({ length: k + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = k - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      let v = Math.max(best[i + 1]![j]!, best[i]![j + 1]!);
      const s = sim[i]![j]!;
      if (s >= PAIR_SIMILARITY) v = Math.max(v, s + best[i + 1]![j + 1]!);
      best[i]![j] = v;
    }
  }
  let i = 0;
  let j = 0;
  while (i < k && j < m) {
    const s = sim[i]![j]!;
    if (s >= PAIR_SIMILARITY && best[i]![j] === s + best[i + 1]![j + 1]!) {
      pair[i] = j;
      i++;
      j++;
    } else if (best[i]![j] === best[i + 1]![j]) i++;
    else j++;
  }
  return pair;
}

/** Git-style line diff with intra-line character highlights. */
export function diffLines(oldText: string, newText: string, guard: DiffGuard = LINE_DIFF_GUARD): LineDiff {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  const { ops, exact } = diffSequences(a, b, guard);
  const rows: DiffRow[] = [];
  let added = 0;
  let removed = 0;

  let i = 0;
  while (i < ops.length) {
    const op = ops[i]!;
    if (op.type === 'eq') {
      rows.push({ type: 'same', oldNo: op.a + 1, newNo: op.b + 1, text: a[op.a]! });
      i++;
      continue;
    }
    // One change block: every consecutive non-eq op. Removed lines first, then added (as git does).
    const dels: number[] = [];
    const adds: number[] = [];
    while (i < ops.length && ops[i]!.type !== 'eq') {
      const o = ops[i]!;
      if (o.type === 'del') dels.push(o.a);
      else adds.push(o.b);
      i++;
    }
    removed += dels.length;
    added += adds.length;
    const pair = pairLines(
      dels.map((x) => a[x]!),
      adds.map((x) => b[x]!),
    );
    const delParts = new Map<number, DiffPart[]>();
    const addParts = new Map<number, DiffPart[]>();
    pair.forEach((j, di) => {
      if (j < 0) return;
      const d = diffChars(a[dels[di]!]!, b[adds[j]!]!);
      delParts.set(di, d.oldParts);
      addParts.set(j, d.newParts);
    });
    dels.forEach((x, di) => {
      const parts = delParts.get(di);
      rows.push({ type: 'del', oldNo: x + 1, text: a[x]!, ...(parts ? { parts } : {}) });
    });
    adds.forEach((x, ai) => {
      const parts = addParts.get(ai);
      rows.push({ type: 'add', newNo: x + 1, text: b[x]!, ...(parts ? { parts } : {}) });
    });
  }
  return { rows, added, removed, exact };
}

// ------------------------------------------------------------ hunks

export type DiffItem =
  | { kind: 'row'; row: DiffRow }
  /** A folded run of unchanged lines ("… N 行未变 …"). */
  | { kind: 'gap'; id: number; rows: DiffRow[] };

/** Unchanged lines kept visible around each change. */
export const DIFF_CONTEXT_LINES = 2;
/** Runs shorter than this are not worth folding. */
export const DIFF_MIN_FOLD = 3;

/** Fold long unchanged runs, keeping `context` lines around every change. */
export function foldUnchanged(rows: readonly DiffRow[], context: number = DIFF_CONTEXT_LINES): DiffItem[] {
  const items: DiffItem[] = [];
  let gapId = 0;
  let i = 0;
  while (i < rows.length) {
    if (rows[i]!.type !== 'same') {
      items.push({ kind: 'row', row: rows[i]! });
      i++;
      continue;
    }
    let j = i;
    while (j < rows.length && rows[j]!.type === 'same') j++;
    const run = rows.slice(i, j);
    const head = i === 0 ? 0 : context; // lines after the previous change
    const tail = j === rows.length ? 0 : context; // lines before the next change
    const hidden = run.length - head - tail;
    if (hidden >= DIFF_MIN_FOLD) {
      for (const r of run.slice(0, head)) items.push({ kind: 'row', row: r });
      items.push({ kind: 'gap', id: gapId++, rows: run.slice(head, run.length - tail) });
      for (const r of run.slice(run.length - tail)) items.push({ kind: 'row', row: r });
    } else {
      for (const r of run) items.push({ kind: 'row', row: r });
    }
    i = j;
  }
  return items;
}
