// Execution sessions that finished their card stay open and idle in Paseo, and the provider only allows so many open
// sessions at once. Once the dispatcher has the result and the session has been quiet a few minutes, it is archived.
// Only the session: its workspace and branch are left alone, since a rework round may still use them.

export const RETIRE_AFTER_MS = 5 * 60_000;
/**
 * A worker that ended in error keeps its provider process (and, where the provider caps concurrent processes, one of its slots) until
 * it is archived. It gets longer than a finished one, so the dispatcher can still wake it after a short outage.
 */
export const RETIRE_ERROR_AFTER_MS = 30 * 60_000;

export interface RetireCandidate {
  id: string;
  status: string;
  archived: boolean;
  /** Last time anything happened in the session (epoch ms); null when unknown, which never retires it. */
  updatedAt: number | null;
}

/**
 * Workers to archive now. `held` are workers the dispatcher has not heard about yet, or that the watch still follows:
 * their result must reach the dispatcher first.
 */
export function finishedWorkers(candidates: readonly RetireCandidate[], held: ReadonlySet<string>, now: number): string[] {
  return candidates
    .filter(
      (worker) =>
        !worker.archived &&
        (worker.status === "idle" || worker.status === "closed" || worker.status === "error") &&
        !held.has(worker.id) &&
        worker.updatedAt !== null &&
        now - worker.updatedAt >= (worker.status === "error" ? RETIRE_ERROR_AFTER_MS : RETIRE_AFTER_MS),
    )
    .map((worker) => worker.id);
}

/** Roles whose session gets follow-ups after its result: the user replies to an architect or a design, a deploy keeps the preview. */
export const KEEP_ROLES = new Set(["architect", "design", "deploy"]);

export interface SiblingCandidate {
  id: string;
  status: string;
  archived: boolean;
  laneId: string | null;
  role: string | null;
  readOnly: boolean;
  /** Canonical working directory. */
  cwd: string | null;
}

/**
 * When a new card starts in a worktree, the lane's earlier sessions there that are done are archived with it: an event,
 * not a timer (a busy integration worktree otherwise collects a tab per card; timed archiving stays off since it once
 * archived an architect mid-reply). Kept: the new card, sessions still running or in error, ones the
 * dispatcher has not heard about (`held`), read-only cards and the roles in KEEP_ROLES. A rework sent to an archived
 * session wakes it in its worktree.
 */
export function siblingsToRetire(
  candidates: readonly SiblingCandidate[],
  at: { laneId: string; cwd: string; newId: string },
  held: ReadonlySet<string>,
): string[] {
  return candidates
    .filter(
      (worker) =>
        worker.id !== at.newId &&
        !worker.archived &&
        (worker.status === "idle" || worker.status === "closed") &&
        worker.laneId === at.laneId &&
        worker.cwd === at.cwd &&
        !worker.readOnly &&
        !(worker.role && KEEP_ROLES.has(worker.role)) &&
        !held.has(worker.id),
    )
    .map((worker) => worker.id);
}
