/**
 * Watches workers without involving a model: each scan compares Paseo's running list with what was
 * running before, and only a real change wakes the dispatcher. The state is plain JSON so a pending
 * notice survives a plugin reload.
 */

export interface TurnOutcome {
  kind: "completed" | "failed" | "canceled";
  message?: string;
  at: string;
}

export interface WatchedWorker {
  provider: string;
  parentAgentId: string;
  title: string | null;
  lastActivityAt: string | null;
  stuckNotified: boolean;
  /** How the last turn ended, when the turn hook reported it. Status alone can't tell a cancel from a finish. */
  outcome: TurnOutcome | null;
  statusFailures: number;
  /** Known when the worker came through dispatch_work; its content rides along in the notice. */
  statusFile?: string | null;
}

/**
 * "reply" is not about a worker: it carries the user's answer from the page, sharing the queue's idle wait and delivery check.
 * "long" is about a worker still running: it has used more input tokens than a card should (codex-usage.ts).
 */
export type NoticeKind = "ended" | "interrupted" | "failed" | "stuck" | "gone" | "canceled" | "refused" | "reply" | "long";

export interface PendingNotice {
  workerId: string;
  title: string | null;
  provider: string;
  parentAgentId: string;
  kind: NoticeKind;
  detail: string | null;
  attempts: number;
  statusFile?: string | null;
  /** The last notice this worker will get for now, because it keeps finishing. */
  finalRepeat?: boolean;
  /** The turn was opened by the user typing to the worker, not by the dispatcher: not a delivery to check. */
  byUser?: boolean;
  /** Set on the last send attempt, so a retry can first check whether that attempt got through after all. */
  messageId?: string;
  /** When a reply was queued; it waits REPLY_BATCH_MS so answers given one after another go out together. */
  queuedAt?: number;
  /** When dispatch_work sent the worker out, if it did. */
  dispatchedAt?: number;
}

export interface WatchState {
  workers: Record<string, WatchedWorker>;
  notices: PendingNotice[];
  /** When each worker last finished a turn, to catch one that keeps waking up. */
  endings?: Record<string, number[]>;
  /**
   * What is known about a worker beyond its current turn. `workers` forgets a worker once its turn is reported, so
   * without this a rework round or a question from the user came back as a stranger: no title, no status file.
   */
  known?: Record<string, KnownWorker>;
  /** Status file path -> fingerprint of the content last put in a notice, so an unchanged file is not attached again. */
  sentStatus?: Record<string, string>;
}

export interface KnownWorker {
  title: string | null;
  statusFile: string | null;
  /** Turns already reported. */
  settled: number;
  at: number;
  /** When dispatch_work sent it out, to tell a status file written for this card from one left by an earlier card. */
  dispatchedAt?: number;
  /** The card's 点名文件, relative to the repository root, so a parallel card in the same lane can be checked against it. */
  files?: string[];
  /** Long-session alerts already sent: 1 past the limit, 2 past twice the limit. Rework is not sent back to such a session. */
  long?: number;
}

/** A week is far longer than any task card; older entries only grow the file. */
export const KNOWN_TTL_MS = 7 * 24 * 60 * 60_000;

export interface RunningWorker {
  id: string;
  provider: string;
  parentAgentId: string;
  title: string | null;
  lastActivityAt: string | null;
  turnStartedAt: string | null;
  /** The provider's own session id (Codex: the thread id), for reading what the session has cost. */
  sessionId?: string | null;
  createdAt?: string | null;
}

export interface NoticeTarget {
  key: string;
  /** The lane's current dispatcher, which is the successor if the parent has since handed off. */
  agentId: string;
  laneId: string;
  handoffPending: boolean;
}

