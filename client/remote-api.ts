import type { PluginClientContext } from "@getpaseo/plugin/client";

type PaseoApi = PluginClientContext["paseo"];

// Adapted from Better Paseo Tasks (`client/tasks/data/remote-api.ts`,
// MIT License, Copyright (c) 2026 ABorakati).
// Borrowed remote clients from `getPaseoClient()` throw synchronously once a
// remote host disconnects or its loan is replaced. Wrapping `agents` and
// `workspaces` keeps async callers and React effects from crashing.
const GUARDED_NAMESPACES = new Set<PropertyKey>(["agents", "workspaces"]);
const guardedApis = new WeakMap<PaseoApi, PaseoApi>();

function rejected(error: unknown): Promise<never> {
  const promise = Promise.reject(error);
  promise.catch(() => {});
  return promise;
}

function guardedNamespace(namespace: object): object {
  const members = new Map<PropertyKey, unknown>();
  return new Proxy(namespace, {
    get(target, key) {
      const member: unknown = Reflect.get(target, key, target);
      if (typeof member !== "function") return member;
      const cached = members.get(key);
      if (cached) return cached;
      const fn = member as (...args: unknown[]) => unknown;
      const wrapped =
        key === "subscribe"
          ? (...args: unknown[]) => {
              try {
                return fn.apply(target, args);
              } catch {
                return () => {};
              }
            }
          : (...args: unknown[]) => {
              try {
                return fn.apply(target, args);
              } catch (error) {
                return rejected(error);
              }
            };
      members.set(key, wrapped);
      return wrapped;
    },
  });
}

/**
 * Guard a borrowed remote `PaseoApi` against synchronous disconnect throws.
 * Cached per raw API reference so identity holds until Paseo replaces it.
 */
export function guardRemoteApi(raw: PaseoApi): PaseoApi {
  const cached = guardedApis.get(raw);
  if (cached) return cached;
  const namespaces = new Map<PropertyKey, object>();
  const facade = new Proxy(raw, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (GUARDED_NAMESPACES.has(key) && typeof value === "object" && value !== null) {
        let wrapped = namespaces.get(key);
        if (!wrapped) {
          wrapped = guardedNamespace(value);
          namespaces.set(key, wrapped);
        }
        return wrapped;
      }
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  guardedApis.set(raw, facade);
  return facade;
}
