import { describe, expect, it } from 'vitest';
import {
  HISTORY_LIMITS,
  HISTORY_PREFIX,
  NovelHistoryStore,
  SnapshotError,
  applyBookSnapshot,
  applyChapterSnapshot,
  bookDiffText,
  chapterSnapshotInput,
  characterHasContent,
  deleteCharacterRequests,
  historyKey,
  persistentBook,
  pruneSnapshots,
  removeCharacter,
  replaceShelfRequests,
  snapshotThen,
  type BookHistory,
  type HistoryStorage,
  type NovelSnapshot,
  type SnapshotInput,
} from './history.js';
import { newBook, type NovelBook, type NovelChapter, type NovelState } from './types.js';

class MemoryStorage implements HistoryStorage {
  data = new Map<string, unknown>();
  failSet = false;
  /** Pretend to write but drop it (what the app storage does while a restore pauses writes). */
  dropSet = false;
  sets = 0;
  async get<T>(key: string): Promise<T | undefined> {
    const v = this.data.get(key);
    return v === undefined ? undefined : (structuredClone(v) as T);
  }
  async set<T>(key: string, value: T): Promise<void> {
    this.sets++;
    if (this.failSet) throw new Error('QuotaExceededError');
    if (this.dropSet) return;
    this.data.set(key, structuredClone(value));
  }
  async remove(key: string): Promise<void> {
    this.data.delete(key);
  }
  async keys(prefix?: string): Promise<string[]> {
    return [...this.data.keys()].filter((k) => !prefix || k.startsWith(prefix));
  }
}

function ch(n: number, over: Partial<NovelChapter> = {}): NovelChapter {
  return { id: `c${n}`, title: `标题${n}`, content: `正文${n}`, summary: `摘要${n}`, wordCount: 3, comments: [], ...over };
}
function bookOf(id: string, chapters: NovelChapter[] = [ch(1), ch(2)]): NovelBook {
  return newBook({ id, title: `书${id}`, worldView: '世界', chapters });
}
function chapterInput(c: NovelChapter, index = 0, reason = '重写前'): SnapshotInput {
  return { kind: 'chapter', reason, chapterId: c.id!, chapterIndex: index, chapter: c };
}

function setup(start = 1_700_000_000_000) {
  const storage = new MemoryStorage();
  let now = start;
  const store = new NovelHistoryStore(storage, () => now);
  return { storage, store, tick: (ms = 1000) => (now += ms), setNow: (v: number) => (now = v), now: () => now };
}

describe('history storage layout', () => {
  it('stores each book under its own key, outside rpnow:novel', async () => {
    const { storage, store } = setup();
    await store.add('b1', '书一', [chapterInput(ch(1))]);
    await store.add('b2', '书二', [{ kind: 'book', reason: '删除整本书前', book: bookOf('b2') }]);
    expect([...storage.data.keys()].sort()).toEqual(['rpnow:novel:history:b1', 'rpnow:novel:history:b2']);
    expect(historyKey('b1')).toBe(`${HISTORY_PREFIX}b1`);
    expect(storage.data.has('rpnow:novel')).toBe(false);
  });

  it('a snapshot has id, time, a plain reason and enough to restore', async () => {
    const { store, now } = setup();
    const [snap] = await store.add('b1', '书一', [chapterInput(ch(1, { partial: true }), 4, '接着写前')]);
    expect(snap).toMatchObject({
      at: now(),
      reason: '接着写前',
      kind: 'chapter',
      chapterId: 'c1',
      chapterIndex: 4,
      chapter: { title: '标题1', content: '正文1', summary: '摘要1', wordCount: 3, partial: true },
    });
    expect(snap!.id).toMatch(/^snap_/);
    const rec = await store.load('b1');
    expect(rec).toMatchObject({ v: 1, bookId: 'b1', title: '书一' });
    expect(rec.snapshots).toHaveLength(1);
  });

  it('whole-book snapshots drop transient UI state', async () => {
    const { store } = setup();
    const book = bookOf('b1', [ch(1, { isExpanded: true, tempContent: '草稿', showSummary: true })]);
    const [snap] = await store.add('b1', book.title, [{ kind: 'book', reason: '云端恢复前', book }]);
    expect(snap!.book!.chapters[0]).toEqual({ id: 'c1', title: '标题1', content: '正文1', summary: '摘要1', wordCount: 3, comments: [] });
    expect(persistentBook(book).chapters[0]).not.toHaveProperty('tempContent');
  });

  it('does not duplicate an identical consecutive version of the same chapter', async () => {
    const { store, tick } = setup();
    await store.add('b1', '书', [chapterInput(ch(1))]);
    tick();
    const again = await store.add('b1', '书', [chapterInput(ch(1))]);
    expect((await store.load('b1')).snapshots).toHaveLength(1);
    expect(again).toHaveLength(1); // still reported as safely stored
    tick();
    await store.add('b1', '书', [chapterInput(ch(1, { content: '改了' }))]);
    expect((await store.load('b1')).snapshots).toHaveLength(2);
  });

  it('concurrent snapshots on one book do not clobber each other', async () => {
    const { store } = setup();
    await Promise.all(
      Array.from({ length: 12 }, (_, i) => store.add('b1', '书', [chapterInput(ch(i + 1, { content: `内容${i}` }))])),
    );
    expect((await store.load('b1')).snapshots).toHaveLength(12);
  });
});

