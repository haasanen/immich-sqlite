import { describe, expect, it, vi } from 'vitest';
import { ImmichWorker } from 'src/enum.js';
import { bootstrapWorkers, withSqliteBusyRetry } from 'src/workers/bootstrap.js';

describe('worker bootstrap', () => {
  it('migrates SQLite before starting API and microservices workers', async () => {
    const events: string[] = [];
    await bootstrapWorkers({
      workers: [ImmichWorker.Api, ImmichWorker.Microservices],
      isMaintenanceMode: () => {
        events.push('maintenance-check');
        return Promise.resolve(false);
      },
      waitForFreeLock: () => {
        events.push('lock-check');
        return Promise.resolve();
      },
      migrateSchema: () => {
        events.push('migrate');
        return Promise.resolve();
      },
      withBusyRetry: <T>(callback: () => Promise<T>) => callback(),
      startWorker: (worker) => {
        events.push(`start:${worker}`);
      },
    });

    expect(events).toEqual(['maintenance-check', 'lock-check', 'migrate', 'start:api', 'start:microservices']);
  });

  it('does not start workers when schema migration fails', async () => {
    const startWorker = vi.fn();
    const error = new Error('migration failed');
    await expect(
      bootstrapWorkers({
        workers: [ImmichWorker.Api],
        isMaintenanceMode: () => Promise.resolve(false),
        waitForFreeLock: () => Promise.resolve(),
        migrateSchema: () => Promise.reject(error),
        withBusyRetry: <T>(callback: () => Promise<T>) => callback(),
        startWorker,
      }),
    ).rejects.toBe(error);
    expect(startWorker).not.toHaveBeenCalled();
  });

  it('retries SQLite busy initialization before succeeding', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    let attempts = 0;
    try {
      const result = await withSqliteBusyRetry(
        () => {
          attempts++;
          if (attempts < 3) {
            return Promise.reject(Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }));
          }
          return Promise.resolve('ready');
        },
        { timeoutMs: 1000, retryDelayMs: 1 },
      );
      expect(result).toBe('ready');
      expect(attempts).toBe(3);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('does not retry non-busy initialization errors', async () => {
    const error = new Error('invalid schema');
    await expect(withSqliteBusyRetry(() => Promise.reject(error), { timeoutMs: 1000, retryDelayMs: 1 })).rejects.toBe(
      error,
    );
  });
});
