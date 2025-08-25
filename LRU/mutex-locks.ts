type LockWaiter = {
  resolve: () => void;
  reject: (reason?: unknown) => void;
  timeoutId?: ReturnType<typeof setTimeout>;
  ownerId?: string;
};

/**
 * generate a unique async context ID
 */
class AsyncContext {
  private static contextId = 0;
  private static currentContext: string | null = null;

  static getCurrentId(): string {
    if (this.currentContext) {
      return this.currentContext;
    }
    this.contextId += 1;
    return `ctx_${this.contextId}_${crypto.randomUUID()}`;
  }

  static async runWithContext<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previousContext = this.currentContext;
    this.currentContext = id;
    try {
      return await fn();
    } finally {
      this.currentContext = previousContext;
    }
  }
}

/**
 * MutexLock provides a simple FIFO asynchronous lock mechanism.
 * It allows safe sequential execution of synchronous or asynchronous code blocks.
 */
export class MutexLock {
  private locked = false;
  private waitQueue: LockWaiter[] = [];
  private currentOwner: string | null = null;
  private reentrantCount = 0;

  constructor(private readonly name: string = "MutexLock") {}

  /**
   * Acquire the lock.
   * Private method, use run() to execute code under the lock.
   * @param timeout Maximum wait time in milliseconds. Default is 5000ms.
   * @param ownerId lock owner identifier for reentrant locking.
   */
  private acquire(timeout = 5000, ownerId?: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const contextId = ownerId ?? AsyncContext.getCurrentId();

      // if current context already owns the lock, succeed immediately (reentrant lock)
      if (this.locked && this.currentOwner === contextId) {
        this.reentrantCount += 1;
        resolve();
        return;
      }

      // if lock is free, acquire it immediately
      if (!this.locked) {
        this.locked = true;
        this.currentOwner = contextId;
        this.reentrantCount = 1;
        resolve();
        return;
      }

      // otherwise join the waiting queue
      const waiter: LockWaiter = { resolve, reject, ownerId: contextId };

      if (timeout > 0) {
        waiter.timeoutId = setTimeout(() => {
          const index = this.waitQueue.indexOf(waiter);
          if (index >= 0) {
            this.waitQueue.splice(index, 1);
          }
          reject(new Error(`${this.name} timeout after ${timeout}ms`));
        }, timeout);
      }

      this.waitQueue.push(waiter);
    });
  }

  /**
   * Release the lock and wake up the next waiter in the queue.
   * Private method, managed internally by run().
   */
  private release(ownerId?: string): void {
    const contextId = ownerId ?? AsyncContext.getCurrentId();

    // If the current context is not the owner, do nothing
    if (!this.locked || this.currentOwner !== contextId) {
      return;
    }

    this.reentrantCount -= 1;

    // If there are still nested calls, do not release the lock
    if (this.reentrantCount > 0) {
      return;
    }

    // Wake up the next waiter
    if (this.waitQueue.length > 0) {
      const next = this.waitQueue.shift()!;
      if (next.timeoutId) {
        clearTimeout(next.timeoutId);
      }
      this.currentOwner = next.ownerId!;
      this.reentrantCount = 1;
      next.resolve();
    } else {
      this.locked = false;
      this.currentOwner = null;
      this.reentrantCount = 0;
    }
  }

  /**
   * Execute a synchronous or asynchronous function under the lock.
   * Automatically acquires and releases the lock.
   * @param fn Function to execute.
   * @param timeout Optional timeout in milliseconds for acquiring the lock.
   */
  async withLock<T>(fn: () => T | Promise<T>, timeout?: number): Promise<T> {
    const contextId = AsyncContext.getCurrentId();

    await this.acquire(timeout, contextId);
    try {
      return await AsyncContext.runWithContext(contextId, async () => fn());
    } finally {
      this.release(contextId);
    }
  }
}
