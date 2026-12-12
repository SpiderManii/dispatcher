import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { REVIEW_STATES, SENSITIVE_KINDS } from "./review";
import { STAGE_WORDS, STEPS } from "./stages";
import { WORK_KINDS } from "./work-kind";

export { STAGE_WORDS, STEPS, type StageWord, type Step } from "./stages";

const handoffInfo = z.object({
  fromAgentId: z.string(),
  handoffPath: z.string(),
  requestedAt: z.string(),
  /** The old dispatcher has already written a non-empty handoff file. */
  written: z.boolean(),
});

const historyEntry = z.object({
  agentId: z.string(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  reason: z.string(),
  laneId: z.string().nullable(),
  /** Live status for retired sessions, so they can be archived from the center. */
  status: z.string().nullable(),
});

export const agentInfo = z.object({
  id: z.string(),
  status: z.string().nullable(),
  title: z.string().nullable(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  createdAt: z.string().nullable(),
  lastActivityAt: z.string().nullable(),
  runningSince: z.string().nullable(),
  requiresAttention: z.boolean(),
  attentionReason: z.string().nullable(),
  pendingPermissions: z.number(),
  lastError: z.string().nullable(),
});
export type AgentInfo = z.infer<typeof agentInfo>;

export const projectView = z.object({
  id: z.string(),
  name: z.string(),
  repos: z.array(z.string()),
  projectDoc: z.string().nullable(),
  docExists: z.boolean(),
  statusDir: z.string().nullable(),
  note: z.string().nullable(),
});
export type ProjectView = z.infer<typeof projectView>;

const ledgerView = z.object({
  path: z.string(),
  exists: z.boolean(),
  updatedAt: z.string().nullable(),
  pendingDecisions: z.number(),
  /** Open `- [ ]` items under 待用户拍板. */
  decisions: z.array(z.object({ line: z.string(), text: z.string(), hasRecommendation: z.boolean() })),
  /** Plain items there, with no checkbox: not counted, shown so nothing open hides behind the old format. */
  unmarkedDecisions: z.number(),
  /** The lane-level 下一步 line. */
  next: z.string().nullable(),
  /** The user's 验收口径, as the ledger keeps it. */
  acceptance: z.string().nullable(),
  /** What the dispatcher went ahead with on its recommendation, without asking: `- 按推荐：…` lines. */
  byRecommendation: z.object({ count: z.number(), recent: z.array(z.string()) }),
  /** The requirements the lane holds, in order; one made up from 需求/阶段 when the ledger has no 需求清单. */
  requirements: z.array(
    z.object({ id: z.string(), text: z.string(), word: z.string().nullable(), done: z.boolean(), synthetic: z.boolean() }),
  ),
});

/** Where the requirement stands. From the ledger's 阶段 line, else guessed from what runs. */
export const laneStage = z.object({
  step: z.enum(STEPS),
  /** The next move is the user's. */
  waiting: z.boolean(),
  word: z.string(),
  note: z.string().nullable(),
  source: z.enum(["ledger", "derived"]),
});
export type LaneStageView = z.infer<typeof laneStage>;

export const laneProjectView = z.object({
  key: z.string(),
  name: z.string(),
  path: z.string(),
  branch: z.string().optional(),
  /** 收口分支: where the lane's work ends up. */
  landing: z.string().optional(),
});
export type LaneProjectView = z.infer<typeof laneProjectView>;

/** One parallel dispatcher session ("会话线"). */
export const laneView = z.object({
  id: z.string(),
  agentId: z.string(),
  agent: agentInfo.nullable(),
  /** The dispatcher's last message, when its turn ended waiting on the user, so the page shows what it asked. */
  lastReply: z.string().nullable().optional(),
  /** 新需求, 修 bug or 查询, as picked on the page. */
  kind: z.enum(WORK_KINDS).optional(),
  projects: z.array(laneProjectView),
  summary: z.string().nullable(),
  startedAt: z.string(),
  rulesHash: z.string().nullable(),
  ledger: ledgerView,
  /** Asked of Paseo, not read from the ledger, whose rows outlive the sessions. null when Paseo couldn't answer. */
  runningWorkers: z.number().nullable(),
  /** The cards running right now, from Paseo's running list. */
  running: z.array(
    z.object({ id: z.string(), title: z.string().nullable(), since: z.string().nullable(), provider: z.string(), role: z.string().nullable() }),
  ),
  /** Cards the plugin holds back until a place opens (total or Claude cap, or the worktree has a writer). */
  queued: z.array(z.object({ id: z.string(), title: z.string(), position: z.number(), waiting: z.string() })).optional(),
  stage: laneStage.nullable(),
  /** Worker notices queued for the dispatcher, not delivered yet: the lane is not quiet while there are some. */
  pendingNotices: z.number(),
  /** Over the lane's whole timeline: cards sent out, and cards that failed, were interrupted or vanished. */
  effort: z.object({ dispatched: z.number(), troubles: z.number() }),
  /** The newest status files its workers wrote, each with its conclusion line. */
  reports: z.array(z.object({ path: z.string(), name: z.string(), modifiedAt: z.string(), headline: z.string().nullable() })),
  /** Newest first, from the lane's event timeline, which survives plugin reloads and Paseo restarts. */
  events: z.array(
    z.object({
      at: z.string(),
      kind: z.string(),
      workerId: z.string().nullable(),
      title: z.string().nullable(),
      detail: z.string().nullable(),
    }),
  ),
  pendingHandoff: handoffInfo.nullable(),
  /** §9's sensitive changes the plugin found on the lane's cards, and where their one review stands. null: none found. */
  review: z
    .object({
      state: z.enum(REVIEW_STATES),
      kinds: z.array(z.enum(SENSITIVE_KINDS)),
      hits: z.array(z.object({ kind: z.enum(SENSITIVE_KINDS), text: z.string(), card: z.string() })),
      /** Requirements an earlier finished round covered; the current round does not hold them back. */
      covered: z.array(z.string()).default([]),
    })
    .nullable(),
});
export type LaneView = z.infer<typeof laneView>;

export const dispatcherView = z.object({
  id: z.string(),
  name: z.string(),
  directory: z.string(),
  workspaceId: z.string().nullable(),
  launch: z.string(),
  projects: z.array(projectView),
  lanes: z.array(laneView),
  rulesStale: z.boolean(),
  agentsPath: z.string(),
  boardPath: z.string(),
  lastError: z.string().nullable(),
  /** Workspace IDs in `lastError` that a push would let go; the banner offers 「推送并归档」. */
  pushableKept: z.array(z.string()),
  history: z.array(historyEntry),
});
export type DispatcherView = z.infer<typeof dispatcherView>;

/** A requirement waiting for a free lane. */
export const queuedView = z.object({
  id: z.string(),
  dispatcherId: z.string(),
  dispatcherName: z.string(),
  task: z.string().nullable(),
  summary: z.string().nullable(),
  projects: z.array(z.string()),
  images: z.number(),
  docs: z.number().optional(),
  queuedAt: z.string(),
  /** 1 is next. */
  position: z.number(),
  /** Why it has not started, in the page's words. */
  waiting: z.string(),
  /** Something other than a full slot stops it: a missing folder, a branch, a failed launch. */
  problem: z.string().nullable(),
  /** A launch failed; it waits for 重试. */
  paused: z.boolean(),
  /** Fits now; the plugin starts it within seconds. */
  ready: z.boolean(),
});
export type QueuedView = z.infer<typeof queuedView>;

const overviewOutput = z.object({
  home: z.string(),
  registryPath: z.string(),
  rulesFile: z.string().nullable(),
  rulesHash: z.string().nullable(),
  limits: z.object({ sessions: z.number(), sessionsPerProject: z.number() }),
  problems: z.array(z.string()),
  dispatchers: z.array(dispatcherView),
  /** First is next. */
  queue: z.array(queuedView),
  checkedAt: z.string(),
  /** The worker watch that wakes dispatchers in place of heartbeats. */
  watch: z.object({ startedAt: z.string().nullable(), lastScanAt: z.string().nullable(), error: z.string().nullable() }),
  /** Which code is running: the plugin directory's commit when it loaded. */
  plugin: z.object({ commit: z.string().nullable(), dirty: z.boolean(), loadedAt: z.string() }),
});
export type Overview = z.infer<typeof overviewOutput>;

export const overviewRpc = defineRpc({
  name: "dispatch.overview",
  input: z.object({}),
  output: overviewOutput,
});

const option = z.object({ id: z.string(), label: z.string() });

/** What the daemon can launch, trimmed to what the role editor needs. */
export const providerCatalog = z.array(
  z.object({
    id: z.string(),
    label: z.string(),
    enabled: z.boolean(),
    status: z.string(),
    models: z.array(
      z.object({
        id: z.string(),
        label: z.string(),
        isDefault: z.boolean(),
        thinking: z.array(option),
        defaultThinking: z.string().nullable(),
      }),
    ),
    modes: z.array(option),
    defaultModeId: z.string().nullable(),
  }),
);
export type ProviderCatalog = z.infer<typeof providerCatalog>;

/** One fallback as stored in 项目登记.json: a Paseo Agent config by name, or a `provider/model` set right here. */
export const candidateInput = z
  .object({
    profile: z.string().trim().min(1).optional(),
    provider: z.string().trim().min(1).optional(),
    modeId: z.string().trim().min(1).optional(),
    thinkingOptionId: z.string().trim().min(1).optional(),
  })
  .refine((item) => Boolean(item.profile) !== Boolean(item.provider), "profile 和 provider 只能且必须写一个");
export type CandidateInput = z.infer<typeof candidateInput>;

/** A launch config shown on the page: what it resolves to now, or why it can't be used. */
const resolvedView = z.object({ label: z.string(), ok: z.boolean(), problem: z.string().nullable() });

export const rolesOutput = z.object({
  roles: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      when: z.string(),
      /** Rules the plugin appends to every card of this role. */
      must: z.array(z.string()),
      /** In the order dispatch_work tries them. */
      candidates: z.array(resolvedView.extend({ source: candidateInput })),
      /** Set when the role has no candidates and runs on the first ready provider. */
      auto: resolvedView.nullable(),
    }),
  ),
  /** False while the registry has no `roles` and the built-in table applies. */
  customRoles: z.boolean(),
  dispatchers: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      /** The registry's own fields; `profileId` falls back to `defaultProfileId`. */
      source: z.object({
        provider: z.string().nullable(),
        profileId: z.string().nullable(),
        modeId: z.string().nullable(),
        thinkingOptionId: z.string().nullable(),
      }),
      launch: resolvedView,
    }),
  ),
  profiles: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      provider: z.string(),
      modeId: z.string().nullable(),
      thinkingOptionId: z.string().nullable(),
    }),
  ),
  unusedProfiles: z.array(z.object({ id: z.string(), name: z.string() })),
  profileCount: z.number(),
  profilesError: z.string().nullable(),
  catalogError: z.string().nullable(),
  running: z.object({ total: z.number(), claude: z.number() }).nullable(),
  limits: z.object({ agents: z.number(), claudeAgents: z.number() }),
});
export type RolesView = z.infer<typeof rolesOutput>;

