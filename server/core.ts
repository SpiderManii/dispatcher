// Pure logic for the dispatch center: registry, generated rule files, ledger, state.
// No Paseo imports, so it can be tested with plain Node.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { ResolvedBranch } from "./workspace-project";
import { REQUIREMENTS_HEADING, acceptanceLine, parseAcceptance, parseByRecommendation, parseNext, parseRequirements, parseStage } from "./lane-stage";
import { SENSITIVE_KINDS } from "./sensitive";
import { readableSummary } from "../shared/lane-text";
import { WORK_KINDS, kindStartStage, type WorkKind } from "../shared/work-kind";
import { resolveHome } from "./layout-migrate";
import { DEFAULT_OPEN_SESSIONS } from "./parallel-split";

export const LABEL_ROLE = "dispatch-center/role";
export const LABEL_DISPATCHER = "dispatch-center/dispatcher";
const GENERATED_MARK = "<!-- dispatcher:generated -->";

const slug = z.string().regex(/^[a-z][a-z0-9-]*$/, "只能用小写字母、数字和连字符，且以字母开头");

const candidateSchema = z
  .object({
    profile: z.string().optional(),
    provider: z.string().optional(),
    modeId: z.string().optional(),
    thinkingOptionId: z.string().optional(),
  })
  .refine((item) => Boolean(item.profile) !== Boolean(item.provider), "profile 和 provider 只能且必须写一个");

export const registrySchema = z.object({
  version: z.literal(1),
  rulesFile: z.string().min(1),
  defaultProfileId: z.string().optional(),
  dispatchers: z
    .array(
      z.object({
        id: slug,
        name: z.string().min(1),
        profileId: z.string().optional(),
        provider: z.string().optional(),
        modeId: z.string().optional(),
        thinkingOptionId: z.string().optional(),
      }),
    )
    .min(1),
  projects: z.array(
    z.object({
      id: slug,
      name: z.string().min(1),
      owner: z.string(),
      repos: z.array(z.string()).min(1),
      projectDoc: z.string().nullable(),
      statusDir: z.string().optional(),
      note: z.string().optional(),
      /** Services the page offers in 部署, e.g. a port or "host:port". Without it the user types the service. */
      deployTargets: z.array(z.string().min(1)).optional(),
      /**
       * Where finished work is merged locally, deployed from and pushed: a lane's landing branch is merged into it at
       * 合回. Unset means `dev` when the repository has one; null means none, so the landing branch is what ships.
       */
      integrationBranch: z.string().min(1).nullable().optional(),
    }),
  ),
  /**
   * Parallel dispatcher sessions ("会话线"): defaults 5 in total, 3 per project.
   * Running worker sessions across all lanes (§1.4): defaults 3 in total, 2 of them Claude. A card over either limit
   * waits in the plugin's queue instead of being refused. `tempWorktrees` is how many extra worktrees one requirement
   * may open besides the 收口分支's own (default 2); the plugin's reminder texts and its threshold read it.
   */
  limits: z
    .object({
      sessions: z.number().int().min(1).optional(),
      sessionsPerProject: z.number().int().min(1).optional(),
      agents: z.number().int().min(1).optional(),
      claudeAgents: z.number().int().min(0).optional(),
      tempWorktrees: z.number().int().min(0).optional(),
      /** Cap on open sessions per provider family; at the cap the oldest finished worker is archived first. */
      openSessions: z.record(z.string(), z.number().int().min(1)).optional(),
      /** Input tokens past which a running worker counts as a long session and the dispatcher is told (worker-watch.ts). */
      longSessionTokens: z.number().int().min(100_000).optional(),
    })
    .optional(),
  /**
   * Quota endpoint returning per-provider usage windows. dispatch_work skips a candidate whose family is used up and warns when it is low.
   * Without it, quota isn't prechecked.
   */
  quotaUrl: z.string().url().optional(),
  /**
   * Stop line, as a share left (e.g. 20): under it a quota family takes no new construction card, so an unattended run
   * winds down instead of failing card by card. Wrap-up cards (test, review, split, …) still go. Needs `quotaUrl`.
   */
  quotaStopBelow: z.number().gt(0).lt(100).optional(),
  /** Workspace IDs and branch names the cleanup list must never offer: a branch in progress can look finished. */
  keep: z.array(z.string().min(1)).optional(),
  /** Lines added to the 必守 block of every task card, whatever the role, after the plugin's own. */
  workerMust: z.array(z.string().min(1)).optional(),
  /** Who does what: each role's candidates, in the order dispatch_work tries them. Defaults come from §3. */
  roles: z
    .array(
      z.object({
        id: slug,
        name: z.string().min(1),
        /** One line for routing: which work goes to this role. Rules for doing it go in `must`. */
        when: z.string().min(1),
        /** Appended to every card of this role, so the dispatcher never has to copy them in. */
        must: z.array(z.string().min(1)).optional(),
        /** Whether this role writes code, so its cards can need a review. Without it: every role but split, review, architect, test and deploy. */
        writesCode: z.boolean().optional(),
        // Empty means "the first ready provider", so a role works before anyone picks a model for it.
        candidates: z.array(candidateSchema).default([]),
        /**
         * The higher tier, tried in order like `candidates`: a review of a sensitive change or a deep-dive round, a
         * code-writing card with a sensitive change, a split card on a sensitive requirement. Without it the role
         * keeps `candidates`.
         */
        escalated: z.array(candidateSchema).optional(),
      }),
    )
    .optional(),
  /**
   * Directories a provider sees read-only (e.g. mounted `:ro` into a container). dispatch_work refuses a task card
   * whose status file sits inside one for that provider, since the worker would only fail when it reports back.
   */
  readOnlyDirs: z
    .array(
      z.object({
        /** Matched as a substring of the worker's `provider/model`. */
        provider: z.string().min(1),
        dirs: z.array(z.string().min(1)).min(1),
        /** Where to write status files instead, shown in the refusal. */
        statusDir: z.string().optional(),
      }),
    )
    .optional(),
});
export type Registry = z.infer<typeof registrySchema>;
export type DispatcherDef = Registry["dispatchers"][number];
export type ProjectDef = Registry["projects"][number];
export type RoleDef = NonNullable<Registry["roles"]>[number];

export interface Limits {
  sessions: number;
  sessionsPerProject: number;
  agents: number;
  claudeAgents: number;
  tempWorktrees: number;
  openSessions: Record<string, number>;
  /** Undefined: the watch's own default. */
  longSessionTokens?: number;
}
export function limitsOf(registry: Registry): Limits {
  return {
    sessions: registry.limits?.sessions ?? 5,
    sessionsPerProject: registry.limits?.sessionsPerProject ?? 3,
    agents: registry.limits?.agents ?? 3,
    claudeAgents: registry.limits?.claudeAgents ?? 2,
    tempWorktrees: registry.limits?.tempWorktrees ?? 2,
    openSessions: { ...DEFAULT_OPEN_SESSIONS, ...(registry.limits?.openSessions ?? {}) },
    longSessionTokens: registry.limits?.longSessionTokens,
  };
}

const historySchema = z.object({
  agentId: z.string(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  reason: z.string(),
  laneId: z.string().optional(),
});
const handoffSchema = z.object({ fromAgentId: z.string(), handoffPath: z.string(), requestedAt: z.string() });
export type PendingHandoff = z.infer<typeof handoffSchema>;
const laneProjectSchema = z.object({
  /** Registry project ID, or `dir:<canonical path>` for an unregistered folder. */
  key: z.string(),
  name: z.string(),
  path: z.string(),
  /** Only known when the user picked one on the page. */
  branch: z.string().optional(),
  /**
   * 收口分支: where every branch the lane opens is merged back before it ends. The branch picked on the page, else the
   * one the project directory was on when the lane first took it.
   */
  landing: z.string().optional(),
});
export type LaneProject = z.infer<typeof laneProjectSchema>;
/** What the plugin found sensitive on the lane's cards, the review cards sent for it, and the user's 「不用审查」. */
const laneReviewSchema = z.object({
  hits: z.array(z.object({ kind: z.enum(SENSITIVE_KINDS), text: z.string(), card: z.string(), at: z.string() })).default([]),
  reviewers: z
    .array(
      z.object({
        agentId: z.string(),
        at: z.string(),
        outcome: z.enum(["ended", "failed", "canceled", "gone"]).nullable().default(null),
        endedAt: z.string().nullable().default(null),
      }),
    )
    .default([]),
  waived: z.object({ at: z.string() }).nullable().default(null),
  since: z.string().nullable().optional(),
  covered: z.array(z.string()).nullable().optional(),
});
/**
 * One parallel dispatcher session ("会话线"). The lane outlives a handoff: the successor agent takes
 * over the same lane, projects and ledger.
 */
const laneSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  /** The workspace this lane owns. Null means it sits in a shared one, which must never be archived with the lane. */
  workspaceId: z.string().nullable().default(null),
  projects: z.array(laneProjectSchema),
  summary: z.string().nullable(),
  ledgerPath: z.string(),
  startedAt: z.string(),
  rulesHash: z.string().nullable(),
  pendingHandoff: handoffSchema.nullable(),
  review: laneReviewSchema.optional(),
  /** What the user picked on the page: 新需求, 修 bug or 查询. Absent on older lanes, which are 新需求. */
  kind: z.enum(WORK_KINDS).optional(),
});
export type Lane = z.infer<typeof laneSchema>;
const dispatcherStateSchema = z.object({
  workspaceId: z.string().nullable(),
  lanes: z.array(laneSchema).default([]),
  lastError: z.string().nullable(),
  /** Workspaces the last cascade left behind only because their branch was never pushed; the page offers to push them. */
  pushableKept: z.array(z.string()).default([]),
  history: z.array(historySchema),
  // Single-seat fields from before lanes existed; migrated into a lane by loadState.
  currentAgentId: z.string().nullable().optional(),
  rulesHash: z.string().nullable().optional(),
  pendingHandoff: handoffSchema.nullable().optional(),
});
export type DispatcherState = z.infer<typeof dispatcherStateSchema>;
/** A requirement waiting for a free lane: everything the page sent, with the images already saved to disk. */
const queuedSchema = z.object({
  id: z.string(),
  dispatcherId: z.string(),
  paths: z.array(z.string()).min(1),
  task: z.string().nullable(),
  branches: z.record(z.string(), z.object({ name: z.string(), base: z.string().optional() })).optional(),
  images: z.array(z.object({ file: z.string(), name: z.string().optional(), mimeType: z.string() })).default([]),
  docs: z.array(z.object({ file: z.string(), name: z.string() })).default([]),
  acceptance: z.string().nullable().default(null),
  queuedAt: z.string(),
  kind: z.enum(WORK_KINDS).optional(),
  /** Why the last try could not start it, other than waiting for a slot. Null while it simply waits. */
  problem: z.string().nullable().default(null),
  /**
   * A launch failed: a failed launch can leave a workspace behind, so it is not retried every minute. The user
   * presses 重试 on the page.
   */
  paused: z.boolean().default(false),
});
export type Queued = z.infer<typeof queuedSchema>;
const stateSchema = z.object({
  version: z.literal(1),
  dispatchers: z.record(z.string(), dispatcherStateSchema),
  /** First in, first out, across dispatchers: the lane limits are shared. */
  queue: z.array(queuedSchema).default([]),
});
export type State = z.infer<typeof stateSchema>;