describe('caps: oldest pruned first', () => {
  it(`keeps at most ${HISTORY_LIMITS.perChapter} versions per chapter`, async () => {
    const { store, tick } = setup();
    for (let i = 0; i < HISTORY_LIMITS.perChapter + 7; i++) {
      await store.add('b1', '书', [chapterInput(ch(1, { content: `第${i}版` }))]);
      tick();
    }
    const snaps = (await store.load('b1')).snapshots;
    expect(snaps).toHaveLength(HISTORY_LIMITS.perChapter);
    expect(snaps[0]!.chapter!.content).toBe('第7版'); // 0…6 pruned
    expect(snaps[snaps.length - 1]!.chapter!.content).toBe(`第${HISTORY_LIMITS.perChapter + 6}版`);
  });

  it('per-chapter cap does not touch other chapters', async () => {
    const { store, tick } = setup();
    await store.add('b1', '书', [chapterInput(ch(2, { content: '另一章' }))]);
    for (let i = 0; i < HISTORY_LIMITS.perChapter + 3; i++) {
      tick();
      await store.add('b1', '书', [chapterInput(ch(1, { content: `第${i}版` }))]);
    }
    const snaps = (await store.load('b1')).snapshots;
    expect(snaps.filter((s) => s.chapterId === 'c2')).toHaveLength(1);
    expect(snaps.filter((s) => s.chapterId === 'c1')).toHaveLength(HISTORY_LIMITS.perChapter);
  });

  it(`keeps at most ${HISTORY_LIMITS.chapterTotal} chapter versions per book and ${HISTORY_LIMITS.bookSnapshots} book snapshots`, () => {
    const many: NovelSnapshot[] = [];
    for (let i = 0; i < HISTORY_LIMITS.chapterTotal + 20; i++) {
      many.push({ id: `s${i}`, at: i, reason: 'r', kind: 'chapter', chapterId: `c${i}`, chapterIndex: 0, chapter: { title: '', content: `${i}`, summary: '', wordCount: 1 } });
    }
    for (let i = 0; i < HISTORY_LIMITS.bookSnapshots + 3; i++) {
      many.push({ id: `b${i}`, at: 10_000 + i, reason: 'r', kind: 'book', book: bookOf('x') });
    }
    const kept = pruneSnapshots(many);
    const chapters = kept.filter((s) => s.kind === 'chapter');
    const books = kept.filter((s) => s.kind === 'book');
    expect(chapters).toHaveLength(HISTORY_LIMITS.chapterTotal);
    expect(chapters[0]!.id).toBe('s20');
    expect(books.map((s) => s.id)).toEqual(['b3', 'b4', 'b5', 'b6', 'b7']);
  });
});

