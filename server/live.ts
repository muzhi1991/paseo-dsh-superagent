import { isDeepStrictEqual } from "node:util";

export type Sample<T> =
  | { type: "snapshot"; data: T }
  | { type: "error"; message: string };
type Notify<T> = (next: Sample<T>, previous?: T) => Promise<void>;
type Interval<T> = number | ((sample?: Sample<T>) => number);
type Listener<T> = {
  interval: Interval<T>;
  retryOnError: boolean;
  flush: () => void;
  reset: () => void;
  waitDelivered: (minVersion: number) => Promise<boolean>;
  close: (error?: unknown) => void;
};
type SubscribeOptions =
  | (() => Promise<void>)
  | { onReset?: () => Promise<void>; retryOnError?: boolean };
type PollResult = { ok: boolean; version: number };
type Watch<T> = {
  listeners: Set<Listener<T>>;
  controller: AbortController;
  read: (signal: AbortSignal) => Promise<T>;
  createRead: () => (signal: AbortSignal) => Promise<T>;
  timer?: ReturnType<typeof setTimeout>;
  sample?: Sample<T>;
  version: number;
  reading: boolean;
  dirty: boolean;
  invalidated: boolean;
  failures: number;
  finished: number;
  waiters: ((result: PollResult) => void)[];
};

const DELIVERY_WAIT_MS = 10_000;

// One reader per canonical resource. Infinity denotes a write-driven resource.
export class WatchPool<T> {
  private watches = new Map<string, Watch<T>>();

  private schedule(w: Watch<T>) {
    clearTimeout(w.timer);
    if (w.reading || !w.listeners.size) return;
    const listeners = Array.from(w.listeners);
    const interval = Math.min(
      ...listeners.map((l) =>
        typeof l.interval === "function" ? l.interval(w.sample) : l.interval,
      ),
    );
    const retry = w.failures > 0 && listeners.some((l) => l.retryOnError);
    const delay = retry
      ? Math.min(
          Math.min(interval, 5000) * 2 ** Math.min(w.failures - 1, 5),
          60000,
        )
      : interval;
    if (!Number.isFinite(delay)) return;
    w.timer = setTimeout(
      () => void this.poll(w),
      Math.max(0, w.finished + delay - Date.now()),
    );
  }

  private settle(w: Watch<T>, result: PollResult) {
    for (const resolve of w.waiters.splice(0)) resolve(result);
  }

  private async poll(w: Watch<T>): Promise<PollResult> {
    if (w.reading || !w.listeners.size) {
      if (!w.listeners.size) this.settle(w, { ok: false, version: w.version });
      return { ok: false, version: w.version };
    }
    clearTimeout(w.timer);
    w.reading = true;
    w.dirty = false;
    const signal = w.controller.signal;
    let next: Sample<T>;
    try {
      next = { type: "snapshot", data: await w.read(signal) };
    } catch (error) {
      next = {
        type: "error",
        message: error instanceof Error ? error.message : String(error),
      };
    }
    w.reading = false;
    if (!w.listeners.size) {
      this.settle(w, { ok: false, version: w.version });
      return { ok: false, version: w.version };
    }
    if (signal.aborted || w.dirty) {
      return this.poll(w);
    }
    w.finished = Date.now();
    w.failures = next.type === "error" ? w.failures + 1 : 0;
    if (!isDeepStrictEqual(w.sample, next)) {
      w.sample = next;
      if (next.type === "snapshot") w.version++;
    }
    w.invalidated = false;
    const result: PollResult = {
      ok: next.type === "snapshot",
      version: w.version,
    };
    for (const listener of w.listeners) listener.flush();
    this.settle(w, result);
    this.schedule(w);
    return result;
  }