export interface WatchIo {
  runningWorkers(): Promise<RunningWorker[]>;
  /** null when the worker no longer exists. Throws when that can't be determined right now. */
  workerStatus(id: string): Promise<{ status: string; lastError: string | null } | null>;
  /** The lane this parent works for; null when the parent is not a dispatcher, so the session is left alone. */
  findTarget(parentAgentId: string): Promise<NoticeTarget | null>;
  dispatcherStatus(agentId: string): Promise<string | null>;
  /**
   * Resolves once the dispatcher has started a turn on the message; throws when it didn't, so the notice stays
   * queued. `messageId` is recorded on the message in the dispatcher's timeline.
   */
  send(agentId: string, text: string, messageId: string): Promise<void>;
  /**
   * The worker's last reply, for telling a real finish from a turn the provider cut off: Cursor reports a dropped
   * connection as a completed turn whose reply is "Error: RetriableError: …". null when it can't be read.
   */
  lastReply?(workerId: string): Promise<string | null>;
  /** Whether the dispatcher already worked on this message: its timeline has replies in the turn the message opened. */
  answered?(agentId: string, messageId: string): Promise<boolean>;
  newMessageId(): string;
  /**
   * Whether the dispatcher already dealt with an answer: the items it ticked are no longer in the lane ledger
   * (moved to the decision record). Such an answer is dropped instead of arriving late and twice.
   */
  replyHandled?(laneAgentId: string, detail: string): Promise<boolean>;
  /** null when the file isn't there or can't be read. */
  readStatusFile(file: string): Promise<string | null>;
  /** When the status file was last written (epoch ms); null when it isn't there. */
  statusFileWrittenAt?(file: string): Promise<number | null>;
  /** The lane's open `- [ ]` decisions, so a finished card can close the ones it made moot. */
  openDecisions?(laneId: string): Promise<string[]>;
  /**
   * Who sent the message that opened the worker's last turn: "agent" when Paseo marks it as sent by another session
   * (the dispatcher, a launch), "user" when someone typed it. null when it can't be read.
   */
  turnOpener?(workerId: string): Promise<"agent" | "user" | null>;
  /** Input tokens a running worker has used so far; null when its provider doesn't tell (only Codex does today). */
  workerUsage?(worker: RunningWorker): Promise<{ inputTokens: number } | null>;
  /** Input tokens past which a worker gets the long-session alert; LONG_SESSION_TOKENS when not set. */
  longSessionTokens?: number;
  /** Appends to the lane's event timeline, which the page shows and which survives reloads. */
  event?(parentAgentId: string, event: { kind: NoticeKind; workerId: string; title: string | null; detail: string | null; provider?: string }): void;
  log(line: string): void;
  now(): number;
}

export const SCAN_MS = 15_000;
export const STUCK_MS = 60 * 60_000;
export const MAX_SEND_ATTEMPTS = 5;
export const REPLY_BATCH_MS = 20_000;
export const MAX_STATUS_FAILURES = 4;
/** §5 caps a status file at about 40 lines, so anything longer is left for the dispatcher to open. */
export const MAX_INLINE_STATUS = 3_000;
/**
 * A worker that keeps finishing wakes the dispatcher each time, and if the dispatcher answers, the two pay for a loop.
 * Rework finishing a few times in half an hour is normal; more than that gets one warning, then silence.
 */
export const MAX_ENDED_NOTICES = 3;
/** A status file over MAX_INLINE_STATUS still gets its opening (the conclusion comes first) attached, this long. */
export const STATUS_HEAD = 1_200;
/**
 * A worker past this many input tokens (cached ones included) gets one alert, and one more at twice it: the few
 * sessions past it take a large share of the quota. `limits.longSessionTokens` in the registry overrides it.
 */
export const LONG_SESSION_TOKENS = 8_000_000;

/** Cheap content fingerprint; collisions only mean one repeat notice carries the file again. */
export function fingerprint(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
  return `${text.length}:${hash}`;
}

/** The opening of a long status file, cut at a line end. */
export function statusHead(content: string): string {
  const cut = content.slice(0, STATUS_HEAD);
  const end = cut.lastIndexOf("\n");
  return (end > STATUS_HEAD / 2 ? cut.slice(0, end) : cut).trim();
}
export const REPEAT_WINDOW_MS = 30 * 60_000;

const BUSY = new Set(["initializing", "running"]);
/** "error" often means the model was briefly unavailable (503, no capacity). The message wakes it; dropping loses the news. */
const SENDABLE = new Set(["idle", "closed", "error"]);

export function emptyWatch(): WatchState {
  return { workers: {}, notices: [] };
}

function name(notice: { workerId: string; title: string | null; provider: string }): string {
  return `${notice.title ? `「${notice.title}」` : ""}${notice.workerId}（${notice.provider}）`;
}

