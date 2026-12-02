// What the user says a piece of work is, picked on the page instead of left to the dispatcher's triage. A query or a
// clear bug went through the full requirement flow (a lane slot, 计划, often 拆分 and a separate test card) because
// the dispatcher could not tell them from new features, and "when unsure, go one level up" pushed it the heavy way.

export const WORK_KINDS = ["feature", "bug", "query"] as const;
export type WorkKind = (typeof WORK_KINDS)[number];

export const KIND_LABEL: Record<WorkKind, string> = { feature: "新需求", bug: "修 bug", query: "查询" };

/** The first stage a new lane of this kind starts in. A bug starts building at once; nothing else changes. */
export function kindStartStage(kind: WorkKind | undefined): "计划" | "开发" {
  return kind === "bug" ? "开发" : "计划";
}

/** Prepended to what the dispatcher receives, so it follows the user's call instead of guessing. */
export function kindNote(kind: WorkKind | undefined): string | null {
  if (kind === "bug")
    return [
      "【类型：修 bug（用户在页面选的，不用再分诊）】按第 2 节「明确的 bug」走：一张卡做完定位、修复、补或改测试、提交，不派拆分，不派独立测试卡；施工自测就是 S5 证据，UI 照常过 S6，敏感改动照常审查。",
      "收口分支用项目当前分支，不用问用户；验收通过就合回，合回后 close_branch。修的过程中发现要动多个模块、改接口或原因不明，停下回报用户，问要不要改成新需求。",
    ].join("\n");
  if (kind === "query")
    return [
      "【类型：查询（用户在页面选的，只要答案，不改任何东西）】按第 2 节「查询」走：读几处文件、看 git log、在点名目录里 grep 能答的，自己读完直接答；要跑代码、连库、看服务日志的，派只读卡（readOnly: true）。",
      "不开分支、不写需求清单、不改阶段，台账只在「最近完成」记一行。答案写在回复里，写清依据（文件和行号）。",
    ].join("\n");
  return null;
}

/** Why dispatch_work refuses this card on a lane of this kind; null when it may go. */
export function kindRefusal(kind: WorkKind | undefined, role: string, readOnly: boolean | undefined): string | null {
  if (kind === "query" && !readOnly) return "这是查询线，只能派只读卡（readOnly: true）。要改代码，请用户在页面另开新需求或修 bug";
  if (kind === "bug" && role === "split") return "这是修 bug 线，不派拆分。确实需要拆分，先回报用户，请用户改成新需求";
  return null;
}