export const rolesRpc = defineRpc({
  name: "dispatch.roles",
  input: z.object({}),
  output: rolesOutput,
});

export const providerCatalogRpc = defineRpc({
  name: "dispatch.provider-catalog",
  input: z.object({ refresh: z.boolean().optional() }),
  output: z.object({ providers: providerCatalog, error: z.string().nullable() }),
});

const roleSlug = z.string().regex(/^[a-z][a-z0-9-]*$/, "角色 ID 只能用小写字母、数字和连字符，且以字母开头");

/** Writes the role table and dispatcher launch configs from the 「Agent 分工」 editor into 项目登记.json. */
export const saveAgentsRpc = defineRpc({
  name: "dispatch.save-agents",
  input: z.object({
    /** Null removes `roles` from the registry, putting the built-in table back. */
    roles: z
      .array(
        z.object({
          id: roleSlug,
          name: z.string().trim().min(1),
          when: z.string().trim().min(1),
          candidates: z.array(candidateInput),
        }),
      )
      .nullable(),
    dispatchers: z.array(
      z.object({
        id: z.string(),
        /** Null for each field clears it from the registry. */
        provider: z.string().nullable(),
        profileId: z.string().nullable(),
        modeId: z.string().nullable(),
        thinkingOptionId: z.string().nullable(),
      }),
    ),
  }),
  output: z.object({ ok: z.literal(true) }),
});

