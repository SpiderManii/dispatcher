// A lane's dispatcher may only start workers through dispatch_work, where the role's candidates, review tiers, the
// short-review gate and admission apply. Short on quota, a dispatcher may start cards by hand on a model outside the
// role's candidates, copying the plugin's labels. dispatch_work gives each session a one-time ticket, and a sub-agent
// of a dispatcher that turns up without one is archived at once and put to the user. Recording it alone does not stop
// it: Paseo's own create_agent is still there, and a plugin cannot remove it.
// Kept pure so it can be tested without a daemon.

/** The label dispatch_work puts on every session it starts; its value is used once. */
export const TICKET_LABEL = "dispatch-center/ticket";
/** Starts the 待用户拍板 item; decision-timeout never auto-answers it. */
export const HAND_MARK = "【手工派】";
/** A ticket whose session never showed up (the create failed) is forgotten after this. */
export const TICKET_TTL_MS = 60 * 60_000;

/** Issued tickets and when, oldest dropped as new ones are issued. */
export type Tickets = Map<string, number>;

export function issueTicket(tickets: Tickets, ticket: string, now: number): void {
  for (const [old, at] of tickets) if (now - at > TICKET_TTL_MS) tickets.delete(old);
  tickets.set(ticket, now);
}

/** True once for a ticket dispatch_work issued: copying labels from an earlier session reuses a spent one. */
export function spendTicket(tickets: Tickets, ticket: string | undefined): boolean {
  if (!ticket || !tickets.has(ticket)) return false;
  tickets.delete(ticket);
  return true;
}

export function handLaunchItem(input: {
  id: string;
  provider: string;
  title: string | null;
  role: string | null;
  stopped: boolean;
}): string {
  const what = [input.provider, input.role, input.title ? `「${input.title}」` : null].filter(Boolean).join("，");
  const head = `- [ ] ${HAND_MARK}调度员没走 dispatch_work，自己开了会话 ${input.id.slice(0, 8)}（${what}），绕过了角色候选、审查档位和短审，`;
  return input.stopped
    ? `${head}插件已停掉并归档，worktree 改动保留（等用户）：知悉即可勾掉；要放行这个模型，得把它加进角色候选。`
    : `${head}插件没能停掉它（等用户）：在页面停掉，还是留着跑完？`;
}

/** Adds an open item at the top of 待用户拍板, making the section when an older ledger has none. */
export function withOpenDecision(ledger: string, line: string): string {
  const lines = ledger.split("\n");
  const heading = lines.findIndex((item) => /^##\s+待用户拍板\s*$/.test(item));
  if (heading < 0) return `${ledger.replace(/\n*$/, "")}\n\n## 待用户拍板\n\n${line}\n`;
  let at = heading + 1;
  while (at < lines.length && lines[at].trim() === "") at += 1;
  // 「- 暂无」 and the like stand for an empty section; the new item replaces them.
  if (at < lines.length && /^[-*]\s*(暂无|无|（无）|\(无\))\s*$/.test(lines[at])) lines.splice(at, 1);
  lines.splice(at, 0, line);
  if (at === heading + 1) lines.splice(at, 0, "");
  return lines.join("\n");
}
