// Admission control for dispatch_work. A dispatcher that counts running sessions from its rules stops at a number the
// plugin may never have enforced, and a rejected card meant ending the turn and retrying later. Now a card that does not fit waits here, and the plugin starts it when room opens.
// Everything below is pure: the caller reads Paseo, runs the launch and writes the file.

import { z } from "zod";

export interface QueueLimits {
  agents: number;
  claudeAgents: number;
}

/** What is running right now, as far as admission cares. */
export interface RunningFacts {
  total: number;
  claude: number;
  /** Canonical cwd -> title of the card writing there. Read-only workers are not in it. */
  writers: ReadonlyMap<string, string>;
}

/** What a card needs from the pool, known before it starts. */
export interface Slot {
  /** Provider family the card would run on (claude, codex, …). */
  family: string;
  /** The card's target directory, resolved; it may not exist yet (the worktree is cut at start). */
  cwd: string;
  /** False for read-only cards: they share a directory with a writer. */
  writes: boolean;
  title: string;
}

export interface QueuedCard<C = unknown> extends Slot {
  id: string;
  laneId: string;
  dispatcherId: string;
  role: string;
  queuedAt: number;
  /** Why it was last found waiting, for the dispatcher and the page. */
  waiting: string;
  /**
   * Every candidate model was out of quota or cooling down: the card is tried again from this time (epoch ms), the
   * earliest reset among them, by the plugin's minute check, so a lane does not sit idle after a reset with nothing
   * to wake it.
   */
  notBefore?: number;
  card: C;
}

/** Reasons this card cannot start now; empty means it can. */
export function blockedBy(slot: Slot, facts: RunningFacts, limits: QueueLimits): string[] {
  const reasons: string[] = [];
  if (facts.total >= limits.agents) reasons.push(`总名额（在跑 ${facts.total}/${limits.agents}）`);
  if (slot.family === "claude" && facts.claude >= limits.claudeAgents)
    reasons.push(`Claude 名额（在跑 ${facts.claude}/${limits.claudeAgents}）`);
  const writer = slot.writes ? facts.writers.get(slot.cwd) : undefined;
  if (writer !== undefined) reasons.push(`同一 worktree ${slot.cwd} 上的「${writer}」跑完`);
  return reasons;
}

export interface StartPlan<C> {
  start: QueuedCard<C>[];
  /** Entry id -> why it still waits. */
  waiting: Map<string, string>;
}

/**
 * First in, first out. Each card that can start takes its slot before the next is judged, so two cards never fight over
 * the last place. A card that cannot start is skipped, not a wall: later cards on other directories still go. A later
 * writer on the same directory as a waiting writer does wait, though: cards cut for one worktree run in the order sent.
 */
export function planStarts<C>(queue: readonly QueuedCard<C>[], facts: RunningFacts, limits: QueueLimits, now: number = Date.now()): StartPlan<C> {
  const sim = { total: facts.total, claude: facts.claude, writers: new Map(facts.writers) };
  const held = new Map<string, string>();
  const start: QueuedCard<C>[] = [];
  const waiting = new Map<string, string>();
  for (const entry of queue) {
    const reasons = blockedBy(entry, sim, limits);
    if (entry.notBefore && entry.notBefore > now) reasons.push(quotaWait(entry.notBefore));
    const ahead = entry.writes ? held.get(entry.cwd) : undefined;
    if (ahead !== undefined && !reasons.some((reason) => reason.startsWith("同一 worktree")))
      reasons.push(`同一 worktree ${entry.cwd} 上排在前面的「${ahead}」先派`);
    if (reasons.length > 0) {
      waiting.set(entry.id, reasons.join("、"));
      if (entry.writes && !held.has(entry.cwd)) held.set(entry.cwd, entry.title);
      continue;
    }
    start.push(entry);
    sim.total += 1;
    if (entry.family === "claude") sim.claude += 1;
    if (entry.writes) sim.writers.set(entry.cwd, entry.title);
  }
  return { start, waiting };
}

export interface Admission {
  admit: boolean;
  /** Why it waits, when it does. */
  waiting: string;
  /** 1-based place in the whole queue once added; 0 when admitted. */
  position: number;
}

/**
 * A new card goes behind everything already queued, so it starts at once only when the plan, with it at the back,
 * starts it too.
 */
export function admission<C>(queue: readonly QueuedCard<C>[], entry: QueuedCard<C>, facts: RunningFacts, limits: QueueLimits, now: number = Date.now()): Admission {
  const plan = planStarts([...queue, entry], facts, limits, now);
  if (plan.start.some((item) => item.id === entry.id)) return { admit: true, waiting: "", position: 0 };
  return { admit: false, waiting: plan.waiting.get(entry.id) ?? "", position: queue.length + 1 };
}