/** Answers open decisions from the page: ticks them in the ledger, then tells the lane's dispatcher once it is idle. */
export const answerDecisionsRpc = defineRpc({
  name: "dispatch.answer-decisions",
  input: z.object({
    dispatcherId: z.string().min(1),
    laneId: z.string().min(1),
    /** Ledger lines exactly as the page showed them. */
    lines: z.array(z.string().min(1)).min(1),
    answer: z.string().trim().min(1).max(4000),
  }),
  output: z.object({ queued: z.boolean() }),
});

export const startRpc = defineRpc({
  name: "dispatch.start",
  input: z.object({
    dispatcherId: z.string().min(1),
    task: z.string().optional(),
  }),
  output: z.object({ agentId: z.string(), workspaceId: z.string(), laneId: z.string() }),
});

export const targetView = z.object({
  path: z.string(),
  name: z.string(),
  projectId: z.string().nullable(),
  owner: z.string().nullable(),
  ownerName: z.string().nullable(),
  configured: z.boolean(),
  isGit: z.boolean(),
  exists: z.boolean(),
  /** Lanes currently holding this project (any dispatcher). */
  holders: z.array(
    z.object({
      dispatcherId: z.string(),
      laneId: z.string(),
      agentId: z.string(),
      summary: z.string().nullable(),
      branch: z.string().nullable(),
    }),
  ),
});
export type TargetView = z.infer<typeof targetView>;