export function expandHome(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/")) return path.join(os.homedir(), input.slice(2));
  return input;
}

export function canonical(input: string): string {
  const resolved = path.resolve(expandHome(input));
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export interface Layout {
  home: string;
  registryPath: string;
  statePath: string;
  handoffDir: string;
  dispatcherDir(id: string): string;
  /** The single ledger from before lanes; migrated into the "main" lane. */
  ledgerPath(id: string): string;
  laneLedgerPath(id: string, laneId: string): string;
  laneIndexPath(id: string): string;
}

export function layoutFor(home: string): Layout {
  const root = path.resolve(expandHome(home));
  return {
    home: root,
    registryPath: path.join(root, "registry.json"),
    statePath: path.join(root, ".state", "dispatch-state.json"),
    handoffDir: path.join(root, "handoffs"),
    dispatcherDir: (id) => path.join(root, "dispatchers", id),
    ledgerPath: (id) => path.join(root, "dispatchers", id, "ledger.md"),
    laneLedgerPath: (id, laneId) => path.join(root, "dispatchers", id, "ledgers", `${laneId}.md`),
    laneIndexPath: (id) => path.join(root, "dispatchers", id, "lanes.md"),
  };
}

/**
 * `PASEO_DISPATCH_HOME`, else `~/.paseo/dispatch-center` (or the older `~/Paseo调度中心` while that is the only one
 * there). Resolved through symlinks, so pointing the default at an existing directory with a symlink keeps every stored
 * path unchanged.
 */
export function defaultHome(env: NodeJS.ProcessEnv = process.env): string {
  return canonical(resolveHome(env));
}

/** The dispatcher code of conduct lives next to the registry by default. */
export const DEFAULT_RULES_FILE = "rules.md";

/** Resolves the registry's rulesFile; relative paths are relative to the dispatch home. */
export function rulesPath(layout: Layout, registry: Registry): string {
  const file = expandHome(registry.rulesFile);
  return path.isAbsolute(file) ? file : path.join(layout.home, file);
}

/**
 * First run: copies the bundled rules template to the registry's rules file when that file is missing, so a new user
 * gets a dispatcher without writing rules first. Never overwrites. Returns the file written, or null.
 */
export function seedRules(layout: Layout, registry: Registry, template: string | null): string | null {
  const file = rulesPath(layout, registry);
  if (!template || existsSync(file) || !existsSync(template)) return null;
  writeAtomic(file, readFileSync(template, "utf8"));
  return file;
}

/**
 * First-run registry: one dispatcher, no projects. The dispatcher and every role launch on the first ready
 * provider until a model is set in 「Agent 分工」 → 「设置」.
 */
export function seedRegistry(): Registry {
  return {
    version: 1,
    rulesFile: DEFAULT_RULES_FILE,
    dispatchers: [{ id: "global", name: "全局调度员" }],
    projects: [],
  };
}

export function writeAtomic(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, content, "utf8");
  renameSync(temp, file);
}

/** Reads the registry, creating a seeded one when it is missing. Never overwrites an existing file. */
export function loadRegistry(layout: Layout): { registry: Registry | null; problems: string[] } {
  if (!existsSync(layout.registryPath)) {
    writeAtomic(layout.registryPath, `${JSON.stringify(seedRegistry(), null, 2)}\n`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(layout.registryPath, "utf8"));
  } catch (error) {
    return { registry: null, problems: [`${path.basename(layout.registryPath)} 无法解析：${(error as Error).message}`] };
  }
  const parsed = registrySchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    return { registry: null, problems: detail.map((line) => `${path.basename(layout.registryPath)} 格式错误 ${line}`) };
  }
  return { registry: parsed.data, problems: validateRegistry(parsed.data) };
}

/**
 * Rewrites part of 项目登记.json from the page. Works on the raw JSON so fields this version does not know survive,
 * and refuses to write anything the schema would reject on the next load.
 */
export function updateRegistry(layout: Layout, change: (raw: Record<string, unknown>) => void): Registry {
  const raw = JSON.parse(readFileSync(layout.registryPath, "utf8")) as Record<string, unknown>;
  change(raw);
  const parsed = registrySchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("；");
    throw new Error(`没有保存，登记格式不对：${detail}`);
  }
  writeAtomic(layout.registryPath, `${JSON.stringify(raw, null, 2)}\n`);
  return parsed.data;
}

/** Semantic checks. Problems listed here block nothing by themselves; callers decide. */
export function validateRegistry(registry: Registry): string[] {
  const problems: string[] = [];
  if (registry.quotaStopBelow !== undefined && !registry.quotaUrl)
    problems.push("设了停单线 quotaStopBelow，但没有额度接口 quotaUrl，停单线不会生效");
  const dispatcherIds = new Set<string>();
  for (const dispatcher of registry.dispatchers) {
    if (dispatcherIds.has(dispatcher.id)) problems.push(`调度员 ID 重复：${dispatcher.id}`);
    dispatcherIds.add(dispatcher.id);
  }
  const projectIds = new Set<string>();
  const repoOwners = new Map<string, string>();
  for (const project of registry.projects) {
    if (projectIds.has(project.id)) problems.push(`项目 ID 重复：${project.id}`);
    projectIds.add(project.id);
    if (!dispatcherIds.has(project.owner))
      problems.push(`项目 ${project.id} 的负责调度员 ${project.owner} 未登记`);
    for (const repo of project.repos) {
      const key = canonical(repo);
      const other = repoOwners.get(key);
      if (other) problems.push(`仓库 ${repo} 同时登记在项目 ${other} 和 ${project.id}`);
      repoOwners.set(key, project.id);
    }
    if (project.projectDoc && !existsSync(expandHome(project.projectDoc)))
      problems.push(`项目 ${project.id} 的项目说明不存在：${project.projectDoc}`);
  }
  for (const dispatcher of registry.dispatchers) {
    if (!registry.projects.some((project) => project.owner === dispatcher.id))
      problems.push(`调度员 ${dispatcher.id} 当前没有负责的项目`);
  }
  return problems;
}

/**
 * Incident-born rules: one line each, `- 日期 事故：… → 规则：…`, written by the dispatcher when the user corrects it or
 * a dispatch goes wrong. They ride in AGENTS.md after the rules, so every new dispatcher session starts with them.
 */
export const LESSONS_FILE = "lessons.md";
/** Only the newest go into the context; the file keeps all of them. */
export const MAX_LESSONS_IN_CONTEXT = 30;

export function lessonsPath(layout: Layout): string {
  return path.join(layout.home, LESSONS_FILE);
}

const LESSONS_HEADER = [
  "# 调度教训",
  "",
  "<!-- 一条一行：`- 日期 事故：一句话 → 规则：一句话`。只记真出过的事（用户纠正、派单事故），不记设想；同一件事已有就不再加。",
  `     最近 ${MAX_LESSONS_IN_CONTEXT} 条由插件放进每个调度员会话的上下文。新开的会话直接带上；在跑的会话不会中途换规则，要用就让它重读自己的 AGENTS.md。 -->`,
  "",
].join("\n");

