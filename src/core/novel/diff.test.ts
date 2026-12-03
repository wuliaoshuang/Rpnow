import { describe, expect, it } from 'vitest';
import {
  DIFF_CONTEXT_LINES,
  diffChars,
  diffLines,
  diffSequences,
  foldUnchanged,
  pairLines,
  similarity,
  splitGraphemes,
  splitLines,
  type DiffOp,
  type DiffRow,
} from './diff.js';

/** Rebuild both sides from an edit script: the script must be a valid transformation. */
function replay(a: string[], b: string[], ops: DiffOp[]): { old: string[]; next: string[] } {
  const old: string[] = [];
  const next: string[] = [];
  for (const op of ops) {
    if (op.type === 'eq') {
      expect(a[op.a]).toBe(b[op.b]);
      old.push(a[op.a]!);
      next.push(b[op.b]!);
    } else if (op.type === 'del') old.push(a[op.a]!);
    else next.push(b[op.b]!);
  }
  return { old, next };
}

function edits(ops: DiffOp[]): number {
  return ops.filter((o) => o.type !== 'eq').length;
}

describe('diffSequences (Myers)', () => {
  it('finds the classic shortest edit script', () => {
    const a = 'ABCABBA'.split('');
    const b = 'CBABAC'.split('');
    const { ops, exact } = diffSequences(a, b);
    expect(exact).toBe(true);
    expect(edits(ops)).toBe(5); // known shortest edit distance for this pair
    expect(replay(a, b, ops)).toEqual({ old: a, next: b });
  });

  it('handles empty and identical inputs', () => {
    expect(diffSequences([], []).ops).toEqual([]);
    expect(diffSequences(['a'], []).ops).toEqual([{ type: 'del', a: 0, b: -1 }]);
    expect(diffSequences([], ['a']).ops).toEqual([{ type: 'ins', a: -1, b: 0 }]);
    const same = diffSequences(['a', 'b'], ['a', 'b']);
    expect(same.ops.every((o) => o.type === 'eq')).toBe(true);
  });

  it('is always a valid transformation (randomised)', () => {
    let seed = 42;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let round = 0; round < 200; round++) {
      const a = Array.from({ length: Math.floor(rnd() * 30) }, () => 'abcde'[Math.floor(rnd() * 5)]!);
      const b = Array.from({ length: Math.floor(rnd() * 30) }, () => 'abcde'[Math.floor(rnd() * 5)]!);
      const { ops, exact } = diffSequences(a, b);
      expect(exact).toBe(true);
      expect(replay(a, b, ops)).toEqual({ old: a, next: b });
      // minimal: edits = n + m - 2·LCS
      const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
      for (let i = 1; i <= a.length; i++)
        for (let j = 1; j <= b.length; j++)
          lcs[i]![j] = a[i - 1] === b[j - 1] ? lcs[i - 1]![j - 1]! + 1 : Math.max(lcs[i - 1]![j]!, lcs[i]![j - 1]!);
      expect(edits(ops)).toBe(a.length + b.length - 2 * lcs[a.length]![b.length]!);
    }
  });

  it('size guard: too many edits falls back to a coarse but valid diff', () => {
    const a = Array.from({ length: 50 }, (_, i) => `a${i}`);
    const b = Array.from({ length: 50 }, (_, i) => `b${i}`);
    const { ops, exact } = diffSequences(['头', ...a, '尾'], ['头', ...b, '尾'], { maxEdits: 10 });
    expect(exact).toBe(false);
    expect(replay(['头', ...a, '尾'], ['头', ...b, '尾'], ops)).toEqual({ old: ['头', ...a, '尾'], next: ['头', ...b, '尾'] });
    // common prefix / suffix are still recognised
    expect(ops[0]).toEqual({ type: 'eq', a: 0, b: 0 });
    expect(ops[ops.length - 1]).toEqual({ type: 'eq', a: 51, b: 51 });
  });

  it('size guard: huge inputs fall back without running the exact search', () => {
    const a = Array.from({ length: 300 }, (_, i) => `x${i}`);
    const b = Array.from({ length: 300 }, (_, i) => `y${i}`);
    const { ops, exact } = diffSequences(a, b, { maxSize: 100 });
    expect(exact).toBe(false);
    expect(replay(a, b, ops)).toEqual({ old: a, next: b });
  });

  it('a huge input with a small change is still exact (prefix/suffix trimming)', () => {
    const a = Array.from({ length: 60000 }, (_, i) => `行${i}`);
    const b = [...a];
    b[30000] = '改了';
    const t = Date.now();
    const { ops, exact } = diffSequences(a, b);
    expect(exact).toBe(true);
    expect(edits(ops)).toBe(2);
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

describe('splitGraphemes / splitLines', () => {
  it('never splits a surrogate pair or an emoji sequence', () => {
    expect(splitGraphemes('𠮷野家')).toEqual(['𠮷', '野', '家']);
    expect(splitGraphemes('a👨‍👩‍👧b').length).toBeLessThanOrEqual(3 + 4); // 3 with Intl.Segmenter, never a broken surrogate
    for (const g of splitGraphemes('𠮷👍')) expect(g).not.toMatch(/^[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]$/);
  });

  it('empty text has no lines; CRLF is handled', () => {
    expect(splitLines('')).toEqual([]);
    expect(splitLines('a\r\nb\n\nc')).toEqual(['a', 'b', '', 'c']);
  });
});

describe('diffChars (CJK intra-line)', () => {
  it('highlights only the changed word inside a long Chinese paragraph', () => {
    const oldLine = '雨顺着屋檐往下淌，他把手按在剑柄上，听见巷子深处传来一声很轻的咳嗽，像是有人在等他。';
    const newLine = '雨顺着屋檐往下淌，他把手按在刀柄上，听见巷子深处传来一声很轻的咳嗽，像是有人在等他。';
    const d = diffChars(oldLine, newLine);
    expect(d.exact).toBe(true);
    expect(d.oldParts.filter((p) => p.changed)).toEqual([{ text: '剑', changed: true }]);
    expect(d.newParts.filter((p) => p.changed)).toEqual([{ text: '刀', changed: true }]);
    expect(d.oldParts.map((p) => p.text).join('')).toBe(oldLine);
    expect(d.newParts.map((p) => p.text).join('')).toBe(newLine);
  });

  it('handles insertions and deletions inside a line', () => {
    const d = diffChars('她没有回头。', '她终于没有回头看他。');
    expect(d.newParts.filter((p) => p.changed).map((p) => p.text)).toEqual(['终于', '看他']);
    expect(d.oldParts.every((p) => !p.changed)).toBe(true);
  });

  it('astral characters are compared whole', () => {
    const d = diffChars('𠮷野家很好吃', '𠮷田家很好吃');
    expect(d.oldParts.filter((p) => p.changed)).toEqual([{ text: '野', changed: true }]);
    expect(d.newParts.filter((p) => p.changed)).toEqual([{ text: '田', changed: true }]);
  });

  it('a very long line pair over the guard still yields text that adds up', () => {
    const a = '甲'.repeat(7000);
    const b = '乙'.repeat(7000);
    const d = diffChars(a, b);
    expect(d.exact).toBe(false);
    expect(d.oldParts.map((p) => p.text).join('')).toBe(a);
    expect(d.newParts.map((p) => p.text).join('')).toBe(b);
  });
});

describe('similarity / pairLines', () => {
  it('scores similar lines high and unrelated lines low', () => {
    expect(similarity('他把手按在剑柄上', '他把手按在刀柄上')).toBeGreaterThan(0.6);
    expect(similarity('他把手按在剑柄上', '窗外有人在唱歌')).toBeLessThan(0.3);
    expect(similarity('一样', '一样')).toBe(1);
    expect(similarity('', '有字')).toBe(0);
  });

  it('pairs each removed line with the added line it turned into, in order', () => {
    const dels = ['他推开门，雨还在下。', '她坐在窗边没有说话。'];
    const adds = ['全新的一段，和前后都不像。', '他推开门，雪还在下。', '她坐在窗边没有说一句话。'];
    expect(pairLines(dels, adds)).toEqual([1, 2]);
  });

  it('unrelated lines are not paired', () => {
    expect(pairLines(['天亮了。'], ['完全不同的另一句话在这里。'])).toEqual([-1]);
  });
});

describe('diffLines', () => {
  const OLD = ['雨夜', '', '他推开门，雨还在下。', '屋里没有人。', '他把手按在剑柄上，听见一声咳嗽。'].join('\n');
  const NEW = ['雨夜', '', '他推开门，雨还在下。', '他把手按在刀柄上，听见一声咳嗽。', '然后灯灭了。'].join('\n');

  it('produces git-style rows with old/new line numbers and a +X −Y summary', () => {
    const d = diffLines(OLD, NEW);
    expect(d.exact).toBe(true);
    expect(d.removed).toBe(2);
    expect(d.added).toBe(2);
    expect(d.rows.map((r) => `${r.type}:${r.oldNo ?? ''}:${r.newNo ?? ''}`)).toEqual([
      'same:1:1',
      'same:2:2',
      'same:3:3',
      'del:4:',
      'del:5:',
      'add::4',
      'add::5',
    ]);
  });

  it('marks the changed character inside the changed paragraph', () => {
    const d = diffLines(OLD, NEW);
    const del = d.rows.find((r) => r.type === 'del' && r.text.includes('剑柄'))!;
    const add = d.rows.find((r) => r.type === 'add' && r.text.includes('刀柄'))!;
    expect(del.parts?.filter((p) => p.changed)).toEqual([{ text: '剑', changed: true }]);
    expect(add.parts?.filter((p) => p.changed)).toEqual([{ text: '刀', changed: true }]);
    // lines with no counterpart are whole-line changes (no parts)
    expect(d.rows.find((r) => r.text === '屋里没有人。')!.parts).toBeUndefined();
    expect(d.rows.find((r) => r.text === '然后灯灭了。')!.parts).toBeUndefined();
  });

  it('identical texts: no changes', () => {
    const d = diffLines(OLD, OLD);
    expect(d.added + d.removed).toBe(0);
    expect(d.rows.every((r) => r.type === 'same')).toBe(true);
  });

  it('against empty text everything is removed / added', () => {
    const gone = diffLines('一\n二', '');
    expect(gone.rows.map((r) => r.type)).toEqual(['del', 'del']);
    expect(gone.removed).toBe(2);
    const born = diffLines('', '一\n二');
    expect(born.rows.map((r) => r.type)).toEqual(['add', 'add']);
    expect(diffLines('', '').rows).toEqual([]);
  });

  it('rows always rebuild both texts', () => {
    const d = diffLines(OLD, NEW);
    expect(d.rows.filter((r) => r.type !== 'add').map((r) => r.text).join('\n')).toBe(OLD);
    expect(d.rows.filter((r) => r.type !== 'del').map((r) => r.text).join('\n')).toBe(NEW);
  });

  it('falls back gracefully when the guard trips, still correct', () => {
    const a = Array.from({ length: 40 }, (_, i) => `旧${i}`).join('\n');
    const b = Array.from({ length: 40 }, (_, i) => `新${i}`).join('\n');
    const d = diffLines(a, b, { maxEdits: 5 });
    expect(d.exact).toBe(false);
    expect(d.removed).toBe(40);
    expect(d.added).toBe(40);
    expect(d.rows.filter((r) => r.type !== 'add').map((r) => r.text).join('\n')).toBe(a);
    expect(d.rows.filter((r) => r.type !== 'del').map((r) => r.text).join('\n')).toBe(b);
  });
});

describe('foldUnchanged (hunks)', () => {
  const same = (n: number): DiffRow => ({ type: 'same', oldNo: n, newNo: n, text: `行${n}` });

  it('folds a long unchanged run between two changes, keeping context lines', () => {
    const rows: DiffRow[] = [
      { type: 'del', oldNo: 1, text: 'x' },
      ...Array.from({ length: 12 }, (_, i) => same(i + 2)),
      { type: 'add', newNo: 14, text: 'y' },
    ];
    const items = foldUnchanged(rows);
    const gaps = items.filter((i) => i.kind === 'gap');
    expect(gaps).toHaveLength(1);
    expect(gaps[0]!.kind === 'gap' && gaps[0]!.rows.length).toBe(12 - 2 * DIFF_CONTEXT_LINES);
    expect(items.map((i) => i.kind)).toEqual(['row', 'row', 'row', 'gap', 'row', 'row', 'row']);
  });

  it('folds leading and trailing runs with context on the inner side only', () => {
    const rows: DiffRow[] = [
      ...Array.from({ length: 8 }, (_, i) => same(i + 1)),
      { type: 'add', newNo: 9, text: 'y' },
      ...Array.from({ length: 8 }, (_, i) => same(i + 10)),
    ];
    const items = foldUnchanged(rows);
    expect(items[0]!.kind).toBe('gap');
    expect(items[0]!.kind === 'gap' && items[0]!.rows.length).toBe(8 - DIFF_CONTEXT_LINES);
    expect(items[items.length - 1]!.kind).toBe('gap');
    expect(items.filter((i) => i.kind === 'gap').map((g) => (g.kind === 'gap' ? g.id : -1))).toEqual([0, 1]);
  });

  it('short runs are not folded and nothing is lost', () => {
    const rows: DiffRow[] = [{ type: 'del', oldNo: 1, text: 'x' }, same(2), same(3), same(4), same(5), { type: 'add', newNo: 6, text: 'y' }];
    const items = foldUnchanged(rows);
    expect(items.every((i) => i.kind === 'row')).toBe(true);
    const long: DiffRow[] = [{ type: 'del', oldNo: 1, text: 'x' }, ...Array.from({ length: 30 }, (_, i) => same(i + 2))];
    const flat = foldUnchanged(long).flatMap((i) => (i.kind === 'row' ? [i.row] : i.rows));
    expect(flat).toEqual(long);
  });
});