/** Local branches of a picked folder, for choosing what to work on. Read-only. */
export const branchesRpc = defineRpc({
  name: "dispatch.branches",
  input: z.object({ path: z.string().min(1) }),
  output: z.object({
    branches: z.array(z.object({ name: z.string(), worktree: z.string().nullable(), current: z.boolean() })),
  }),
});

/** `base` means the branch is to be created from it; without one the branch must already exist. */
export const branchChoice = z.object({
  name: z.string().trim().min(1),
  base: z.string().trim().min(1).optional(),
});
export type BranchChoice = z.infer<typeof branchChoice>;

/** Resolves picked folders to registered projects and suggests the lead dispatcher. */
export const resolveTargetsRpc = defineRpc({
  name: "dispatch.resolve-targets",
  input: z.object({ paths: z.array(z.string().min(1)).min(1) }),
  output: z.object({
    targets: z.array(targetView),
    suggestedDispatcherId: z.string().nullable(),
  }),
});

/** Sends a task with one or more target folders to a dispatcher, starting a session when none is on duty. */
export const assignRpc = defineRpc({
  name: "dispatch.assign",
  input: z.object({
    paths: z.array(z.string().min(1)).min(1),
    dispatcherId: z.string().min(1),
    task: z.string().optional(),
    /** How the user will judge it done; passed to the dispatcher and kept in the ledger. */
    acceptance: z.string().optional(),
    /** Per selected folder; a folder left out lets the dispatcher decide as before. */
    branches: z.record(z.string(), branchChoice).optional(),
    /** Send to this lane (it takes on any selected project it does not hold yet). */
    laneId: z.string().optional(),
    /** Open a new lane even when an existing one already holds every selected project. */
    newLane: z.boolean().optional(),
    /** The user confirmed this work does not touch what other lanes on the same projects are doing. */
    confirmIndependent: z.boolean().optional(),
    /** 新需求 (default), 修 bug or 查询, as picked on the page. */
    kind: z.enum(WORK_KINDS).optional(),
    /** Screenshots or mockups for the task, base64 without the `data:` prefix. Limits are checked on the server. */
    images: z
      .array(z.object({ name: z.string().optional(), mimeType: z.string().min(1), data: z.string().min(1) }))
      .optional(),
    /** Markdown files (a spec, notes, a bug report) attached to the task; text, UTF-8. Limits are checked on the server. */
    docs: z.array(z.object({ name: z.string().min(1), text: z.string() })).optional(),
  }),
  output: z.object({
    dispatcherId: z.string(),
    laneId: z.string(),
    agentId: z.string(),
    workspaceId: z.string().nullable(),
    delivery: z.enum(["sent", "started"]),
  }),
});

