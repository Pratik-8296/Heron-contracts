import { logger } from '../lib/logger.js';

/**
 * Side effects (realtime pushes, webhooks, emails) collected during a database
 * transaction and run only after it commits, so nobody is told about a change
 * that was rolled back.
 */
export class Effects {
  private readonly fns: (() => Promise<void> | void)[] = [];

  add(fn: () => Promise<void> | void): void {
    this.fns.push(fn);
  }

  async run(): Promise<void> {
    for (const fn of this.fns) {
      try {
        await fn();
      } catch (err) {
        logger.error({ err }, 'post-commit effect failed');
      }
    }
  }
}
