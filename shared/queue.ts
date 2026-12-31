/**
 * Which agents the plugin cycles through, and in what order.
 *
 * To cycle through another kind of agent later (failed, ready to review), add its name to
 * `WaitingBucket`: the compiler then demands a matcher in `MATCHERS`. Then list it in
 * `ENABLED_BUCKETS`.
 */
export type WaitingBucket = "needs_input";

/** The subset of a Paseo agent snapshot the queue reads. */
export interface QueueAgent {
  id: string;
  serverId?: string;
  workspaceId?: string | null;
  archivedAt?: string | null;
  background?: boolean | null;
  labels?: Readonly<Record<string, string | undefined>> | null;
  attentionReason?: "finished" | "error" | "permission" | null;
  attentionTimestamp?: string | null;
  pendingPermissions?: readonly unknown[];
}

/** The subset of a Paseo workspace descriptor the queue reads. */
export interface QueueWorkspace {
  id: string;
  archivedAt?: string | null;
  archivingAt?: string | null;
  background?: boolean | null;
}

export interface WaitingQueueOptions {
  /** Active workspaces for single-host filtering. `null`/omitted fails open. */
  activeWorkspaces?: ReadonlyMap<string, QueueWorkspace> | null;
  /** Active workspaces keyed by `serverId`. A `null`/missing entry fails open for that host. */
  activeWorkspacesByServer?: ReadonlyMap<string, ReadonlyMap<string, QueueWorkspace> | null>;
  /** Local host id, preferred when deduplicating the same agent id across hosts. */
  ownServerId?: string;
}

// Mirrors `deriveAgentStateBucket` in @getpaseo/protocol. Plugins cannot import that package,
// so the rule is restated here. Questions, plans, tool approvals and mode switches are all
// permission requests, which is why "has a picklist waiting" and "needs input" are one bucket.
// An explicit empty `pendingPermissions` array suppresses stale `attentionReason: "permission"`.
const MATCHERS: Record<WaitingBucket, (agent: QueueAgent) => boolean> = {
  needs_input: (agent) =>
    Array.isArray(agent.pendingPermissions)
      ? agent.pendingPermissions.length > 0
      : agent.attentionReason === "permission",
};

export const ENABLED_BUCKETS: readonly WaitingBucket[] = ["needs_input"];

// Helper/background hiding adapted from Better Paseo Tasks (`client/tasks/data/index.ts`,
// MIT License, Copyright (c) 2026 ABorakati).
const BETTER_PASEO_PURPOSE_LABEL = "better-paseo.purpose";
const HIDDEN_PURPOSES = new Set(["title-generation", "timeline-translation"]);

/** Whether an agent is an internal helper or background agent that should stay out of the queue. */
export function isHiddenAgent(agent: QueueAgent, workspace?: QueueWorkspace | null): boolean {
  const labels = agent.labels;
  const purpose = labels?.[BETTER_PASEO_PURPOSE_LABEL];
  if (purpose && HIDDEN_PURPOSES.has(purpose)) return true;
  if (labels?.["baton-writer"] === "1") return true;
  const isBackground = agent.background === true || workspace?.background === true;
  if (!isBackground) return false;
  return Boolean(
    labels?.["paseo.parent-agent-id"] || labels?.["paseo-bots.session-role"] !== "dispatched-worker",
  );
}

/** Total order of the queue: longest waiting first, ties broken by serverId then id. */
export interface QueueKey {
  time: number;
  serverId?: string;
  id: string;
}

export function queueKey(agent: QueueAgent): QueueKey {
  const time = Date.parse(agent.attentionTimestamp ?? "");
  // An agent with no timestamp sorts after every dated one.
  return {
    time: Number.isFinite(time) ? time : Number.POSITIVE_INFINITY,
    ...(agent.serverId !== undefined ? { serverId: agent.serverId } : {}),
    id: agent.id,
  };
}

function compareKeys(a: QueueKey, b: QueueKey): number {
  if (a.time !== b.time) return a.time < b.time ? -1 : 1;
  const aServer = a.serverId ?? "";
  const bServer = b.serverId ?? "";
  if (aServer !== bServer) return aServer < bServer ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

function preferCandidate(
  current: QueueAgent,
  candidate: QueueAgent,
  ownServerId?: string,
): boolean {
  const currentOwn = ownServerId !== undefined && current.serverId === ownServerId;
  const candidateOwn = ownServerId !== undefined && candidate.serverId === ownServerId;
  if (currentOwn !== candidateOwn) return candidateOwn;
  const currentServer = current.serverId ?? "";
  const candidateServer = candidate.serverId ?? "";
  return candidateServer < currentServer;
}

/**
 * Deduplicate waiting agents by `id` across hosts (adapted from Better Paseo Tasks `mergeHosts`,
 * MIT License, Copyright (c) 2026 ABorakati). Prefers `ownServerId`, then smallest `serverId`.
 */
export function dedupeWaitingAgents<T extends QueueAgent>(
  agents: readonly T[],
  ownServerId?: string,
): T[] {
  const chosen = new Map<string, T>();
  for (const agent of agents) {
    const existing = chosen.get(agent.id);
    if (!existing || preferCandidate(existing, agent, ownServerId)) {
      chosen.set(agent.id, agent);
    }
  }
  return Array.from(chosen.values());
}

export function waitingQueue<T extends QueueAgent>(
  agents: Iterable<T>,
  buckets: readonly WaitingBucket[] = ENABLED_BUCKETS,
  options?: WaitingQueueOptions,
): T[] {
  const filtered: T[] = [];
  for (const agent of agents) {
    if (!agent.workspaceId || agent.archivedAt) continue;
    const wsMap =
      options?.activeWorkspacesByServer && agent.serverId !== undefined
        ? options.activeWorkspacesByServer.get(agent.serverId)
        : options?.activeWorkspaces;
    let workspace: QueueWorkspace | null = null;
    if (wsMap != null) {
      workspace = wsMap.get(agent.workspaceId) ?? null;
      if (!workspace || workspace.archivedAt || workspace.archivingAt) continue;
    }
    if (isHiddenAgent(agent, workspace)) continue;
    if (!buckets.some((bucket) => MATCHERS[bucket](agent))) continue;
    filtered.push(agent);
  }
  return dedupeWaitingAgents(filtered, options?.ownServerId).sort((a, b) =>
    compareKeys(queueKey(a), queueKey(b)),
  );
}

/**
 * The first agent after `cursor` in queue order, wrapping to the start. `cursor` is the key of
 * the agent the previous jump opened. Comparing keys rather than looking the agent up means
 * the cycle still advances when that agent was answered and left the queue. A null cursor
 * starts at the longest-waiting agent.
 */
export function nextAfter<T extends QueueAgent>(
  queue: readonly T[],
  cursor: QueueKey | null,
): T | null {
  if (queue.length === 0) return null;
  if (!cursor) return queue[0] ?? null;
  return queue.find((agent) => compareKeys(queueKey(agent), cursor) > 0) ?? queue[0] ?? null;
}
