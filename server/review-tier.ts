// Tiered review (§9): one high review gates an ordinary change; sensitive changes and a deep-dive round go to xhigh.
// The choice is made when a review card is dispatched, from facts the plugin already holds, so it never depends on the
// dispatcher remembering the rule. Kept pure so it can be tested without a daemon.

import type { RoleDef } from "./core";
import type { ReviewView } from "./sensitive";

export type ReviewTier = "high" | "xhigh";

export interface TierChoice {
  tier: ReviewTier;
  /** Why the card is xhigh, for the dispatch result: 「敏感：并发」, 「深挖」. Empty for high. */
  reasons: string[];
}

/**
 * The kinds of the lane's open sensitive round. Once its review is done or waived the hits are history: a later
 * ordinary review on the same lane is high again (a deep-dive says so with `deep`).
 */
export function openSensitiveKinds(view: ReviewView | null): string[] {
  return view && (view.state === "needed" || view.state === "running") ? view.kinds : [];
}

/** §5's short review before a sensitive change is developed; its title carries 「短审」. */
export function isShortReview(title: string): boolean {
  return title.includes("短审");
}

/** Null for any role but review: only review cards have tiers. */
export function reviewTier(input: {
  role: string;
  deep?: boolean;
  /** A short review before development: always high, whatever the card or lane shows (§5). */
  short?: boolean;
  /** `sensitive` on the card itself: the dispatcher's own mark. */
  cardKinds?: readonly string[];
  /** From `openSensitiveKinds`. */
  laneKinds?: readonly string[];
  /** The card fills `recheck` and this requirement already had a full review finish (see `recheckApplies`). */
  recheck?: boolean;
}): TierChoice | null {
  if (input.role !== "review") return null;
  // A re-review after rework checks the last round's findings and the fix diff, not the whole change again: high,
  // since xhigh re-reviews are where most review time goes. A fix that
  // reaches files or entries the first round never saw is flagged by the reviewer and sent again at xhigh.
  if (input.recheck && !input.deep && !input.short) return { tier: "high", reasons: ["返修复审"] };
  // A short review only checks the plan against the code: high is enough, even on a sensitive requirement, and keeps it
  // off the xhigh list the formal review needs: what it catches are read-the-code facts.
  if (input.short) return { tier: "high", reasons: ["开发前短审"] };
  const kinds = [...new Set([...(input.cardKinds ?? []), ...(input.laneKinds ?? [])])];
  const reasons = [
    kinds.length > 0 ? `敏感：${kinds.join("、")}` : null,
    input.deep ? "深挖" : null,
    input.short ? "开发前短审" : null,
  ].filter(Boolean) as string[];
  return { tier: reasons.length > 0 ? "xhigh" : "high", reasons };
}

/** The role as the tier sees it: xhigh swaps in `escalated`; a role without one keeps its candidates, as before tiers. */
export function roleForTier(role: RoleDef, tier: ReviewTier): RoleDef {
  return tier === "xhigh" && role.escalated && role.escalated.length > 0 ? { ...role, candidates: role.escalated } : role;
}

/** One line for the dispatch result: tier, why, and a fallback when the first choice was passed over. */
export function tierNote(input: {
  choice: TierChoice;
  role: RoleDef;
  chosenLabel: string;
  skipped: readonly { label: string; reason: string }[];
}): string {
  const { choice, role, chosenLabel, skipped } = input;
  const head = `审查档位：${choice.tier}${choice.reasons.length > 0 ? `（${choice.reasons.join("；")}）` : "（普通改动）"}，用 ${chosenLabel}。`;
  const noList = choice.tier === "xhigh" && !(role.escalated && role.escalated.length > 0) ? "角色没配 escalated，沿用默认档的模型。" : null;
  const fell = skipped.length > 0 ? `更优先的 ${skipped.map((item) => `${item.label}（${item.reason}）`).join("、")} 不可用，改由 ${chosenLabel} 审。` : null;
  return [head, noList, fell].filter(Boolean).join("");
}

