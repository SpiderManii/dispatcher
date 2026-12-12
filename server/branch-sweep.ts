// Local branches and worktrees go as soon as their work is safely on a branch that stays. close_branch already did
// this, but only when a dispatcher remembered to call it, only for its own lane, and it refused squash merges that the
// target had built on since. So the plugin also sweeps at events:
// close_branch, the end of a post-merge test, a push, a deploy, a lane's archive and the plugin's start. No timer.
// Only lossless removals: the work must already be on a kept branch. Kept pure.

import { SHARED_BRANCH } from "./branch-lifecycle";

/** Branches people park on purpose. Never swept, even when their work has landed. */
export const PARKED_BRANCH = /^(backup|wip)\//;

export interface SweepBranch {
  name: string;
  worktree: string | null;
}

/**
 * Which branches stay and which may be checked for removal. Kept: shared branches, every live lane's 收口分支, the
 * integration branch, and the branch of the main checkout (it can't be removed like a linked worktree). Parked
 * branches are left out entirely: neither kept as a target nor swept.
 */
export function sweepSides(input: {
  branches: readonly SweepBranch[];
  landings: readonly string[];
  integration: string | null;
  mainCheckout: string | null;
}): { kept: string[]; candidates: SweepBranch[] } {
  const names = new Set(input.branches.map((branch) => branch.name));
  const keep = new Set<string>();
  for (const branch of input.branches) if (SHARED_BRANCH.test(branch.name)) keep.add(branch.name);
  for (const landing of input.landings) if (names.has(landing)) keep.add(landing);
  if (input.integration && names.has(input.integration)) keep.add(input.integration);
  for (const branch of input.branches) if (input.mainCheckout && branch.worktree === input.mainCheckout) keep.add(branch.name);
  const candidates = input.branches.filter((branch) => !keep.has(branch.name) && !PARKED_BRANCH.test(branch.name));
  // Landing branches first, then integration, then shared: a branch is credited to the nearest home.
  const order = [...input.landings, input.integration ?? "", ...[...keep].filter((name) => SHARED_BRANCH.test(name))];
  const kept = [...new Set(order.filter((name) => keep.has(name))), ...[...keep].filter((name) => !order.includes(name))];
  return { kept, candidates };
}

export interface SweepOutcome {
  closed: { branch: string; landedOn: string }[];
  kept: { branch: string; reason: string }[];
}

/** One line for the log and the lanes' event feeds. */
export function sweepSummary(project: string, why: string, outcome: SweepOutcome): string | null {
  if (outcome.closed.length === 0 && outcome.kept.length === 0) return null;
  const closed = outcome.closed.map((item) => `${item.branch}→${item.landedOn}`).join("、");
  const kept = outcome.kept.map((item) => `${item.branch}（${item.reason}）`).join("、");
  return [`清理本地分支（${project}，${why}）`, closed ? `删了 ${closed}` : "", kept ? `已合进去但留着 ${kept}` : ""].filter(Boolean).join("：");
}
