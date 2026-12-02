// Workspaces piled up: every card made a new one, nothing archived them while the lane lived, and Paseo refreshes
// providers once per workspace — with dozens of them a provider's launch queue fills with refresh probes and real
// sessions cannot start. These decide which workspace a card reuses and whether a card is
// already running. Workspaces go away with their branch, in close_branch, not on a timer.

export const LANE_LABEL = "dispatch-center/lane";

export interface WorkspaceRow {
  id: string;
  directory: string;
  /** Set while Paseo is archiving it. */
  archiving: boolean;
}

export interface AgentRow {
  id: string;
  workspaceId: string | null;
  title: string | null;
  status: string;
  archived: boolean;
  labels: Readonly<Record<string, string>>;
  /** Last activity (epoch ms): the later of updated and archived; null when unknown. */
  lastAt: number | null;
}

const BUSY = new Set(["initializing", "running"]);

/**
 * The workspace a new card on `directory` should join: one on the same directory that this lane already used, most
 * recently active first. null means create one. Directories are compared as given, so callers pass canonical paths.
 */
export function reusableWorkspace(
  workspaces: readonly WorkspaceRow[],
  agents: readonly AgentRow[],
  directory: string,
  laneId: string,
): string | null {
  const lastByWorkspace = new Map<string, number>();
  for (const agent of agents) {
    if (!agent.workspaceId || agent.labels[LANE_LABEL] !== laneId) continue;
    const at = agent.lastAt ?? 0;
    lastByWorkspace.set(agent.workspaceId, Math.max(lastByWorkspace.get(agent.workspaceId) ?? 0, at));
  }
  const candidates = workspaces
    .filter((workspace) => !workspace.archiving && workspace.directory === directory && lastByWorkspace.has(workspace.id))
    .sort((a, b) => (lastByWorkspace.get(b.id) ?? 0) - (lastByWorkspace.get(a.id) ?? 0));
  return candidates[0]?.id ?? null;
}

/**
 * A session of this lane with the same card title that is still starting or running. A retried dispatch_work, or a
 * manual `paseo run` after one that only seemed to fail, would otherwise put a second writer in the same checkout.
 */
export function runningDuplicate(agents: readonly AgentRow[], title: string, laneId: string): AgentRow | null {
  const wanted = title.trim();
  return (
    agents.find(
      (agent) => !agent.archived && BUSY.has(agent.status) && agent.labels[LANE_LABEL] === laneId && (agent.title ?? "").trim() === wanted,
    ) ?? null
  );
}
