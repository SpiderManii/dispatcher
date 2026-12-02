import assert from "node:assert/strict";
import { test } from "node:test";
import { closeRefusal, planOpen } from "./branch-lifecycle.ts";

const open = (over = {}) => ({
  cwdExists: false,
  branch: "feature/x-f1",
  repo: "/repo",
  landing: "feature/x",
  branchExists: false,
  branchWorktree: null,
  ...over,
});

test("an existing cwd is used as it is", () => {
  assert.deepEqual(planOpen(open({ cwdExists: true })), { action: "none" });
});

test("a missing cwd gets a worktree: a new branch from the 收口分支, or the existing branch", () => {
  assert.deepEqual(planOpen(open()), { action: "add", base: "feature/x" });
  assert.deepEqual(planOpen(open({ branchExists: true })), { action: "add", base: null });
});

test("no repository, a shared branch, a branch checked out elsewhere, or no 收口分支 are refused", () => {
  for (const over of [{ repo: null }, { branch: "dev" }, { branchExists: true, branchWorktree: "/repo/.worktrees/a" }, { landing: null }])
    assert.equal(planOpen(open(over)).action, "refuse");
});

const close = (over = {}) => ({ branch: "feature/x-f1", landing: "feature/x", integration: "dev", landed: true, liveSessions: 0, ...over });

test("a merged-back branch with no live sessions may be closed", () => {
  assert.equal(closeRefusal(close()), null);
});

test("the 收口分支, the integration branch, shared branches, unmerged work and live sessions are kept", () => {
  for (const over of [
    { branch: "feature/x" },
    { branch: "dev", integration: "dev" },
    { branch: "main" },
    { landed: false },
    { landed: null },
    { liveSessions: 1 },
    { landing: null },
  ])
    assert.notEqual(closeRefusal(close(over)), null, JSON.stringify(over));
});