function describe(notice: PendingNotice): string {
  switch (notice.kind) {
    case "ended":
      return notice.byUser
        ? "本轮已结束。这一轮是用户直接发消息给它触发的，不是你派的活：看它答了什么，影响台账的再更新，不当成交付核验"
        : "本轮已结束";
    case "interrupted":
      return `被网络或服务中断，这一轮没做完（${(notice.detail ?? "").slice(0, 200)}）。直接给它发消息让它接着做，不用重派`;
    case "failed":
      return `失败：${(notice.detail ?? "原因未知").slice(0, 300)}`;
    case "stuck":
      return "疑似卡死，约 60 分钟没有活动";
    case "gone":
      return "会话已不存在";
    case "canceled":
      return "部署卡被取消。取消只结束本机进程，它经 ssh 在服务器上启动的脚本可能还在跑。先派部署角色只读核对：目标服务的镜像、启动时间、环境变量，以及服务器上残留的部署进程（ps）。按实际线上状态决定下一步，不要当作什么都没发生";
    case "refused":
      return (
        "插件已停掉并归档：它不是 dispatch_work 派的（create_agent 或 paseo run 开的，手工派），绕过了角色候选、审查档位和短审。" +
        "worktree 里的改动还在。不要再手工开会话，换模型、复制插件标签都不行；用 dispatch_work 派，它拒派（备选都不可用）就排队等额度，" +
        "或在台账「待用户拍板」写明哪张卡卡在哪个角色、等哪家额度，结束本轮等用户。用户点名要的模型填任务卡 userModel（原样抄原话）。" +
        "台账里插件写的【手工派】条目只能由用户勾掉，你不要改"
      );
    case "reply":
      return notice.detail ?? "";
    case "long":
      return (
        `还在跑，${notice.detail ?? "累计输入已过长会话线"}。会话越长每次调用越贵：每次调用都把整段上下文重发一遍。` +
        "不要打断它这一轮，也不要再往这个会话里加活：这一轮结束后，返修、补充一律派新卡（插件放行，不算这一轮多派的卡），新会话从小上下文开始。" +
        "这张卡要是看起来还远没做完（状态文件没写、任务清单还剩一大半），等它这一轮结束后发消息让它把做完的部分提交、写状态文件收尾，剩下的拆成新卡派；不用回报用户"
      );
  }
}

/** 12,345,678 → "1235 万". */
function tenThousands(tokens: number): string {
  return `${Math.round(tokens / 10_000)} 万`;
}

/** A worker that failed after writing its status file usually did the work: the session broke on the way out. */
function writtenNote(writtenAt: number): string {
  const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }).format(writtenAt);
  return `。不过状态文件是派出后（${clock}）写的，活很可能已经做完、只是收尾时会话断了：先按状态文件核对（SHA、命令原文、退出码、通过数），齐了就照常验收，不用重派；缺了再按第 10 节处理`;
}

function noticeLine(
  notice: PendingNotice,
  statuses: ReadonlyMap<string, string>,
  written: ReadonlyMap<string, number>,
  sent: Readonly<Record<string, string>> = {},
): string {
  const warning = notice.finalRepeat
    ? `。30 分钟内已结束 ${MAX_ENDED_NOTICES} 次，之后不再通知。不要再给它发消息；已验收的不用再管，反复醒来不是你发的就报告用户`
    : "";
  // Only dispatch_work records a status file, so this worker was dispatched on this lane by the plugin itself.
  const origin = notice.statusFile ? "（本线 dispatch_work 派出，插件已核对归属）" : "";
  const writtenAt = notice.kind === "failed" || notice.kind === "interrupted" ? written.get(notice.workerId) : undefined;
  const line = `- ${name(notice)}${origin}：${describe(notice)}${writtenAt ? writtenNote(writtenAt) : ""}${warning}`;
  const content = notice.statusFile ? statuses.get(notice.statusFile) : undefined;
  // A long-session alert is about a worker still running: its status file is not the report yet.
  if (!content || !notice.statusFile || notice.kind === "long") return line;
  const sentBefore = sent[notice.statusFile];
  if (sentBefore !== undefined && sentBefore === fingerprint(content))
    return `${line}\n  状态文件 ${notice.statusFile} 自上次通知后没有更新，内容与上次相同，不再重复附上`;
  if (content.length > MAX_INLINE_STATUS)
    return `${line}\n  状态文件 ${notice.statusFile}（全文 ${[...content].length} 字，只附开头的结论；要看细节再读全文）：\n${statusHead(content)}`;
  return `${line}\n  状态文件 ${notice.statusFile}（内容已附，不用再读）：\n${content.trim()}`;
}

