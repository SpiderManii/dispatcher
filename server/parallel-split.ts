import os from "node:os";
import path from "node:path";

// Two things the plugin decides by itself:
// 1. A writing card held back only because another card is writing in the same worktree goes to a temporary worktree,
//    when both name their files and none overlap. The dispatcher no longer has to judge it and open the worktree.
// 2. Before a session starts on a provider with a cap on open sessions, the oldest finished worker of that provider is
//    archived to make room. Nothing archives on a timer any more (AUTO_ARCHIVE in service.ts), so this is the only place.

/** Where the split card goes: a new branch off the 收口分支 and a worktree for it under the repository's `.worktrees`. */
export function splitTarget(input: { repo: string; landing: string; landingTree: string; tag: string }): { cwd: string; branch: string } {
  const base = path.basename(input.landingTree).replace(/-par-[0-9a-f]+$/, "");
  return {
    cwd: path.join(input.repo, ".worktrees", `${base}-par-${input.tag}`),
    branch: `${input.landing}-par-${input.tag}`,
  };
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replaces the landing worktree's path, written in full or as `~/…`, with the new one. Only whole paths: `.worktrees/x`
 * is left alone inside `.worktrees/x-integ`. A card says `cd <worktree> && git commit` often enough that leaving the old
 * path would commit into the 收口分支's worktree.
 */
export function rewritePath(text: string, from: string, to: string, home = os.homedir()): string {
  const forms = [from];
  if (from.startsWith(`${home}/`)) forms.push(`~${from.slice(home.length)}`);
  let out = text;
  for (const form of forms) {
    const target = form.startsWith("~") && to.startsWith(`${home}/`) ? `~${to.slice(home.length)}` : to;
    out = out.replace(new RegExp(`${escape(form)}(?![\\w.-])`, "g"), target);
  }
  return out;
}

/** The card's text fields with `rewritePath` applied; other fields as they were. */
export function rewriteCard<C extends Record<string, unknown>>(card: C, fields: readonly (keyof C)[], from: string, to: string, home?: string): C {
  const out: Record<string, unknown> = { ...card };
  for (const field of fields) {
    const value = card[field];
    if (typeof value === "string") out[field as string] = rewritePath(value, from, to, home);
  }
  return out as C;
}

export interface OpenSession {
  id: string;
  family: string | null;
  status: string;
  /** A finished worker this plugin may archive: its own, reported to the dispatcher, not an architect. */
  archivable: boolean;
  updatedAt: number | null;
  title: string | null;
}

/** Statuses that hold a provider process. A closed session has none, so it takes no room. */
const HOLDS_PROCESS = new Set(["initializing", "running", "idle", "error"]);
const FINISHED = new Set(["idle", "error"]);

/**
 * The sessions to archive so one more of `family` fits under `cap`: the oldest finished ones first. Fewer, or none,
 * when not enough are archivable; the launch then goes ahead as before and the provider's own wait decides.
 */
export function roomToFree(sessions: readonly OpenSession[], family: string, cap: number): OpenSession[] {
  const open = sessions.filter((item) => item.family === family && HOLDS_PROCESS.has(item.status));
  const over = open.length - cap + 1;
  if (over <= 0) return [];
  return open
    .filter((item) => item.archivable && FINISHED.has(item.status))
    .sort((a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0))
    .slice(0, over);
}

/** Default caps on open sessions per provider family, for launchers that refuse a session past a fixed count. */
export const DEFAULT_OPEN_SESSIONS: Readonly<Record<string, number>> = { claude: 6, codex: 8 };