describe('snapshotThen: never overwrite without a snapshot', () => {
  it('writes the snapshot first, then runs the operation', async () => {
    const { storage, store } = setup();
    const order: string[] = [];
    const result = await snapshotThen(store, [{ bookId: 'b1', title: '书', inputs: [chapterInput(ch(1))] }], () => {
      order.push(storage.data.has(historyKey('b1')) ? 'apply-after-snapshot' : 'apply-before-snapshot');
      return 'done';
    });
    expect(result).toBe('done');
    expect(order).toEqual(['apply-after-snapshot']);
  });

  it('a failing write blocks the operation', async () => {
    const { storage, store } = setup();
    storage.failSet = true;
    let applied = false;
    await expect(
      snapshotThen(store, [{ bookId: 'b1', title: '书', inputs: [chapterInput(ch(1))] }], () => {
        applied = true;
      }),
    ).rejects.toBeInstanceOf(SnapshotError);
    expect(applied).toBe(false);
  });

  it('a silently dropped write (paused storage) also blocks the operation', async () => {
    const { storage, store } = setup();
    storage.dropSet = true;
    let applied = false;
    await expect(
      snapshotThen(store, [{ bookId: 'b1', title: '书', inputs: [chapterInput(ch(1))] }], () => {
        applied = true;
      }),
    ).rejects.toBeInstanceOf(SnapshotError);
    expect(applied).toBe(false);
    expect(storage.sets).toBe(1);
  });

  it('with several books, one failure stops everything before the operation', async () => {
    const { storage, store } = setup();
    let applied = false;
    const realSet = storage.set.bind(storage);
    storage.set = async (key, value) => {
      if (key.endsWith('b2')) throw new Error('boom');
      return realSet(key, value);
    };
    await expect(
      snapshotThen(
        store,
        [
          { bookId: 'b1', title: '一', inputs: [{ kind: 'book', reason: 'r', book: bookOf('b1') }] },
          { bookId: 'b2', title: '二', inputs: [{ kind: 'book', reason: 'r', book: bookOf('b2') }] },
        ],
        () => {
          applied = true;
        },
      ),
    ).rejects.toBeInstanceOf(SnapshotError);
    expect(applied).toBe(false);
  });

  it('the store recovers after a failure (queue is not poisoned)', async () => {
    const { storage, store } = setup();
    storage.failSet = true;
    await expect(store.add('b1', '书', [chapterInput(ch(1))])).rejects.toBeInstanceOf(SnapshotError);
    storage.failSet = false;
    await expect(store.add('b1', '书', [chapterInput(ch(1))])).resolves.toHaveLength(1);
  });

  it('an empty chapter needs no snapshot (nothing to lose) but still gets a stable id', async () => {
    const { storage, store } = setup();
    const book = bookOf('b1', [{ title: '第 1 章', content: '', summary: '', wordCount: 0, comments: [] }]);
    const { chapterId, inputs } = chapterSnapshotInput(book, 0, '手动修改前');
    expect(inputs).toEqual([]);
    expect(chapterId).toMatch(/^ch_/);
    let applied = false;
    await snapshotThen(store, [{ bookId: 'b1', title: '书', inputs }], () => {
      applied = true;
    });
    expect(applied).toBe(true);
    expect(storage.sets).toBe(0);
  });

  it('chapterSnapshotInput keeps an existing id and captures the current text', () => {
    const book = bookOf('b1');
    const { chapterId, inputs } = chapterSnapshotInput(book, 1, '删除本章前', { deleted: true });
    expect(chapterId).toBe('c2');
    expect(inputs).toEqual([
      { kind: 'chapter', reason: '删除本章前', chapterId: 'c2', chapterIndex: 1, chapter: book.chapters[1], chapterDeleted: true },
    ]);
    // old data: no id yet → a new one is minted
    const legacy = bookOf('b1', [{ title: 't', content: '有字', summary: '', wordCount: 2, comments: [] }]);
    expect(chapterSnapshotInput(legacy, 0, '重写前').chapterId).toMatch(/^ch_/);
  });
});