/** Said when no candidate of the tier can take the card. Sensitive and deep-dive reviews never drop to a lower tier. */
/** `recheck` counts only once this requirement's full review has finished; before that the card is a first review. */
export function recheckApplies(recheck: string | undefined, roundState: string | null | undefined): boolean {
  return Boolean(recheck?.trim()) && roundState === "done";
}

export function tierUnavailable(choice: TierChoice, passedOver: string): string {
  if (choice.reasons.includes("返修复审"))
    return `返修复审的 high 备选都不可用：去掉 recheck 按 xhigh 重派，或等额度；不要跳过复审。${passedOver}`;
  if (choice.reasons.includes("开发前短审"))
    return `短审的备选都不可用：等额度恢复再派短审，或上报用户定是否这波「不用」；不要改派 xhigh。${passedOver}`;
  return choice.tier === "xhigh"
    ? `${choice.reasons.join("；")}的审查不降档：等额度恢复，并上报用户，不要改派 high、也不要跳过。${passedOver}`
    : `普通改动的审查（high）备选都不可用：不阻塞合回，不派审查，在台账「最近完成」记一行「未审（额度）」。${passedOver}`;
}

/**
 * §5's short review before a sensitive change is written: a code-writing card that shows one goes out only with
 * `preReview` (where the short review is, or 「不用：…」). A 返修 card is exempt: it works through a review's findings.
 * Severe findings on sensitive cards tend to be data-flow ones, which is what a short review looks at.
 */
export function preReviewMissing(input: {
  writes: boolean;
  title: string;
  sensitiveKinds: readonly string[];
  preReview?: string;
}): string | null {
  if (!input.writes || input.sensitiveKinds.length === 0 || input.preReview || input.title.includes("返修")) return null;
  const kinds = [...new Set(input.sensitiveKinds)].join("、");
  return (
    `没有派出：这张开发卡有敏感改动（${kinds}），开发前要先短审。先派一张 review 角色只读短审（标题带「短审」，插件用 high，限 30 分钟，只审修法、数据流、` +
    "接口签名，并交两张清单：不变量，和 grep 出的所有能写或据以判权这份数据的入口（带文件:行号，标本卡收口/别卡/不管：理由）），把结论和清单写进本卡「其他」，再在 preReview 填短审会话 ID 或状态文件后重派。" +
    "同一需求同一波的几张敏感卡合派一张短审，各卡 preReview 填同一个会话 ID。" +
    "小改、明确的 bug、或同一需求已短审过且修法没变的，preReview 写「不用：理由」，沿用那次的清单。"
  );
}

/**
 * A code-writing card with a §9 sensitive change runs on the role's `escalated` list, a higher tier; any other card,
 * and a role with no such list, keeps its candidates: money-path cards written at a low tier tend to come back from
 * review with severe findings. A split card on a sensitive requirement escalates the same way: a missed file or
 * dependency there turns into rework across many cards.
 */
export function roleForWrite(
  role: RoleDef,
  input: { writes: boolean; plans?: boolean; sensitiveKinds: readonly string[] },
): RoleDef {
  return (input.writes || input.plans) && input.sensitiveKinds.length > 0 && role.escalated && role.escalated.length > 0
    ? { ...role, candidates: role.escalated }
    : role;
}

/** One line of metrics/review-loop.jsonl: what went out around a review, to tell later whether short reviews cut rework. */
export interface ReviewLoopEntry {
  at: string;
  lane: string;
  req: string | null;
  title: string;
  agentId: string;
  /** short: a short review; review: the requirement's review; rework: a 返修 card; dev: a sensitive development card. */
  kind: "short" | "review" | "rework" | "dev";
  sensitive: string[];
  /** dev only: how its preReview was filled. */
  preReview?: "短审" | "不用";
  /** dev only: the short review's session or status file, or the reason none was needed. */
  preReviewText?: string;
}