/** The same card title already queued in this lane; a card that is running with that title is the caller's to check. */
export function queuedDuplicate<C>(queue: readonly QueuedCard<C>[], laneId: string, title: string, exceptId?: string): QueuedCard<C> | null {
  const wanted = title.trim();
  return queue.find((item) => item.laneId === laneId && item.id !== exceptId && item.title.trim() === wanted) ?? null;
}

export const withoutCard = <C>(queue: readonly QueuedCard<C>[], id: string): QueuedCard<C>[] => queue.filter((item) => item.id !== id);

export function dropLane<C>(queue: readonly QueuedCard<C>[], laneId: string): { queue: QueuedCard<C>[]; dropped: QueuedCard<C>[] } {
  return { queue: queue.filter((item) => item.laneId !== laneId), dropped: queue.filter((item) => item.laneId === laneId) };
}

export interface CancelWanted {
  id?: string;
  title?: string;
  all?: boolean;
}

/** The lane's queued cards a cancel names. Another lane's cards are never matched. */
export function cancelTargets<C>(queue: readonly QueuedCard<C>[], laneId: string, wanted: CancelWanted): QueuedCard<C>[] {
  const mine = queue.filter((item) => item.laneId === laneId);
  if (wanted.all) return mine;
  const id = wanted.id?.trim();
  const title = wanted.title?.trim();
  return mine.filter((item) => (id ? item.id === id || item.id.startsWith(id) : false) || (title ? item.title.trim() === title : false));
}

export type Outcome =
  | { kind: "started"; agentId: string; summary: string }
  | { kind: "blocked"; reason: string; retryAt?: number | null }
  | { kind: "failed"; reason: string };

/** Local wall clock, as the dispatcher and the user read it. */
const clock = (ms: number) =>
  new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(ms);

/** Why a card waits for quota, with the time it is tried again. */
export function quotaWait(notBefore: number): string {
  return `候选模型额度（${clock(notBefore)} 后插件自动续派）`;
}

/** True when some card waiting for quota has reached its time: the minute check then drains the queue. */
export function dueForRetry<C>(queue: readonly QueuedCard<C>[], now: number): boolean {
  return queue.some((item) => item.notBefore !== undefined && item.notBefore <= now);
}

/**
 * What a start attempt does to the queue, and what the dispatcher is told. A started or failed card leaves the queue
 * (a failed one is dropped, not retried: whatever refused it will refuse it again). A blocked one stays, with the
 * reason it was last seen waiting.
 */
export function settle<C>(
  queue: readonly QueuedCard<C>[],
  id: string,
  outcome: Outcome,
): { queue: QueuedCard<C>[]; notice: string | null } {
  const entry = queue.find((item) => item.id === id);
  if (!entry) return { queue: [...queue], notice: null };
  if (outcome.kind === "blocked")
    return {
      queue: queue.map((item) => {
        if (item.id !== id) return item;
        // Still out of quota: wait for the new reset. Blocked for room instead: quota is back, drop the time.
        const { notBefore: _old, ...rest } = item;
        return outcome.retryAt ? { ...rest, waiting: outcome.reason, notBefore: outcome.retryAt } : { ...rest, waiting: outcome.reason };
      }),
      notice: null,
    };
  const rest = withoutCard(queue, id);
  if (outcome.kind === "started")
    return { queue: rest, notice: `排队的卡「${entry.title}」已派出（会话 ${outcome.agentId}）。${outcome.summary}结果照常由插件回给你，不用再派。` };
  return {
    queue: rest,
    notice: `排队的卡「${entry.title}」轮到它时没能派出，已从队列拿掉：${outcome.reason}\n要继续做请改好后重新 dispatch_work。`,
  };
}

/** The repository a card's directory belongs to: a `.worktrees/<name>` path points back at the checkout it hangs off. */
export function repoRootOf(cwd: string): string {
  const marker = cwd.indexOf("/.worktrees/");
  return (marker >= 0 ? cwd.slice(0, marker) : cwd).replace(/\/+$/, "");
}

/**
 * The line dispatch_work returns when a card is queued instead of started. A card that waits only because another
 * writer holds its directory is told how to run alongside it: its own worktree, when the two touch different files.
 */
