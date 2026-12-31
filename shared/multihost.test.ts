import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as queue from "./queue.ts";

type HostsMod = typeof import("../client/hosts.ts");
type DirectoryMod = typeof import("../client/directory.ts");
type CursorMod = typeof import("../client/cursor.ts");
type RemoteApiMod = typeof import("../client/remote-api.ts");
type SidebarMod = {
  NextQuestionItem(props: unknown): unknown;
  mergeHostWaitingCache: typeof import("../client/sidebar-item.tsx").mergeHostWaitingCache;
};

function load<T>(file: string, imports: Record<string, unknown>, globals: Record<string, unknown> = {}): T {
  const module = { exports: {} };
  const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
    },
  });
  runInNewContext(outputText, {
    module,
    exports: module.exports,
    require: (id: string) => {
      assert.ok(Object.hasOwn(imports, id), `Unexpected dependency: ${id}`);
      return imports[id];
    },
    AbortController,
    setTimeout,
    clearTimeout,
    console,
    ...globals,
  });
  return module.exports as T;
}

function fakePaseo(
  pages: Array<{ entries: Array<{ agent: queue.QueueAgent }>; nextCursor?: string }>,
  failWith?: Error,
  workspaces?: { entries: queue.QueueWorkspace[]; failWith?: Error },
) {
  let calls = 0;
  let workspaceCalls = 0;
  const events: string[] = [];
  return {
    agents: {
      list: async (opts: { page?: { cursor?: string }; subscribe?: unknown }) => {
        events.push("agents");
        if (failWith) throw failWith;
        if (opts.subscribe) {
          return {
            subscription: {
              subscribe: () => {},
              release: async () => {},
            },
          };
        }
        const index = opts.page?.cursor ? Number(opts.page.cursor) : 0;
        calls++;
        const page = pages[index] ?? { entries: [] };
        return {
          entries: page.entries,
          pageInfo: {
            hasMore: Boolean(page.nextCursor),
            nextCursor: page.nextCursor ?? null,
          },
        };
      },
    },
    ...(workspaces
      ? {
          workspaces: {
            list: async () => {
              events.push("workspaces");
              workspaceCalls++;
              if (workspaces.failWith) throw workspaces.failWith;
              return {
                entries: workspaces.entries,
                pageInfo: { hasMore: false, nextCursor: null },
              };
            },
          },
        }
      : {}),
    getCalls: () => calls,
    getWorkspaceCalls: () => workspaceCalls,
    getEvents: () => events,
  };
}

describe("remote API guard", () => {
  it("catches synchronous disconnect throws and preserves wrapper identity per raw API", async () => {
    const mod = load<RemoteApiMod>("client/remote-api.ts", {});
    const raw = {
      agents: {
        list: () => {
          throw new Error("Paseo host is disconnected");
        },
        subscribe: () => {
          throw new Error("Paseo host is disconnected");
        },
      },
      workspaces: {
        list: () => {
          throw new Error("Paseo host is disconnected");
        },
      },
    };
    const wrappedA = mod.guardRemoteApi(raw as never);
    const wrappedB = mod.guardRemoteApi(raw as never);
    assert.equal(wrappedA, wrappedB);
    await assert.rejects(() => wrappedA.agents.list(), /disconnected/);
    await assert.rejects(() => wrappedA.workspaces.list(), /disconnected/);
    const unsub = wrappedA.agents.subscribe(() => {});
    assert.equal(typeof unsub, "function");
    unsub();
  });
});

