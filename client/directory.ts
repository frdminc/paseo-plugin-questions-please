import { waitingQueue, type QueueAgent, type QueueWorkspace } from "../shared/queue";
import type { HostTarget, PaseoApi } from "./hosts";

const PAGE_LIMIT = 200;

export interface HostQueueAgent extends QueueAgent {
  serverId: string;
  hostLabel: string;
}

export interface MultiHostReadResult {
  agents: HostQueueAgent[];
  failedLabels: string[];
  activeWorkspacesByServer: Map<string, Map<string, QueueWorkspace> | null>;
  succeededServerIds: string[];
  failedServerIds: string[];
}

/** Every non-archived agent on a single host, across all workspaces. */
export async function readAllAgents(paseo: PaseoApi, signal: AbortSignal): Promise<QueueAgent[]> {
  const agents: QueueAgent[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    if (signal.aborted) throw new Error("The agent list request was canceled.");
    const page = await paseo.agents.list({
      filter: { includeArchived: false },
      page: cursor ? { limit: PAGE_LIMIT, cursor } : { limit: PAGE_LIMIT },
      signal,
      timeout: 15_000,
    });
    for (const { agent } of page.entries) agents.push(agent);
    if (!page.pageInfo.hasMore) return agents;
    const next = page.pageInfo.nextCursor;
    if (!next || seenCursors.has(next)) throw new Error("The agent list could not finish paging.");
    seenCursors.add(next);
    cursor = next;
  }
}

/**
 * Every active workspace on a single host. Returns `null` when the host does not
 * expose `workspaces.list` or the read fails (fail-open so a transient workspace
 * RPC error never hides a real waiting question).
 */
export async function readActiveWorkspaces(
  paseo: PaseoApi,
  signal: AbortSignal,
  hostLabel = "host",
): Promise<Map<string, QueueWorkspace> | null> {
  if (typeof paseo.workspaces?.list !== "function") return null;
  const active = new Map<string, QueueWorkspace>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  try {
    for (;;) {
      if (signal.aborted) throw new Error("The workspace list request was canceled.");
      const page = await paseo.workspaces.list({
        page: cursor ? { limit: PAGE_LIMIT, cursor } : { limit: PAGE_LIMIT },
      });
      if (signal.aborted) throw new Error("The workspace list request was canceled.");
      for (const workspace of page.entries) active.set(workspace.id, workspace);
      if (!page.pageInfo.hasMore) return active;
      const next = page.pageInfo.nextCursor;
      if (!next || seenCursors.has(next)) {
        throw new Error("The workspace list could not finish paging.");
      }
      seenCursors.add(next);
      cursor = next;
    }
  } catch (error) {
    if (signal.aborted) throw error;
    console.warn(`questions-please: active workspace check failed on ${hostLabel}`, error);
    return null;
  }
}

/**
 * Every non-archived agent across all online hosts, plus active workspace maps
 * for hosts that have at least one waiting candidate.
 * Tolerates partial host failures so one unreachable machine never hides waiting
 * questions on healthy hosts; throws only if every host failed or the read was aborted.
 */
export async function readAllHostsAgents(
  targets: readonly HostTarget[],
  signal: AbortSignal,
): Promise<MultiHostReadResult> {
  if (signal.aborted) throw new Error("The agent list request was canceled.");
  if (targets.length === 0) {
    return {
      agents: [],
      failedLabels: [],
      activeWorkspacesByServer: new Map(),
      succeededServerIds: [],
      failedServerIds: [],
    };
  }

  const settled = await Promise.allSettled(
    targets.map(async (target) => {
      // Read agents first, then workspaces only when candidates exist: skips
      // extra RPCs on quiet hosts and avoids racing a brand-new workspace creation.
      const list = await readAllAgents(target.paseo, signal);
      const tagged = list.map(
        (agent): HostQueueAgent => ({
          ...agent,
          serverId: target.serverId,
          hostLabel: target.label,
        }),
      );
      const activeWorkspaces =
        waitingQueue(tagged).length > 0
          ? await readActiveWorkspaces(target.paseo, signal, target.label)
          : null;
      return { tagged, activeWorkspaces };
    }),
  );

  if (signal.aborted) throw new Error("The agent list request was canceled.");

  const agents: HostQueueAgent[] = [];
  const failedLabels: string[] = [];
  const activeWorkspacesByServer = new Map<string, Map<string, QueueWorkspace> | null>();
  const succeededServerIds: string[] = [];
  const failedServerIds: string[] = [];
  let firstError: unknown;

  for (let i = 0; i < settled.length; i++) {
    const result = settled[i]!;
    const target = targets[i]!;
    if (result.status === "fulfilled") {
      agents.push(...result.value.tagged);
      activeWorkspacesByServer.set(target.serverId, result.value.activeWorkspaces);
      succeededServerIds.push(target.serverId);
    } else {
      failedLabels.push(target.label);
      failedServerIds.push(target.serverId);
      if (firstError === undefined) firstError = result.reason;
    }
  }

  if (failedLabels.length === targets.length && firstError !== undefined) {
    throw firstError instanceof Error ? firstError : new Error(String(firstError));
  }

  return {
    agents,
    failedLabels,
    activeWorkspacesByServer,
    succeededServerIds,
    failedServerIds,
  };
}

/** Apply active-workspace filtering, helper/background hiding, deduplication, and ordering. */
export function selectWaitingQueue(
  result: MultiHostReadResult,
  ownServerId?: string,
): HostQueueAgent[] {
  return waitingQueue(result.agents, undefined, {
    activeWorkspacesByServer: result.activeWorkspacesByServer,
    ownServerId,
  });
}
