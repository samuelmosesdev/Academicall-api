import Redis from "ioredis";
import { randomUUID } from "crypto";
import type { RealtimeEvent } from "./realtime";

export type Publication =
  | { users: string[]; event: RealtimeEvent }
  | { scope: string; event: RealtimeEvent }
  | { authInvalidated: true };
export interface RealtimeBus {
  publish(message: Publication): Promise<void>;
  subscribe(listener: (message: Publication) => void): () => void;
  close(): void;
}
export class MemoryBus implements RealtimeBus {
  private listeners = new Set<(message: Publication) => void>();
  async publish(message: Publication) { this.listeners.forEach((fn) => fn(message)); }
  subscribe(listener: (message: Publication) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  close() { this.listeners.clear(); }
}
/** Redis transports notifications only; REST/database remain the durable history. */
export class RedisBus extends MemoryBus {
  private publisher: Redis;
  private subscriber: Redis;
  private origin = randomUUID();
  private channel = "academicall:realtime:v1";
  private ready: Promise<unknown>;
  constructor(url: string) {
    super();
    const options = { lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1,
      retryStrategy: (attempt: number) => Math.min(attempt * 250, 5000) };
    this.publisher = new Redis(url, options);
    this.subscriber = new Redis(url, options);
    // Never log connection errors: Redis URLs can contain credentials.
    this.publisher.on("error", () => {});
    this.subscriber.on("error", () => {});
    this.subscriber.on("message", (_channel, raw) => {
      try {
        const envelope = JSON.parse(raw);
        if (envelope.origin !== this.origin && envelope.message) void super.publish(envelope.message);
      } catch { /* Ignore malformed messages from an untrusted broker publisher. */ }
    });
    this.ready = Promise.all([this.publisher.connect(), this.subscriber.connect().then(() => this.subscriber.subscribe(this.channel))]);
    void this.ready.catch(() => console.warn("[realtime] Redis unavailable; local delivery continues."));
  }
  async whenReady() { await this.ready; }
  async publish(message: Publication) {
    await super.publish(message);
    // Drop transient notifications while reconnecting; do not block API writes.
    if (this.publisher.status !== "ready" || this.subscriber.status !== "ready") return;
    try {
      await this.ready;
      await this.publisher.publish(this.channel, JSON.stringify({ origin: this.origin, message }));
    } catch { console.warn("[realtime] Redis publish failed; clients can refresh REST history."); }
  }
  close() {
    this.publisher.disconnect();
    this.subscriber.disconnect();
    super.close();
  }
}
export function createRealtimeBus(url = process.env.REDIS_URL): RealtimeBus {
  return url ? new RedisBus(url) : new MemoryBus();
}
