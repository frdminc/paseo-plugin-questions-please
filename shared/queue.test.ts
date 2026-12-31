import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  dedupeWaitingAgents,
  isHiddenAgent,
  nextAfter,
  queueKey,
  waitingQueue,
  type QueueAgent,
  type QueueWorkspace,
} from "./queue.ts";

function agent(id: string, over: Partial<QueueAgent> = {}): QueueAgent {
  return {
    id,
    workspaceId: "ws",
    attentionReason: "permission",
    attentionTimestamp: "2026-10-30T10:00:00Z",
    pendingPermissions: [{}],
    ...over,
  };
}

const ids = (list: readonly QueueAgent[]) => list.map((a) => a.id);

describe("waitingQueue", () => {
  it("keeps only agents with a pending permission, ordered longest waiting first", () => {
    const queue = waitingQueue([
      agent("late", { attentionTimestamp: "2026-10-30T12:00:00Z" }),
      agent("idle", { pendingPermissions: [], attentionReason: null }),
      agent("finished", { pendingPermissions: [], attentionReason: "finished" }),
      agent("early", { attentionTimestamp: "2026-10-30T09:00:00Z" }),
    ]);
    assert.deepEqual(ids(queue), ["early", "late"]);
  });

  it("suppresses stale permission attention when pendingPermissions is explicitly empty", () => {
    assert.deepEqual(
      ids(waitingQueue([agent("stale", { pendingPermissions: [], attentionReason: "permission" })])),
      [],
    );
  });

  it("counts permission attention without a pending list, as the daemon's own bucket does", () => {
    assert.deepEqual(ids(waitingQueue([agent("a", { pendingPermissions: undefined })])), ["a"]);
  });

  it("excludes archived agents and agents without a workspace", () => {
    const queue = waitingQueue([
      agent("archived", { archivedAt: "2026-10-30T00:00:00Z" }),
      agent("orphan", { workspaceId: null }),
      agent("ok"),
    ]);
    assert.deepEqual(ids(queue), ["ok"]);
  });

  it("excludes agents whose workspace is missing, archived, or archiving", () => {
    const active = new Map<string, QueueWorkspace>([
      ["ws-live", { id: "ws-live" }],
      ["ws-archived", { id: "ws-archived", archivedAt: "2026-12-23T08:50:02.995Z" }],
      ["ws-archiving", { id: "ws-archiving", archivingAt: "2026-12-31T22:00:00.000Z" }],
    ]);
    const queue = waitingQueue(
      [
        // Mirrors live mac bug: d436e34f in wks_aa7ef1528f45a37b (absent from active list).
        agent("d436e34f", { workspaceId: "wks_aa7ef1528f45a37b" }),
        agent("in-archived", { workspaceId: "ws-archived" }),
        agent("in-archiving", { workspaceId: "ws-archiving" }),
        agent("live", { workspaceId: "ws-live" }),
      ],
      undefined,
      { activeWorkspaces: active },
    );
    assert.deepEqual(ids(queue), ["live"]);
  });

  it("fails open when activeWorkspaces is null or missing for a host", () => {
    const byServer = new Map<string, ReadonlyMap<string, QueueWorkspace> | null>([
      ["srv-ok", new Map([["ws-live", { id: "ws-live" }]])],
      ["srv-fail", null],
    ]);
    const queue = waitingQueue(
      [
        agent("stale-local", { serverId: "srv-ok", workspaceId: "ws-gone" }),
        agent("live-local", { serverId: "srv-ok", workspaceId: "ws-live" }),
        agent("remote-open", { serverId: "srv-fail", workspaceId: "ws-remote" }),
      ],
      undefined,
      { activeWorkspacesByServer: byServer },
    );
    assert.deepEqual(ids(queue), ["remote-open", "live-local"]);
  });

  it("hides helper and background agents except top-level dispatched workers", () => {
    const bgWs: QueueWorkspace = { id: "ws-bg", background: true };
    assert.equal(
      isHiddenAgent(agent("title", { labels: { "better-paseo.purpose": "title-generation" } })),
      true,
    );
    assert.equal(
      isHiddenAgent(agent("xlate", { labels: { "better-paseo.purpose": "timeline-translation" } })),
      true,
    );
    assert.equal(isHiddenAgent(agent("writer", { labels: { "baton-writer": "1" } })), true);
    assert.equal(isHiddenAgent(agent("bg", { background: true })), true);
    assert.equal(isHiddenAgent(agent("in-bg-ws"), bgWs), true);
    assert.equal(
      isHiddenAgent(
        agent("child-worker", {
          background: true,
          labels: {
            "paseo.parent-agent-id": "parent-1",
            "paseo-bots.session-role": "dispatched-worker",
          },
        }),
      ),
      true,
    );
    assert.equal(
      isHiddenAgent(
        agent("top-worker", {
          background: true,
          labels: { "paseo-bots.session-role": "dispatched-worker" },
        }),
        bgWs,
      ),
      false,
    );
    const active = new Map<string, QueueWorkspace>([
      ["ws-live", { id: "ws-live" }],
      ["ws-bg", bgWs],
    ]);
    const queue = waitingQueue(
      [
        agent("title", { workspaceId: "ws-live", labels: { "better-paseo.purpose": "title-generation" } }),
        agent("writer", { workspaceId: "ws-live", labels: { "baton-writer": "1" } }),
        agent("bg", { workspaceId: "ws-live", background: true }),
        agent("top-worker", {
          workspaceId: "ws-bg",
          background: true,
          labels: { "paseo-bots.session-role": "dispatched-worker" },
        }),
      ],
      undefined,
      { activeWorkspaces: active },
    );
    assert.deepEqual(ids(queue), ["top-worker"]);
  });

  it("sorts an agent with no timestamp after dated ones and breaks ties by id", () => {
    const queue = waitingQueue([
      agent("undated", { attentionTimestamp: null }),
      agent("b"),
      agent("a"),
    ]);
    assert.deepEqual(ids(queue), ["a", "b", "undated"]);
  });

  it("deduplicates same agent id across hosts preferring ownServerId after filtering", () => {
    assert.deepEqual(
      dedupeWaitingAgents(
        [
          agent("dup", { serverId: "srv-a" }),
          agent("dup", { serverId: "srv-own" }),
        ],
        "srv-own",
      ).map((a) => `${a.serverId}:${a.id}`),
      ["srv-own:dup"],
    );

    const byServer = new Map<string, ReadonlyMap<string, QueueWorkspace> | null>([
      ["srv-own", new Map()],
      ["srv-remote", new Map([["ws-remote", { id: "ws-remote" }]])],
    ]);
    const queue = waitingQueue(
      [
        agent("dup", { serverId: "srv-own", workspaceId: "ws-archived" }),
        agent("dup", { serverId: "srv-remote", workspaceId: "ws-remote" }),
      ],
      undefined,
      { activeWorkspacesByServer: byServer, ownServerId: "srv-own" },
    );
    assert.deepEqual(
      queue.map((a) => `${a.serverId}:${a.id}`),
      ["srv-remote:dup"],
    );
  });

  it("orders waiting agents across multiple hosts and breaks timestamp ties by serverId then id", () => {
    const queue = waitingQueue([
      agent("same-id-a", { serverId: "srv-b", attentionTimestamp: "2026-10-30T10:00:00Z" }),
      agent("same-id-b", { serverId: "srv-a", attentionTimestamp: "2026-10-30T10:00:00Z" }),
      agent("earliest", { serverId: "srv-c", attentionTimestamp: "2026-10-30T09:00:00Z" }),
    ]);
    assert.deepEqual(
      queue.map((a) => `${a.serverId}:${a.id}`),
      ["srv-c:earliest", "srv-a:same-id-b", "srv-b:same-id-a"],
    );
  });
});

