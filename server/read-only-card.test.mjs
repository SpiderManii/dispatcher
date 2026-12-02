import assert from "node:assert/strict";
import { test } from "node:test";
import os from "node:os";
import { checkCard, renderWorkPrompt } from "./roles.ts";

const card = (over = {}) => ({
  role: "backend",
  reason: "要看代码才答得上",
  title: "后端-查询-计费",
  cwd: os.tmpdir(),
  branch: "main",
  task: "查清 A 怎么算，写结论",
  scope: "只读",
  files: "无",
  testCommand: "无",
  commitCommand: "无",
  statusFile: "/tmp/status.md",
  ...over,
});
const role = { id: "backend", name: "后端", when: "后端" };

test("a read-only card says so on the card, before the task", () => {
  const prompt = renderWorkPrompt(card({ readOnly: true }), role);
  assert.match(prompt, /## 只读\n本卡只读：不改任何文件、不提交/);
  assert.ok(prompt.indexOf("## 只读") < prompt.indexOf("## 任务"));
  assert.doesNotMatch(renderWorkPrompt(card(), role), /## 只读/);
});

test("a read-only card must not carry a commit command", () => {
  assert.deepEqual(checkCard(card({ readOnly: true }), "/nonexistent-home"), []);
  assert.match(checkCard(card({ readOnly: true, commitCommand: "git commit -m x" }), "/nonexistent-home").join(), /只读卡不提交/);
});
