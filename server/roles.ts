import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { ProviderCatalog } from "../shared/contracts";
import { canonical, expandHome, isInside, type Registry, type RoleDef } from "./core";
import { mustBlock } from "./work-card-text";
import { SENSITIVE_KINDS } from "./sensitive";
import { fromPaseo, toPaseo } from "./provider-alias";

export { cardFeedback } from "./work-card-text";


/**
 * The role table when 项目登记.json has no `roles`. No models are named here: every role starts on the first ready
 * provider, and the 「Agent 分工」 editor writes the real choices back into the registry.
 */
export const DEFAULT_ROLES: RoleDef[] = [
  { id: "split", name: "拆分", when: "新需求、多步骤、多文件：先出计划再派施工", candidates: [] },
  {
    id: "backend",
    name: "后端",
    when: "后端与运维：写后端代码；启动或重启后端服务、搭环境、连库；排查 500、SQL、日志、健康检查、端口、容器",
    candidates: [],
  },
  {
    id: "frontend",
    name: "前端",
    when: "前端：写和改页面、组件、样式；把原型图落成代码；检查页面、定位前端问题",
    candidates: [],
  },
  { id: "design", name: "设计", when: "只出 HTML 原型图（静态稿），不写业务逻辑", candidates: [] },
  {
    id: "test",
    name: "测试",
    when: "跑和写自动化测试、合并前独立接口测试；零碎小改；进度整理、决策记录。不接其他角色强项内的活",
    candidates: [],
  },
  { id: "review", name: "审查", when: "只读审查，不改代码", candidates: [] },
  { id: "architect", name: "架构", when: "L 级：架构、选型、方向未定", candidates: [] },
];

export function rolesOf(registry: Registry): RoleDef[] {
  return registry.roles ?? DEFAULT_ROLES;
}

export interface Profile {
  id: string;
  name?: string;
  provider: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
  featureValues?: Record<string, unknown>;
  notes?: string;
}

export interface ResolvedConfig {
  label: string;
  /** `provider/model`, the form Paseo's agent config takes. */
  provider: string;
  modeId?: string;
  thinkingOptionId?: string;
  featureValues?: Record<string, unknown>;
  family: string | null;
  profileId: string | null;
  /** The Paseo Agent config's notes. Workers launch from provider/model, not from the config, so the card carries them. */
  notes?: { from: string; text: string };
}

/** Quota families from §4, plus Claude for the §1.4 cap. */
export function familyOf(provider: string): string | null {
  const text = provider.toLowerCase();
  // Each Antigravity provider (Paseo's built-in `antigravity`, or a config-defined `antigravity-…` for another account)
  // runs out on its own, so each is its own family. An account has two weekly pools, Gemini and Claude, used up apart,
  // so its Claude models are a family of their own too. Checked before "claude", which is Claude Code's family.
  const [head, model = ""] = text.split("/");
  const id = fromPaseo(head);
  if (id === "antigravity" || id.startsWith("antigravity-")) return model.startsWith("claude") ? `${id}-claude` : id;
  if (text.includes("claude")) return "claude";
  if (text.includes("codex")) return "codex";
  if (text.includes("grok") || text.includes("cursor")) return "grok";
  return null;
}

/**
 * Every session the plugin launches runs unattended, so one with no mode set gets its provider's no-prompt mode
 * Providers outside these families keep their own default.
 */
export function fullAccessMode(provider: string): string | undefined {
  const family = familyOf(provider);
  if (family === "claude") return "bypassPermissions";
  if (family === "codex") return "full-access";
  if (family?.startsWith("antigravity")) {
    // Paseo's built-in antigravity has Full access; a config-defined ACP copy does not, and its command should pass
    // --dangerously-skip-permissions instead.
    return NATIVE_PROVIDERS.has(providerIdOf(toPaseo(provider))) ? "full-access" : "auto";
  }
  return undefined;
}

/** Providers Paseo ships natively; every other provider ID is a config-defined ACP provider. */
const NATIVE_PROVIDERS = new Set(["claude", "codex", "copilot", "opencode", "muse", "pi", "omp", "antigravity"]);

/**
 * ACP providers carry Paseo's own "Auto Accept" toggle (`auto_accept`), which approves their permission prompts;
 * the plugin turns it on for every session it launches there. Native providers have no such
 * toggle and rely on their no-prompt mode.
 */
export function noPromptFeatures(
  provider: string,
  featureValues?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (NATIVE_PROVIDERS.has(providerIdOf(toPaseo(provider)))) return featureValues;
  return { auto_accept: true, ...featureValues };
}