  subscribe(
    key: string,
    createRead: () => Watch<T>["read"],
    interval: Interval<T>,
    signal: AbortSignal,
    notify: Notify<T>,
    options?: SubscribeOptions,
  ) {
    if (signal.aborted) return;
    const onReset = typeof options === "function" ? options : options?.onReset;
    const retryOnError =
      typeof options === "function" ? true : (options?.retryOnError ?? true);
    let watch = this.watches.get(key);
    if (!watch) {
      watch = {
        listeners: new Set(),
        controller: new AbortController(),
        read: createRead(),
        createRead,
        version: 0,
        reading: false,
        dirty: false,
        invalidated: false,
        failures: 0,
        finished: 0,
        waiters: [],
      };
      this.watches.set(key, watch);
    }
    const w = watch;
    return new Promise<void>((resolve, reject) => {
      let sent: Sample<T> | undefined;
      let sentVersion = 0;
      let sending = false,
        resetPending = false;
      const deliveredWaiters: Array<{
        minVersion: number;
        resolve: (ok: boolean) => void;
      }> = [];
      function settleDelivered(closed = false) {
        for (let i = deliveredWaiters.length - 1; i >= 0; i--) {
          const waiter = deliveredWaiters[i];
          if (closed) {
            deliveredWaiters.splice(i, 1);
            waiter.resolve(false);
          } else if (sentVersion >= waiter.minVersion) {
            deliveredWaiters.splice(i, 1);
            waiter.resolve(true);
          }
        }
      }
      const release = () => close();
      const close = (error?: unknown) => {
        if (!w.listeners.delete(listener)) return;
        signal.removeEventListener("abort", release);
        settleDelivered(true);
        if (!w.listeners.size) {
          clearTimeout(w.timer);
          w.controller.abort();
          this.settle(w, { ok: false, version: w.version });
          this.watches.delete(key);
        } else this.schedule(w);
        if (error) reject(error);
        else resolve();
      };
      // Pace each transport independently. A slow phone catches up to the latest
      // sample using its own last delivered baseline.
      async function flush() {
        if (sending) return;
        sending = true;
        try {
          while (w.listeners.has(listener)) {
            if (resetPending) {
              resetPending = false;
              sent = undefined;
              sentVersion = 0;
              if (onReset) await onReset();
              continue;
            }
            const next = w.sample;
            const version = w.version;
            if (w.invalidated || !next || sent === next) break;
            await notify(
              next,
              sent?.type === "snapshot" ? sent.data : undefined,
            );
            sent = next;
            if (next.type === "snapshot") {
              sentVersion = version;
              settleDelivered();
            }
          }
        } catch (e) {
          close(e);
        } finally {
          sending = false;
        }
      }
      function waitDelivered(minVersion: number): Promise<boolean> {
        if (!w.listeners.has(listener)) return Promise.resolve(false);
        if (sentVersion >= minVersion) return Promise.resolve(true);
        return new Promise<boolean>((done) => {
          const entry = {
            minVersion,
            resolve: (ok: boolean) => {
              clearTimeout(timer);
              done(ok);
            },
          };
          const timer = setTimeout(() => {
            const idx = deliveredWaiters.indexOf(entry);
            if (idx >= 0) deliveredWaiters.splice(idx, 1);
            done(false);
          }, DELIVERY_WAIT_MS);
          timer.unref?.();
          deliveredWaiters.push(entry);
        });
      }
      const listener = {
        interval,
        retryOnError,
        close,
        flush,
        waitDelivered,
        reset() {
          resetPending = true;
          void flush();
        },
      };
      w.listeners.add(listener);
      signal.addEventListener("abort", release, { once: true });
      if (!w.sample) void this.poll(w);
      else {
        void flush();
        this.schedule(w);
      }
    });
  }

  async refresh(reset = false): Promise<boolean> {
    const pending: Promise<boolean>[] = [];
    for (const w of this.watches.values()) {
      const targets = Array.from(w.listeners);
      w.invalidated = true;
      if (reset) {
        w.controller.abort();
        w.controller = new AbortController();
        w.failures = 0;
        w.sample = undefined;
        for (const listener of w.listeners) listener.reset();
        w.read = w.createRead();
      }
      const polled: Promise<PollResult> = w.reading
        ? new Promise<PollResult>((resolve) => {
            w.dirty = true;
            w.waiters.push(resolve);
          })
        : this.poll(w);
      pending.push(
        polled.then(async (res) => {
          if (!res.ok || !targets.length) return false;
          const delivered = await Promise.all(
            targets.map((l) => l.waitDelivered(res.version)),
          );
          return delivered.every(Boolean);
        }),
      );
    }
    const results = await Promise.all(pending);
    return results.every(Boolean);
  }

  dispose() {
    for (const w of this.watches.values())
      for (const listener of w.listeners) listener.close();
  }
}