export function queuedText<C extends { cwd?: string }>(
  entry: QueuedCard<C>,
  position: number,
  ahead: number,
  tempWorktrees?: number,
): string {
  const sameDirectory = entry.writes && entry.waiting.includes("同一 worktree");
  if (entry.notBefore)
    return [
      `角色的候选模型额度都用完了，卡已排队第 ${position} 位（队列编号 ${entry.id}）：${entry.waiting}。`,
      `插件在 ${clock(entry.notBefore)}（最早的重置时间）起自动再派，派出和结果照常通知你。`,
      "现在结束本轮，不要重派、不要换候选以外的模型、不要建心跳，也不用让用户来叫；要撤销用 cancel_queued_work。不依赖这张卡的其他卡照常派。",
    ].join("\n");
  const lines = [
    `已排队第 ${position} 位（前面还有 ${ahead} 张），没有立刻派出：等${entry.waiting}。队列编号 ${entry.id}。`,
    "插件在名额或同一 worktree 空出来时会自己派出（那时才开 worktree，从当时的收口分支开），并把派出和结果照常通知你；这张卡现在不用写进台账「在跑」。",
    "你可以结束本轮，不要重派同一张卡，也不要手工 paseo run。要撤销或换内容，用 cancel_queued_work。依赖这张卡产出的卡，等它跑完再派。",
  ];
  if (sameDirectory) {
    const repo = repoRootOf(entry.cwd);
    lines.push(
      `插件本来会自动把它改到临时 worktree 并行，没这样做是因为看不出安全：这张卡或在跑的卡「点名文件」没写出路径、两边点名文件重叠、在跑的是别的会话线，或本需求的临时 worktree 已满 ${tempWorktrees ?? 2} 个。` +
        `确实不重叠的话，用 cancel_queued_work 撤掉这条，把点名文件写全再 dispatch_work 一次，插件会自己判断；或手工把任务卡 cwd 改成 ${repo}/.worktrees/<新名字>（预期分支写新分支名）。改同一批文件的卡就让它排着。`,
    );
  }
  return lines.join("\n");
}

/** One line per queued card, for the cancel tool's listing. */
export function describeQueue<C>(queue: readonly QueuedCard<C>[], laneId: string): string {
  const mine = queue.filter((item) => item.laneId === laneId);
  if (mine.length === 0) return "本线没有排队的卡。";
  const order = new Map(queue.map((item, index) => [item.id, index + 1]));
  return mine.map((item) => `- 第 ${order.get(item.id)} 位 ${item.id}「${item.title}」（${item.role}）：等${item.waiting || "名额"}`).join("\n");
}

const isEntry = (value: unknown): value is QueuedCard => {
  const item = value as Partial<QueuedCard> | null;
  return (
    !!item &&
    typeof item.id === "string" &&
    typeof item.laneId === "string" &&
    typeof item.dispatcherId === "string" &&
    typeof item.title === "string" &&
    typeof item.cwd === "string" &&
    typeof item.family === "string" &&
    typeof item.writes === "boolean" &&
    typeof item.queuedAt === "number" &&
    typeof item.card === "object" &&
    item.card !== null
  );
};

/** Reads the queue file; anything unreadable is an empty queue, and a malformed entry is skipped. */
export function parseQueue(text: string | null): QueuedCard[] {
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    const items = Array.isArray(parsed?.cards) ? parsed.cards : [];
    return items
      .filter(isEntry)
      .map((item: QueuedCard) => {
        const { notBefore, ...rest } = item;
        return { ...rest, role: item.role ?? "", waiting: item.waiting ?? "", ...(typeof notBefore === "number" ? { notBefore } : {}) };
      });
  } catch {
    return [];
  }
}

export const renderQueue = (queue: readonly QueuedCard[]): string => `${JSON.stringify({ version: 1, cards: queue }, null, 2)}\n`;

export const cancelQueuedSchema = z.object({
  id: z.string().trim().min(1).optional().describe("排队编号（dispatch_work 排队时给的 q-…，写前几位也行）"),
  title: z.string().trim().min(1).optional().describe("卡标题，和排队的卡完全一致"),
  all: z.boolean().optional().describe("true：撤掉本线全部排队的卡"),
});

export const CANCEL_QUEUED_DESCRIPTION = [
  "撤销本线排队中的卡（dispatch_work 返回「已排队」的那些）。不填任何参数：只列出本线排队的卡和各自在等什么，不撤。",
  "填 id、title 或 all：撤掉对应的卡。想换内容就先撤掉再重新 dispatch_work；已经派出的卡不在这里，用 paseo 的取消。",
  "只能撤本线的卡；正在派出的那一张来不及撤，会说明。",
].join("");