describe("multi-host discovery", () => {
  it("falls back to the single host when Paseo does not expose useHosts/getPaseoClient", () => {
    const mod = load<HostsMod>("client/hosts.ts", {
      "@getpaseo/plugin/client": { usePaseo: () => ({}) },
      react: { useRef: <T>(v: T) => ({ current: v }) },
      "./remote-api": { guardRemoteApi: <T>(api: T) => api },
    });
    assert.equal(mod.readHostApis({ usePaseo: () => ({}) }), null);
    const ownApi = fakePaseo([]) as never;
    const targets = mod.resolveOnlineHosts(
      { id: "srv-local", label: "bigmac" },
      ownApi,
      [],
      () => null,
    );
    assert.deepEqual(
      Array.from(targets, (t) => ({
        serverId: t.serverId,
        label: t.label,
        sameApi: t.paseo === ownApi,
      })),
      [{ serverId: "srv-local", label: "bigmac", sameApi: true }],
    );
  });

  it("includes own host plus all other online hosts with borrowed APIs, skipping offline and failed connects", () => {
    const mod = load<HostsMod>("client/hosts.ts", {
      "@getpaseo/plugin/client": {
        useHosts: () => [],
        getPaseoClient: () => {
          throw new Error("unused");
        },
      },
      react: { useRef: <T>(v: T) => ({ current: v }) },
      "./remote-api": { guardRemoteApi: <T>(api: T) => api },
    });
    const ownApi = fakePaseo([]) as never;
    const vpsApi = fakePaseo([]) as never;
    const vpsReconnectApi = fakePaseo([]) as never;
    const macApi = fakePaseo([]) as never;
    const targets = mod.resolveOnlineHosts(
      { id: "srv-bigmac", label: "Local" },
      ownApi,
      [
        { serverId: "srv-bigmac", label: "bigmac", status: "online" },
        { serverId: "srv-vps", label: "vps-hub", status: "online" },
        { serverId: "srv-offline", label: "offline-box", status: "offline" },
        { serverId: "srv-flaky", label: "flaky-box", status: "online" },
        { serverId: "srv-mac", label: "mac", status: "online" },
      ],
      (id) => {
        if (id === "srv-vps") return vpsApi;
        if (id === "srv-mac") return macApi;
        return null;
      },
    );
    assert.deepEqual(
      Array.from(targets, (t) => ({ serverId: t.serverId, label: t.label })),
      [
        { serverId: "srv-bigmac", label: "bigmac" },
        { serverId: "srv-mac", label: "mac" },
        { serverId: "srv-vps", label: "vps-hub" },
      ],
    );
    assert.equal(mod.hostsCacheKey(targets), "srv-bigmac,srv-mac,srv-vps");
    const revBefore = mod.hostsRevisionKey(targets);
    const replaced = targets.map((t) =>
      t.serverId === "srv-vps" ? { ...t, paseo: vpsReconnectApi as never } : t,
    );
    assert.equal(mod.hostsCacheKey(replaced), "srv-bigmac,srv-mac,srv-vps");
    assert.notEqual(mod.hostsRevisionKey(replaced), revBefore);
  });
});

