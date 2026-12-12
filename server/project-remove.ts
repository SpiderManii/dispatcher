// Removing a project only takes it out of registry.json. The repo, PROJECT.md and the progress folder stay on disk.
// It is refused while anything still points at the project: a queued requirement or card would re-register the folder
// the moment it starts, and a live lane holds the project's seat.

export interface RemovalFacts {
  project: { id: string; name: string; repos: readonly string[] };
  /** Lanes that have not ended, with the projects they hold (`key` is the registry ID or `dir:<path>`). */
  lanes: readonly { title: string; projects: readonly { key: string; path: string }[] }[];
  /** Requirements waiting for a free lane. */
  queue: readonly { summary: string | null; paths: readonly string[] }[];
  /** Cards waiting for a free slot. */
  cards: readonly { title: string; cwd: string }[];
  /** Whether `child` is `parent` or lies below it; paths are already canonical. */
  under: (parent: string, child: string) => boolean;
  canonical: (path: string) => string;
}

/** Why the project cannot be removed now; empty means it can. */
export function removalBlockers(facts: RemovalFacts): string[] {
  const repos = facts.project.repos.map(facts.canonical);
  const inside = (path: string) => {
    const target = facts.canonical(path);
    return repos.some((repo) => facts.under(repo, target));
  };
  const reasons: string[] = [];
  for (const lane of facts.lanes)
    if (lane.projects.some((held) => held.key === facts.project.id || inside(held.path))) reasons.push(`会话线「${lane.title}」还在用它`);
  for (const item of facts.queue)
    if (item.paths.some(inside)) reasons.push(`排队的需求「${item.summary?.trim() || "（没写需求）"}」还要用它`);
  for (const card of facts.cards)
    if (inside(card.cwd)) reasons.push(`排队的任务卡「${card.title}」还要用它`);
  return reasons;
}