export function readLessons(layout: Layout): string[] {
  try {
    return readFileSync(lessonsPath(layout), "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => /^-\s+\S/.test(line));
  } catch {
    return [];
  }
}

export function readRules(layout: Layout, registry: Registry): { text: string; hash: string; lessons: string[] } {
  const file = rulesPath(layout, registry);
  const text = readFileSync(file, "utf8");
  const lessons = readLessons(layout);
  // With no lessons the hash is the rules' own, so adding this feature does not mark every lane stale.
  const hashed = lessons.length > 0 ? `${text}\n\u0000${lessons.join("\n")}` : text;
  const hash = createHash("sha256").update(hashed).digest("hex").slice(0, 12);
  return { text, hash, lessons };
}

export function bootstrapPrompt(
  dispatcher: DispatcherDef,
  layout: Layout,
  lane: { id: string; ledgerPath: string } | null,
): string {
  return [
    `你是 Paseo 常驻调度员「${dispatcher.name}」（ID: ${dispatcher.id}）${lane ? `的会话线 ${lane.id}` : ""}。`,
    `完整调度规则已直接注入下方系统上下文，无需重复读取规则文件；规则缺失或用户要求刷新时，可读 ${path.join(layout.dispatcherDir(dispatcher.id), "AGENTS.md")}。`,
    lane
      ? `开工先读本会话线台账 ${lane.ledgerPath}。同一项目有另一条线时，才读会话线看板 ${layout.laneIndexPath(dispatcher.id)}。`
      : `你不是插件拉起的会话线：先读会话线看板 ${layout.laneIndexPath(dispatcher.id)}，回报用户后等待指令，不要派单。`,
  ].join("\n");
}

function cell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

export function renderAgentsFile(input: {
  registry: Registry;
  dispatcher: DispatcherDef;
  layout: Layout;
  rules: { text: string; hash: string; lessons?: string[] };
  generatedAt: string;
}): string {
  const { registry, dispatcher, layout, rules, generatedAt } = input;
  const lessons = rules.lessons ?? [];
  const shown = lessons.slice(-MAX_LESSONS_IN_CONTEXT);
  const owned = registry.projects.filter((project) => project.owner === dispatcher.id);
  const others = registry.projects.filter((project) => project.owner !== dispatcher.id);
  const nameOf = (id: string) => registry.dispatchers.find((item) => item.id === id)?.name ?? id;
  const lines: string[] = [
    GENERATED_MARK,
    `<!-- 由 dispatcher 插件生成，请勿手改。改 ${layout.registryPath} 或规则原文后，在「调度员」页面点「同步规则」。 -->`,
    `<!-- 规则版本 ${rules.hash}，生成于 ${generatedAt} -->`,
    "",
    `# 调度员身份：${dispatcher.name}（ID: ${dispatcher.id}）`,
    "",
    "你是 Paseo 常驻调度员，只在本调度工作区工作。你派出的执行会话在各项目的仓库或 worktree 里运行，它们不是调度员，也不受下面「调度员」身份约束。",
    "",
    "## 负责的项目（只为这些项目派单）",
    "",
  ];
  if (owned.length === 0) {
    lines.push("当前没有登记给你的项目。收到任何项目需求都先回报用户，不要接单。", "");
  } else {
    lines.push("| 项目 ID | 名称 | 仓库 | 项目说明 | 状态目录 | 备注 |", "|---|---|---|---|---|---|");
    for (const project of owned) {
      lines.push(
        `| ${cell(project.id)} | ${cell(project.name)} | ${cell(project.repos.join("<br>"))} | ${cell(
          project.projectDoc ?? "**未配置**",
        )} | ${cell(project.statusDir ?? "—")} | ${cell(project.note ?? "")} |`,
      );
    }
    lines.push(
      "",
      "- 处理哪个项目，才读哪个项目的说明；不要一次读完全部项目。",
      "- 项目说明「未配置」时，先请用户补齐，不得借用其他项目的说明或交接。",
      "",
    );
  }
  if (others.length > 0) {
    lines.push("## 不归你负责的项目", "");
    for (const project of others)
      lines.push(`- ${project.name}（${project.id}）由「${nameOf(project.owner)}」负责：不派单，转告用户。`);
    lines.push("");
  }
  const limits = limitsOf(registry);
  const board = layout.laneIndexPath(dispatcher.id);
  lines.push(
    "未登记的项目也不接单，回报用户。同一项目只由它的负责调度员派单（可有多条会话线，见「并行会话线」）。",
    "",
    "## 并行会话线（以本节为准）",
    "",
    `- 你可能只是本调度员同时在岗的多条「会话线」之一：全部调度员合计最多 ${limits.sessions} 条，同一项目最多 ${limits.sessionsPerProject} 条。看板 ${board} 列出每条线的会话 ID、占用项目、需求摘要和台账。`,
    "- 每条会话线有自己的台账，只管首条消息和后续指派交给它的项目与需求；别的线的需求不接、不碰它们派出的执行会话。",
    "- 同一项目有另一条线时，先派 split（拆分）做只读预检：读本线需求和对方台账的「改动范围」，列出本线要改的文件（相对仓库根的路径），判断有无交叉；方向未定派 architect。没有交叉才写进本线「改动范围」、派施工。",
    "- 有交叉或拿不准：在「待用户拍板」写 `- [ ] 【冲突】…`（重合的文件、两边各要做什么、可选做法），结束本轮等用户。这一条插件不会自动答复。",
    "- 插件在 `dispatch_work` 里核对：同项目有别的线时，本线「改动范围」没写就不放行施工卡；施工卡的「点名文件」和别的线的「改动范围」重合就拒派。用户允许重合后，把用户原话写进任务卡 `overlapOk`。点名文件派出后插件自动记进本线「改动范围」。",
    "- 本线的「改动范围」（文件或模块写相对仓库根的路径、分支、worktree）在首次派施工前写进台账，范围变了立即更新。",
    "- 并行上限是全部会话线合计，只数调度员派出的（`paseo ls -g --label dispatch-center/dispatcher=<调度员ID>` 里在跑的）；`dispatch_work` 到上限会拒绝，到上限就排队。",
    "",
    "## 开工与恢复（新会话、上下文压缩后都要做）",
    "",
    "1. 读首条消息点名的本会话线台账；没点名时，按会话 ID 在看板里找到自己的线和台账，找不到就回报用户，不要派单。",
    "2. 首条消息点名了交接文件时，读那一份；不要自行搜索「最新交接」。",
    "3. 核对本线台账里「在跑」的执行会话（`paseo ls`、状态文件），继续跟进，不要重复派单。",
    "",
    "## 会话边界（以本节为准）",
    "",
    "- 只跟进、send、归档本线台账里登记的、由本线（含前任）派出的执行会话。`paseo ls` 里的其他会话（用户自己开的、其他会话线或调度员的、来历不明的）一律不 send、不归档、不接管、不写进本线台账；看起来相关时，列出会话 ID 回报用户确认。",
    "- 派单的 cwd（`dispatch_work` 的 cwd 字段，手动派时的 `--cwd`）必须指向目标项目的仓库或 worktree，禁止在本调度目录里开执行会话，也不要在这里另开调度员会话；要多一条会话线，由用户在调度员页面开。",
    "- 回复用户时提到的文件（原型、截图、报告、状态文件）一律写成 Markdown 链接 `[文件名](/绝对路径)`，一个文件一个链接，截图也一张一个：不写成反引号里的路径（点不了），也不写 `进度/…` 这样的相对路径（页面按你的工作目录解析，项目文件不在这里，点了找不到）。链接只给已经在磁盘上的文件：派出去的卡还没写完的产物（清单、报告、截图）先用普通文字写文件名，不加链接；卡完成、状态文件写了产出后，先确认文件存在（`ls` 一下），再把链接贴给用户，不要在派单当下就贴，否则用户点开是「找不到文件」。",
    "",
    "## 台账",
    "",
    "台账开头的 `- 阶段：` 行，开头只写这几个词之一：计划、开发、验收、待合回、合回中、待部署、部署中、待推送、已完成，词后可用括号补一句；`- 下一步：` 行写一句话。页面靠这两行显示需求走到哪一步、下一步做什么。派拆分、架构、施工、测试、审查卡时插件会自动改成计划、开发或验收；验收三闸都过了（敏感改动还要审查结束）写「待合回」，等用户同意合回（同意合回包括在本地合进 dev，项目有 dev 时）；收口完写「待部署」；部署验收通过，或不需要部署，写「待推送」。用户在页面点「同意合回」「部署」后插件写「合回中」「部署中」；推送由用户在页面点，插件自己推，推完写「已完成」，你不用推。",
    "",
    "核验完成、遇到阻塞后立即更新本线台账：阶段、下一步和改动范围。`dispatch_work` 派出的执行会话，插件已把会话 ID、工作区、项目、cwd、分支、状态文件写进「在跑执行会话」表，不要再写一遍；手动派的自己写。只有会卡住进度的事才按 `- [ ] 问题（推荐：…）` 写进「待用户拍板」，尽量给推荐：10 分钟没答复插件会按推荐自动答复，没推荐就让你问架构师。能按推荐直接做、做错能改回来的不写待拍板，直接做，在「最近完成」记一行 `- 按推荐：问题 → 做法（用户可改）`。执行会话核验完就从「在跑」表移到「最近完成」，不要等到换班才整理。已归档会话的行、较早的已答复待拍板和较早的完成记录，插件每 10 分钟会移到台账旁的归档文件，不用自己挪。不要写别的线的台账。",
    "",
    "一条会话线可以接连做几个需求。用户在对话里提了新的一项（不是对已有需求的补充、返工或修正），先在台账「需求清单」末尾加一行 `- R<下一个号>【计划】一句话需求`；清单还空着时，先把头部「需求：」那项写成 `- R1【它现在的阶段】…`，再加新的。头部「需求：」那行不改；头部「阶段」「下一步」写当前在推进的那项。每项的阶段在它自己那行的【】里更新，做完写【已完成】。拿不准是新需求还是返工，按返工处理，不加行。",
    "清单有两项以上时，每项单独合回、部署、推送：页面上每项各有按钮，插件按卡上的 req 只合那一项的分支，并改那一项的【】。所以：因为用户在对话里说的话而派开发卡（前后端、设计）时，任务卡一律填 req，先判断是新需求（先记清单再填新编号）还是已有需求的返工（填那一项，清单空着填 R1）；清单里有两项以上没做完时，任务卡也要填 req；某项已验收、在等合回/部署/推送时，别的项的开发卡不写收口分支，从收口分支拉 `<收口分支>-R<号>` 单独建 worktree（插件会拦），等前一项收完再合回收口分支。",
    "",
    "## 手动接班",
    "",
    "换班按会话线进行，照「换班」指令和第 11 节办；不要归档自己。接班沿用本线项目和台账。",
    "",
    "## 派单工具（以本节为准）",
    "",
    "- 你的核心工作：看用户这句话属于哪个角色的强项，就派给它；跨多个强项就拆开分别派。不亲自施工，也不把拿不准的活都归给测试。",
    "- 流程按活的轻重走（第 2 节）：查询读几处文件能答的自己答，要跑代码、连库的派只读卡（`readOnly: true`），都不过拆分；明确的 bug 一张卡修完带测试提交，不过拆分、不派独立测试卡；只有新功能、跨模块的多步骤改动才先拆分。拿不准先按轻的走，执行中发现超出再升级。",
    "- 派执行会话用 `dispatch_work` 工具。你只判断活归哪个角色并写一句理由，再交齐任务卡字段；模型、模式、thinking、并行上限、建工作区由插件完成。第 3 节的具体模型以工具返回为准，分工表在调度员页面查看。",
    "- 额度由插件查（第 4 节）：用完的家自动跳过，剩余不足 30% 时结果里会写剩余多少，仅供知悉：照常用插件选的模型，不要因此换模型、填 `avoid` 或绕开 `dispatch_work`，真用完插件会自己换备选。执行会话报 503 没容量、被限流或用量到上限时，插件会让那一家歇 30 分钟（报错写了重置时间就到重置时间），这期间派单自动换下一个备选，结果里写明跳过原因；备选全都没额度时插件把卡排队，到最早的重置时间自动续派并通知你，不用重派、不用建心跳；不用自己填 `avoid`，只有用户点名避开时才填。",
    "- 工具拒绝（到并行上限、任务卡不合格、备选都不可用、同名卡在跑）时不绕过：排队或上报。工具报超时也不算没有工具，照结果里的提示等 5 分钟再派，不手工补派。只有会话里没有这个工具时，才按第 5 节用 `paseo run`，并在回报里说明。备选都不可用时不准用 `paseo run` 换成角色候选以外的模型，复制插件标签也不行；不是 `dispatch_work` 开的会话，插件会直接停掉归档，并在「待用户拍板」记一条【手工派】（只能用户勾，你不要改）。用户点名某张卡用某个模型时，把原话原样填进任务卡 `userModel`，插件核对后照派。",
    "- 派出后结束本轮，等插件的执行会话状态通知（第 6 节）；不建心跳，台账「在跑」表的行插件已写好。",
    "- 开分支、删分支跟着活走：卡的 cwd 不存在时 `dispatch_work` 从收口分支开好分支和 worktree；临时分支验收通过就合回收口分支（不等用户点头），回归测试通过后立刻用 `close_branch` 收尾，插件核对后撤 worktree、删本地分支。合进 dev、推送、部署仍须用户点头。",
    "- 审查分档（第 9 节）：普通改动（不是小活、不是明确的 bug）验收通过后派 review 角色审一次（普通档），作合回前一闸；小活和不敏感的明确 bug 不审。敏感改动（鉴权、迁移、密钥、对外接口格式、并发、钱路）插件会从施工卡的标题、任务、范围、点名文件和提交命令里自己认，认出来会在 `dispatch_work` 结果里写明；卡面看不出来而你判断是的，填任务卡 `sensitive`。敏感改动派 review 角色只读审查一次，插件自动用 xhigh 档，不降档；问题清单交用户；审查结束前页面不放行合回，所以审查结束前不要写「待合回」。用户在页面点了「不用审查」的，以用户为准。各档用哪个模型见第 3 节，以 `dispatch_work` 结果为准。",
    "- 深挖：普通档审查标出带证据的严重问题时，再派一张审查卡，填 `deep: true`，任务里逐条列出这几条和证据，插件用 xhigh 档，只判这几条成不成立，不全量重审；每个需求最多一次。返修后由测试角色测，不再审。审查卡的 `dispatch_work` 结果会写明用了哪一档、哪个模型、为什么，审查结束把这行记进台账「最近完成」。普通档的备选都不可用：不派审查，台账记一行「未审（额度）」，不挡合回；敏感改动和深挖不降档，等额度并上报用户。",
    "",
    "## 页面指派（以本节为准）",
    "",
    `- 消息以「${TARGET_MARK}」开头时，是用户在调度员页面选好的目标项目，不用再问改哪个项目。`,
    "- 块里列出多个项目时是协同任务：先派拆分工位出计划，写明接口约定、改动顺序和联调方式，再分别派单；台账里把这几个执行会话记为同一组。",
    "- 块里标注「由其他调度员负责」的项目：不为它派单；只整理它需要配合的接口与时间点，回报用户转交负责调度员。",
    "- 块里标注「未登记」或项目说明「未配置」的项目：按通用规则第 2 节处理，停手上报用户，不读 README、不搜索；其余项目照常推进。",
    "- 块里写了分支时，是用户选定的，优先于 PROJECT.md 的当前专项，不用再问用哪个分支。",
    "- 消息里有「验收口径」时，是用户自己定的做完标准：派施工、测试卡时把相关的几条写进任务卡的验收口径；三闸之外逐条核对，验收短报里写明每条达到没有，没达到的不算完成。",
    "- 本节只说明目标从哪里来，不放宽下方通用规则的任何一条。",
    "",
    `# 通用调度规则（原文快照，来源：${rulesPath(layout, registry)}）`,
    "",
    rules.text.trim(),
    "",
    `# 调度教训（来源：${lessonsPath(layout)}${lessons.length > shown.length ? `，最近 ${shown.length} 条，更早的 ${lessons.length - shown.length} 条在文件里` : ""}）`,
    "",
    "每条都来自一次真出过的事，照着做；和上面的规则冲突时以规则为准，并告诉用户这条教训该改了。",
    "用户纠正了你的做法，或派单出了事故（派错角色、重复派单、漏核证据、误归档、没等用户就做了要授权的事等），当场在这个文件末尾加一行 `- 日期 事故：一句话 → 规则：一句话`，回复里一句话带过。只记真出过的事，不记设想；同一件事已有就不再加。",
    ...(shown.length > 0 ? ["", ...shown] : ["", "（还没有）"]),
    "",
  );
  return lines.join("\n");
}

export function renderLedger(
  dispatcher: DispatcherDef,
  lane?: { id: string; projects: LaneProject[]; summary: string | null; acceptance?: string | null; kind?: WorkKind },
): string {
  return [
    lane
      ? `# 台账：${dispatcher.name}（${dispatcher.id}）· 会话线 ${lane.id}`
      : `# 台账：${dispatcher.name}（${dispatcher.id}）`,
    "",
    "> 每次派单、核验、阻塞后更新。接班调度员从这里恢复。只写本线的内容。",
    "",
    ...(lane
      ? [
          `- 项目：${lane.projects.map((project) => project.name).join("、") || "（未绑定）"}`,
          `- 需求：${lane.summary ?? "（见首条消息）"}`,
          ...(acceptanceLine(lane.acceptance) ? [acceptanceLine(lane.acceptance)!] : []),
          `- 阶段：${kindStartStage(lane.kind)}`,
          lane.kind === "bug"
            ? "- 下一步：按「明确的 bug」派一张卡修完"
            : lane.kind === "query"
              ? "- 下一步：按「查询」作答"
              : "- 下一步：读需求和项目说明，按第 2 节分诊",
          "",
        ]
      : []),
    REQUIREMENTS_HEADING,
    "",
    "<!-- 本线做的每个需求一行：`- R1【阶段】一句话需求`。用户在对话里提了新的一项就加一行，做完标【已完成】。只有一项时可以不写，页面按上面的「需求」「阶段」算。 -->",
    "",
    "## 改动范围",
    "",
    "<!-- 首次派单前写：会改的文件或模块、分支、worktree。同项目的另一条会话线派单前会读这里。 -->",
    "",
    "## 在跑执行会话",
    "",
    "| 会话 ID | 项目 | cwd | 分支 | 状态文件 | 阶段 | 下一步 |",
    "|---|---|---|---|---|---|---|",
    "",
    "## 待用户拍板",
    "",
    "<!-- 一条一行：`- [ ] 问题（推荐：…）` 。在页面上答复后插件改成 `- [x] … → 用户：…`；拍完的挪进决策记录或「最近完成」。 -->",
    "",
    "## 最近完成",
    "",
  ].join("\n");
}

const RUNNING_HEADING = "## 在跑执行会话";
const RUNNING_HEADER = "| 会话 ID | 项目 | cwd | 分支 | 状态文件 | 阶段 | 下一步 |";

/**
 * Adds a dispatched worker to the lane ledger's 在跑执行会话 table. Written by the plugin at dispatch time, so the
 * row exists even when the dispatcher's turn is cut off before it sees the tool result. Returns the new text, or
 * null when the session is already listed.
 */
export function withRunningRow(
  ledger: string,
  row: { agentId: string; workspaceId: string; project: string; cwd: string; branch: string; statusFile: string },
): string | null {
  if (ledger.includes(row.agentId)) return null;
  const line = `| ${[
    `${row.agentId}（工作区 ${row.workspaceId}）`,
    row.project,
    row.cwd,
    row.branch,
    row.statusFile,
    "已派出（插件记录）",
    "等状态文件，待验收后核验",
  ]
    .map(cell)
    .join(" | ")} |`;
  const lines = ledger.split("\n");
  const heading = lines.findIndex((item) => item.trim() === RUNNING_HEADING);
  if (heading < 0) return `${ledger.trimEnd()}\n\n${RUNNING_HEADING}\n\n${RUNNING_HEADER}\n|---|---|---|---|---|---|---|\n${line}\n`;
  const next = lines.findIndex((item, index) => index > heading && item.startsWith("## "));
  const end = next < 0 ? lines.length : next;
  const separator = lines.findIndex((item, index) => index > heading && index < end && /^\|\s*-{3}/.test(item.trim()));
  if (separator < 0) {
    lines.splice(heading + 1, 0, "", RUNNING_HEADER, "|---|---|---|---|---|---|---|", line);
    return lines.join("\n");
  }
  let last = separator;
  while (last + 1 < end && lines[last + 1].trim().startsWith("|")) last += 1;
  lines.splice(last + 1, 0, line);
  return lines.join("\n");
}

export interface SyncResult {
  written: string[];
  problems: string[];
  hashes: Record<string, string>;
}

/** Regenerates every dispatcher's AGENTS.md and creates missing ledgers. */
export function syncFiles(
  layout: Layout,
  registry: Registry,
  now: Date = new Date(),
): SyncResult {
  const result: SyncResult = { written: [], problems: [], hashes: {} };
  let rules: { text: string; hash: string };
  try {
    rules = readRules(layout, registry);
  } catch (error) {
    result.problems.push(`读取规则原文失败（${rulesPath(layout, registry)}）：${(error as Error).message}`);
    return result;
  }
  mkdirSync(layout.handoffDir, { recursive: true });
  if (!existsSync(lessonsPath(layout))) writeAtomic(lessonsPath(layout), LESSONS_HEADER);
  for (const dispatcher of registry.dispatchers) {
    const dir = layout.dispatcherDir(dispatcher.id);
    mkdirSync(dir, { recursive: true });
    const agentsPath = path.join(dir, "AGENTS.md");
    if (existsSync(agentsPath) && !readFileSync(agentsPath, "utf8").startsWith(GENERATED_MARK)) {
      result.problems.push(`${agentsPath} 不是插件生成的文件，已跳过，未覆盖`);
      continue;
    }
    const content = renderAgentsFile({
      registry,
      dispatcher,
      layout,
      rules,
      generatedAt: now.toISOString(),
    });
    writeAtomic(agentsPath, content);
    result.written.push(agentsPath);
    result.hashes[dispatcher.id] = rules.hash;
  }
  return result;
}

export function emptyDispatcherState(): DispatcherState {
  return {
    workspaceId: null,
    lanes: [],
    lastError: null,
    pushableKept: [],
    history: [],
  };
}

/** Project keys named in the "在跑执行会话" table of a pre-lane ledger, so a migrated lane keeps holding them. */
export function ledgerProjects(text: string): string[] {
  const keys = new Set<string>();
  let inRunning = false;
  let row = 0;
  for (const line of text.split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      inRunning = heading[1].includes("在跑");
      row = 0;
      continue;
    }
    if (!inRunning || !line.trim().startsWith("|")) continue;
    row += 1;
    if (row <= 2) continue;
    const cells = line.split("|").map((value) => value.trim());
    if (cells[2]) keys.add(cells[2]);
  }
  return [...keys];
}