export const browseRpc = defineRpc({
  name: "dispatch.browse",
  input: z.object({ path: z.string().optional(), showHidden: z.boolean().optional() }),
  output: z.object({
    path: z.string(),
    parent: z.string().nullable(),
    home: z.string(),
    isGit: z.boolean(),
    truncated: z.boolean(),
    entries: z.array(z.object({ name: z.string(), path: z.string(), isGit: z.boolean() })),
    /** Shortcuts: registered repos and folders Paseo already knows as projects. */
    shortcuts: z.array(
      z.object({ label: z.string(), path: z.string(), source: z.enum(["registry", "paseo", "home"]) }),
    ),
  }),
});

export const readDocRpc = defineRpc({
  name: "dispatch.read-doc",
  input: z.object({ path: z.string().min(1) }),
  output: z.object({
    path: z.string(),
    content: z.string(),
    modifiedAt: z.string(),
    truncated: z.boolean(),
  }),
});

export const handoffRpc = defineRpc({
  name: "dispatch.handoff",
  input: z.object({
    dispatcherId: z.string().optional(),
    laneId: z.string().optional(),
    agentId: z.string().optional(),
  }),
  output: z.object({
    dispatcherId: z.string(),
    laneId: z.string(),
    fromAgentId: z.string(),
    handoffPath: z.string(),
  }),
});

export const startSuccessorRpc = defineRpc({
  name: "dispatch.start-successor",
  input: z.object({ dispatcherId: z.string().min(1), laneId: z.string().min(1) }),
  output: z.object({ agentId: z.string(), workspaceId: z.string(), laneId: z.string() }),
});

export const cancelHandoffRpc = defineRpc({
  name: "dispatch.cancel-handoff",
  input: z.object({ dispatcherId: z.string().min(1), laneId: z.string().min(1) }),
  output: z.object({ ok: z.boolean() }),
});

export const dismissErrorRpc = defineRpc({
  name: "dispatch.dismiss-error",
  input: z.object({ dispatcherId: z.string().min(1) }),
  output: z.object({ ok: z.boolean() }),
});

export const archiveRpc = defineRpc({
  name: "dispatch.archive",
  input: z.object({ dispatcherId: z.string().min(1), agentId: z.string().min(1) }),
  output: z.object({ archivedAt: z.string() }),
});

export const workspaceItem = z.object({
  id: z.string(),
  name: z.string(),
  project: z.string(),
  directory: z.string(),
  branch: z.string().nullable(),
  activityAt: z.string().nullable(),
  blockers: z.array(z.string()),
  warnings: z.array(z.string()),
  removesDirectory: z.boolean(),
  /** The remote a push would save the branch to, when its commits exist nowhere else. */
  pushTo: z.string().nullable(),
});
export type WorkspaceItem = z.infer<typeof workspaceItem>;

/** Checked only when asked for: it runs Git in every workspace. */
export const workspacesRpc = defineRpc({
  name: "dispatch.workspaces",
  input: z.object({}),
  output: z.object({ workspaces: z.array(workspaceItem) }),
});

/** Re-checks each one first, so a workspace that changed since the list was drawn is skipped, not archived. */
export const archiveWorkspacesRpc = defineRpc({
  name: "dispatch.archive-workspaces",
  input: z.object({ ids: z.array(z.string().min(1)).min(1) }),
  output: z.object({
    archived: z.array(z.string()),
    skipped: z.array(z.object({ id: z.string(), name: z.string(), reason: z.string() })),
  }),
});

/** Pushes each branch whose commits exist only locally, never forced, then archives under the same re-checks. */
export const pushArchiveWorkspacesRpc = defineRpc({
  name: "dispatch.push-archive-workspaces",
  input: z.object({ ids: z.array(z.string().min(1)).min(1), dispatcherId: z.string().min(1).optional() }),
  output: z.object({
    pushed: z.array(z.string()),
    archived: z.array(z.string()),
    skipped: z.array(z.object({ id: z.string(), name: z.string(), reason: z.string() })),
  }),
});

