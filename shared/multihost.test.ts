import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as queue from "./queue.ts";

type HostsMod = typeof import("../client/hosts.ts");
type DirectoryMod = typeof import("../client/directory.ts");
type CursorMod = typeof import("../client/cursor.ts");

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

function fakePaseo(pages: Array<{ entries: Array<{ agent: queue.QueueAgent }>; nextCursor?: string }>, failWith?: Error) {
  let calls = 0;
  return {
    agents: {
      list: async (opts: { page?: { cursor?: string }; subscribe?: unknown }) => {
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
    getCalls: () => calls,
  };
}

describe("multi-host discovery", () => {
  it("falls back to the single host when Paseo does not expose useHosts/getPaseoClient", () => {
    const mod = load<HostsMod>("client/hosts.ts", {
      "@getpaseo/plugin/client": { usePaseo: () => ({}) },
      react: { useRef: <T>(v: T) => ({ current: v }) },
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
    });
    const ownApi = fakePaseo([]) as never;
    const vpsApi = fakePaseo([]) as never;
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
  });
});

describe("multi-host agent aggregation", () => {
  it("merges waiting agents across all online hosts and tolerates one failing host", async () => {
    const dir = load<DirectoryMod>("client/directory.ts", {});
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
    const ordered = queue.waitingQueue(result.agents);
    assert.deepEqual(
      ordered.map((a) => `${a.serverId}:${a.id}`),
      ["srv-vps:a-remote", "srv-bigmac:a-local"],
    );
  });

  it("throws when every host fails to list agents", async () => {
    const dir = load<DirectoryMod>("client/directory.ts", {});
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
      "./directory": { readAllHostsAgents: async () => ({ agents: [], failedLabels: [] }) },
      "./hosts": {
        useOnlineHosts: () => ({
          targets: [
            { serverId: "srv-bigmac", label: "bigmac", paseo: {} },
            { serverId: "srv-vps", label: "vps-hub", paseo: {} },
          ],
          hostsKey: "srv-bigmac,srv-vps",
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
  it("subscribes to agent_update on every online host and releases all subscriptions on unmount", async () => {
    const jsx = (type: string, props: unknown) => ({ type, props });
    const subscribedHosts: string[] = [];
    const releasedHosts: string[] = [];
    const listeners = new Map<string, { snapshot: () => void; update: (msg: { type: string }) => void }>();
    const invalidated: unknown[] = [];

    const makeSubApi = (hostLabel: string) => ({
      agents: {
        list: async () => {
          subscribedHosts.push(hostLabel);
          return {
            subscription: {
              subscribe: (handlers: { snapshot: () => void; update: (msg: { type: string }) => void }) => {
                listeners.set(hostLabel, handlers);
              },
              release: async () => {
                releasedHosts.push(hostLabel);
              },
            },
          };
        },
      },
    });

    let cleanup: (() => void) | undefined;
    const { NextQuestionItem } = load<{ NextQuestionItem(props: unknown): unknown }>(
      "client/sidebar-item.tsx",
      {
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
            cleanup = fn() || undefined;
          },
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
        "./directory": { readAllHostsAgents: async () => ({ agents: [], failedLabels: [] }) },
        "./hosts": {
          useOnlineHosts: () => ({
            targets: [
              { serverId: "srv-bigmac", label: "bigmac", paseo: makeSubApi("bigmac") },
              { serverId: "srv-vps", label: "vps-hub", paseo: makeSubApi("vps-hub") },
            ],
            hostsKey: "srv-bigmac,srv-vps",
          }),
        },
        "./jump": { JUMP_SCREEN_ID: "jump" },
      },
    );

    NextQuestionItem({
      host: { id: "srv-bigmac", label: "bigmac" },
      theme: { colors: { surface0: "#181b19", foregroundMuted: "#888" } },
      openScreen: () => {},
      currentScreen: null,
    });

    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(subscribedHosts, ["bigmac", "vps-hub"]);
    listeners.get("vps-hub")?.update({ type: "agent_update" });
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(invalidated.length, 1);

    cleanup?.();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(releasedHosts, ["bigmac", "vps-hub"]);
  });
});