describe("nextAfter", () => {
  const queue = waitingQueue([
    agent("a", { attentionTimestamp: "2026-10-30T09:00:00Z" }),
    agent("b", { attentionTimestamp: "2026-10-30T10:00:00Z" }),
    agent("c", { attentionTimestamp: "2026-10-30T11:00:00Z" }),
  ]);

  it("starts at the longest-waiting agent with no cursor", () => {
    assert.equal(nextAfter(queue, null)?.id, "a");
  });

  it("visits every waiting agent in order and wraps, while all stay waiting", () => {
    const visited: string[] = [];
    let cursor = null as ReturnType<typeof queueKey> | null;
    for (let i = 0; i < 4; i++) {
      const next = nextAfter(queue, cursor);
      assert.ok(next);
      visited.push(next.id);
      cursor = queueKey(next);
    }
    assert.deepEqual(visited, ["a", "b", "c", "a"]);
  });

  it("still advances when the agent last opened was answered and left the queue", () => {
    const afterB = queueKey(queue[1]!);
    const withoutB = queue.filter((a) => a.id !== "b");
    assert.equal(nextAfter(withoutB, afterB)?.id, "c");
  });

  it("returns the only waiting agent again rather than nothing", () => {
    const only = [queue[0]!];
    assert.equal(nextAfter(only, queueKey(only[0]!))?.id, "a");
  });

  it("returns null when nothing is waiting", () => {
    assert.equal(nextAfter([], queueKey(queue[0]!)), null);
  });
});