export const MAX_LISTED_DECISIONS = 8;

function staleDecisionPart(workers: PendingNotice[], all: readonly string[]): string[] {
  // 【手工派】 items are the user's to close: they are not offered to the dispatcher as maybe moot.
  const open = all.filter((text) => !text.includes("【手工派】"));
  if (open.length === 0 || !workers.some((notice) => notice.kind === "ended" || notice.kind === "failed" || notice.kind === "canceled"))
    return [];
  const clip = (text: string) => (text.length > 80 ? `${text.slice(0, 80)}…` : text);
  return [
    "",
    `本线还有 ${open.length} 条待拍板没收口：`,
    ...open.slice(0, MAX_LISTED_DECISIONS).map((text) => `- ${clip(text)}`),
    ...(open.length > MAX_LISTED_DECISIONS ? [`- …另 ${open.length - MAX_LISTED_DECISIONS} 条见台账`] : []),
    "这次的结果让哪条不再需要，就在台账改成 `- [x] … → 已过时：原因`，免得用户在页面上还看到它；还需要的不动。",
  ];
}

export function noticeText(
  notices: PendingNotice[],
  statuses: ReadonlyMap<string, string> = new Map(),
  openDecisions: readonly string[] = [],
  /** Workers whose status file was written after they were dispatched, and when. */
  written: ReadonlyMap<string, number> = new Map(),
  /** Status file path -> fingerprint of what the dispatcher was last sent. */
  sent: Readonly<Record<string, string>> = {},
): string {
  const replies = notices.filter((notice) => notice.kind === "reply");
  const workers = notices.filter((notice) => notice.kind !== "reply");
  const automatic = (notice: PendingNotice) => (notice.detail ?? "").includes("自动答复：");
  const header = replies.every(automatic)
    ? "【待拍板超时，插件已自动按推荐答复】"
    : replies.some(automatic)
      ? "【待拍板答复：有用户在页面答复的，也有超时自动答复的，按每条注明的来源区分】"
      : "【用户在调度员页面拍板】";
  const replyPart = replies.length
    ? [
        header,
        ...replies.map((notice) => notice.detail ?? ""),
        "插件已在本线台账把这些条目标成 [x] 并写上答复。按答复继续；拍完的按第 13 节整理进决策记录。",
      ]
    : [];
  if (workers.length === 0) return replyPart.join("\n");
  return [
    ...(replyPart.length ? [...replyPart, ""] : []),
    "【执行会话状态通知】",
    ...workers.map((notice) => noticeLine(notice, statuses, written, sent)),
    "标了「本线 dispatch_work 派出」的属于本线，台账里没有就补上，照常核验。其余的先确认在本线台账里，不在就回报用户，不要接管。",
    "被中断：发消息让它接着做，不重派、不算返修次数。已结束：看状态文件，按第 8 节核验后派下一步。失败、不存在或状态文件缺字段：按第 10 节处理或报阻塞。疑似卡死：按第 6 节看末尾几行再判断。不自己排查。",
    ...staleDecisionPart(workers, openDecisions),
  ].join("\n");
}

/** For failed or cut-off workers from dispatch_work: whether their status file was written after they went out. */
async function writtenSinceDispatch(notices: PendingNotice[], io: WatchIo): Promise<Map<string, number>> {
  const written = new Map<string, number>();
  if (!io.statusFileWrittenAt) return written;
  for (const notice of notices) {
    if ((notice.kind !== "failed" && notice.kind !== "interrupted") || !notice.statusFile || !notice.dispatchedAt) continue;
    const at = await io.statusFileWrittenAt(notice.statusFile).catch(() => null);
    if (at !== null && at > notice.dispatchedAt) written.set(notice.workerId, at);
  }
  return written;
}