/** Turns the old single "current agent" seat into the first lane. Idempotent. */
export function migrateState(layout: Layout, state: State, now: Date = new Date()): boolean {
  let changed = false;
  for (const [id, entry] of Object.entries(state.dispatchers)) {
    if (entry.currentAgentId && entry.lanes.length === 0) {
      const ledgerPath = layout.ledgerPath(id);
      let keys: string[] = [];
      try {
        keys = ledgerProjects(readFileSync(ledgerPath, "utf8"));
      } catch {
        // No ledger yet: the lane simply holds no project until the next assignment.
      }
      const started = [...entry.history].reverse().find((item) => item.agentId === entry.currentAgentId);
      entry.lanes.push({
        id: "main",
        agentId: entry.currentAgentId,
        workspaceId: null,
        projects: keys.map((key) => ({ key, name: key, path: "" })),
        summary: null,
        ledgerPath,
        startedAt: started?.startedAt ?? now.toISOString(),
        rulesHash: entry.rulesHash ?? null,
        pendingHandoff: entry.pendingHandoff ?? null,
      });
      if (started) started.laneId = "main";
    }
    if (entry.currentAgentId !== undefined || entry.rulesHash !== undefined || entry.pendingHandoff !== undefined) {
      delete entry.currentAgentId;
      delete entry.rulesHash;
      delete entry.pendingHandoff;
      changed = true;
    }
  }
  return changed;
}