describe("multi-host agent aggregation", () => {
  it("merges waiting agents across all online hosts and tolerates one failing host", async () => {
    const dir = load<DirectoryMod>("client/directory.ts", {
      "../shared/queue": queue,
    });
    const bigmacApi = fakePaseo([
      {
        entries: [
          {
            agent: {
              id: "a-local",
              workspaceId: "w1",
              attentionReason: "permission",
              attentionTimestamp: "2026-12-09T10:00:00Z",
              pendingPermissions: [{}],
            },
          },
        ],
      },
    ]);
    const vpsApi = fakePaseo([
      {
        entries: [
          {
            agent: {
              id: "a-remote",
              workspaceId: "w2",
              attentionReason: "permission",
              attentionTimestamp: "2026-12-09T09:00:00Z",
              pendingPermissions: [{}],
            },
          },
        ],
      },
    ]);
    const brokenApi = fakePaseo([], new Error("timeout"));

    const result = await dir.readAllHostsAgents(
      [
        { serverId: "srv-bigmac", label: "bigmac", paseo: bigmacApi as never },
        { serverId: "srv-vps", label: "vps-hub", paseo: vpsApi as never },
        { serverId: "srv-mac", label: "mac", paseo: brokenApi as never },
      ],
      new AbortController().signal,
    );

    assert.deepEqual(Array.from(result.failedLabels), ["mac"]);
    assert.deepEqual(Array.from(result.failedServerIds), ["srv-mac"]);
    assert.deepEqual(Array.from(result.succeededServerIds), ["srv-bigmac", "srv-vps"]);
    const ordered = dir.selectWaitingQueue(result, "srv-bigmac");
    assert.deepEqual(
      ordered.map((a) => `${a.serverId}:${a.id}`),
      ["srv-vps:a-remote", "srv-bigmac:a-local"],
    );
  });

  it("skips workspaces.list when quiet, checks after agents.list when waiting, and fails open on workspace error", async () => {
    const dir = load<DirectoryMod>("client/directory.ts", {
      "../shared/queue": queue,
    });
    const quietApi = fakePaseo(
      [{ entries: [{ agent: { id: "idle-1", workspaceId: "w-idle", pendingPermissions: [] } }] }],
      undefined,
      { entries: [] },
    );
    const localApi = fakePaseo(
      [
        {
          entries: [
            {
              agent: {
                id: "stale-mac",
                workspaceId: "ws-archived",
                pendingPermissions: [{}],
                attentionTimestamp: "2026-12-31T20:00:00Z",
              },
            },
            {
              agent: {
                id: "archiving-mac",
                workspaceId: "ws-archiving",
                pendingPermissions: [{}],
                attentionTimestamp: "2026-12-31T20:05:00Z",
              },
            },
          ],
        },
      ],
      undefined,
      {
        entries: [
          { id: "ws-live" },
          { id: "ws-archiving", archivingAt: "2026-12-31T21:00:00Z" },
        ],
      },
    );
    const remoteFlakyWsApi = fakePaseo(
      [
        {
          entries: [
            {
              agent: {
                id: "real-remote",
                workspaceId: "ws-remote",
                pendingPermissions: [{}],
                attentionTimestamp: "2026-12-31T22:00:00Z",
              },
            },
          ],
        },
      ],
      undefined,
      { entries: [], failWith: new Error("workspace rpc unavailable") },
    );

    const result = await dir.readAllHostsAgents(
      [
        { serverId: "srv-quiet", label: "quiet", paseo: quietApi as never },
        { serverId: "srv-local", label: "mac", paseo: localApi as never },
        { serverId: "srv-remote", label: "vps-hub", paseo: remoteFlakyWsApi as never },
      ],
      new AbortController().signal,
    );

    assert.equal(quietApi.getWorkspaceCalls(), 0);
    assert.deepEqual(Array.from(localApi.getEvents()), ["agents", "workspaces"]);
    assert.equal(remoteFlakyWsApi.getWorkspaceCalls(), 1);
    assert.deepEqual(
      dir.selectWaitingQueue(result, "srv-local").map((a) => `${a.serverId}:${a.id}`),
      ["srv-remote:real-remote"],
    );
  });

  it("falls back when includeBackground is gated on older hosts and honors abort during stalled workspace list", async () => {
    const dir = load<DirectoryMod>("client/directory.ts", {
      "../shared/queue": queue,
    });
    const seenFilters: unknown[] = [];
    const olderHostApi = {
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "worker-1",
                workspaceId: "ws-ok",
                pendingPermissions: [{}],
              },
            },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      },
      workspaces: {
        list: async (opts: { filter?: { includeBackground?: boolean } }) => {
          seenFilters.push(opts.filter);
          if (opts.filter?.includeBackground) {
            throw new Error("Update the host to use background workspaces.");
          }
          return {
            entries: [{ id: "ws-ok" }],
            pageInfo: { hasMore: false, nextCursor: null },
          };
        },
      },
    };
    const res = await dir.readAllHostsAgents(
      [{ serverId: "srv-old", label: "old", paseo: olderHostApi as never }],
      new AbortController().signal,
    );
    assert.deepEqual(
      seenFilters.map((f) => (f ? { ...(f as Record<string, unknown>) } : f)),
      [{ includeBackground: true }, undefined],
    );
    assert.deepEqual(
      dir.selectWaitingQueue(res, "srv-old").map((a) => a.id),
      ["worker-1"],
    );

    const ac = new AbortController();
    const stalledApi = {
      agents: {
        list: async () => ({
          entries: [{ agent: { id: "a", workspaceId: "ws", pendingPermissions: [{}] } }],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      },
      workspaces: {
        list: () => new Promise<never>(() => {}),
      },
    };
    setTimeout(() => ac.abort(), 20);
    await assert.rejects(
      () =>
        dir.readAllHostsAgents(
          [{ serverId: "srv-stall", label: "stall", paseo: stalledApi as never }],
          ac.signal,
        ),
      /canceled/,
    );
  });

  it("throws when every host fails to list agents", async () => {
    const dir = load<DirectoryMod>("client/directory.ts", {
      "../shared/queue": queue,
    });
    const brokenA = fakePaseo([], new Error("down A"));
    const brokenB = fakePaseo([], new Error("down B"));
    await assert.rejects(
      () =>
        dir.readAllHostsAgents(
          [
            { serverId: "srv-a", label: "A", paseo: brokenA as never },
            { serverId: "srv-b", label: "B", paseo: brokenB as never },
          ],
          new AbortController().signal,
        ),
      /down A/,
    );
  });
});

