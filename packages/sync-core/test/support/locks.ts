import type { QueueLocks } from '../../src';

type Callback = (lock: Lock | null) => unknown;
interface Waiter {
  mode: LockMode;
  run: () => void;
}

/**
 * Web Locks for one origin, as the browser grants them (W3C Web Locks, "request a lock"): requests
 * of one name are granted in order; shared ones together, an exclusive one alone.
 */
export class FakeLocks implements QueueLocks {
  private readonly held = new Map<string, { mode: LockMode; count: number }>();
  private readonly queues = new Map<string, Waiter[]>();

  request<T>(name: string, callback: (lock: Lock | null) => T): Promise<Awaited<T>>;
  request<T>(name: string, options: LockOptions, callback: (lock: Lock | null) => T): Promise<Awaited<T>>;
  request(name: string, second: LockOptions | Callback, third?: Callback): Promise<unknown> {
    const options = typeof second === 'function' ? {} : second;
    const callback = typeof second === 'function' ? second : third;
    if (!callback) throw new TypeError('no callback');
    const mode = options.mode ?? 'exclusive';
    return new Promise((resolve, reject) => {
      const queue = this.queues.get(name) ?? [];
      this.queues.set(name, queue);
      queue.push({
        mode,
        run: () => {
          Promise.resolve()
            .then(() => callback({ name, mode }))
            .then(resolve, reject)
            .finally(() => this.release(name));
        },
      });
      this.grant(name);
    });
  }

  private grant(name: string): void {
    const queue = this.queues.get(name) ?? [];
    for (;;) {
      const next = queue[0];
      const held = this.held.get(name);
      if (!next) return;
      const compatible = !held || (held.mode === 'shared' && next.mode === 'shared');
      if (!compatible) return;
      queue.shift();
      this.held.set(name, { mode: next.mode, count: (held?.count ?? 0) + 1 });
      next.run();
    }
  }

  private release(name: string): void {
    const held = this.held.get(name);
    if (!held) return;
    if (held.count > 1) this.held.set(name, { ...held, count: held.count - 1 });
    else this.held.delete(name);
    this.grant(name);
  }
}
