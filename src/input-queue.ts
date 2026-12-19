// One chain per desktop. A cancelled waiter can return immediately, but its
// successor must still wait for the batch ahead of it to finish.
export class InputQueue {
  private readonly tails = new Map<string, Promise<void>>();

  async acquire(key: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const previous = this.tails.get(key);
    const gate = Promise.withResolvers<void>();
    const tail = previous ? previous.then(() => gate.promise) : gate.promise;
    this.tails.set(key, tail);
    const release = () => {
      gate.resolve();
      void tail.then(() => {
        if (this.tails.get(key) === tail) this.tails.delete(key);
      });
    };
    if (previous) {
      const cancelled = Promise.withResolvers<never>();
      const abort = () => cancelled.reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      try {
        await Promise.race([previous, cancelled.promise]);
        signal.throwIfAborted();
      } catch (error) {
        release();
        throw error;
      } finally {
        signal.removeEventListener("abort", abort);
      }
    }
    return release;
  }
}
