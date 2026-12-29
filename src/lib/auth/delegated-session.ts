import { AsyncLocalStorage } from "node:async_hooks";
import type { Session } from "next-auth";

const STORAGE_KEY = Symbol.for("polycal.delegatedSession");

type StorageHost = typeof globalThis & {
  [STORAGE_KEY]?: AsyncLocalStorage<Session>;
};

/**
 * Returns the process-wide storage for delegated sessions. Kept on globalThis
 * so duplicate module instances in the Next.js bundle share one context.
 */
function storage(): AsyncLocalStorage<Session> {
  const host = globalThis as StorageHost;
  host[STORAGE_KEY] ??= new AsyncLocalStorage<Session>();
  return host[STORAGE_KEY];
}

/**
 * Runs `fn` with `auth()` resolving to `session`. Only server code that has
 * already verified an MCP access token should call this, so existing server
 * actions apply their usual permission checks to the token's user.
 */
export function runWithDelegatedSession<T>(session: Session, fn: () => Promise<T>): Promise<T> {
  return storage().run(session, fn);
}

/** The delegated session for the current async context, if any. */
export function getDelegatedSession(): Session | undefined {
  return storage().getStore();
}
