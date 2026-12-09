import type { QueueAgent } from "../shared/queue";
import type { HostTarget, PaseoApi } from "./hosts";

const PAGE_LIMIT = 200;

export interface HostQueueAgent extends QueueAgent {
  serverId: string;
  hostLabel: string;
}

export interface MultiHostReadResult {
  agents: HostQueueAgent[];
  failedLabels: string[];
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
 * Every non-archived agent across all online hosts.
 * Tolerates partial host failures so one unreachable machine never hides waiting
 * questions on healthy hosts; throws only if every host failed or the read was aborted.
 */
export async function readAllHostsAgents(
  targets: readonly HostTarget[],
  signal: AbortSignal,
): Promise<MultiHostReadResult> {
  if (signal.aborted) throw new Error("The agent list request was canceled.");
  if (targets.length === 0) return { agents: [], failedLabels: [] };

  const settled = await Promise.allSettled(
    targets.map(async (target) => {
      const list = await readAllAgents(target.paseo, signal);
      return list.map(
        (agent): HostQueueAgent => ({
          ...agent,
          serverId: target.serverId,
          hostLabel: target.label,
        }),
      );
    }),
  );

  if (signal.aborted) throw new Error("The agent list request was canceled.");

  const agents: HostQueueAgent[] = [];
  const failedLabels: string[] = [];
  let firstError: unknown;

  for (let i = 0; i < settled.length; i++) {
    const result = settled[i]!;
    const target = targets[i]!;
    if (result.status === "fulfilled") {
      agents.push(...result.value);
    } else {
      failedLabels.push(target.label);
      if (firstError === undefined) firstError = result.reason;
    }
  }

  if (failedLabels.length === targets.length && firstError !== undefined) {
    throw firstError instanceof Error ? firstError : new Error(String(firstError));
  }

  return { agents, failedLabels };
}
