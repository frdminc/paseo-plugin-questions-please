import { usePaseo, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { formatCombo } from "../shared/shortcut";
import { isMac, readCombo, shortcutsSupported, subscribeCombo } from "./web";
import { dedupeWaitingAgents, waitingQueue } from "../shared/queue";
import {
  readAllHostsAgents,
  type HostQueueAgent,
  type MultiHostReadResult,
} from "./directory";
import { useOnlineHosts, type HostTarget } from "./hosts";
import { JUMP_SCREEN_ID } from "./jump";

const COUNT_KEY_PREFIX = ["questions-please", "count"] as const;
const REFRESH_DEBOUNCE_MS = 400;
const BACKSTOP_MS = 30_000;
const PARTIAL_FAILURE_RETRY_MS = 5_000;
// Bounded recovery delays adapted from Better Paseo Tasks (`LIST_RECOVERY_DELAYS_MS`,
// MIT License, Copyright (c) 2026 ABorakati).
const SUBSCRIPTION_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000] as const;

/**
 * Update per-host cached waiting agents after a multi-host poll.
 * Evicts offline hosts immediately, replaces succeeded hosts with verified
 * entries, retains cached entries for transiently failing online hosts, and
 * deduplicates across hosts.
 */
export function mergeHostWaitingCache(
  cache: Map<string, HostQueueAgent[]>,
  targets: readonly Pick<HostTarget, "serverId">[],
  result: MultiHostReadResult,
  ownServerId?: string,
): number {
  const liveIds = new Set(targets.map((target) => target.serverId));
  for (const serverId of Array.from(cache.keys())) {
    if (!liveIds.has(serverId)) cache.delete(serverId);
  }
  const byServer = new Map<string, HostQueueAgent[]>();
  for (const agent of result.agents) {
    let list = byServer.get(agent.serverId);
    if (!list) {
      list = [];
      byServer.set(agent.serverId, list);
    }
    list.push(agent);
  }
  for (const serverId of result.succeededServerIds) {
    const verified = waitingQueue(byServer.get(serverId) ?? [], undefined, {
      activeWorkspaces: result.activeWorkspacesByServer.get(serverId),
    });
    cache.set(serverId, verified);
  }
  const combined: HostQueueAgent[] = [];
  for (const target of targets) {
    const entries = cache.get(target.serverId);
    if (entries) combined.push(...entries);
  }
  return dedupeWaitingAgents(combined, ownServerId).length;
}

/**
 * How many agents are waiting across all online hosts. Daemon updates on any host trigger a
 * re-read; a slow poll backs them up.
 */
