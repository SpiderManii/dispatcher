import assert from "node:assert/strict";
import { test } from "node:test";
import { reusableWorkspace, runningDuplicate } from "./workspace-reuse.ts";

const ws = (id, directory = "/repo", over = {}) => ({ id, directory, archiving: false, ...over });
const agent = (id, workspaceId, over = {}) => ({
  id,
  workspaceId,
  title: "卡",
  status: "closed",
  archived: true,
  labels: { "dispatch-center/lane": "L1", "dispatch-center/dispatcher": "global" },
  lastAt: 1,
  ...over,
});

test("a card joins the lane's most recently used workspace on the same directory", () => {
  const workspaces = [ws("old"), ws("new"), ws("other-dir", "/repo/.worktrees/x")];
  const agents = [agent("a", "old", { lastAt: 1 }), agent("b", "new", { lastAt: 5 }), agent("c", "other-dir", { lastAt: 9 })];
  assert.equal(reusableWorkspace(workspaces, agents, "/repo", "L1"), "new");
});

test("another lane's workspace, an archiving one, or none at all means create a new one", () => {
  const agents = [agent("a", "w", { labels: { "dispatch-center/lane": "L2" } })];
  assert.equal(reusableWorkspace([ws("w")], agents, "/repo", "L1"), null);
  assert.equal(reusableWorkspace([ws("w", "/repo", { archiving: true })], [agent("a", "w")], "/repo", "L1"), null);
  assert.equal(reusableWorkspace([], [], "/repo", "L1"), null);
});

test("a running session of the lane with the same title is a duplicate; finished or other lanes are not", () => {
  const running = agent("r", "w", { archived: false, status: "running", title: "卡A " });
  assert.equal(runningDuplicate([running], "卡A", "L1")?.id, "r");
  assert.equal(runningDuplicate([{ ...running, status: "idle" }], "卡A", "L1"), null);
  assert.equal(runningDuplicate([running], "卡A", "L2"), null);
  assert.equal(runningDuplicate([running], "卡B", "L1"), null);
});
