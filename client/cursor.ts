import type { QueueKey } from "../shared/queue";

// Where the fleet-wide cycle stands. Paseo does not tell a plugin which agent tab is focused,
// so "next" means next after the agent this plugin last opened. Stored on globalThis under a
// shared symbol so that if this plugin is installed on several daemons in the same Paseo
// window, switching to an agent on another host keeps advancing the same cycle instead of
// restarting at the oldest waiting agent. In memory only: a reload starts from the longest
// waiting agent.
const CURSOR_SLOT = Symbol.for("paseo-plugin-questions-please.cursor");

interface CursorSlotHost {
  [CURSOR_SLOT]?: QueueKey | null;
}

let fallbackCursor: QueueKey | null = null;

function slotHost(): CursorSlotHost | null {
  try {
    return globalThis as unknown as CursorSlotHost;
  } catch {
    return null;
  }
}

export function getCursor(): QueueKey | null {
  const host = slotHost();
  if (host && CURSOR_SLOT in host) {
    return host[CURSOR_SLOT] ?? null;
  }
  return fallbackCursor;
}

export function setCursor(key: QueueKey | null): void {
  fallbackCursor = key;
  const host = slotHost();
  if (host) {
    try {
      host[CURSOR_SLOT] = key;
    } catch {
      // Fall back to module-local cursor when globalThis is sealed.
    }
  }
}