async function readStatuses(notices: PendingNotice[], io: WatchIo): Promise<Map<string, string>> {
  const statuses = new Map<string, string>();
  for (const { statusFile } of notices) {
    if (!statusFile || statuses.has(statusFile)) continue;
    try {
      const content = await io.readStatusFile(statusFile);
      if (content) statuses.set(statusFile, content);
    } catch {
      // The dispatcher can still open the file itself; a notice must not fail because of this.
    }
  }
  return statuses;
}

function remember(state: WatchState, id: string, patch: Partial<KnownWorker>, io: WatchIo): KnownWorker {
  const known = Object.fromEntries(
    Object.entries(state.known ?? {}).filter(([, entry]) => io.now() - entry.at < KNOWN_TTL_MS),
  );
  const prior: KnownWorker | undefined = known[id];
  // An unknown title or status file in a later turn must not erase what an earlier one learned.
  const learned = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== null && value !== undefined));
  const entry: KnownWorker = { ...(prior ?? { title: null, statusFile: null, settled: 0 }), ...learned, at: io.now() };
  state.known = { ...known, [id]: entry };
  return entry;
}

/** Fills in what an earlier turn taught about a worker the watch is meeting again. */
function recall(state: WatchState, id: string, worker: WatchedWorker): void {
  const known = state.known?.[id];
  if (!known) return;
  worker.title ??= known.title;
  worker.statusFile ??= known.statusFile;
}

/** Remembers where a worker from dispatch_work reports, so the notice can carry the report. */
export function recordDispatched(
  state: WatchState,
  worker: { id: string; provider: string; parentAgentId: string; title: string; statusFile: string; files?: string[] },
  io: WatchIo,
): void {
  remember(
    state,
    worker.id,
    { title: worker.title, statusFile: worker.statusFile, dispatchedAt: io.now(), files: worker.files?.length ? worker.files : undefined },
    io,
  );
  const known = state.workers[worker.id];
  if (known) known.statusFile = worker.statusFile;
  else {
    state.workers[worker.id] = {
      provider: worker.provider,
      parentAgentId: worker.parentAgentId,
      title: worker.title,
      lastActivityAt: null,
      stuckNotified: false,
      outcome: null,
      statusFailures: 0,
      statusFile: worker.statusFile,
    };
    io.log(`跟踪 ${worker.id}（${worker.provider}），来自 dispatch_work`);
  }
}

/** Tells the lane's dispatcher that a session it started around dispatch_work was stopped (hand-launch.ts). */
export function queueRefused(
  state: WatchState,
  worker: { id: string; title: string | null; provider: string; parentAgentId: string },
  io: WatchIo,
): void {
  delete state.workers[worker.id];
  state.notices.push({
    workerId: worker.id,
    title: worker.title,
    provider: worker.provider,
    parentAgentId: worker.parentAgentId,
    kind: "refused",
    detail: null,
    attempts: 0,
  });
  io.log(`待通知 refused ${worker.provider} worker=${worker.id}`);
}

/** Queues the user's answer for a lane; it goes out with the next delivery, once the dispatcher is idle. */
export function queueReply(state: WatchState, reply: { laneAgentId: string; text: string }, io: WatchIo): void {
  state.notices.push({
    workerId: `reply-${io.newMessageId()}`,
    title: null,
    provider: "",
    parentAgentId: reply.laneAgentId,
    kind: "reply",
    detail: reply.text,
    attempts: 0,
    queuedAt: io.now(),
  });
  io.log(`待送答复 lane-agent=${reply.laneAgentId}`);
}

/** The turn hook sees a worker the instant it stops, including one too short-lived for any scan to catch. */
export async function recordTurnEnd(
  state: WatchState,
  event: { workerId: string; parentAgentId: string | null; provider: string; outcome: Omit<TurnOutcome, "at"> },
  io: WatchIo,
): Promise<void> {
  if (!event.parentAgentId || !(await io.findTarget(event.parentAgentId))) return;
  const outcome = { ...event.outcome, at: new Date(io.now()).toISOString() };
  const known = state.workers[event.workerId];
  if (known) known.outcome = outcome;
  else {
    state.workers[event.workerId] = {
      provider: event.provider,
      parentAgentId: event.parentAgentId,
      title: null,
      lastActivityAt: null,
      stuckNotified: false,
      outcome,
      statusFailures: 0,
    };
    recall(state, event.workerId, state.workers[event.workerId]);
    io.log(`跟踪 ${event.workerId}（${event.provider}），来自轮次结束钩子`);
  }
  io.log(`钩子 ${event.provider} ${event.outcome.kind} worker=${event.workerId}`);
}