/** Exact ID or name first, then a name containing the reference, as §3 names profiles loosely. */
export function matchProfile(profiles: Profile[], reference: string): Profile | string {
  const exact = profiles.find((item) => item.id === reference || item.name === reference);
  if (exact) return exact;
  const partial = profiles.filter((item) => item.name?.includes(reference));
  if (partial.length === 1) return partial[0];
  return partial.length > 1
    ? `「${reference}」对应多个 Agent 配置：${partial.map((item) => item.name).join("、")}`
    : `Agent 配置里没有「${reference}」`;
}

type Candidate = RoleDef["candidates"][number];

/** `codex/gpt-6.1-sol` → `codex`; model IDs may contain slashes themselves. */
export function providerIdOf(reference: string): string {
  return reference.split("/")[0];
}

/**
 * Whether the daemon can launch this `provider[/model]` right now. Without a catalog (it could not be read) every
 * reference passes, so a slow provider listing never blocks a dispatch.
 */
export function availability(reference: string, catalog: ProviderCatalog | null): string | null {
  if (!catalog) return null;
  reference = fromPaseo(reference);
  const id = providerIdOf(reference);
  const entry = catalog.find((item) => item.id === id);
  if (!entry) return `Paseo 里没有 provider「${id}」`;
  if (!entry.enabled) return `${entry.label} 没有启用`;
  if (entry.status !== "ready") return `${entry.label} 当前不可用（${entry.status}）`;
  const model = reference.slice(id.length + 1);
  if (model && entry.models.length > 0 && !entry.models.some((item) => item.id === model))
    return `${entry.label} 没有模型「${model}」`;
  return null;
}

export function resolveCandidate(
  candidate: Candidate,
  profiles: Profile[],
  catalog: ProviderCatalog | null = null,
): ResolvedConfig | { problem: string } {
  const describe = (provider: string, thinking?: string) => (thinking ? `${provider} ${thinking}` : provider);
  if (candidate.provider) {
    const problem = availability(candidate.provider, catalog);
    if (problem) return { problem };
    return {
      label: describe(candidate.provider, candidate.thinkingOptionId),
      provider: candidate.provider,
      modeId: candidate.modeId ?? fullAccessMode(candidate.provider),
      thinkingOptionId: candidate.thinkingOptionId,
      family: familyOf(candidate.provider),
      profileId: null,
    };
  }
  const match = matchProfile(profiles, candidate.profile ?? "");
  if (typeof match === "string") return { problem: match };
  const provider = fromPaseo(match.model ? `${match.provider}/${match.model}` : match.provider);
  const problem = availability(provider, catalog);
  if (problem) return { problem: `${match.name ?? match.id}：${problem}` };
  const thinking = candidate.thinkingOptionId ?? match.thinkingOptionId;
  return {
    label: `${match.name ?? match.id}（${describe(provider, thinking)}）`,
    provider,
    modeId: candidate.modeId ?? match.modeId ?? fullAccessMode(provider),
    thinkingOptionId: thinking,
    featureValues: match.featureValues,
    notes:
      typeof match.notes === "string" && match.notes.trim()
        ? { from: match.name ?? match.id, text: match.notes.trim() }
        : undefined,
    family: familyOf(provider),
    profileId: match.id,
  };
}

/**
 * The stand-in for a role (or dispatcher) with no model set: the first ready provider not avoided, on its default
 * model and thinking level.
 */
export function autoConfig(catalog: ProviderCatalog | null, avoid: string[] = []): ResolvedConfig | null {
  const avoided = new Set(avoid.map((item) => item.toLowerCase()));
  for (const entry of catalog ?? []) {
    if (!entry.enabled || entry.status !== "ready") continue;
    const model = entry.models.find((item) => item.isDefault) ?? entry.models[0];
    const provider = model ? `${entry.id}/${model.id}` : entry.id;
    const family = familyOf(provider);
    if (family && avoided.has(family)) continue;
    const thinking = model?.defaultThinking ?? undefined;
    return {
      label: `自动（${thinking ? `${provider} ${thinking}` : provider}）`,
      provider,
      modeId: fullAccessMode(provider),
      thinkingOptionId: thinking,
      family,
      profileId: null,
    };
  }
  return null;
}

/** First usable candidate in the role's order; everything passed over is reported back to the dispatcher. */
export function pickCandidate(
  role: RoleDef,
  profiles: Profile[],
  avoid: string[],
  catalog: ProviderCatalog | null = null,
  /** Why this config can't take work right now (e.g. its quota is used up); null when it can. */
  blocked: (config: ResolvedConfig) => string | null = () => null,
) {
  const skipped: { label: string; reason: string }[] = [];
  if (role.candidates.length === 0) {
    const chosen = autoConfig(catalog, avoid);
    if (!chosen) skipped.push({ label: "自动", reason: catalog ? "没有就绪的 provider" : "读不到 provider 列表" });
    return { chosen, skipped };
  }
  const avoided = new Set(avoid.map((item) => item.toLowerCase()));
  for (const candidate of role.candidates) {
    const resolved = resolveCandidate(candidate, profiles, catalog);
    if ("problem" in resolved) {
      skipped.push({ label: candidate.profile ?? candidate.provider ?? "?", reason: resolved.problem });
    } else if (resolved.family && avoided.has(resolved.family)) {
      skipped.push({ label: resolved.label, reason: `调度员要求避开 ${resolved.family}` });
    } else if (blocked(resolved)) {
      skipped.push({ label: resolved.label, reason: blocked(resolved) as string });
    } else {
      return { chosen: resolved, skipped };
    }
  }
  return { chosen: null, skipped };
}

