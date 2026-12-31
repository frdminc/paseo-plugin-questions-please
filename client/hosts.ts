import * as pluginClient from "@getpaseo/plugin/client";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { useRef } from "react";
import { guardRemoteApi } from "./remote-api";

export type PaseoApi = PluginClientContext["paseo"];

/** A host as Paseo's `useHosts()` reports it. */
export interface HostSummary {
  readonly serverId: string;
  readonly label: string;
  readonly status: "idle" | "connecting" | "online" | "offline" | "error";
}

/** An online host that this plugin can query and observe. */
export interface HostTarget {
  readonly serverId: string;
  readonly label: string;
  readonly paseo: PaseoApi;
}

interface HostApis {
  useHosts(): readonly HostSummary[];
  getPaseoClient(serverId: string): PaseoApi;
}

/**
 * Feature-detect `useHosts` and `getPaseoClient` on `@getpaseo/plugin/client`.
 * Older Paseo hosts or minimal test adapters may omit them; fall back cleanly to
 * the single host supplied by `usePaseo()`.
 */
export function readHostApis(source: unknown): HostApis | null {
  try {
    const mod = source as Partial<HostApis> | null | undefined;
    const useHosts = mod?.useHosts;
    const getPaseoClient = mod?.getPaseoClient;
    return typeof useHosts === "function" && typeof getPaseoClient === "function"
      ? { useHosts, getPaseoClient }
      : null;
  } catch {
    return null;
  }
}

const HOST_APIS = readHostApis(pluginClient);
const NO_HOSTS: readonly HostSummary[] = [];

function useNoHosts(): readonly HostSummary[] {
  return NO_HOSTS;
}

/** Always calls the same hook identity regardless of Paseo host version. */
const useConfiguredHosts: () => readonly HostSummary[] = HOST_APIS
  ? HOST_APIS.useHosts
  : useNoHosts;

const apiIds = new WeakMap<object, number>();
let nextApiId = 1;

function apiId(api: object): number {
  let id = apiIds.get(api);
  if (id === undefined) {
    id = nextApiId++;
    apiIds.set(api, id);
  }
  return id;
}

function borrowHostApi(serverId: string): PaseoApi | null {
  if (!HOST_APIS) return null;
  try {
    return guardRemoteApi(HOST_APIS.getPaseoClient(serverId));
  } catch {
    return null;
  }
}

/**
 * Pure resolution of every online host target to query/observe.
 * Always includes the plugin's own host via `ownPaseo`, then adds every other
 * online host from `configured` whose API can be borrowed via `connect`.
 */
export function resolveOnlineHosts(
  ownHost: { id: string; label: string },
  ownPaseo: PaseoApi,
  configured: readonly HostSummary[],
  connect: (serverId: string) => PaseoApi | null,
): readonly HostTarget[] {
  const ownSummary = configured.find((entry) => entry.serverId === ownHost.id);
  const targets: HostTarget[] = [
    {
      serverId: ownHost.id,
      label: ownSummary?.label || ownHost.label || ownHost.id,
      paseo: ownPaseo,
    },
  ];
  const seen = new Set<string>([ownHost.id]);
  const others = configured
    .filter((entry) => entry.serverId && !seen.has(entry.serverId) && entry.status === "online")
    .sort((a, b) => (a.serverId < b.serverId ? -1 : a.serverId > b.serverId ? 1 : 0));

  for (const entry of others) {
    if (seen.has(entry.serverId)) continue;
    const api = connect(entry.serverId);
    if (!api) continue;
    seen.add(entry.serverId);
    targets.push({
      serverId: entry.serverId,
      label: entry.label || entry.serverId,
      paseo: api,
    });
  }
  return targets;
}

export function hostsCacheKey(targets: readonly HostTarget[]): string {
  return targets
    .map((target) => target.serverId)
    .sort()
    .join(",");
}

/**
 * Cache key that also changes whenever Paseo replaces a host's `PaseoApi` object,
 * so reconnects with a fresh client trigger immediate re-reads and re-subscriptions.
 */
export function hostsRevisionKey(targets: readonly HostTarget[]): string {
  return targets
    .map((target) => `${target.serverId}#${apiId(target.paseo)}`)
    .sort()
    .join(",");
}

function sameTargets(a: readonly HostTarget[], b: readonly HostTarget[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i]!.serverId !== b[i]!.serverId ||
      a[i]!.label !== b[i]!.label ||
      a[i]!.paseo !== b[i]!.paseo
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Online Paseo hosts reachable from this client, with stable array identity
 * across renders while the set of `(serverId, label, paseo)` targets is unchanged.
 */
export function useOnlineHosts(
  ownHost: { id: string; label: string },
  ownPaseo: PaseoApi,
): { targets: readonly HostTarget[]; hostsKey: string; hostsRevisionKey: string } {
  const configured = useConfiguredHosts();
  const next = resolveOnlineHosts(ownHost, ownPaseo, configured, borrowHostApi);
  const prevRef = useRef<readonly HostTarget[]>(next);
  if (!sameTargets(prevRef.current, next)) {
    prevRef.current = next;
  }
  const targets = prevRef.current;
  return {
    targets,
    hostsKey: hostsCacheKey(targets),
    hostsRevisionKey: hostsRevisionKey(targets),
  };
}
