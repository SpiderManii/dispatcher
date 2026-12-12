// How much a running Codex worker has cost so far, read from Codex's own session log. Every model call re-sends the
// whole context, so a session costs about calls × context and a few long sessions take most of the quota, which
// follows input tokens closely. Codex appends a running total (`token_count` → `info.total_token_usage`) after each call
// to `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-<local time>-<thread id>.jsonl`, so the tail of that file is enough.
// Plain fs, so it can be tested with Node.
import { closeSync, existsSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

export interface WorkerUsage {
  /** Input tokens summed over every call, cached ones included: what the quota follows. */
  inputTokens: number;
  outputTokens: number;
}

const pad = (value: number) => String(value).padStart(2, "0");

/** The day folders a rollout started at `createdAt` can be in: its local day, and the days either side for clock skew. */
export function rolloutDayDirs(home: string, createdAt: number): string[] {
  return [-1, 0, 1].map((offset) => {
    const day = new Date(createdAt + offset * 24 * 60 * 60_000);
    return path.join(home, "sessions", String(day.getFullYear()), pad(day.getMonth() + 1), pad(day.getDate()));
  });
}

/** The rollout file of Codex thread `threadId`, or null. */
export function findRollout(homes: readonly string[], threadId: string, createdAt: number): string | null {
  const suffix = `-${threadId}.jsonl`;
  for (const home of homes) {
    for (const dir of rolloutDayDirs(home, createdAt)) {
      if (!existsSync(dir)) continue;
      const hit = readdirSync(dir).find((name) => name.startsWith("rollout-") && name.endsWith(suffix));
      if (hit) return path.join(dir, hit);
    }
  }
  return null;
}

/** The latest running total in a slice of rollout text; lines cut at the slice's start are skipped. */
export function lastTotal(text: string): WorkerUsage | null {
  const lines = text.split("\n");
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    if (!line.includes('"token_count"') || !line.includes("total_token_usage")) continue;
    try {
      const total = JSON.parse(line)?.payload?.info?.total_token_usage;
      if (total && typeof total.input_tokens === "number")
        return { inputTokens: total.input_tokens, outputTokens: typeof total.output_tokens === "number" ? total.output_tokens : 0 };
    } catch {
      // A line cut by the slice, or one being written right now.
    }
  }
  return null;
}

function tail(file: string, bytes: number): string {
  const size = statSync(file).size;
  const length = Math.min(size, bytes);
  const buffer = Buffer.alloc(length);
  const fd = openSync(file, "r");
  try {
    readSync(fd, buffer, 0, length, size - length);
  } finally {
    closeSync(fd);
  }
  return buffer.toString("utf8");
}

/** A big tool output can push the last total further back than the first read reaches. */
const TAIL_STEPS = [256 * 1024, 4 * 1024 * 1024];

export function rolloutUsage(file: string): WorkerUsage | null {
  for (const bytes of TAIL_STEPS) {
    const found = lastTotal(tail(file, bytes));
    if (found) return found;
    if (statSync(file).size <= bytes) return null;
  }
  return null;
}

/** Usage of a Codex worker, or null when its rollout can't be found or has no total yet. */
export function codexUsage(homes: readonly string[], threadId: string, createdAt: number): WorkerUsage | null {
  const file = findRollout(homes, threadId, createdAt);
  return file ? rolloutUsage(file) : null;
}

/**
 * Where Codex keeps its sessions for Paseo: each codex-family provider's `env.CODEX_HOME` in the Paseo config
 * (a lean home just for workers, say), then the default home.
 */
export function codexHomes(config: unknown, homeDir: string): string[] {
  const providers = (config as { agents?: { providers?: Record<string, { extends?: string; env?: Record<string, string> }> } })?.agents
    ?.providers;
  const homes: string[] = [];
  for (const [id, provider] of Object.entries(providers ?? {})) {
    if (id !== "codex" && provider?.extends !== "codex") continue;
    const home = provider?.env?.CODEX_HOME;
    if (typeof home === "string" && home.trim()) homes.push(home.startsWith("~/") ? path.join(homeDir, home.slice(2)) : home);
  }
  homes.push(path.join(homeDir, ".codex"));
  return [...new Set(homes)];
}