describe("fleet-wide cursor sharing", () => {
  it("shares the cycle cursor across separate plugin bundle instances on the same globalThis", () => {
    const sharedGlobal: Record<PropertyKey, unknown> = {};
    const instanceA = load<CursorMod>("client/cursor.ts", {}, { globalThis: sharedGlobal });
    const instanceB = load<CursorMod>("client/cursor.ts", {}, { globalThis: sharedGlobal });

    assert.equal(instanceA.getCursor(), null);
    const key = queue.queueKey({
      id: "agent-1",
      serverId: "srv-vps",
      attentionTimestamp: "2026-12-09T09:00:00Z",
    });
    instanceA.setCursor(key);
    assert.deepEqual(instanceB.getCursor(), key);
  });
});

describe("JumpScreen multi-host navigation", () => {
  it("opens the longest-waiting remote agent using its target serverId", () => {
    const jsx = (type: string, props: unknown) => ({ type, props });
    const opened: Array<{ agentId: string; serverId?: string }> = [];
    let savedCursor: queue.QueueKey | null = null;
    const target: queue.QueueAgent & { serverId: string; hostLabel: string } = {
      id: "agent-remote",
      serverId: "srv-vps",
      hostLabel: "vps-hub",
      workspaceId: "w-remote",
      attentionReason: "permission",
      attentionTimestamp: "2026-12-09T08:00:00Z",
      pendingPermissions: [{}],
    };

    const { JumpScreen } = load<{ JumpScreen(props: unknown): unknown }>("client/jump.tsx", {
      "@getpaseo/plugin/client": { usePaseo: () => ({}) },
      "@tanstack/react-query": {
        useQuery: () => ({ data: { queue: [target], failedLabels: [] }, error: null, refetch: async () => {} }),
      },
      react: {
        useEffect: (fn: () => void) => fn(),
        useRef: <T>(v: T) => ({ current: v }),
      },
      "react/jsx-runtime": { jsx, jsxs: jsx },
      "react-native": { ActivityIndicator: "ActivityIndicator", Pressable: "Pressable", Text: "Text", View: "View" },
      "../shared/queue": queue,
      "./cursor": {
        getCursor: () => null,
        setCursor: (k: queue.QueueKey | null) => {
          savedCursor = k;
        },
      },
      "./directory": {
        readAllHostsAgents: async () => ({
          agents: [],
          failedLabels: [],
          activeWorkspacesByServer: new Map(),
          succeededServerIds: [],
          failedServerIds: [],
        }),
        selectWaitingQueue: () => [],
      },
      "./hosts": {
        useOnlineHosts: () => ({
          targets: [
            { serverId: "srv-bigmac", label: "bigmac", paseo: {} },
            { serverId: "srv-vps", label: "vps-hub", paseo: {} },
          ],
          hostsKey: "srv-bigmac,srv-vps",
          hostsRevisionKey: "srv-bigmac#1,srv-vps#2",
        }),
      },
    });

    JumpScreen({
      params: { n: "1" },
      host: { id: "srv-bigmac", label: "bigmac" },
      navigation: {
        openAgent: (arg: { agentId: string; serverId?: string }) => opened.push(arg),
      },
      theme: {
        colors: {
          surface0: "#181b19",
          foreground: "#fff",
          foregroundMuted: "#888",
          accent: "#09f",
          accentForeground: "#fff",
        },
      },
      layout: { compact: false, platform: "web" },
    });

    assert.deepEqual(
      opened.map((item) => ({ agentId: item.agentId, serverId: item.serverId })),
      [{ agentId: "agent-remote", serverId: "srv-vps" }],
    );
    assert.deepEqual(savedCursor, queue.queueKey(target));
  });
});