function queue(
  state: WatchState,
  id: string,
  worker: WatchedWorker,
  kind: NoticeKind,
  detail: string | null,
  io: WatchIo,
  byUser = false,
) {
  if (kind !== "reply") io.event?.(worker.parentAgentId, { kind, workerId: id, title: worker.title, detail, provider: worker.provider });
  let finalRepeat = false;
  // One undelivered 「ended」 already tells the dispatcher this worker finished; a second adds nothing.
  if (kind === "ended" && state.notices.some((notice) => notice.workerId === id && notice.kind === "ended" && !notice.messageId))
    return io.log(`合并通知：${id} 已有一条没送出的结束通知`);
  if (kind === "ended") {
    const endings: Record<string, number[]> = {};
    for (const [other, times] of Object.entries(state.endings ?? {})) {
      const live = times.filter((at) => io.now() - at < REPEAT_WINDOW_MS);
      if (live.length > 0) endings[other] = live;
    }
    const recent = [...(endings[id] ?? []), io.now()];
    endings[id] = recent;
    state.endings = endings;
    if (recent.length > MAX_ENDED_NOTICES) return io.log(`不通知：${id} 30 分钟内已结束 ${recent.length} 次`);
    finalRepeat = recent.length === MAX_ENDED_NOTICES;
  }
  state.notices.push({
    workerId: id,
    title: worker.title,
    provider: worker.provider,
    parentAgentId: worker.parentAgentId,
    kind,
    detail,
    attempts: 0,
    statusFile: worker.statusFile ?? null,
    ...(state.known?.[id]?.dispatchedAt ? { dispatchedAt: state.known[id].dispatchedAt } : {}),
    ...(finalRepeat ? { finalRepeat } : {}),
    ...(byUser ? { byUser } : {}),
  });
  io.log(`待通知 ${kind} ${worker.provider} worker=${id}`);
}

function updateRunning(state: WatchState, running: RunningWorker, io: WatchIo): void {
  const known = state.workers[running.id];
  if (!known) {
    state.workers[running.id] = {
      provider: running.provider,
      parentAgentId: running.parentAgentId,
      title: running.title,
      lastActivityAt: running.lastActivityAt,
      stuckNotified: false,
      outcome: null,
      statusFailures: 0,
    };
    recall(state, running.id, state.workers[running.id]);
    io.log(`跟踪 ${running.id}（${running.provider}）`);
    return;
  }
  known.title = running.title ?? known.title;
  known.statusFailures = 0;
  // A turn started after the recorded outcome means the worker was sent back to work, so that outcome is stale.
  if (known.outcome && running.turnStartedAt && Date.parse(running.turnStartedAt) > Date.parse(known.outcome.at))
    known.outcome = null;
  if (running.lastActivityAt !== known.lastActivityAt) {
    known.lastActivityAt = running.lastActivityAt;
    known.stuckNotified = false;
  }
  const since = Date.parse(known.lastActivityAt ?? "");
  if (!known.stuckNotified && Number.isFinite(since) && io.now() - since >= STUCK_MS) {
    known.stuckNotified = true;
    queue(state, running.id, known, "stuck", null, io);
  }
}

/**
 * A "completed" turn whose last reply is a provider error. Retriable ones (dropped connection, canceled stream,
 * TLS) only need a nudge to carry on; any other error is a failure.
 */
/** Deploy cards are titled by role, e.g. 「部署-api-1a2b3c4d-billing」 or "deploy-api-1a2b3c4d". */
export function isDeployWorker(title: string | null | undefined): boolean {
  return typeof title === "string" && /^(部署|deploy)/i.test(title);
}

