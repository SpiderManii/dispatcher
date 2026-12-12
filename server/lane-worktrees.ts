import os from "node:os";

// §5: one requirement keeps to one worktree; extra ones only for real parallel work, removed once merged back.
// The plugin does not refuse a new one, it only says so when a requirement already holds several.

/** How many extra (temporary) worktrees one requirement may open; `limits.tempWorktrees` overrides it. */
export const DEFAULT_TEMP_WORKTREES = 2;

/** The 收口分支's own worktree plus the temporary ones: at this many, a new worktree gets a reminder in the dispatch result. */
export const reminderAt = (tempWorktrees: number): number => tempWorktrees + 1;

/** At this many worktrees of one repository (with the default temporary count), a new one gets a reminder. */
export const WORKTREE_REMINDER_AT = reminderAt(DEFAULT_TEMP_WORKTREES);

/** The repository's linked worktrees that this lane's ledgers (current and archived) mention. */
export function laneWorktrees(linked: readonly string[], ledgers: readonly string[], home = os.homedir()): string[] {
  const text = ledgers.join("\n");
  // Ledgers write paths both in full and as `~/…`.
  const short = (worktree: string) => (worktree.startsWith(`${home}/`) ? `~${worktree.slice(home.length)}` : null);
  return linked.filter((worktree) => mentions(text, worktree) || (short(worktree) !== null && mentions(text, short(worktree) as string)));
}

// A path counts only as a whole path, so `.worktrees/x` does not match inside `.worktrees/x-integ`.
function mentions(text: string, worktree: string): boolean {
  let from = 0;
  for (;;) {
    const at = text.indexOf(worktree, from);
    if (at < 0) return false;
    const next = text[at + worktree.length];
    if (next === undefined || !/[\w.-]/.test(next)) return true;
    from = at + 1;
  }
}

/** The note for a card that opens a worktree this lane has not used yet, or null when nothing needs saying. */
export function worktreeNote(
  directory: string,
  linked: readonly string[],
  held: readonly string[],
  tempWorktrees = DEFAULT_TEMP_WORKTREES,
): string | null {
  if (!linked.includes(directory) || held.includes(directory)) return null;
  if (held.length < reminderAt(tempWorktrees)) return null;
  const names = held.map((item) => item.split("/").pop()).join("、");
  return [
    `注意：这条需求在这个仓库已经有 ${held.length} 个 worktree（${names}），这张卡又开了一个新的。`,
    `按第 5 节，按顺序做的卡轮流用收口分支那一个；只有真并行才另开，一条需求最多再开 ${tempWorktrees} 个。`,
    "已经合回收口分支的临时分支，调用 close_branch 收尾（撤 worktree、删本地分支）。",
  ].join("");
}