export function loadState(layout: Layout): State {
  if (!existsSync(layout.statePath)) return { version: 1, dispatchers: {}, queue: [] };
  const parsed = stateSchema.safeParse(JSON.parse(readFileSync(layout.statePath, "utf8")));
  if (!parsed.success) throw new Error(`状态文件损坏：${layout.statePath}`);
  migrateState(layout, parsed.data);
  return parsed.data;
}

export function saveState(layout: Layout, state: State): void {
  writeAtomic(layout.statePath, `${JSON.stringify(state, null, 2)}\n`);
}

export function stateOf(state: State, id: string): DispatcherState {
  const existing = state.dispatchers[id];
  if (existing) return existing;
  const created = emptyDispatcherState();
  state.dispatchers[id] = created;
  return created;
}

// ---------------------------------------------------------------------------
// Lanes: parallel dispatcher sessions.

const HISTORY_LIMIT = 30;

export function laneOf(entry: DispatcherState, laneId: string): Lane | null {
  return entry.lanes.find((lane) => lane.id === laneId) ?? null;
}

export function laneByAgent(state: State, agentId: string): { dispatcherId: string; lane: Lane } | null {
  for (const [dispatcherId, entry] of Object.entries(state.dispatchers)) {
    const lane = entry.lanes.find((item) => item.agentId === agentId);
    if (lane) return { dispatcherId, lane };
  }
  return null;
}

export function allLanes(state: State): { dispatcherId: string; lane: Lane }[] {
  return Object.entries(state.dispatchers).flatMap(([dispatcherId, entry]) =>
    entry.lanes.map((lane) => ({ dispatcherId, lane })),
  );
}

export function newLaneId(state: State, now: Date = new Date()): string {
  const taken = new Set(allLanes(state).map(({ lane }) => lane.id));
  for (let attempt = 0; ; attempt += 1) {
    const id = `l${(now.getTime() + attempt).toString(36).slice(-5)}`;
    if (!taken.has(id)) return id;
  }
}

export function newQueueId(state: State, now: Date = new Date()): string {
  const taken = new Set((state.queue ?? []).map((item) => item.id));
  for (let attempt = 0; ; attempt += 1) {
    const id = `q${(now.getTime() + attempt).toString(36).slice(-6)}`;
    if (!taken.has(id)) return id;
  }
}

/**
 * Why a new lane for these projects cannot open right now, in the words the queue shows; null when it can. The same
 * capacity rules `planRoute` enforces for a new lane: lanes in total, then lanes per project.
 */
export function queueWait(state: State, projects: readonly { key: string; name: string }[], limits: Limits): string | null {
  // Query lanes only read and take no slot.
  const total = allLanes(state).filter(({ lane }) => lane.kind !== "query").length;
  if (total >= limits.sessions) return `等名额：${total}/${limits.sessions} 个任务在并行`;
  const full = projects.filter(
    (project) => holdersOf(state, project.key).filter(({ lane }) => lane.kind !== "query").length >= limits.sessionsPerProject,
  );
  if (full.length > 0)
    return `等${full.map((project) => `「${project.name}」`).join("、")}空出来：同一项目最多 ${limits.sessionsPerProject} 个任务`;
  return null;
}

/** Records an agent taking (or retaking) a lane in the dispatcher's history. */
export function recordLaneAgent(
  entry: DispatcherState,
  lane: Lane,
  agentId: string,
  reason: string,
  now: Date,
): void {
  const stamp = now.toISOString();
  for (const item of entry.history)
    if (item.endedAt === null && item.laneId === lane.id && item.agentId !== agentId) item.endedAt = stamp;
  if (!entry.history.some((item) => item.agentId === agentId && item.endedAt === null))
    entry.history.push({ agentId, startedAt: stamp, endedAt: null, reason, laneId: lane.id });
  if (entry.history.length > HISTORY_LIMIT) entry.history.splice(0, entry.history.length - HISTORY_LIMIT);
  lane.agentId = agentId;
}

/** Removes a lane; its ledger stays on disk. */
export function releaseLane(entry: DispatcherState, laneId: string, now: Date): Lane | null {
  const lane = laneOf(entry, laneId);
  if (!lane) return null;
  entry.lanes = entry.lanes.filter((item) => item.id !== laneId);
  const stamp = now.toISOString();
  for (const item of entry.history) if (item.endedAt === null && item.laneId === laneId) item.endedAt = stamp;
  return lane;
}

/** An archived session holds no seat and no project. A pending handoff keeps its lane: the successor still needs it. */
export function releaseArchivedLanes(state: State, archived: ReadonlySet<string>, now: Date): Lane[] {
  const released: Lane[] = [];
  for (const entry of Object.values(state.dispatchers)) {
    for (const lane of [...entry.lanes]) {
      if (!archived.has(lane.agentId) || lane.pendingHandoff) continue;
      if (releaseLane(entry, lane.id, now)) released.push(lane);
    }
  }
  return released;
}

/**
 * The sessions of a lane that has ended, whose workers can go with it. null when `agentId` is not one of ours,
 * or its lane is still running: after a handoff the successor carries on with the old session's workers.
 */
export function endedLaneParents(state: State, agentId: string): string[] | null {
  if (laneByAgent(state, agentId)) return null;
  for (const entry of Object.values(state.dispatchers)) {
    const hit = entry.history.find((item) => item.agentId === agentId);
    if (!hit) continue;
    if (!hit.laneId) return [agentId];
    if (laneOf(entry, hit.laneId)) return null;
    return [...new Set(entry.history.filter((item) => item.laneId === hit.laneId).map((item) => item.agentId))];
  }
  return null;
}

export const WORK_ROLE_LABEL = "dispatch-center/work-role";
const LANE_LABEL = "dispatch-center/lane";

/** A worker is also tied to its lane by label. Sessions dispatched today carry no parent label, only this one. */
export function startedByLane(labels: Record<string, string>, laneKeys: ReadonlySet<string>): boolean {
  if (laneKeys.size === 0 || !labels[WORK_ROLE_LABEL]) return false;
  return laneKeys.has(`${labels[LABEL_DISPATCHER]}/${labels[LANE_LABEL]}`);
}

/** Lanes that have ended and whose every session is archived: their workers can go. Keys are `dispatcher/lane`. */
export function endedLaneKeys(state: State, archived: ReadonlySet<string>): Set<string> {
  const keys = new Set<string>();
  for (const [dispatcherId, entry] of Object.entries(state.dispatchers)) {
    const byLane = new Map<string, string[]>();
    for (const item of entry.history) if (item.laneId) byLane.set(item.laneId, [...(byLane.get(item.laneId) ?? []), item.agentId]);
    for (const [laneId, agents] of byLane) {
      if (laneOf(entry, laneId)) continue;
      if (agents.every((agentId) => archived.has(agentId))) keys.add(`${dispatcherId}/${laneId}`);
    }
  }
  return keys;
}

/** The lane's sidebar row. The summary tells two lanes on the same project apart. */
export function laneTitle(lane: { id: string; projects: LaneProject[]; summary: string | null }): string {
  const names = lane.projects.map((project) => project.name).join("+");
  const readable = readableSummary(lane.summary);
  const summary = readable && [...readable].length > 16 ? `${[...readable].slice(0, 16).join("")}…` : readable;
  return [names, summary].filter(Boolean).join("-") || `会话线-${lane.id}`;
}

/** null when the title never had the prefix, or nothing would be left without it. */
export function withoutDispatcherPrefix(title: string): string | null {
  return title.startsWith("调度员-") && title.length > "调度员-".length ? title.slice("调度员-".length) : null;
}

export function laneKey(target: TargetProject): string {
  return target.projectId ?? `dir:${target.path}`;
}

export function laneProject(target: TargetProject, branch?: string): LaneProject {
  return { key: laneKey(target), name: target.name, path: target.path, ...(branch ? { branch } : {}) };
}

/**
 * A lane that took a folder while it was unregistered holds it as `dir:<path>`. Once the registry has a project for
 * that folder, the lane is moved onto the project's ID, so lanes on the same repository see each other again (same
 * project, per-project limit, scope overlap). Returns one line per move.
 */
export function adoptRegistered(state: State, registry: Pick<Registry, "projects">): string[] {
  const moved: string[] = [];
  for (const { lane } of allLanes(state)) {
    const kept: LaneProject[] = [];
    for (const project of lane.projects) {
      const folder = project.key.startsWith("dir:") ? canonical(project.path) : null;
      const owner = folder ? registry.projects.find((item) => item.repos.some((repo) => canonical(repo) === folder)) : undefined;
      if (!owner) {
        kept.push(project);
        continue;
      }
      moved.push(`会话线 ${lane.id}：${project.name} → 登记项目 ${owner.id}`);
      const existing = lane.projects.find((item) => item.key === owner.id);
      if (existing) {
        // The lane already holds the registered project too: keep that entry, filling in a branch only the old one had.
        existing.branch ??= project.branch;
        continue;
      }
      kept.push({ ...project, key: owner.id, name: owner.name });
    }
    lane.projects = kept;
  }
  return moved;
}

