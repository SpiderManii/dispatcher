// A card may run on a model the user named, outside the role's candidates, only with the user's own words (§3).
// A note naming a model for one frontend card can be stretched by a dispatcher to backend cards, and with no way to say
// 「the user picked this model」 in dispatch_work it would start sessions by hand. So the words must
// be found as typed in the lane's dispatcher session, name the model, and name this card or its role. Kept pure.

import { familyOf } from "./roles";

export interface UserModel {
  /** `provider/model` as Paseo takes it, e.g. claude/sonnet. */
  provider: string;
  thinkingOptionId?: string;
  /** The user's words, copied as typed. */
  quote: string;
}

/** A timeline entry as dispatchCard reads it. */
export interface TimelineMessage {
  type: string;
  text?: string;
}

/** The heading the plugin puts on answers the user gave on the page: those are the user's words too. */
export const PAGE_ANSWER_HEAD = "【用户在调度员页面拍板】";

/**
 * What the user said to the lane: messages they typed, and their answers from the page. Messages one session sends
 * another arrive wrapped and do not count; nor do the plugin's other notices, which open with 【…】.
 */
export function userTexts(entries: readonly TimelineMessage[]): string[] {
  return entries
    .filter((entry) => entry.type === "user_message" && typeof entry.text === "string")
    .map((entry) => entry.text as string)
    .filter((text) => !/^\s*<paseo-system\b[^>]*\bkind="agent-message"/.test(text))
    .filter((text) => !text.trimStart().startsWith("【") || text.trimStart().startsWith(PAGE_ANSWER_HEAD));
}

const squash = (text: string) => text.replace(/\s+/g, "").toLowerCase();

/** Why a quoted 「user's words」 can't be taken as theirs, or null when they said it to the lane. */
export function userQuoteProblem(quote: string, texts: readonly string[]): string | null {
  if (squash(quote).length < 4) return "原话太短，要原样抄用户的话";
  if (!texts.some((text) => squash(text).includes(squash(quote))))
    return "在用户发给本线的消息和页面答复里找不到这句原话（不认别的会话转来的、不认台账里你写的）";
  return null;
}

/** Words that name the model in what people say: claude, sonnet, neon, codex, sol… */
export function modelWords(provider: string): string[] {
  const [host, model = ""] = provider.toLowerCase().split("/");
  const words = new Set<string>([host, model]);
  const family = familyOf(provider);
  if (family) words.add(family);
  for (const part of model.split(/[-_.]/)) if (part.length >= 3 && !/^\d/.test(part) && !GENERIC.has(part)) words.add(part);
  if (host.startsWith("claude")) words.add("claude");
  if (host.startsWith("antigravity")) words.add("gemini");
  words.delete("");
  return [...words];
}

const GENERIC = new Set(["gpt", "high", "medium", "low", "xhigh", "gemini", "lean", "host", "main"]);

/** Codes on the card face such as N15, K8e, N3b′: the parts of the title that carry a digit. */
export function titleCodes(title: string): string[] {
  return title
    .split(/[-\s]/)
    .map((part) => part.replace(/返修|短审|xhigh/gi, "").trim())
    .filter((part) => part.length >= 2 && /\d/.test(part));
}

/** Why the user's model can't be used for this card, or null when their words back it. */
export function userModelProblem(input: {
  userModel: UserModel;
  title: string;
  roleNames: readonly string[];
  texts: readonly string[];
}): string | null {
  const { userModel, title, roleNames, texts } = input;
  const quote = userModel.quote.trim();
  const how =
    "只有用户点名这张卡（或它的角色）用这个模型时才填 userModel，quote 原样抄用户的话；用户没说就不填，用 dispatch_work 选的模型，拒派就排队或上报。";
  if (squash(quote).length < 4) return `userModel 的 quote 太短，要原样抄用户的话。${how}`;
  if (!texts.some((text) => squash(text).includes(squash(quote))))
    return `userModel 的 quote 在用户发给本线的消息和页面答复里找不到原话（只认用户自己打的字和页面拍板，不认别的会话转来的、不认台账里你写的）。${how}`;
  const words = modelWords(userModel.provider);
  if (!words.some((word) => squash(quote).includes(squash(word))))
    return `用户原话没提到 ${userModel.provider}（认的词：${words.join("、")}）。${how}`;
  const codes = titleCodes(title);
  const names = roleNames.filter(Boolean);
  if (![...codes, ...names].some((word) => squash(quote).includes(squash(word))))
    return `用户原话没点名这张卡（${codes.join("、") || "卡号"}）或它的角色（${names.join("、")}），不能套用到这张卡。${how}`;
  return null;
}