/** Null for a card that tells nothing about the review loop (an ordinary, non-sensitive development card). */
export function reviewLoopEntry(input: {
  at: string;
  lane: string;
  req?: string | null;
  title: string;
  agentId: string;
  roleId: string;
  writes: boolean;
  sensitiveKinds: readonly string[];
  preReview?: string;
}): ReviewLoopEntry | null {
  const base = {
    at: input.at,
    lane: input.lane,
    req: input.req ?? null,
    title: input.title,
    agentId: input.agentId,
    sensitive: [...new Set(input.sensitiveKinds)],
  };
  if (input.roleId === "review") return { ...base, kind: isShortReview(input.title) ? "short" : "review" };
  if (!input.writes) return null;
  if (input.title.includes("返修")) return { ...base, kind: "rework" };
  if (input.sensitiveKinds.length === 0) return null;
  const text = input.preReview?.trim();
  return {
    ...base,
    kind: "dev",
    ...(text ? { preReview: text.startsWith("不用") ? ("不用" as const) : ("短审" as const), preReviewText: text } : {}),
  };
}

/** The card's code in a title such as 「后端-N3a返修-Key不变量」 or 「审查-N5p-短审」: N3a, N5p. */
export function cardCode(title: string): string {
  const parts = title.split("-").map((part) => part.trim());
  return (parts[1] ?? parts[0] ?? "").replace(/返修|短审|′|'/g, "").trim();
}

export interface ReviewLoopRow {
  preReview: "短审" | "不用" | "未填";
  cards: number;
  reworked: number;
  titles: string[];
}

/**
 * Whether short reviews cut rework: sensitive development cards, by how preReview was filled, against whether a 返修
 * card with the same code went out after them on the same lane.
 */
export function reviewLoopReport(entries: readonly ReviewLoopEntry[]): { rows: ReviewLoopRow[]; shortReviews: number } {
  const rows = new Map<ReviewLoopRow["preReview"], ReviewLoopRow>();
  for (const dev of entries.filter((entry) => entry.kind === "dev")) {
    const key = dev.preReview ?? "未填";
    const row = rows.get(key) ?? { preReview: key, cards: 0, reworked: 0, titles: [] };
    const code = cardCode(dev.title);
    const reworked = entries.some(
      (entry) => entry.kind === "rework" && entry.lane === dev.lane && entry.at > dev.at && cardCode(entry.title) === code,
    );
    row.cards += 1;
    if (reworked) row.reworked += 1;
    row.titles.push(`${dev.title}${reworked ? "（返修）" : ""}`);
    rows.set(key, row);
  }
  return { rows: [...rows.values()], shortReviews: entries.filter((entry) => entry.kind === "short").length };
}

/**
 * §8's test after merging back: when the merged tree is exactly the one a passing S5 already ran on, running it again
 * proves nothing new. Cards titled 「合后」 name that
 * SHA in `testedSha`, or 「无：理由」.
 */
export function mergedTestMissing(input: { title: string; testedSha?: string }): string | null {
  if (!input.title.includes("合后") || input.testedSha?.trim()) return null;
  return (
    "没有派出：合后测试卡要填 testedSha：上一轮通过的 S5 测的 SHA。插件比对 cwd 当前代码树，和它完全一致就不用再跑，沿用那次证据；" +
    "不一致照常派。确实没有可比的写「无：理由」。"
  );
}

export function sameTreeRefusal(testedSha: string, head: string, title: string): string {
  return (
    `没有派出：「${title}」的 cwd 当前 HEAD ${head.slice(0, 8)} 和已通过 S5 的 ${testedSha.slice(0, 8)} 代码树完全一致，再跑一遍测不出新东西。` +
    `沿用那次 S5 的证据（状态文件照抄进台账），在台账「最近完成」记一行「合后 S5 沿用 ${testedSha.slice(0, 8)}（代码树一致）」，接着走下一步。`
  );
}