const cascadeResult = z.object({
  archived: z.number(),
  running: z.number(),
  failed: z.number(),
  workspacesArchived: z.number(),
  /** Left in place because archiving them could cost work; each says why. */
  workspacesKept: z.array(z.object({ name: z.string(), reason: z.string() })),
});
export type CascadeResult = z.infer<typeof cascadeResult>;

/** Archives a lane's session and the workers it started, and frees its seat. The ledger stays. */
export const archiveLaneRpc = defineRpc({
  name: "dispatch.archive-lane",
  /** `force` archives although some branch is not merged into the landing branch yet. */
  input: z.object({ dispatcherId: z.string().min(1), laneId: z.string().min(1), force: z.boolean().optional() }),
  output: cascadeResult,
});

const unlandedBranch = z.object({ project: z.string(), branch: z.string(), landing: z.string() });
/** A landing branch not merged into its project's integration branch (dev) yet. */
const toIntegrate = z.object({ project: z.string(), landing: z.string(), integration: z.string() });

/** One requirement of a lane holding several (`R2`); absent for the whole lane, as before. */
const reqRef = z.string().regex(/^R\d+$/).optional();

/** The lane's landing branches, and the branches its workers left that are not merged into them yet. Read-only. */
export const laneLandingRpc = defineRpc({
  name: "dispatch.lane-landing",
  input: z.object({ dispatcherId: z.string().min(1), laneId: z.string().min(1), req: reqRef }),
  output: z.object({
    landings: z.array(z.object({ project: z.string(), landing: z.string() })),
    unlanded: z.array(unlandedBranch),
    toIntegrate: z.array(toIntegrate),
  }),
});

/** Tells the lane's dispatcher to merge those branches back, with the user's go-ahead. */
export const landLaneRpc = defineRpc({
  name: "dispatch.land-lane",
  input: z.object({ dispatcherId: z.string().min(1), laneId: z.string().min(1), req: reqRef }),
  output: z.object({ sent: z.boolean(), unlanded: z.array(unlandedBranch), toIntegrate: z.array(toIntegrate) }),
});

/** Takes a project out of the registry; the repo and its documents are left alone. */
export const removeProjectRpc = defineRpc({
  name: "dispatch.remove-project",
  input: z.object({ projectId: z.string().min(1) }),
  output: z.object({ id: z.string(), name: z.string(), kept: z.array(z.string()) }),
});

export const syncRpc = defineRpc({
  name: "dispatch.sync",
  input: z.object({}),
  output: z.object({ written: z.array(z.string()), problems: z.array(z.string()) }),
});

const laneRef = { dispatcherId: z.string().min(1), laneId: z.string().min(1) };

/** The user corrects where a requirement stands. Written to the ledger's 阶段 line; the dispatcher reads it there. */
export const setStageRpc = defineRpc({
  name: "dispatch.set-stage",
  input: z.object({ ...laneRef, word: z.enum(STAGE_WORDS), req: reqRef }),
  output: z.object({ ok: z.boolean() }),
});

/** What 部署 would ship for each project of the lane: the landing branch's HEAD, and what is not merged into it yet. */
export const deployInfoRpc = defineRpc({
  name: "dispatch.deploy-info",
  input: z.object(laneRef),
  output: z.object({
    projects: z.array(
      z.object({
        key: z.string(),
        name: z.string(),
        landing: z.string().nullable(),
        /** What a deploy ships: the integration branch (dev) when the project has one, else the landing branch. */
        branch: z.string().nullable(),
        sha: z.string().nullable(),
        subject: z.string().nullable(),
        committedAt: z.string().nullable(),
        targets: z.array(z.string()),
      }),
    ),
    unlanded: z.array(unlandedBranch),
    toIntegrate: z.array(toIntegrate),
  }),
});

/** The user's 部署, with service and full SHA named, sent to the lane's dispatcher once it is idle. */
export const deployRpc = defineRpc({
  name: "dispatch.deploy",
  input: z.object({
    ...laneRef,
    projectKey: z.string().min(1),
    services: z.array(z.string().trim().min(1)).min(1),
    sha: z.string().trim().regex(/^[0-9a-f]{40}$/i, "要完整的 40 位 SHA"),
    migration: z.enum(["yes", "no", "unknown"]),
    req: reqRef,
  }),
  output: z.object({ queued: z.boolean() }),
});