describe('restoring versions', () => {
  it('回退 replaces the live chapter by id and keeps its comments', async () => {
    const { store } = setup();
    const [snap] = await store.add('b1', '书', [chapterInput(ch(1, { content: '旧稿' }), 0)]);
    const comments = [{ username: 'u', content: 'c', location: '', likes: 0, time: '', level: 1, replies: [] }];
    const live = bookOf('b1', [ch(2), ch(1, { content: '新稿', partial: true, comments, tempContent: '草稿' })]);
    const next = applyChapterSnapshot(live, snap!);
    expect(next.chapters.map((c) => c.id)).toEqual(['c2', 'c1']); // found by id although it moved
    expect(next.chapters[1]).toMatchObject({ content: '旧稿', title: '标题1', summary: '摘要1', comments, wordCount: 2 });
    expect(next.chapters[1]!.partial).toBeUndefined();
    expect(next.chapters[1]!.tempContent).toBeUndefined();
  });

  it('a deleted chapter is re-inserted at its old position', async () => {
    const { store } = setup();
    const [snap] = await store.add('b1', '书', [{ ...chapterInput(ch(2), 1, '删除本章前'), chapterDeleted: true } as SnapshotInput]);
    const live = bookOf('b1', [ch(1), ch(3)]);
    expect(applyChapterSnapshot(live, snap!).chapters.map((c) => c.id)).toEqual(['c1', 'c2', 'c3']);
    const shorter = bookOf('b1', []);
    expect(applyChapterSnapshot(shorter, snap!).chapters.map((c) => c.id)).toEqual(['c2']);
  });

  it('a whole-book snapshot replaces the live book or re-adds a missing one', async () => {
    const { store } = setup();
    const original = bookOf('b1');
    const [snap] = await store.add('b1', '书', [{ kind: 'book', reason: '云端恢复前', book: original }]);
    const changed: NovelState = { books: [{ ...original, chapters: [] }, bookOf('b2')], activeBookId: 'b2' };
    const back = applyBookSnapshot(changed, snap!, 123);
    expect(back.books.map((b) => b.id)).toEqual(['b1', 'b2']);
    expect(back.books[0]!.chapters).toHaveLength(2);
    expect(back.books[0]!.updatedAt).toBe(123);
    expect(back.activeBookId).toBe('b2');
    const readded = applyBookSnapshot({ books: [] }, snap!);
    expect(readded.books.map((b) => b.id)).toEqual(['b1']);
    expect(readded.activeBookId).toBe('b1');
  });

  it('bookDiffText lists settings and every chapter', () => {
    const text = bookDiffText({ ...bookOf('b1'), outline: '大纲内容' });
    expect(text).toContain('书名：书b1');
    expect(text).toContain('大纲内容');
    expect(text).toContain('第 2 章 标题2\n正文2');
  });
});