const required = (description: string) => z.string().trim().min(1).describe(description);

/** Every field §5 says a task card cannot go out without, minus what the plugin fills in itself. */
export const workCardSchema = z.object({
  role: required("角色 ID，见工具说明里的角色表"),
  reason: required("一句话：这活为什么归这个角色"),
  title: required("「角色-任务-页/模块」，同时作工作区名和会话名"),
  cwd: required("目标 worktree 的绝对路径"),
  branch: required("预期分支"),
  task: required("要做什么，验收口径是什么"),
  scope: required("改什么、不改什么，最多 3 行，只写范围，不重复「任务」里的步骤"),
  files: required(
    "要改的文件（仓库内路径），插件据此判断能不能自动并行；只读的参考资料（派工单、方案、附件）写进「任务」或「其他」，不写这里。没有写「无」",
  ),
  testCommand: required("测试命令原文，不跑写「无」"),
  commitCommand: required("提交命令原文（含规则要求的提交身份和提交前步骤），不提交写「无」"),
  statusFile: required("状态文件绝对路径"),
  notes: z.string().optional().describe("其他要交代的，只写前面各栏没有的信息，可不填"),
  head: z
    .string()
    .trim()
    .regex(/^[0-9a-f]{7,40}$/i, "预期 HEAD 要写提交 SHA")
    .optional()
    .describe("预期 HEAD SHA。在已有提交上复跑、验收、续做时填；插件派出前核对 cwd 的 HEAD，并写进卡头"),
  req: z
    .string()
    .trim()
    .regex(/^R\d+$/, "写需求清单里的编号，如 R2")
    .optional()
    .describe("这张卡做的是台账「需求清单」里的哪一项（R1、R2…）。清单里有两项以上没做完时必填；只有一项时不用填"),
  overlapOk: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("只在用户已拍板允许和别的会话线改同一批文件时填，写用户原话；插件据此放行重合检查。其他情况不填"),
  userModel: z
    .object({
      provider: z.string().trim().regex(/^[^/\s]+\/\S+$/, "写 provider/model，如 claude/sonnet"),
      thinkingOptionId: z.string().trim().min(1).optional(),
      quote: z.string().trim().min(1),
    })
    .optional()
    .describe(
      "只在用户点名这张卡（或它的角色）要用某个模型、而它不在角色候选里或插件没选它时填：provider 写 provider/model，quote 原样抄用户的话。插件核对原话出自用户发给本线的消息或页面拍板、提到了这个模型、点名了这张卡或角色，才按它派，并在台账记下。用户没这么说就不填；模型能不能用只看 dispatch_work 的结果",
    ),
  avoid: z
    .array(z.string())
    .optional()
    .describe("本次要避开的家：codex、grok、claude。额度和刚报 503、限流、用量到上限的家插件已自动跳过；只在用户点名避开时填"),
  readOnly: z
    .boolean()
    .optional()
    .describe(
      "只读卡：查询、调研、排查原因，不改文件、不提交、不开分支。填 true 后插件不改台账阶段、不占改动范围、不要 req，测试命令和提交命令写「无」，cwd 用已有目录",
    ),
  sensitive: z
    .array(z.enum(SENSITIVE_KINDS))
    .optional()
    .describe("这张卡涉及的第 9 节敏感改动。插件会从卡面（标题、任务、范围、点名文件、提交命令）自己认，认不出来而你判断是的才填；填了这条需求验收时就要审查一次，审查卡上填了也按 xhigh 档审"),
  preReview: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "敏感改动的开发卡要填：开发前只读短审（review 角色，high）的会话 ID 或状态文件路径，结论和短审的两张清单（不变量、所有写入口及归属）写进「其他」，标本卡收口的入口所在文件要进点名文件；同一需求同一波的几张卡可共用一次短审。标题带「返修」的卡（照审查问题清单改）不用填；小改、明确的 bug、同一需求已短审过且修法没变的写「不用：理由」",
    ),
  recheck: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "只在审查卡上填：返修后的复审，填上一轮审查的状态文件或会话 ID。这条需求已有一次完整审查跑完时，插件用 high 档：只逐条核对上一轮问题是否修好、修复 diff 有没有引入新问题，不全量重审。修复碰了上一轮没审过的文件或入口时，复审在状态文件开头写「需 xhigh 全审」，你去掉 recheck 重派。复审只把严重问题和修复引入的回归打回返修，一般问题记台账「遗留」；一条需求最多返修 2 轮，第 3 轮插件拒派、交用户拍板。还没有跑完的审查时，这个字段不起作用，照常 xhigh",
    ),
  loopApproved: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "只在用户明确同意越过审查环限制时填，原样抄用户的话：第 3 轮返修、同一轮再开一张返修卡、复审通过前就派 S5。插件核对原话出自用户发给本线的消息或页面拍板才放行。用户没这么说就不填",
    ),
  testedSha: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "只在测试卡上填：合后 S5、合后回归填上一轮通过的 S5 测的 SHA。插件比对 cwd 当前 HEAD 的代码树，完全一致就不派，沿用那次证据；不一致照常派。标题带「合后」的测试卡必须填，确实没有可比的写「无：理由」",
    ),
  deep: z
    .boolean()
    .optional()
    .describe(
      "深挖档，只在审查卡上填 true：上一轮 high 审查标出了严重（会阻塞）问题时，对这几条问题再审一轮 xhigh。任务里逐条列出要复核的问题，只审这几条，不做全量重审；每个需求最多一次",
    ),
});
export type WorkCard = z.infer<typeof workCardSchema>;