/** One requirement in brief, for surfaces outside the page: sidebar rows, the panel beside a session. */
export const laneBrief = z.object({
  laneId: z.string(),
  dispatcherId: z.string(),
  agentId: z.string(),
  title: z.string(),
  stage: laneStage.nullable(),
  needs: z.array(z.object({ kind: z.string(), label: z.string(), tone: z.enum(["danger", "warning", "accent", "success"]) })),
});
export type LaneBrief = z.infer<typeof laneBrief>;

/** For the sidebar: how many requirements wait on the user, and each lane in brief. Cheaper than the overview. */
export const attentionRpc = defineRpc({
  name: "dispatch.attention",
  input: z.object({}),
  output: z.object({ waiting: z.number(), lanes: z.array(laneBrief) }),
});

/** Queues a new requirement while every lane, or its project's lanes, are taken. Same input as a new lane. */
export const enqueueRpc = defineRpc({
  name: "dispatch.enqueue",
  input: z.object({
    paths: z.array(z.string().min(1)).min(1),
    dispatcherId: z.string().min(1),
    task: z.string().optional(),
    acceptance: z.string().optional(),
    branches: z.record(z.string(), branchChoice).optional(),
    images: z
      .array(z.object({ name: z.string().optional(), mimeType: z.string().min(1), data: z.string().min(1) }))
      .optional(),
    /** Markdown files (a spec, notes, a bug report) attached to the task; text, UTF-8. Limits are checked on the server. */
    docs: z.array(z.object({ name: z.string().min(1), text: z.string() })).optional(),
    kind: z.enum(WORK_KINDS).optional(),
  }),
  output: z.object({ id: z.string(), position: z.number(), started: z.boolean() }),
});

export const queueActionRpc = defineRpc({
  name: "dispatch.queue-action",
  input: z.object({ id: z.string().min(1), action: z.enum(["cancel", "front", "retry"]) }),
  output: z.object({ ok: z.boolean() }),
});

/** 催一下: asks a quiet lane's dispatcher to pick up where it stopped. Only while it is idle. */
export const nudgeRpc = defineRpc({
  name: "dispatch.nudge",
  input: z.object({ dispatcherId: z.string().min(1), laneId: z.string().min(1) }),
  output: z.object({ sent: z.boolean() }),
});

/** 派审查: asks the dispatcher for the review a sensitive change needs before 合回. Only while it is idle. */
export const requestReviewRpc = defineRpc({
  name: "dispatch.request-review",
  input: z.object(laneRef),
  output: z.object({ sent: z.boolean() }),
});

/** 不用审查: the user decides the sensitive change the plugin found needs no review. Written to the ledger. */
export const waiveReviewRpc = defineRpc({
  name: "dispatch.waive-review",
  input: z.object(laneRef),
  output: z.object({ ok: z.boolean() }),
});

/** What 推送 would send for each project of the lane: its ship branch (dev, else the landing branch) against the remote. */
export const pushInfoRpc = defineRpc({
  name: "dispatch.push-info",
  input: z.object({ dispatcherId: z.string().min(1), laneId: z.string().min(1) }),
  output: z.object({
    projects: z.array(
      z.object({
        key: z.string(),
        name: z.string(),
        branch: z.string().nullable(),
        remote: z.string().nullable(),
        ahead: z.number(),
        behind: z.number(),
        commits: z.array(z.object({ sha: z.string(), subject: z.string() })),
        /** dev, main, master and the like: colleagues pull from it. */
        shared: z.boolean(),
        fetchError: z.string().nullable(),
      }),
    ),
    toIntegrate: z.array(toIntegrate),
  }),
});

/** 推送: the plugin pushes the project's ship branch to its remote, never forced. */
export const pushRpc = defineRpc({
  name: "dispatch.push",
  input: z.object({ dispatcherId: z.string().min(1), laneId: z.string().min(1), projectKey: z.string().min(1), req: reqRef }),
  output: z.object({ branch: z.string(), remote: z.string(), sha: z.string(), commits: z.number() }),
});