describe('deleting a character keeps one whole-book version', () => {
  const cast = [
    { id: 'k1', name: '阿尔', role: '师父', desc: '银发剑士' },
    { id: 'k2', name: '小七', role: '', desc: '' },
    { id: 'k3', name: '', role: '', desc: '' },
  ];
  const withCast = (): NovelBook => ({ ...bookOf('b1'), characters: cast.map((c) => ({ ...c })) });

  it('saves ONE whole-book version, deletes, and a whole-book restore brings the character back', async () => {
    const { store } = setup();
    let live: NovelState = { books: [withCast()], activeBookId: 'b1' };
    await snapshotThen(store, deleteCharacterRequests(live.books[0]!, 'k1', (await store.load('b1')).snapshots), () => {
      live = { ...live, books: [removeCharacter(live.books[0]!, 'k1')] };
    });
    expect(live.books[0]!.characters.map((c) => c.id)).toEqual(['k2', 'k3']);
    const snaps = (await store.load('b1')).snapshots;
    expect(snaps).toHaveLength(1);
    expect(snaps[0]).toMatchObject({ kind: 'book', reason: '删除角色前' });
    expect(snaps[0]!.book!.characters).toEqual(cast);
    const back = applyBookSnapshot(live, snaps[0]!);
    expect(back.books[0]!.characters).toEqual(cast);
    expect(back.books[0]!.chapters).toHaveLength(2);
  });

  it('does not delete when the version cannot be saved', async () => {
    for (const mode of ['failSet', 'dropSet'] as const) {
      const { store, storage } = setup();
      storage[mode] = true;
      let book = withCast();
      await expect(
        snapshotThen(store, deleteCharacterRequests(book, 'k1'), () => {
          book = removeCharacter(book, 'k1');
        }),
      ).rejects.toBeInstanceOf(SnapshotError);
      expect(book.characters).toHaveLength(3);
    }
  });

  it('a blank or unknown character needs no version; removal still works', () => {
    expect(characterHasContent(cast[2]!)).toBe(false);
    expect(characterHasContent({ name: ' ', role: '主角', desc: '' })).toBe(true);
    expect(deleteCharacterRequests(withCast(), 'k3')).toEqual([]);
    expect(deleteCharacterRequests(withCast(), 'nope')).toEqual([]);
    expect(removeCharacter(withCast(), 'k3').characters.map((c) => c.id)).toEqual(['k1', 'k2']);
    const same = withCast();
    expect(removeCharacter(same, 'nope')).toBe(same);
  });

  it('removes exactly one character even when ids repeat', () => {
    const book: NovelBook = { ...withCast(), characters: [cast[0]!, { ...cast[1]!, id: 'k1' }, cast[2]!] };
    expect(removeCharacter(book, 'k1', 1).characters.map((c) => c.name)).toEqual(['阿尔', '']);
    expect(removeCharacter(book, 'k1').characters.map((c) => c.name)).toEqual(['小七', '']);
    expect(deleteCharacterRequests(book, 'k1', [], 1)[0]!.inputs).toHaveLength(1);
  });

  it('deleting several in a row reuses the version that already holds them; any other change makes a new one', async () => {
    const { store, tick } = setup();
    let book = withCast();
    const del = async (id: string) => {
      await snapshotThen(store, deleteCharacterRequests(book, id, (await store.load('b1')).snapshots), () => {
        book = { ...removeCharacter(book, id), updatedAt: book.updatedAt + 1 };
      });
      tick();
    };
    await del('k1');
    await del('k2');
    let snaps = (await store.load('b1')).snapshots;
    expect(snaps).toHaveLength(1);
    expect(snaps[0]!.book!.characters.map((c) => c.id)).toEqual(['k1', 'k2', 'k3']);
    // The character was edited after the last version: that text is not in history yet.
    book = { ...book, characters: [{ id: 'k9', name: '新人', role: '', desc: '后来才写的' }] };
    await del('k9');
    snaps = (await store.load('b1')).snapshots;
    expect(snaps).toHaveLength(2);
    expect(snaps[1]!.book!.characters.map((c) => c.id)).toEqual(['k9']);
    // A chapter changed since: a new version too.
    book = { ...book, characters: [{ id: 'k9', name: '新人', role: '', desc: '后来才写的' }], chapters: [ch(1, { content: '改过' })] };
    await del('k9');
    expect((await store.load('b1')).snapshots).toHaveLength(3);
  });

  it('bookDiffText lists the cast, so the diff shows which character went away', () => {
    const text = bookDiffText(withCast());
    expect(text).toContain('角色：\n阿尔（师父）：银发剑士\n小七\n角色 3');
    expect(bookDiffText(removeCharacter(withCast(), 'k1'))).not.toContain('阿尔');
    expect(bookDiffText(bookOf('b1'))).not.toContain('角色：');
  });
});

