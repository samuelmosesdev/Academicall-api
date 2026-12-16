/** Process-local auth snapshots. Writes invalidate before and after execution. */
import type { User } from "@prisma/client";
const TTL = 30_000;
const users = new Map<string, { at: number; value: User | null }>();
const listeners = new Set<() => void>();
const writeListeners = new Set<() => void>();
export function onAuthWriteComplete(fn: () => void) { writeListeners.add(fn); }
let generation = 0;
let writes = 0;
let freshUntil = 0;
export function onAuthInvalidated(fn: () => void) { listeners.add(fn); }
export function invalidateAuth() {
  freshUntil = Date.now() + TTL;
  generation++;
  users.clear();
  listeners.forEach((fn) => fn());
}
export function beginAuthWrite() { writes++; invalidateAuth(); }
export function endAuthWrite() {
  writes--;
  // Interactive transactions may commit after a query extension returns.
  // Avoid caching snapshots across that boundary.
  freshUntil = Date.now() + TTL;
  invalidateAuth();
  writeListeners.forEach((fn) => fn());
}
export const authCacheEnabled = () => !writes && Date.now() >= freshUntil;
export async function cachedAuthUser(id: string, load: () => Promise<User | null>) {
  const now = Date.now();
  const hit = users.get(id);
  if (hit && now - hit.at < TTL) return hit.value;
  const version = generation;
  const value = await load();
  if (authCacheEnabled() && version === generation) {
    if (users.size >= 20_000) users.clear();
    users.set(id, { at: now, value });
  }
  return value;
}