export function endedWithError(reply: string | null): { kind: "interrupted" | "failed"; detail: string } | null {
  const line = reply?.trim().split("\n")[0]?.trim() ?? "";
  // Antigravity ends the turn with "⚠ Individual quota reached … Resets in 128h…" and no "Error:"; read as a finished
  // card, the account never cools down and the same card keeps going to it.
  const bare = line.replace(/^[\s\u26a0\ufe0f]+/u, "");
  if (/^(?:individual\s+)?quota\s+(?:reached|exceeded|exhausted)\b/i.test(bare)) return { kind: "failed", detail: bare };
  if (!/^Error:/i.test(line)) return null;
  const detail = line.replace(/^Error:\s*/i, "");
  return { kind: /RetriableError/i.test(detail) ? "interrupted" : "failed", detail };
}

async function settleStopped(state: WatchState, id: string, worker: WatchedWorker, io: WatchIo): Promise<void> {
  let result: Awaited<ReturnType<WatchIo["workerStatus"]>>;
  try {
    result = await io.workerStatus(id);
  } catch (error) {
    worker.statusFailures += 1;
    if (worker.statusFailures < MAX_STATUS_FAILURES) return;
    io.log(`连续查不到 ${id} 的状态，按不存在处理：${(error as Error).message}`);
    result = null;
  }
  if (result && BUSY.has(result.status)) return;
  delete state.workers[id];
  const before = remember(state, id, { title: worker.title, statusFile: worker.statusFile ?? null }, io);
  remember(state, id, { settled: before.settled + 1 }, io);
  if (worker.outcome?.kind === "canceled" && !isDeployWorker(worker.title)) {
    io.event?.(worker.parentAgentId, { kind: "canceled", workerId: id, title: worker.title, detail: null });
  }
  if (worker.outcome?.kind === "canceled") {
    if (isDeployWorker(worker.title)) return queue(state, id, worker, "canceled", null, io);
    return io.log(`不通知：${id} 被取消`);
  }
  if (!result) return queue(state, id, worker, "gone", null, io);
  if (result.status === "archived") return io.log(`不通知：${id} 已归档`);
  if (worker.outcome?.kind === "failed") return queue(state, id, worker, "failed", worker.outcome.message ?? null, io);
  if (worker.outcome?.kind === "completed") {
    const cutOff = endedWithError(io.lastReply ? await io.lastReply(id).catch(() => null) : null);
    if (cutOff) return queue(state, id, worker, cutOff.kind, cutOff.detail, io);
    // A first turn is always the launch. Later ones come from the dispatcher (rework) or from the user typing to it.
    const opener = before.settled > 0 && io.turnOpener ? await io.turnOpener(id).catch(() => null) : null;
    return queue(state, id, worker, "ended", null, io, opener === "user");
  }
  if (result.status === "error" || result.lastError) return queue(state, id, worker, "failed", result.lastError, io);
  queue(state, id, worker, "ended", null, io);
}