describe('deleted books stay recoverable', () => {
  it('a deleted book is listed with its content and expiry, and history is kept', async () => {
    const { store, tick, now } = setup();
    await store.add('b1', '书b1', [chapterInput(ch(1, { content: '更早的一版' }))]);
    tick();
    const deletedAt = now();
    await store.add('b1', '书b1', [{ kind: 'book', reason: '删除整本书前', book: bookOf('b1') }], { markDeleted: true });
    const list = await store.listDeleted();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      bookId: 'b1',
      title: '书b1',
      deletedAt,
      expiresAt: deletedAt + HISTORY_LIMITS.deletedBookDays * 86_400_000,
    });
    expect(list[0]!.book.chapters.map((c) => c.content)).toEqual(['正文1', '正文2']);
    expect((await store.load('b1')).snapshots).toHaveLength(2); // chapter history survived the delete
  });

  it('books that are not deleted are not listed', async () => {
    const { store } = setup();
    await store.add('b1', '书', [{ kind: 'book', reason: '云端恢复前', book: bookOf('b1') }]);
    expect(await store.listDeleted()).toEqual([]);
  });

  it('restoring clears the deleted mark but keeps the history', async () => {
    const { store } = setup();
    await store.add('b1', '书', [{ kind: 'book', reason: '删除整本书前', book: bookOf('b1') }], { markDeleted: true });
    await store.markRestored('b1');
    expect(await store.listDeleted()).toEqual([]);
    const rec = await store.load('b1');
    expect(rec.deletedAt).toBeUndefined();
    expect(rec.snapshots).toHaveLength(1);
  });

  it(`is pruned only after ${HISTORY_LIMITS.deletedBookDays} days; live books are never pruned`, async () => {
    const { storage, store, setNow, now } = setup();
    const t0 = now();
    await store.add('gone', '删掉的', [{ kind: 'book', reason: '删除整本书前', book: bookOf('gone') }], { markDeleted: true });
    await store.add('live', '还在的', [chapterInput(ch(1))]);
    setNow(t0 + (HISTORY_LIMITS.deletedBookDays - 1) * 86_400_000);
    expect(await store.pruneExpired()).toBe(0);
    expect(await store.listDeleted()).toHaveLength(1);
    setNow(t0 + HISTORY_LIMITS.deletedBookDays * 86_400_000 + 1);
    expect(await store.pruneExpired()).toBe(1);
    expect(await store.listDeleted()).toEqual([]);
    expect(storage.data.has(historyKey('gone'))).toBe(false);
    expect(storage.data.has(historyKey('live'))).toBe(true);
  });

  it('later snapshots keep the deleted mark until the book is restored; purge removes everything', async () => {
    const { storage, store, tick } = setup();
    await store.add('b1', '书', [{ kind: 'book', reason: '删除整本书前', book: bookOf('b1') }], { markDeleted: true });
    tick();
    await store.add('b1', '书', [chapterInput(ch(9))]);
    expect(await store.listDeleted()).toHaveLength(1);
    await store.purge('b1');
    expect(storage.data.size).toBe(0);
  });

  it('a failed delete-snapshot is an error (so the book is not removed)', async () => {
    const { storage, store } = setup();
    storage.dropSet = true;
    await expect(
      store.add('b1', '书', [{ kind: 'book', reason: '删除整本书前', book: bookOf('b1') }], { markDeleted: true }),
    ).rejects.toBeInstanceOf(SnapshotError);
  });
});

describe('replaceShelfRequests (cloud restore / file import / clear-all)', () => {
  const local: NovelState = { books: [bookOf('same'), bookOf('changed'), bookOf('dropped')], activeBookId: 'same' };

  it('snapshots every local book that would change, marks dropped ones deleted, skips identical ones', () => {
    const incoming: NovelState = {
      books: [structuredClone(local.books[0]!), { ...bookOf('changed'), chapters: [ch(1, { content: '云端的版本' })] }, bookOf('brand-new')],
    };
    const reqs = replaceShelfRequests(local, incoming, '云端恢复前');
    expect(reqs.map((r) => [r.bookId, !!r.markDeleted])).toEqual([
      ['changed', false],
      ['dropped', true],
    ]);
    expect(reqs[0]!.inputs[0]).toMatchObject({ kind: 'book', reason: '云端恢复前' });
    expect((reqs[0]!.inputs[0] as { book: NovelBook }).book.chapters[0]!.content).toBe('正文1'); // the LOCAL text
  });

  it('transient UI state alone does not count as a change', () => {
    const incoming: NovelState = { books: local.books.map((b) => ({ ...b, chapters: b.chapters.map((c) => ({ ...c, isExpanded: true })) })) };
    expect(replaceShelfRequests(local, incoming, 'r')).toEqual([]);
  });

  it('clear-all snapshots and marks every book', () => {
    const reqs = replaceShelfRequests(local, { books: [] }, '清空全部小说前');
    expect(reqs).toHaveLength(3);
    expect(reqs.every((r) => r.markDeleted)).toBe(true);
  });

  it('end to end: after a guarded replace every local book is recoverable', async () => {
    const { store } = setup();
    let shelf = local;
    const incoming: NovelState = { books: [bookOf('brand-new')] };
    await snapshotThen(store, replaceShelfRequests(shelf, incoming, '云端恢复前'), () => {
      shelf = incoming;
    });
    expect(shelf.books.map((b) => b.id)).toEqual(['brand-new']);
    const deleted = await store.listDeleted();
    expect(deleted.map((d) => d.bookId).sort()).toEqual(['changed', 'dropped', 'same']);
    const rec: BookHistory = await store.load('same');
    expect(applyBookSnapshot(shelf, rec.snapshots[0]!).books.map((b) => b.id)).toEqual(['brand-new', 'same']);
  });
});
