/**
 * Novel characters / 角色 (route `novel-characters`).
 *
 * One job: the cast. Each character is a quiet block with a name (required),
 * a role, and a description. A nameless character shows a red hint.
 *
 * Reader look (batch 2): no cards, labels above fields, one field per row;
 * 删除 sits in the character's own header line. Deleting saves one whole-book
 * history version first (typing never does), so the character can be brought
 * back from 本书历史. The description is a
 * page-like sheet that grows with the text.
 */

import { Plus, Trash2 } from 'lucide-react';
import { useNovelBook, NovelTabBar, NovelBookIdentity, NoBook } from './novel/shared.js';
import { AutoTextarea, NovelRoot } from './novel/paper.js';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { confirmAction } from '@/components/ui/confirm.js';
import { toast } from '@/components/ui/toast.js';
import { characterHasContent } from '@/core/novel/history.js';
import { guardedDeleteCharacter } from './novel/history-actions.js';
import type { Route } from '@/components/layout/AppShell.js';

export function NovelCharactersPage({ route, onNavigate }: { route: Route; onNavigate: (r: Route) => void }) {
  const { book, updateBook } = useNovelBook();

  if (!book) {
    return (
      <NovelRoot className="h-full">
        <NoBook onNavigate={onNavigate} />
      </NovelRoot>
    );
  }

  const patch = (i: number, p: Partial<(typeof book.characters)[number]>) =>
    updateBook((b) => ({ ...b, characters: b.characters.map((x, xi) => (xi === i ? { ...x, ...p } : x)) }));

  return (
    <NovelRoot className="flex h-full min-h-0 flex-col">
      <div className="rp-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-4 pb-10 pt-4">
        <div className="mx-auto max-w-2xl">
          <NovelBookIdentity book={book} />
          <div className="mt-5 flex items-center gap-2">
            <p className="nv-label min-w-0 flex-1 tabular-nums">角色 · {book.characters.length} 位</p>
            <Button
              size="touch"
              className="shrink-0 rounded-full"
              aria-label="新建小说角色"
              onClick={() =>
                updateBook((b) => ({
                  ...b,
                  characters: [...b.characters, { id: String(Date.now()), name: '', role: '', desc: '' }],
                }))
              }
            >
              <Plus className="size-4" aria-hidden="true" /> 新建角色
            </Button>
          </div>
          {book.characters.length === 0 ? (
            <p className="mt-3 border-t border-[var(--nv-rule)] py-10 text-center text-[14px] leading-relaxed text-[var(--nv-ink-muted)]">
              还没有角色。
              <br />
              角色的名字、身份和描述都会发给 AI。
            </p>
          ) : (
            <ul className="mt-3 border-t border-[var(--nv-rule)]" aria-label="角色列表">
              {book.characters.map((c, i) => {
                const nameMissing = !c.name.trim();
                return (
                  <li key={c.id} className="nv-row space-y-3 pb-5 pt-3" data-character-row>
                    <div className="flex items-center gap-2">
                      <p className="nv-serif min-w-0 flex-1 truncate text-[17px] font-semibold">{c.name.trim() || `角色 ${i + 1}`}</p>
                      <Button
                        size="icon-touch"
                        variant="ghost"
                        className="shrink-0 rounded-full text-[var(--nv-danger)]"
                        aria-label="删除角色"
                        onClick={async () => {
                          if (
                            await confirmAction({
                              title: '删除这个角色？',
                              description: `「${c.name.trim() || `角色 ${i + 1}`}」删掉后可以在本书历史里找回来。`,
                              confirmText: '删除',
                              destructive: true,
                            })
                          ) {
                            // One whole-book history version first; if it cannot be saved nothing is deleted.
                            if ((await guardedDeleteCharacter(book.id, c.id, i)) && characterHasContent(c)) {
                              toast.success('已删除', '可以在右上角菜单「本书历史」里找回来');
                            }
                          }
                        }}
                      >
                        <Trash2 className="size-4" aria-hidden="true" />
                      </Button>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={`nv-char-name-${c.id}`} required>
                        角色名
                      </Label>
                      <Input id={`nv-char-name-${c.id}`} className="h-11" value={c.name} placeholder="角色名" onChange={(e) => patch(i, { name: e.target.value })} />
                      {nameMissing && <p className="text-[12px] text-[var(--nv-danger)]">角色名是必填的。</p>}
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={`nv-char-role-${c.id}`}>身份</Label>
                      <Input
                        id={`nv-char-role-${c.id}`}
                        className="h-11"
                        value={c.role ?? ''}
                        placeholder="如主角 / 反派 / 师父"
                        onChange={(e) => patch(i, { role: e.target.value })}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={`nv-char-desc-${c.id}`}>描述</Label>
                      <AutoTextarea
                        id={`nv-char-desc-${c.id}`}
                        minRows={2}
                        value={c.desc}
                        placeholder="性格、外貌、背景……"
                        className="nv-sheet-field"
                        onChange={(e) => patch(i, { desc: e.target.value })}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
      <NovelTabBar route={route} onNavigate={onNavigate} />
    </NovelRoot>
  );
}