export interface Holder {
  dispatcherId: string;
  lane: Lane;
}

/** The branch a lane recorded for a project, if the user picked one when assigning. */
export function branchHeld(holder: Holder, key: string): string | undefined {
  return holder.lane.projects.find((item) => item.key === key)?.branch;
}

export function holdersOf(state: State, key: string, exceptLaneId?: string): Holder[] {
  return allLanes(state).filter(
    ({ lane }) => lane.id !== exceptLaneId && lane.projects.some((project) => project.key === key),
  );
}

/** planRoute narrows holdersOf to writing lanes under the same name; this keeps the full list reachable. */
const holdersOfAll = holdersOf;

export type Route =
  | { kind: "send"; laneId: string; shared: { project: LaneProject; holder: Holder }[] }
  | { kind: "new"; shared: { project: LaneProject; holder: Holder }[] };

export class RouteError extends Error {
  constructor(
    message: string,
    readonly code: "needs-confirm" | "project-full" | "sessions-full" | "ambiguous" | "unknown-lane",
  ) {
    super(message);
  }
}

/**
 * Decides where an assignment goes. Enforces the lane limits: `sessions` lanes in total and
 * `sessionsPerProject` lanes per project, and a second lane on a project only with the user's
 * confirmation that the two pieces of work do not touch each other.
 */
export function planRoute(input: {
  state: State;
  dispatcherId: string;
  projects: LaneProject[];
  limits: Limits;
  laneId?: string;
  newLane?: boolean;
  confirmIndependent?: boolean;
  kind?: WorkKind;
}): Route {
  const entry = stateOf(input.state, input.dispatcherId);
  // A query lane only reads: it takes no lane slot and never makes another lane on the project need confirming.
  const writing = (holder: Holder) => holder.lane.kind !== "query";
  const holdersOf = (state: State, key: string, exceptLaneId?: string) => holdersOfAll(state, key, exceptLaneId).filter(writing);
  const label = (holder: Holder) =>
    `会话线 ${holder.lane.id}${holder.lane.summary ? `（${holder.lane.summary.slice(0, 30)}）` : ""}`;
  /**
   * Adds the other lanes on the same branch of a project to `shared`. Allowed once the user confirms the
   * work is independent: the later lane works on a temporary branch cut from it and merges back (§1.1).
   */
  const withSameBranch = (shared: { project: LaneProject; holder: Holder }[], exceptLaneId?: string) => {
    const extra = input.projects.flatMap((project) =>
      project.branch
        ? holdersOf(input.state, project.key, exceptLaneId)
            .filter((holder) => branchHeld(holder, project.key) === project.branch)
            .filter((holder) => !shared.some((item) => item.project.key === project.key && item.holder.lane.id === holder.lane.id))
            .map((holder) => ({ project, holder }))
        : [],
    );
    if (extra.length > 0 && !input.confirmIndependent)
      throw new RouteError(
        `${extra
          .map(({ project, holder }) => `「${project.name}」的分支 ${project.branch} 正由${label(holder)}在做`)
          .join("；")}。同一分支可以并行：本线从该分支拉临时分支施工，验收后合回。请确认两边的改动互不影响后再发`,
        "needs-confirm",
      );
    return [...shared, ...extra];
  };
  /** Capacity and independence checks for projects a lane would newly take on. */
  const admit = (projects: LaneProject[], exceptLaneId?: string) => {
    for (const project of projects) {
      const holders = holdersOf(input.state, project.key, exceptLaneId);
      if (holders.length >= input.limits.sessionsPerProject)
        throw new RouteError(
          `项目「${project.name}」已有 ${holders.length} 条会话线（上限 ${input.limits.sessionsPerProject}）：${holders
            .map(label)
            .join("、")}。请发给其中一条，或先归档一条`,
          "project-full",
        );
    }
    const shared = projects.flatMap((project) =>
      holdersOf(input.state, project.key, exceptLaneId).map((holder) => ({ project, holder })),
    );
    if (shared.length > 0 && !input.confirmIndependent)
      throw new RouteError(
        `${shared.map(({ project, holder }) => `「${project.name}」正由${label(holder)}在做`).join("；")}。请确认两边的改动互不影响后再开`,
        "needs-confirm",
      );
    return shared;
  };

  if (input.laneId) {
    const lane = laneOf(entry, input.laneId);
    if (!lane) throw new RouteError(`会话线 ${input.laneId} 已不存在`, "unknown-lane");
    // A question about work in progress goes to that lane as it is: nothing new is taken on.
    if (input.kind === "query") return { kind: "send", laneId: lane.id, shared: [] };
    const added = input.projects.filter((project) => !lane.projects.some((item) => item.key === project.key));
    return { kind: "send", laneId: lane.id, shared: withSameBranch(admit(added, lane.id), lane.id) };
  }

  // A query with no lane picked gets its own read-only lane, outside the limits.
  if (input.kind === "query") return { kind: "new", shared: [] };

  if (!input.newLane) {
    const keys = input.projects.map((project) => project.key);
    const covering = entry.lanes.filter(
      (lane) => lane.kind !== "query" && keys.every((key) => lane.projects.some((p) => p.key === key)),
    );
    if (covering.length === 1) {
      return { kind: "send", laneId: covering[0].id, shared: withSameBranch([], covering[0].id) };
    }
    if (covering.length > 1)
      throw new RouteError(
        `有 ${covering.length} 条会话线都在做这些项目：${covering.map((lane) => lane.id).join("、")}。请选择发给哪一条`,
        "ambiguous",
      );
  }

  const total = allLanes(input.state).filter(writing).length;
  if (total >= input.limits.sessions)
    throw new RouteError(
      `已有 ${total} 条会话线（上限 ${input.limits.sessions}）。请发给现有会话线，或先归档一条`,
      "sessions-full",
    );
  // admit() already lists every lane on these projects, same branch or not.
  return { kind: "new", shared: admit(input.projects) };
}

export function handoffPathFor(layout: Layout, dispatcherId: string, now: Date, laneId?: string): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
    now.getHours(),
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return path.join(layout.handoffDir, `${dispatcherId}${laneId ? `.${laneId}` : ""}-${stamp}.md`);
}

export function handoffWritten(file: string): boolean {
  try {
    return statSync(file).size > 0;
  } catch {
    return false;
  }
}

export function dispatcherForCwd(layout: Layout, registry: Registry, cwd: string): DispatcherDef | null {
  const target = canonical(cwd);
  return (
    registry.dispatchers.find((dispatcher) => canonical(layout.dispatcherDir(dispatcher.id)) === target) ??
    null
  );
}

export const handoffInstruction = (handoffPath: string, ledgerPath: string) =>
  [
    "换班。请现在：",
    `1. 把交接写到 ${handoffPath}（≤60 行：现状、在跑执行会话 ID 与状态文件、改动范围、下一步、遗留、待拍板）。`,
    `2. 同步更新本会话线台账 ${ledgerPath}。`,
    "3. 写完就停止派单、结束本轮。不要拉起接班会话，也不要归档自己；等待用户手动启动接班，交接后不再推进任务。",
  ].join("\n");

export const successorPrompt = (input: {
  handoffPath: string;
  lane: Lane;
  fromAgentId: string;
  boardPath: string;
}) =>
  [
    `你是会话线 ${input.lane.id} 的接班调度员，前任会话 ${input.fromAgentId}。`,
    input.lane.projects.length > 0 ? `本线占用项目：${input.lane.projects.map((p) => p.name).join("、")}。` : "",
    `先读交接 ${input.handoffPath}、本线台账 ${input.lane.ledgerPath} 和会话线看板 ${input.boardPath}。`,
    "逐个核对本线在跑的执行会话（paseo ls、状态文件），继续跟进，不要重复派单；别的线的会话不碰。",
    "核对完简短回报：接班完成、在跑任务、待拍板事项。",
  ]
    .filter(Boolean)
    .join("\n");

/** Lines telling a lane that another lane is working on the same project. */
export function sharedNotice(shared: { project: LaneProject; holder: Holder }[]): string {
  if (shared.length === 0) return "";
  return [
    "【并行提示】以下项目还有别的会话线在做，开工前要先确认两边的改动不重合：",
    ...shared.map(({ project, holder }) => {
      const line = `- ${project.name}：会话线 ${holder.lane.id}（会话 ${holder.lane.agentId.slice(0, 8)}）${
        holder.lane.summary ? `在做「${holder.lane.summary}」` : ""
      }，台账 ${holder.lane.ledgerPath}`;
      const branch = project.branch;
      if (!branch || branchHeld(holder, project.key) !== branch) return line;
      return `${line}\n  两条线都在分支 ${branch} 上：本线不直接改 ${branch}。从 ${branch} 当前提交拉临时分支 \`${branch}-<本线 ID>\`，任务卡 cwd 写新 worktree 路径、预期分支写临时分支，派卡时插件自动开好；验收后先把 ${branch} 的新提交合进临时分支，再按第 13 节 squash 合回 ${branch}（须用户点头，两条线不同时合入，有冲突停下报告），合回后调用 close_branch 收尾临时分支。`;
    }),
    "开工第一步：先派 split（拆分）做只读预检，读本线需求和对方台账的「改动范围」，列出本线要改的文件（相对仓库根的路径），判断有无交叉；方向未定就派 architect。",
    "没有交叉：把文件写进本线「改动范围」，再派施工。不改同一批文件，不用同一 worktree，不同时合入同一目标分支。",
    "有交叉或拿不准：在「待用户拍板」写 `- [ ] 【冲突】…`（重合的文件、两边各要做什么、可选做法），结束本轮等用户，插件不会自动答复这一条。插件也会在 dispatch_work 里核对，重合的施工卡会被拒派。",
  ].join("\n");
}