function useWaitingCount(host: { id: string; label: string }): number | null {
  const paseo = usePaseo();
  const { targets, hostsRevisionKey } = useOnlineHosts(host, paseo);
  const queryClient = useQueryClient();
  const hostCacheRef = useRef<Map<string, HostQueueAgent[]>>(new Map());
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = undefined;
    };
  }, []);

  const count = useQuery({
    queryKey: [...COUNT_KEY_PREFIX, hostsRevisionKey],
    queryFn: async ({ signal }) => {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = undefined;
      const scheduleRetry = () => {
        if (signal.aborted) return;
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = undefined;
          void queryClient.invalidateQueries({ queryKey: COUNT_KEY_PREFIX });
        }, PARTIAL_FAILURE_RETRY_MS);
      };
      let result: MultiHostReadResult;
      try {
        result = await readAllHostsAgents(targets, signal);
      } catch (error) {
        scheduleRetry();
        throw error;
      }
      if (result.failedServerIds.length > 0) scheduleRetry();
      return mergeHostWaitingCache(hostCacheRef.current, targets, result, host.id);
    },
    refetchInterval: BACKSTOP_MS,
    staleTime: REFRESH_DEBOUNCE_MS,
  });

  useEffect(() => {
    const lifetime = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const retryTimers = new Set<ReturnType<typeof setTimeout>>();
    const releases: Array<() => Promise<void>> = [];
    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () => void queryClient.invalidateQueries({ queryKey: COUNT_KEY_PREFIX }),
        REFRESH_DEBOUNCE_MS,
      );
    };

    const observeStream = <T,>(
      label: string,
      open: () => Promise<{
        subscription?: {
          subscribe(handlers: { snapshot: () => void; update: (message: T) => void }): void;
          release(): Promise<void>;
        };
      }>,
      isRelevant: (message: T) => boolean,
      attempt = 0,
    ) => {
      void open()
        .then(async ({ subscription }) => {
          if (!subscription) return;
          if (lifetime.signal.aborted) {
            await subscription.release();
            return;
          }
          releases.push(() => subscription.release());
          subscription.subscribe({
            snapshot: refresh,
            update: (message) => {
              if (isRelevant(message)) refresh();
            },
          });
          if (attempt > 0) refresh();
        })
        .catch((error: unknown) => {
          if (lifetime.signal.aborted) return;
          console.error(`questions-please: ${label} observation failed`, error);
          const delay =
            SUBSCRIPTION_RETRY_DELAYS_MS[
              Math.min(attempt, SUBSCRIPTION_RETRY_DELAYS_MS.length - 1)
            ]!;
          const retry = setTimeout(() => {
            retryTimers.delete(retry);
            if (!lifetime.signal.aborted) observeStream(label, open, isRelevant, attempt + 1);
          }, delay);
          retryTimers.add(retry);
        });
    };

    for (const target of targets) {
      observeStream<{ type: string }>(
        `agent on ${target.label}`,
        () =>
          target.paseo.agents.list({
            filter: { includeArchived: false },
            subscribe: {},
            signal: lifetime.signal,
          }),
        (message) => message.type === "agent_update",
      );
      if (typeof target.paseo.workspaces?.list === "function") {
        observeStream<{ type: string }>(
          `workspace on ${target.label}`,
          () => target.paseo.workspaces.list({ subscribe: {} }),
          (message) => message.type === "workspace_update",
        );
      }
    }

    return () => {
      lifetime.abort();
      clearTimeout(timer);
      for (const retry of retryTimers) clearTimeout(retry);
      retryTimers.clear();
      for (const release of releases) void release().catch(() => {});
    };
  }, [targets, queryClient]);

  return count.data ?? null;
}

function shortcutLabel(): string {
  return shortcutsSupported ? formatCombo(readCombo(), isMac) : "";
}

export function NextQuestionItem({
  host,
  currentScreen,
  openScreen,
  theme,
}: PluginSidebarItemProps) {
  const count = useWaitingCount(host ?? { id: "", label: "" });
  const shortcut = useSyncExternalStore(subscribeCombo, shortcutLabel, () => "");
  // Match Better Paseo Tasks' status palette, which is brighter than statusWarning.
  const rgb = theme.colors.surface0.match(/^#([0-9a-f]{6})/i)?.[1];
  const channels = rgb
    ? [0, 2, 4].map((offset) => Number.parseInt(rgb.slice(offset, offset + 2), 16))
    : theme.colors.surface0
        .match(/^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i)
        ?.slice(1, 4)
        .map(Number);
  const dark =
    !channels || (0.299 * channels[0]! + 0.587 * channels[1]! + 0.114 * channels[2]!) / 255 < 0.5;
  const warning = dark ? "#db932e" : "#b37824";
  return (
    <SidebarRow
      icon="CircleAlert"
      label="Questions please"
      trailing={
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {count !== null && count > 0 && shortcut ? (
            <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>{shortcut}</Text>
          ) : null}
          {count !== null && count > 0 ? (
            <View
              accessible
              accessibilityLabel={`${count} waiting for input`}
              style={{ flexDirection: "row", alignItems: "center", gap: 3 }}
            >
              <View
                style={{ width: 14, height: 14, alignItems: "center", justifyContent: "center" }}
              >
                <View
                  style={{
                    width: 10.5,
                    height: 10.5,
                    borderRadius: 5.25,
                    borderWidth: 1.3125,
                    borderColor: warning,
                  }}
                />
              </View>
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: "600",
                  color: warning,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {count}
              </Text>
            </View>
          ) : null}
        </View>
      }
      active={currentScreen?.screenId === JUMP_SCREEN_ID}
      onPress={() => openScreen({ screenId: JUMP_SCREEN_ID, params: { n: String(Date.now()) } })}
    />
  );
}