describe("sidebar multi-host observation", () => {
  it("subscribes to agent_update and workspace_update on every online host, retries failures, and releases on unmount", async () => {
    const jsx = (type: string, props: unknown) => ({ type, props });
    const subscribedAgents: Array<{ label: string; includeArchived: unknown }> = [];
    const subscribedWorkspaces: string[] = [];
    const released: string[] = [];
    const agentListeners = new Map<
      string,
      { snapshot: () => void; update: (msg: { type: string }) => void }
    >();
    const workspaceListeners = new Map<
      string,
      { snapshot: () => void; update: (msg: { type: string }) => void }
    >();
    const invalidated: unknown[] = [];
    const attempts = new Map<string, number>();

    const makeSubApi = (hostLabel: string, failAgentFirst = false) => ({
      agents: {
        list: async (opts: { filter?: { includeArchived?: boolean } }) => {
          const n = (attempts.get(hostLabel) ?? 0) + 1;
          attempts.set(hostLabel, n);
          if (failAgentFirst && n === 1) throw new Error("transient connect error");
          subscribedAgents.push({
            label: hostLabel,
            includeArchived: opts.filter?.includeArchived,
          });
          return {
            subscription: {
              subscribe: (handlers: {
                snapshot: () => void;
                update: (msg: { type: string }) => void;
              }) => {
                agentListeners.set(hostLabel, handlers);
              },
              release: async () => {
                released.push(`agent:${hostLabel}`);
              },
            },
          };
        },
      },
      workspaces: {
        list: async () => {
          subscribedWorkspaces.push(hostLabel);
          return {
            subscription: {
              subscribe: (handlers: {
                snapshot: () => void;
                update: (msg: { type: string }) => void;
              }) => {
                workspaceListeners.set(hostLabel, handlers);
              },
              release: async () => {
                released.push(`workspace:${hostLabel}`);
              },
            },
          };
        },
      },
    });

    const cleanups: Array<() => void> = [];
    const { NextQuestionItem, mergeHostWaitingCache } = load<SidebarMod>("client/sidebar-item.tsx", {
      "@getpaseo/plugin/client": { usePaseo: () => ({}) },
      "@getpaseo/plugin/client/ui": { SidebarRow: "SidebarRow" },
      "@tanstack/react-query": {
        useQuery: () => ({ data: 2 }),
        useQueryClient: () => ({
          invalidateQueries: (arg: unknown) => invalidated.push(arg),
        }),
      },
      react: {
        useEffect: (fn: () => (() => void) | void) => {
          const c = fn();
          if (c) cleanups.push(c);
        },
        useRef: <T>(v: T) => ({ current: v }),
        useSyncExternalStore: (_: unknown, snapshot: () => string) => snapshot(),
      },
      "react/jsx-runtime": { jsx, jsxs: jsx },
      "react-native": { Text: "Text", View: "View" },
      "../shared/shortcut": { formatCombo: () => "" },
      "./web": {
        isMac: true,
        readCombo: () => ({}),
        shortcutsSupported: false,
        subscribeCombo: () => () => {},
      },
      "../shared/queue": queue,
      "./directory": {
        readAllHostsAgents: async () => ({
          agents: [],
          failedLabels: [],
          activeWorkspacesByServer: new Map(),
          succeededServerIds: [],
          failedServerIds: [],
        }),
      },
      "./hosts": {
        useOnlineHosts: () => ({
          targets: [
            { serverId: "srv-bigmac", label: "bigmac", paseo: makeSubApi("bigmac") },
            { serverId: "srv-vps", label: "vps-hub", paseo: makeSubApi("vps-hub", true) },
          ],
          hostsKey: "srv-bigmac,srv-vps",
          hostsRevisionKey: "srv-bigmac#1,srv-vps#2",
        }),
      },
      "./jump": { JUMP_SCREEN_ID: "jump" },
    });

    NextQuestionItem({
      host: { id: "srv-bigmac", label: "bigmac" },
      theme: { colors: { surface0: "#181b19", foregroundMuted: "#888" } },
      openScreen: () => {},
      currentScreen: null,
    });

    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(subscribedAgents, [{ label: "bigmac", includeArchived: false }]);
    assert.deepEqual(subscribedWorkspaces, ["bigmac", "vps-hub"]);

    // Wait for vps-hub bounded backoff retry (2000ms) and verify refresh fires on recovery.
    await new Promise((r) => setTimeout(r, 2_100));
    assert.deepEqual(subscribedAgents, [
      { label: "bigmac", includeArchived: false },
      { label: "vps-hub", includeArchived: false },
    ]);
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(invalidated.length, 1);

    workspaceListeners.get("bigmac")?.update({ type: "workspace_update" });
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(invalidated.length, 2);

    // Partial failure keeps online remote host count cached; offline removal evicts immediately.
    const cache = new Map();
    const initialCount = mergeHostWaitingCache(
      cache,
      [{ serverId: "srv-bigmac" }, { serverId: "srv-vps" }],
      {
        agents: [
          {
            id: "a-remote",
            serverId: "srv-vps",
            hostLabel: "vps-hub",
            workspaceId: "ws-r",
            pendingPermissions: [{}],
          },
        ],
        failedLabels: [],
        activeWorkspacesByServer: new Map([
          ["srv-bigmac", new Map()],
          ["srv-vps", new Map([["ws-r", { id: "ws-r" }]])],
        ]),
        succeededServerIds: ["srv-bigmac", "srv-vps"],
        failedServerIds: [],
      },
      "srv-bigmac",
    );
    assert.equal(initialCount, 1);
    const partialCount = mergeHostWaitingCache(
      cache,
      [{ serverId: "srv-bigmac" }, { serverId: "srv-vps" }],
      {
        agents: [],
        failedLabels: ["vps-hub"],
        activeWorkspacesByServer: new Map([["srv-bigmac", new Map()]]),
        succeededServerIds: ["srv-bigmac"],
        failedServerIds: ["srv-vps"],
      },
      "srv-bigmac",
    );
    assert.equal(partialCount, 1);
    const offlineCount = mergeHostWaitingCache(
      cache,
      [{ serverId: "srv-bigmac" }],
      {
        agents: [],
        failedLabels: [],
        activeWorkspacesByServer: new Map([["srv-bigmac", new Map()]]),
        succeededServerIds: ["srv-bigmac"],
        failedServerIds: [],
      },
      "srv-bigmac",
    );
    assert.equal(offlineCount, 0);

    for (const c of cleanups) c();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(released.includes("agent:bigmac"));
    assert.ok(released.includes("agent:vps-hub"));
    assert.ok(released.includes("workspace:bigmac"));
    assert.ok(released.includes("workspace:vps-hub"));
  });
});
