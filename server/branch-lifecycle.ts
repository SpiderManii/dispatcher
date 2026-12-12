// Branches follow the work, not a schedule: dispatch_work opens the card's branch and worktree when the card needs
// them, and close_branch takes both away right after the branch is merged back into the lane's 收口分支. Before this,
// worktrees were removed after merging but local branches waited for the lane to end, so a long-lived lane piled up
// dozens; and squash merges meant git itself never saw them as merged.

import { z } from "zod";

export const closeBranchSchema = z.object({
  branch: z.string().min(1).describe("刚合回收口分支的本地分支名，原样写"),
  project: z.string().optional().describe("本线有多个项目、且分支名可能重名时写项目名；只有一个项目不填"),
});

export const CLOSE_BRANCH_DESCRIPTION = [
  "收尾一个已经合进去的分支：插件先核对改动确实在收口分支里，或者完整在另一个保留的本地分支里（比如控制台集成分支；squash 合回也认），",
  "不是收口/集成/共享分支、没有会话还在用，然后归档它的工作区、撤掉 worktree（.env 先备份）、删掉本地分支。远程分支不动。",
  "每次把分支合回收口分支或合进集成分支、验收和回归通过后立刻调用，不要攒到会话线结束。核对不过会说明原因，什么都不删。",
  "插件也会在测试结束、推送、部署、会话归档时自动清理已经合进去、没有会话在用的本地分支和 worktree（backup/、wip/ 开头的不动），漏调的会被补上。",
].join("");

/** Branches shared with people outside the lane: never opened as a card branch, never deleted. */
export const SHARED_BRANCH = /^(dev|develop|main|master|test|staging|release([/-].*)?)$/;

export type OpenPlan =
  | { action: "none" }
  | { action: "add"; base: string | null }
  | { action: "refuse"; reason: string };

/**
 * What dispatch_work does for a card's cwd and 预期分支 before anything else. An existing cwd is used as it is (the
 * worker checks the branch there). A missing one becomes a worktree of the card's branch: the existing branch when it
 * has no worktree yet, else a new branch cut from the 收口分支.
 */
export function planOpen(input: {
  cwdExists: boolean;
  branch: string;
  /** The repository holding cwd, from the lane's projects; null when cwd is not inside any of them. */
  repo: string | null;
  landing: string | null;
  branchExists: boolean;
  /** Where the branch is already checked out, if anywhere. */
  branchWorktree: string | null;
}): OpenPlan {
  if (input.cwdExists) return { action: "none" };
  if (!input.repo) return { action: "refuse", reason: "cwd 不存在，也不在本线任何项目的仓库目录里，插件没法替你开 worktree。写成仓库下的 .worktrees/<名字>" };
  if (SHARED_BRANCH.test(input.branch)) return { action: "refuse", reason: `预期分支 ${input.branch} 是共享分支，不能给一张卡单开 worktree` };
  if (input.branchWorktree) return { action: "refuse", reason: `分支 ${input.branch} 已经在 ${input.branchWorktree} 签出，cwd 写那个目录` };
  if (input.branchExists) return { action: "add", base: null };
  if (!input.landing) return { action: "refuse", reason: "本项目没有收口分支，不知道新分支从哪里开；先在页面选收口分支" };
  return { action: "add", base: input.landing };
}

/** Why close_branch must not remove this branch; null when it may. */
export function closeRefusal(input: {
  branch: string;
  landing: string | null;
  integration: string | null;
  /** branchLandsOn(branch → landing): true, false, or null when either branch is missing. */
  landed: boolean | null;
  /** Another local branch, kept, that already holds all of the branch's changes (an integration branch, say). */
  landedElsewhere?: string | null;
  /** Unarchived sessions whose cwd is the branch's worktree. */
  liveSessions: number;
}): string | null {
  if (!input.landing) return "本项目没有收口分支，不知道该核对合到哪里";
  if (input.branch === input.landing) return `${input.branch} 是收口分支本身，部署验证后再按第 13 节清理`;
  if (input.integration && input.branch === input.integration) return `${input.branch} 是集成分支，不删`;
  if (SHARED_BRANCH.test(input.branch)) return `${input.branch} 是共享分支，不删`;
  if (input.landed === null && !input.landedElsewhere) return `分支 ${input.branch} 或收口分支 ${input.landing} 不存在`;
  if (!input.landed && !input.landedElsewhere)
    return `${input.branch} 的改动还没全部进 ${input.landing}，也不在别的本地分支里，先合回再收尾`;
  if (input.liveSessions > 0) return `还有 ${input.liveSessions} 个会话没归档在用它的 worktree，等它们结束`;
  return null;
}
