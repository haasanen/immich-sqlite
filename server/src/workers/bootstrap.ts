import { ImmichWorker } from 'src/enum.js';

type BusyRetry = <T>(callback: () => Promise<T>) => Promise<T>;

export type WorkerBootstrapDependencies = {
  workers: readonly ImmichWorker[];
  isMaintenanceMode: () => Promise<boolean>;
  waitForFreeLock: () => Promise<void>;
  migrateSchema: () => Promise<void>;
  withBusyRetry: BusyRetry;
  startWorker: (worker: ImmichWorker) => void;
};

/** Retry transient SQLite writer contention during initialization only. */
export const withSqliteBusyRetry = async <T>(
  callback: () => Promise<T>,
  { timeoutMs = 60_000, retryDelayMs = 1000 }: { timeoutMs?: number; retryDelayMs?: number } = {},
): Promise<T> => {
  const retryDeadline = Date.now() + timeoutMs;
  let attempt = 0;
  while (Date.now() < retryDeadline) {
    attempt++;
    try {
      return await callback();
    } catch (error) {
      if ((error as { code?: string }).code !== 'SQLITE_BUSY' || Date.now() >= retryDeadline) {
        throw error;
      }
      console.error(`SQLite initialization attempt ${attempt} was busy; retrying`, error);
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
  throw new Error('SQLite initialization retry deadline exceeded');
};

/** Initialize the database before starting any API or microservices worker. */
export const bootstrapWorkers = async ({
  workers,
  isMaintenanceMode,
  waitForFreeLock,
  migrateSchema,
  withBusyRetry,
  startWorker,
}: WorkerBootstrapDependencies): Promise<void> => {
  const maintenanceMode = await withBusyRetry(isMaintenanceMode);
  if (!maintenanceMode) {
    await withBusyRetry(waitForFreeLock);
  }

  // Both workers run DatabaseService's bootstrap hook. Migrate once here so
  // their later calls are no-ops instead of competing for the SQLite writer.
  await withBusyRetry(migrateSchema);

  if (maintenanceMode) {
    startWorker(ImmichWorker.Maintenance);
    return;
  }
  for (const worker of workers) {
    startWorker(worker);
  }
};
