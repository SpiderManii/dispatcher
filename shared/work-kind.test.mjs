import assert from "node:assert/strict";
import { test } from "node:test";
import { kindNote, kindRefusal, kindStartStage } from "./work-kind.ts";

test("a bug lane starts building; others start planning", () => {
  assert.equal(kindStartStage("bug"), "开发");
  assert.equal(kindStartStage("feature"), "计划");
  assert.equal(kindStartStage(undefined), "计划");
});

test("the dispatcher is told the user's call for bugs and queries only", () => {
  assert.match(kindNote("bug"), /不派拆分/);
  assert.match(kindNote("query"), /readOnly: true/);
  assert.equal(kindNote("feature"), null);
  assert.equal(kindNote(undefined), null);
});

test("a query lane takes only read-only cards; a bug lane takes no split card", () => {
  assert.match(kindRefusal("query", "backend", false), /只读卡/);
  assert.equal(kindRefusal("query", "backend", true), null);
  assert.match(kindRefusal("bug", "split", false), /不派拆分/);
  assert.equal(kindRefusal("bug", "frontend", false), null);
  assert.equal(kindRefusal("feature", "split", false), null);
  assert.equal(kindRefusal(undefined, "split", false), null);
});