async function deliverNotices(state: WatchState, io: WatchIo): Promise<void> {
  const byLane = new Map<string, { target: NoticeTarget; notices: PendingNotice[] }>();
  for (const notice of [...state.notices]) {
    const target = await io.findTarget(notice.parentAgentId);
    const drop = (reason: string) => {
      state.notices.splice(state.notices.indexOf(notice), 1);
      io.log(`未发送 ${notice.workerId}：${reason}`);
    };
    if (notice.kind === "reply" && io.replyHandled && (await io.replyHandled(notice.parentAgentId, notice.detail ?? "").catch(() => false))) {
      drop("调度员已在台账里处理过这条答复");
      continue;
    }
    if (!target) drop("会话线已不在");
    // A dispatcher that has handed off must not be woken to carry on; its successor checks the ledger.
    else if (target.handoffPending) drop("会话线换班中");
    else {
      const group = byLane.get(target.key) ?? { target, notices: [] };
      group.notices.push(notice);
      byLane.set(target.key, group);
    }
  }
  for (let { target, notices } of byLane.values()) {
    const status = await io.dispatcherStatus(target.agentId);
    if (status && BUSY.has(status)) continue;
    // An answer just given may be followed by more; wait so they reach the dispatcher as one message.
    if (notices.some((notice) => notice.kind === "reply" && io.now() - (notice.queuedAt ?? 0) < REPLY_BATCH_MS)) continue;
    const ids = () => notices.map((notice) => notice.workerId).join(",");
    const remove = () => {
      state.notices = state.notices.filter((notice) => !notices.includes(notice));
    };
    if (!status || !SENDABLE.has(status)) {
      remove();
      io.log(`未发送 ${ids()}：调度员状态 ${status ?? "不存在"}`);
      continue;
    }
    // A send reported as failed may still have been worked on (Paseo can report an error while the turn runs).
    // Those are done; resending would only make the dispatcher handle them twice.
    const delivered: PendingNotice[] = [];
    if (io.answered) {
      for (const messageId of new Set(notices.flatMap((notice) => (notice.messageId ? [notice.messageId] : [])))) {
        const yes = await io.answered(target.agentId, messageId).catch(() => false);
        if (yes) delivered.push(...notices.filter((notice) => notice.messageId === messageId));
      }
    }
    if (delivered.length > 0) {
      state.notices = state.notices.filter((notice) => !delivered.includes(notice));
      io.log(`已送到（重发前核对）${target.agentId}：${delivered.map((notice) => notice.workerId).join(",")}`);
    }
    const pending = notices.filter((notice) => !delivered.includes(notice));
    if (pending.length === 0) continue;
    notices = pending;
    const messageId = io.newMessageId();
    for (const notice of notices) notice.messageId = messageId;
    try {
      const open = (await io.openDecisions?.(target.laneId).catch(() => [])) ?? [];
      const statuses = await readStatuses(notices, io);
      const text = noticeText(notices, statuses, open, await writtenSinceDispatch(notices, io), state.sentStatus ?? {});
      await io.send(target.agentId, text, messageId);
      for (const [file, content] of statuses) (state.sentStatus ??= {})[file] = fingerprint(content);
      remove();
      io.log(`已通知 ${target.agentId} lane=${target.laneId}：${ids()}`);
    } catch (error) {
      for (const notice of notices) notice.attempts += 1;
      if (notices[0].attempts >= MAX_SEND_ATTEMPTS) {
        remove();
        io.log(`放弃通知 ${ids()}，交给心跳：${(error as Error).message}`);
      } else io.log(`发送失败，下次重试 ${ids()}：${(error as Error).message}`);
    }
  }
}

/**
 * Alerts the dispatcher once when a running worker passes the long-session limit, and once more at twice it. The level
 * is kept with what is known about the worker, so a later turn (rework sent back to it) does not repeat an alert.
 */
async function checkLong(state: WatchState, running: RunningWorker, io: WatchIo): Promise<void> {
  if (!io.workerUsage) return;
  const usage = await io.workerUsage(running).catch(() => null);
  if (!usage) return;
  const limit = io.longSessionTokens ?? LONG_SESSION_TOKENS;
  const level = usage.inputTokens >= 2 * limit ? 2 : usage.inputTokens >= limit ? 1 : 0;
  if (level <= (state.known?.[running.id]?.long ?? 0)) return;
  remember(state, running.id, { long: level }, io);
  const worker = state.workers[running.id];
  if (!worker) return;
  const over = level === 2 ? `，已是长会话线（${tenThousands(limit)}）的两倍` : `，过了长会话线（${tenThousands(limit)}）`;
  queue(state, running.id, worker, "long", `累计输入 ${tenThousands(usage.inputTokens)} token（含缓存）${over}`, io);
}

/** Workers that got a long-session alert: rework for their card goes to a new session, not back to them. */
export function longWorkers(state: WatchState): Set<string> {
  return new Set(Object.entries(state.known ?? {}).flatMap(([id, known]) => ((known.long ?? 0) > 0 ? [id] : [])));
}

/** One pass. If the running list can't be read this throws before changing anything, so no worker is reported as ended by mistake. */
export async function scanWorkers(state: WatchState, io: WatchIo): Promise<void> {
  const running = await io.runningWorkers();
  const seen = new Set<string>();
  for (const worker of running) {
    if (!(await io.findTarget(worker.parentAgentId))) continue;
    seen.add(worker.id);
    updateRunning(state, worker, io);
    await checkLong(state, worker, io);
  }
  for (const [id, worker] of Object.entries(state.workers)) {
    if (!seen.has(id)) await settleStopped(state, id, worker, io);
  }
  await deliverNotices(state, io);
}
