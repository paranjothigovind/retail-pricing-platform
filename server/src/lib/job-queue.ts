/**
 * Minimal in-process job queue with bounded concurrency.
 *
 * It keeps CSV ingestion off the request path and caps how many files are parsed at once per
 * instance, which protects the DB pool and event loop. It is intentionally simple: jobs are not
 * durable across restarts (see UploadRepository.failStale for recovery). The production design
 * replaces this with a durable queue (SQS / Azure Service Bus) and separate worker processes.
 */
export class JobQueue {
  private running = 0;
  private readonly pending: Array<() => Promise<void>> = [];
  private idleWaiters: Array<() => void> = [];

  constructor(private readonly concurrency: number) {}

  push(job: () => Promise<void>): void {
    this.pending.push(job);
    this.drain();
  }

  get size(): number {
    return this.pending.length + this.running;
  }

  /** Resolves when no job is queued or running. Used by graceful shutdown and tests. */
  onIdle(): Promise<void> {
    if (this.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private drain(): void {
    while (this.running < this.concurrency && this.pending.length > 0) {
      const job = this.pending.shift()!;
      this.running++;
      job()
        .catch(() => undefined) // jobs own their error handling; never crash the queue
        .finally(() => {
          this.running--;
          this.drain();
          if (this.size === 0) {
            const waiters = this.idleWaiters;
            this.idleWaiters = [];
            waiters.forEach((w) => w());
          }
        });
    }
  }
}