/** The shared board every lane reads before dispatching. */
export function renderLaneIndex(
  registry: Registry,
  dispatcher: DispatcherDef,
  state: State,
  generatedAt: string,
): string {
  const limits = limitsOf(registry);
  const own = stateOf(state, dispatcher.id).lanes;
  const lines = [
    GENERATED_MARK,
    `<!-- 由 dispatcher 插件维护，请勿手改。更新于 ${generatedAt} -->`,
    "",
    `# 会话线看板：${dispatcher.name}（${dispatcher.id}）`,
    "",
    `全部调度员合计最多 ${limits.sessions} 条会话线，同一项目最多 ${limits.sessionsPerProject} 条；现有 ${allLanes(state).length} 条。`,
    "",
  ];
  if (own.length === 0) lines.push("（当前没有会话线）", "");
  else {
    lines.push("| 会话线 | 会话 ID | 占用项目 | 需求摘要 | 台账 |", "|---|---|---|---|---|");
    for (const lane of own)
      lines.push(
        `| ${lane.id} | ${lane.agentId} | ${cell(lane.projects.map((p) => p.name).join("、") || "（未绑定）")} | ${cell(
          lane.summary ?? "",
        )} | ${cell(lane.ledgerPath)} |`,
      );
    lines.push("");
  }
  const others = allLanes(state).filter((item) => item.dispatcherId !== dispatcher.id);
  if (others.length > 0) {
    lines.push("## 其他调度员的会话线（只读参考，计入总数）", "");
    for (const { dispatcherId, lane } of others)
      lines.push(`- ${dispatcherId} / ${lane.id}：${lane.projects.map((p) => p.name).join("、") || "（未绑定）"}`);
    lines.push("");
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Project targets picked in the dispatch center (one or many folders per assignment).

export const TARGET_MARK = "【本次目标项目】";

export interface TargetProject {
  /** Canonical folder the user picked. */
  path: string;
  name: string;
  projectId: string | null;
  owner: string | null;
  projectDoc: string | null;
  statusDir: string | null;
}

export function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Maps a picked folder to the registered project whose repo contains it, if any. */
export function resolveTarget(registry: Registry, folder: string): TargetProject {
  const target = canonical(folder);
  let best: { project: ProjectDef; depth: number } | null = null;
  for (const project of registry.projects) {
    for (const repo of project.repos) {
      const root = canonical(repo);
      if (!isInside(root, target)) continue;
      const depth = root.split(path.sep).length;
      if (!best || depth > best.depth) best = { project, depth };
    }
  }
  if (!best) {
    return {
      path: target,
      name: path.basename(target) || target,
      projectId: null,
      owner: null,
      projectDoc: null,
      statusDir: null,
    };
  }
  const { project } = best;
  return {
    path: target,
    name: project.name,
    projectId: project.id,
    owner: project.owner,
    projectDoc: project.projectDoc,
    statusDir: project.statusDir ?? null,
  };
}

/** The dispatcher owning most of the registered targets; ties go to registry order. */
export function suggestLead(registry: Registry, targets: TargetProject[]): string | null {
  const counts = new Map<string, number>();
  for (const target of targets) if (target.owner) counts.set(target.owner, (counts.get(target.owner) ?? 0) + 1);
  let lead: string | null = null;
  let max = 0;
  for (const dispatcher of registry.dispatchers) {
    const count = counts.get(dispatcher.id) ?? 0;
    if (count > max) {
      lead = dispatcher.id;
      max = count;
    }
  }
  return lead;
}

function branchPart(branch: ResolvedBranch): string {
  if (branch.base) return `新建分支 ${branch.name}（基于 ${branch.base}；任务卡 cwd 写新 worktree 路径，派卡时插件自动开）`;
  return branch.worktree
    ? `分支 ${branch.name}（worktree ${branch.worktree}）`
    : `分支 ${branch.name}（还没有 worktree；任务卡 cwd 写新 worktree 路径，派卡时插件自动签出）`;
}

export function targetBlock(
  registry: Registry,
  targets: TargetProject[],
  dispatcherId: string,
  branches?: ReadonlyMap<string, ResolvedBranch>,
): string {
  const nameOf = (id: string) => registry.dispatchers.find((item) => item.id === id)?.name ?? id;
  const lines = [TARGET_MARK];
  if (targets.length > 1)
    lines.push(`本次涉及 ${targets.length} 个项目，需要协同推进（例如前后端同时改、跨项目联调）：`);
  for (const target of targets) {
    const parts = [
      target.projectId ? `${target.name}（ID: ${target.projectId}）` : `${target.name}（未登记）`,
      `目录 ${target.path}`,
    ];
    const branch = branches?.get(target.path);
    if (branch) parts.push(branchPart(branch));
    if (target.projectId) parts.push(`项目说明 ${target.projectDoc ?? "未配置"}`);
    if (target.statusDir) parts.push(`状态目录 ${target.statusDir}`);
    if (target.owner && target.owner !== dispatcherId) parts.push(`由其他调度员「${nameOf(target.owner)}」负责`);
    lines.push(`- ${parts.join("｜")}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Images attached to an assignment.

export interface PromptImage {
  name?: string;
  mimeType: string;
  /** Base64 without the `data:` prefix. */
  data: string;
}

/** Kept well under the 32 MB relay frame, which carries the images base64-encoded. */
export const IMAGE_LIMITS = { count: 6, bytes: 5 * 1024 * 1024, totalBytes: 12 * 1024 * 1024 };

const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

const imageBytes = (image: PromptImage) => Math.floor((image.data.length * 3) / 4);

/** Throws a message for the user when the images can't be sent as they are. */
export function checkImages(images: PromptImage[]): void {
  if (images.length > IMAGE_LIMITS.count) throw new Error(`最多附 ${IMAGE_LIMITS.count} 张图，现在 ${images.length} 张`);
  const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  for (const image of images) {
    if (!IMAGE_EXTENSIONS[image.mimeType])
      throw new Error(`不支持的图片格式 ${image.mimeType}${image.name ? `（${image.name}）` : ""}，请用 PNG、JPEG、GIF 或 WebP`);
    if (imageBytes(image) > IMAGE_LIMITS.bytes)
      throw new Error(`图片${image.name ? `「${image.name}」` : ""}有 ${mb(imageBytes(image))}，单张上限 ${mb(IMAGE_LIMITS.bytes)}`);
  }
  const total = images.reduce((sum, image) => sum + imageBytes(image), 0);
  if (total > IMAGE_LIMITS.totalBytes) throw new Error(`图片合计 ${mb(total)}，上限 ${mb(IMAGE_LIMITS.totalBytes)}`);
}

/** Saves the images under the dispatcher's attachments/<lane>/, so task cards can point workers at them. */
export function saveImages(layout: Layout, dispatcherId: string, laneId: string, images: PromptImage[], now = new Date()): string[] {
  if (images.length === 0) return [];
  const dir = path.join(layout.dispatcherDir(dispatcherId), "attachments", laneId);
  mkdirSync(dir, { recursive: true });
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
  return images.map((image, index) => {
    const stem = (image.name ?? "").replace(/\.[^.]*$/, "").replace(/[^\p{L}\p{N}_-]+/gu, "_").slice(0, 40);
    const file = path.join(dir, `${stamp}-${index + 1}${stem ? `-${stem}` : ""}.${IMAGE_EXTENSIONS[image.mimeType]}`);
    writeFileSync(file, Buffer.from(image.data, "base64"));
    return file;
  });
}

/** Tells the dispatcher where the attached images are, so it hands paths to workers instead of describing them. */
export function imagesNote(files: string[]): string {
  if (files.length === 0) return "";
  return [
    `【附图】用户随需求附了 ${files.length} 张图，已随本消息发给你，也存在本地：`,
    ...files.map((file) => `- ${file}`),
    "派单时把相关图片的路径写进任务卡的点名文件，让 worker 自己看图；不要把图转述成大段文字。",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Markdown files attached to an assignment: a spec, notes, a bug report. Text, so they travel as text and are kept on
// disk next to the images; the dispatcher reads them from there and hands the paths to workers.

export interface PromptDoc {
  name: string;
  /** The file's text, UTF-8. */
  text: string;
}

export const DOC_LIMITS = { count: 5, bytes: 200 * 1024, totalBytes: 600 * 1024 };

const DOC_NAME = /\.(md|markdown)$/i;
const docBytes = (doc: PromptDoc) => Buffer.byteLength(doc.text, "utf8");

/** Throws a message for the user when the files can't be attached as they are. */
export function checkDocs(docs: PromptDoc[]): void {
  if (docs.length > DOC_LIMITS.count) throw new Error(`最多附 ${DOC_LIMITS.count} 个文档，现在 ${docs.length} 个`);
  const kb = (bytes: number) => `${Math.ceil(bytes / 1024)}KB`;
  for (const doc of docs) {
    if (!DOC_NAME.test(doc.name)) throw new Error(`只收 Markdown 文件（.md、.markdown），「${doc.name}」不是`);
    if (docBytes(doc) > DOC_LIMITS.bytes) throw new Error(`文档「${doc.name}」有 ${kb(docBytes(doc))}，单个上限 ${kb(DOC_LIMITS.bytes)}`);
  }
  const total = docs.reduce((sum, doc) => sum + docBytes(doc), 0);
  if (total > DOC_LIMITS.totalBytes) throw new Error(`文档合计 ${kb(total)}，上限 ${kb(DOC_LIMITS.totalBytes)}`);
}

/** Saves the documents next to the images, under attachments/<lane>/. The original name is kept in the file name. */
export function saveDocs(layout: Layout, dispatcherId: string, laneId: string, docs: PromptDoc[], now = new Date()): string[] {
  if (docs.length === 0) return [];
  const dir = path.join(layout.dispatcherDir(dispatcherId), "attachments", laneId);
  mkdirSync(dir, { recursive: true });
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
  return docs.map((doc, index) => {
    const stem = doc.name.replace(/\.[^.]*$/, "").replace(/[^\p{L}\p{N}_-]+/gu, "_").slice(0, 60) || "doc";
    const file = path.join(dir, `${stamp}-doc${index + 1}-${stem}.md`);
    writeFileSync(file, doc.text, "utf8");
    return file;
  });
}

/** Tells the dispatcher where the attached documents are: read them first, and give workers the paths, not a retelling. */
export function docsNote(files: string[]): string {
  if (files.length === 0) return "";
  return [
    `【附文档】用户随需求附了 ${files.length} 个 Markdown 文件，存在本地：`,
    ...files.map((file) => `- ${file}`),
    "先读一遍再分诊，它们是这次需求的依据。派单时把相关文档的路径写进任务卡的点名文件，让 worker 自己读；不要把文档转述成大段文字。",
  ].join("\n");
}

export function assignmentPrompt(input: {
  registry: Registry;
  targets: TargetProject[];
  dispatcherId: string;
  task?: string;
  /** How the user will judge it done, from the page's 验收口径 box. */
  acceptance?: string;
  fresh: boolean;
  branches?: ReadonlyMap<string, ResolvedBranch>;
}): string {
  const sections = [targetBlock(input.registry, input.targets, input.dispatcherId, input.branches)];
  if (input.fresh) sections.push("开工：按 AGENTS.md 读台账恢复状态。");
  const task = input.task?.trim();
  sections.push(
    task
      ? `需求：\n${task}`
      : input.targets.length > 1
        ? "先读上述项目的说明与状态，理清它们之间的依赖，简短回报现状，然后等待指令。"
        : "先读该项目的说明与状态，简短回报现状，然后等待指令。",
  );
  const acceptance = input.acceptance?.trim();
  if (acceptance) sections.push(`验收口径（用户写的，按它验收）：\n${acceptance}`);
  if (task && !input.fresh)
    sections.push("这条线上已经有需求。这条要是一个新需求，不只是对已有需求的补充或修正，就按台账「需求清单」的约定加一行再推进；只是补充就照原需求做。");
  return sections.join("\n\n");
}


// ---------------------------------------------------------------------------
// Folder browsing (runs on the daemon host, so it works from phone clients too).

export interface DirEntry {
  name: string;
  path: string;
  isGit: boolean;
}

function isDirectory(file: string): boolean {
  try {
    return statSync(file).isDirectory();
  } catch {
    return false;
  }
}

export function isGitRoot(dir: string): boolean {
  return existsSync(path.join(dir, ".git"));
}

const SKIPPED_DIRS = new Set(["node_modules", "__pycache__", "dist", "build", "target", ".git"]);

export function listDirectory(input: string, showHidden = false, limit = 500) {
  const dir = canonical(input);
  if (!isDirectory(dir)) throw new Error(`不是文件夹：${input}`);
  const entries: DirEntry[] = [];
  let truncated = false;
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (!showHidden && item.name.startsWith(".")) continue;
    if (SKIPPED_DIRS.has(item.name)) continue;
    const full = path.join(dir, item.name);
    if (!(item.isDirectory() || (item.isSymbolicLink() && isDirectory(full)))) continue;
    if (entries.length >= limit) {
      truncated = true;
      break;
    }
    entries.push({ name: item.name, path: full, isGit: isGitRoot(full) });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN", { numeric: true }));
  const parent = path.dirname(dir);
  return { path: dir, parent: parent === dir ? null : parent, isGit: isGitRoot(dir), entries, truncated };
}

// ---------------------------------------------------------------------------
// Read-only views used by the dispatch center screen.

/** "- 无" and "- 无（已全部确认）" say there is nothing pending; "- 无法确定用哪个方案" is a real item. */
const NOTHING_PENDING = /^(?:无|暂无|没有|none)(?=$|[\s（(，,。.:：;；])/i;

/** One per decision: bullets nested under a decision are its details, so only the outermost level counts. */
export interface OpenDecision {
  /** The ledger line exactly as written; answering finds the item by it, so a ledger edited meanwhile is caught. */
  line: string;
  text: string;
  /** Whether the item names a recommendation, so 「按推荐」 means something. */
  hasRecommendation: boolean;
}

const DECISION_ITEM = /^(\s*)(?:[-*]|\d+\.)\s+(\S.*)$/;
const CHECKBOX = /^\[( |x|X)\]\s*(.*)$/;

/**
 * The 待用户拍板 section. Only `- [ ]` items are open; `- [x]` are decided. Plain items are counted apart as
 * 「未标状态」: older ledgers list what was already decided that way, which kept a stale count on the page.
 */
export function summarizeLedger(text: string): { pendingDecisions: number; decisions: OpenDecision[]; unmarkedDecisions: number } {
  let inDecisions = false;
  const items: { indent: number; line: string; text: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      inDecisions = heading[1].includes("拍板");
      continue;
    }
    const item = DECISION_ITEM.exec(line);
    if (inDecisions && item) items.push({ indent: item[1].length, line, text: item[2] });
  }
  const outermost = Math.min(...items.map((item) => item.indent));
  const decisions: OpenDecision[] = [];
  let unmarked = 0;
  for (const item of items) {
    if (item.indent !== outermost) continue;
    const box = CHECKBOX.exec(item.text);
    if (!box) {
      if (!NOTHING_PENDING.test(item.text)) unmarked += 1;
      continue;
    }
    if (box[1] !== " ") continue;
    decisions.push({ line: item.line, text: box[2], hasRecommendation: box[2].includes("推荐") });
  }
  return { pendingDecisions: decisions.length, decisions, unmarkedDecisions: unmarked };
}

/**
 * Ticks answered items in the ledger and writes the answer beside each, so the page count drops at once and the
 * ledger keeps the record. Throws when an item is no longer there as shown: the dispatcher changed it meanwhile.
 */
export function markDecisions(ledger: string, lines: string[], answer: string, now: Date, who = "用户"): string {
  const all = ledger.split("\n");
  const stamp = `${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const reply = answer.replace(/\s+/g, " ").trim();
  for (const line of lines) {
    const index = all.findIndex((item) => item.replace(/\r$/, "") === line);
    if (index < 0) throw new Error("台账里这条已经变了，刷新后再答");
    all[index] = `${line.replace(/\[ \]/, "[x]")} → ${who}：${reply}（${stamp}）`;
  }
  return all.join("\n");
}

export function ledgerInfo(file: string) {
  try {
    const stat = statSync(file);
    const text = readFileSync(file, "utf8");
    return {
      path: file,
      exists: true,
      updatedAt: stat.mtime.toISOString(),
      ...summarizeLedger(text),
      stage: parseStage(text),
      next: parseNext(text),
      acceptance: parseAcceptance(text),
      byRecommendation: parseByRecommendation(text),
      requirements: parseRequirements(text),
    };
  } catch {
    return {
      path: file,
      exists: false,
      updatedAt: null,
      pendingDecisions: 0,
      decisions: [],
      unmarkedDecisions: 0,
      stage: null,
      next: null,
      acceptance: null,
      byRecommendation: { count: 0, recent: [] },
      requirements: [],
    };
  }
}

/** True when the AGENTS.md on disk no longer matches what the registry and rules would generate now. */
export function agentsFileStale(
  layout: Layout,
  registry: Registry,
  dispatcher: DispatcherDef,
  rules: { text: string; hash: string },
): boolean {
  const file = path.join(layout.dispatcherDir(dispatcher.id), "AGENTS.md");
  let onDisk: string;
  try {
    onDisk = readFileSync(file, "utf8");
  } catch {
    return true;
  }
  const body = (text: string) => text.split("\n").slice(3).join("\n");
  const fresh = renderAgentsFile({ registry, dispatcher, layout, rules, generatedAt: "" });
  return body(onDisk) !== body(fresh);
}

const DOC_LIMIT = 256 * 1024;

/** Reads a text file that lives inside the dispatch home; refuses anything outside it. */
/** Files under the dispatch home, or under the extra roots given (projects' 进度 folders, for workers' status files). */
const DIR_LIST_LIMIT = 200;

/** A folder shown as text: folders first, then files with sizes, capped so a screenshot folder stays readable. */
export function describeDirectory(target: string, modifiedAt: Date) {
  const entries = readdirSync(target, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith("."))
    .map((entry) => {
      const dir = entry.isDirectory();
      let size = 0;
      if (!dir) {
        try {
          size = statSync(path.join(target, entry.name)).size;
        } catch {
          // A broken link is still listed, just without a size.
        }
      }
      return { name: entry.name, dir, size };
    })
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, "zh"));
  const kb = (bytes: number) => (bytes < 1024 ? `${bytes}B` : `${(bytes / 1024).toFixed(1)}K`);
  const shown = entries.slice(0, DIR_LIST_LIMIT);
  const lines = shown.map((entry) => (entry.dir ? `- ${entry.name}/` : `- ${entry.name}（${kb(entry.size)}）`));
  const more = entries.length > shown.length ? [`……还有 ${entries.length - shown.length} 项没列出`] : [];
  return {
    path: target,
    modifiedAt: modifiedAt.toISOString(),
    truncated: more.length > 0,
    content: [`这是一个文件夹，共 ${entries.length} 项。页面只能读文本文件，要看里面的文件请在访达里打开：`, target, "", ...lines, ...more].join("\n"),
  };
}

/**
 * Files the page never shows, even inside an allowed folder: environment files, keys and Git internals can hold
 * credentials, and a link in a reply is not a reason to put them on screen.
 */
export function isSecretPath(target: string): boolean {
  const parts = target.split(path.sep);
  if (parts.includes(".git") || parts.includes(".ssh")) return true;
  const name = path.basename(target).toLowerCase();
  return (
    /^\.env(\..*)?$/.test(name) ||
    /\.(pem|key|p12|pfx|keystore|jks)$/.test(name) ||
    /^id_(rsa|dsa|ecdsa|ed25519)/.test(name) ||
    /^(credentials|secrets?)(\..*)?$/.test(name)
  );
}

export function readDocument(layout: Layout, file: string, extraRoots: readonly string[] = []) {
  const target = canonical(file);
  const roots = [layout.home, ...extraRoots].map((root) => canonical(root));
  if (!roots.some((root) => isInside(root, target)))
    throw new Error(`只能查看调度目录、已登记项目的仓库（含 worktree）、项目说明所在目录和进度目录里的文件：${file}`);
  if (isSecretPath(target)) throw new Error(`出于安全，不显示环境变量、密钥和 .git 里的文件：${path.basename(target)}`);
  const stat = statSync(target);
  // Status files often link to a whole folder (设计稿-html, 截图): show what it holds instead of refusing to open it.
  if (stat.isDirectory()) return describeDirectory(target, stat.mtime);
  if (!stat.isFile()) throw new Error(`不是文件：${file}`);
  const bytes = readFileSync(target);
  // A screenshot read as text is a wall of garbage; say what it is instead. A NUL byte early on marks binary.
  if (bytes.subarray(0, 8000).includes(0)) {
    const kb = Math.max(1, Math.round(bytes.length / 1024));
    return {
      path: target,
      modifiedAt: stat.mtime.toISOString(),
      truncated: false,
      content: `这是图片或二进制文件（${kb} KB），页面不能预览。请在访达里打开：\n${target}`,
    };
  }
  const raw = bytes.toString("utf8");
  return {
    path: target,
    modifiedAt: stat.mtime.toISOString(),
    truncated: raw.length > DOC_LIMIT,
    content: raw.length > DOC_LIMIT ? raw.slice(0, DOC_LIMIT) : raw,
  };
}