export function checkCard(card: WorkCard, dispatchHome: string): string[] {
  const problems: string[] = [];
  if (!card.title.includes("-")) problems.push(`标题「${card.title}」不符合「角色-任务-页/模块」`);
  if (/^(ui(-.*)?|test|新会话)$/i.test(card.title)) problems.push(`标题「${card.title}」是规则禁用的名字`);
  const cwd = expandHome(card.cwd);
  if (!path.isAbsolute(cwd)) problems.push(`cwd 要写绝对路径：${card.cwd}`);
  else if (!existsSync(cwd)) problems.push(`cwd 不存在：${card.cwd}`);
  else if (isInside(canonical(dispatchHome), canonical(cwd)))
    problems.push("cwd 不能在调度目录里，要指向目标项目的仓库或 worktree");
  if (!path.isAbsolute(expandHome(card.statusFile))) problems.push(`状态文件要写绝对路径：${card.statusFile}`);
  if (card.readOnly && card.commitCommand.trim() !== "无") problems.push("只读卡不提交，提交命令写「无」");
  if (card.deep && card.role !== "review") problems.push("deep 只用在审查卡上");
  return problems;
}

/** A Paseo Agent config's notes as a card section, one bullet per line, numbering and bullets the notes had dropped. */
export function profileNotesSection(notes: { from: string; text: string } | undefined): string | null {
  if (!notes) return null;
  const lines = notes.text
    .split(/\n+/)
    .map((line) => line.trim().replace(/^(?:[-*•]|\d+[.、)）])\s*/, ""))
    .filter(Boolean);
  return lines.length > 0 ? `## Agent 配置「${notes.from}」的备注\n${lines.map((line) => `- ${line}`).join("\n")}` : null;
}

export function renderWorkPrompt(
  card: WorkCard,
  role: RoleDef,
  workerMust: string[] = [],
  profileNotes?: { from: string; text: string },
): string {
  const notes = card.notes?.trim() ?? "";
  return [
    `# 任务卡：${card.title}`,
    `角色：${role.name}`,
    `cwd：${canonical(expandHome(card.cwd))}`,
    `预期分支：${card.branch}`,
    card.head ? `预期 HEAD：${card.head}` : null,
    card.readOnly ? "## 只读\n本卡只读：不改任何文件、不提交、不建分支或 worktree。结论写进最终回复和状态文件，写完就停。" : null,
    card.deep
      ? "## 深挖档\n本卡是对上一轮审查标出的严重问题的复核：只审「任务」里列出的那几条，逐条判断成立与否，给出证据（文件、行、触发条件）和修法；不做全量重审，不翻其他问题。复核中顺带看到别的严重问题，只单列一行。"
      : null,
    `## 任务\n${card.task}`,
    `## 改与不改\n${card.scope}`,
    `## 点名文件\n${card.files}`,
    `## 测试命令（原文）\n${card.testCommand}`,
    `## 提交命令（原文）\n${card.commitCommand}`,
    `## 状态文件\n${card.statusFile}`,
    notes ? `## 其他\n${notes}` : null,
    role.must?.length ? `## 本角色必守\n${role.must.map((rule) => `- ${rule}`).join("\n")}` : null,
    profileNotesSection(profileNotes),
    mustBlock(card.head, workerMust),
  ]
    .filter(Boolean)
    .join("\n\n");
}


export function renderRoleGuide(roles: RoleDef[]): string {
  return roles.map((role) => `- ${role.id}（${role.name}）：${role.when}`).join("\n");
}
