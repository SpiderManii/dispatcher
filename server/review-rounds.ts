// The review loop has to converge: fix, re-review, fix again, test in between, review again is a lot of repeated work.
// One review's findings going out as a rework card each, with a full S5 between the fixes and the re-review that sends
// the code back anyway, is the pattern to stop. So, per requirement:
//   - a round is the rework after one review; at most 2 rounds (after the first review, after the re-review), then the
//     user decides;
//   - one rework card per round, two when they run side by side; more fixes in that round go to the same session;
//   - on a sensitive requirement, no S5 between a rework and its re-review: test once, on the final SHA.
// Judged from metrics/review-loop.jsonl, which the plugin writes at dispatch. Kept pure.

import type { ReviewLoopEntry } from "./review-tier";

export const MAX_REWORK_ROUNDS = 2;
export const MAX_REWORK_CARDS_PER_ROUND = 2;

const NO_REVIEW = "";

/** A card that takes over a failed one (「接手」) replaces it; it is not another card of the round. */
export function isTakeover(title: string): boolean {
  return title.includes("接手");
}

function ofRequirement(entries: readonly ReviewLoopEntry[], lane: string, req: string | null): ReviewLoopEntry[] {
  // A card without req is on a lane with one open requirement (cardRequirement asks for req once there are two).
  const same = (other: string | null | undefined) => !req || !other || other === req;
  return entries.filter((entry) => entry.lane === lane && same(entry.req)).sort((a, b) => a.at.localeCompare(b.at));
}

/** The review a rework at `at` answers: the last review sent before it, or none. */
function roundOf(reviews: readonly ReviewLoopEntry[], at: string): string {
  let key = NO_REVIEW;
  for (const review of reviews) if (review.at < at) key = review.agentId;
  return key;
}

export interface RoundsView {
  /** Reviews that rework followed, oldest first; rework before any review is left out. */
  rounds: { review: string; cards: ReviewLoopEntry[] }[];
  /** The round a rework sent now would join: the latest review, or none. */
  current: string;
}

export function roundsOf(entries: readonly ReviewLoopEntry[], lane: string, req: string | null): RoundsView {
  const own = ofRequirement(entries, lane, req);
  const reviews = own.filter((entry) => entry.kind === "review");
  const rounds = new Map<string, ReviewLoopEntry[]>();
  for (const rework of own.filter((entry) => entry.kind === "rework")) {
    const key = roundOf(reviews, rework.at);
    if (key === NO_REVIEW) continue;
    rounds.set(key, [...(rounds.get(key) ?? []), rework]);
  }
  return {
    rounds: [...rounds].map(([review, cards]) => ({ review, cards })),
    current: reviews.length > 0 ? reviews[reviews.length - 1].agentId : NO_REVIEW,
  };
}

const short = (id: string) => id.slice(0, 8);

/**
 * Why a rework card may not go out, or null. `live` holds the sessions still running or queued. `approved` is set when
 * the user's own words allow going past the limit (checked by the caller).
 */
export function reworkRefusal(input: {
  entries: readonly ReviewLoopEntry[];
  lane: string;
  req: string | null;
  title: string;
  live: ReadonlySet<string>;
  approved: boolean;
  /**
   * Sessions the watch flagged as long (worker-watch.ts): sending more fixes to one only makes every call dearer, so
   * its card does not fill the round and the next fix may go out as a new card.
   */
  long?: ReadonlySet<string>;
}): string | null {
  const view = roundsOf(input.entries, input.lane, input.req);
  if (view.current === NO_REVIEW) return null;
  const round = view.rounds.find((item) => item.review === view.current);
  const label = input.req ?? "这条需求";
  if (!round && view.rounds.length >= MAX_REWORK_ROUNDS && !input.approved) {
    const done = view.rounds.map((item, index) => `第 ${index + 1} 轮（审查 ${short(item.review)} 后 ${item.cards.length} 张）`).join("、");
    return (
      `没有派出：${label} 已经返修 ${view.rounds.length} 轮：${done}。第 ${view.rounds.length + 1} 轮要用户拍板：` +
      "把复审还剩的严重问题和证据写进台账「待拍板」，问用户再修一轮还是带着遗留合回。复审里的一般问题记「遗留」，不算返修理由。" +
      "用户同意再修，任务卡 loopApproved 原样抄用户的话再派。"
    );
  }
  if (!round || isTakeover(input.title) || input.approved) return null;
  const cards = round.cards.filter((card) => !isTakeover(card.title) && !input.long?.has(card.agentId));
  const running = cards.filter((card) => input.live.has(card.agentId));
  if (cards.length === 0 || (cards.length < MAX_REWORK_CARDS_PER_ROUND && running.length > 0)) return null;
  const target = running[0] ?? cards[cards.length - 1];
  return (
    `没有派出：审查 ${short(view.current)} 的问题这一轮已经派过返修（${cards.map((card) => `「${card.title}」${short(card.agentId)}`).join("、")}）。` +
    "一轮的问题一次改完，不一条一张卡：" +
    `把这条问题 send 给 ${short(target.agentId)}${running.includes(target) ? "（在跑，等它结束再发）" : ""}，在同一个会话里改。` +
    `只有点名文件不重叠、和在跑的那张同时做的才另派一张，一轮最多 ${MAX_REWORK_CARDS_PER_ROUND} 张。原会话失败、换人接手的，标题写「接手」。`
  );
}

/**
 * Why an S5 test card may not go out yet, or null. Only for a sensitive requirement that had a review: there a rework
 * is followed by a re-review, and testing before the re-review passes is thrown away when it sends the code back.
 * Tests after a merge (「合后」) and requirements without a review are not held.
 */
export function testRefusal(input: {
  entries: readonly ReviewLoopEntry[];
  lane: string;
  req: string | null;
  title: string;
  live: ReadonlySet<string>;
  approved: boolean;
}): string | null {
  if (input.approved || input.title.includes("合后")) return null;
  const own = ofRequirement(input.entries, input.lane, input.req).filter((entry) => entry.kind === "review" || entry.kind === "rework");
  const reviews = own.filter((entry) => entry.kind === "review");
  if (reviews.length === 0 || !own.some((entry) => entry.sensitive.length > 0)) return null;
  const last = own[own.length - 1];
  const how = "复审通过以后，在最终 SHA 上跑一次 S5，中间不测。用户要现在测，任务卡 loopApproved 原样抄用户的话再派。";
  if (last.kind === "rework")
    return `没有派出：${input.req ?? "这条需求"} 返修（「${last.title}」${short(last.agentId)}）之后还没复审。先派复审（recheck 填上一轮审查），${how}`;
  const reworkedBefore = own.some((entry) => entry.kind === "rework" && entry.at < last.at);
  if (reworkedBefore && input.live.has(last.agentId))
    return `没有派出：复审「${last.title}」${short(last.agentId)} 还在跑，它可能再打回返修。等它结束：${how}`;
  return null;
}
