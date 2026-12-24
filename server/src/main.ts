import { Kysely, sql } from 'kysely';
import { CommandFactory } from 'nest-commander';
import { ChildProcess, fork } from 'node:child_process';
import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { DatabaseLock, ExitCode, ImmichWorker, LogLevel, SystemMetadataKey } from 'src/enum.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { type DB } from 'src/schema/index.js';
import { createSqliteKysely, getKyselyConfig } from 'src/utils/database.js';
import { bootstrapSqliteSchema } from 'src/utils/sqlite-database.js';

/** Manages worker lifecycle */
class Workers {
  /** Currently running workers */
  workers: Partial<Record<ImmichWorker, { kill: (signal: NodeJS.Signals) => Promise<void> | void }>> = {};

  /** Fail-safe in case anything dies during restart */
  restarting = false;

  /** Boot all enabled workers */
  async bootstrap() {
    const isMaintenanceMode = await this.withBusyRetry(() => this.isMaintenanceMode());
    const { workers } = new ConfigRepository().getEnv();

    if (!isMaintenanceMode) {
      await this.withBusyRetry(() => this.waitForFreeLock());
    }

    // API and microservices both run DatabaseService's bootstrap hook. Migrate
    // once here, before either worker starts, so their later calls are no-ops.
    await this.withBusyRetry(() => this.migrateSchema());

    if (isMaintenanceMode) {
      this.startWorker(ImmichWorker.Maintenance);
    } else {
      for (const worker of workers) {
        this.startWorker(worker);
      }
    }
  }

  private async isMaintenanceMode(): Promise<boolean> {
    const { database } = new ConfigRepository().getEnv();
    const { log: _, ...kyselyConfig } = getKyselyConfig(database.config);
    const kysely = new Kysely<DB>(kyselyConfig);
    const systemMetadataRepository = new SystemMetadataRepository(kysely);

    try {
      const value = await systemMetadataRepository.get(SystemMetadataKey.MaintenanceMode);
      return value?.isMaintenanceMode || false;
    } catch (error: Error | any) {
      // Table doesn't exist (migrations haven't run yet)
      if ((error as { code?: string }).code === 'SQLITE_ERROR' && /no such table/i.test(error.message ?? '')) {
        return false;
      }

      throw error;
    } finally {
      await kysely.destroy();
    }
  }

  private async migrateSchema() {
    const { database } = new ConfigRepository().getEnv();
    if (database.skipMigrations) return;

    const kysely = createSqliteKysely<DB>(database.config);
    try {
      console.log('Applying SQLite schema in supervisor');
      await bootstrapSqliteSchema(kysely);
    } finally {
      await kysely.destroy();
    }
  }

  private async withBusyRetry<T>(callback: () => Promise<T>): Promise<T> {
    const retryDeadline = Date.now() + 60_000;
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
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    throw new Error('SQLite initialization retry deadline exceeded');
  }

  private async waitForFreeLock() {
    const { database } = new ConfigRepository().getEnv();
    const kysely = new Kysely<DB>(getKyselyConfig(database.config));

    try {
      let isLocked = false;
      while (!isLocked) {
        isLocked = await kysely.connection().execute(async (conn) => {
          const { rows } = await sql<{
            pg_try_advisory_lock: boolean;
          }>`SELECT pg_try_advisory_lock(${DatabaseLock.MaintenanceOperation}) as pg_try_advisory_lock`.execute(conn);

          const isLocked = rows[0].pg_try_advisory_lock;

          if (isLocked) {
            await sql`SELECT pg_advisory_unlock(${DatabaseLock.MaintenanceOperation}) as pg_advisory_unlock`.execute(
              conn,
            );
          }

          return isLocked;
        });

        if (!isLocked) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
    } finally {
      await kysely.destroy();
    }
  }

  /**
  Start an individual worker
  @param name Worker
  */
  private startWorker(name: ImmichWorker) {
    console.log(`Starting ${name} worker`);

    const basePath = dirname(import.meta.filename);
    const workerFile = join(basePath, 'workers', `${name}.js`);

    let anyWorker: Worker | ChildProcess;
    let kill: (signal?: NodeJS.Signals) => Promise<void> | void;

    if (name === ImmichWorker.Api) {
      const worker = fork(workerFile, [], {
        execArgv: process.execArgv.map((arg) => (arg.startsWith('--inspect') ? '--inspect=0.0.0.0:9231' : arg)),
      });

      kill = (signal) => void worker.kill(signal);
      // eslint-disable-next-line unicorn/prefer-hoisting-branch-code
      anyWorker = worker;
    } else {
      const worker = new Worker(workerFile);

      kill = async () => void (await worker.terminate());
      anyWorker = worker;
    }

    anyWorker.on('error', (error) => this.onError(name, error));
    anyWorker.on('exit', (exitCode) => this.onExit(name, exitCode));

    this.workers[name] = { kill };
  }

  onError(name: ImmichWorker, error: Error) {
    console.error(`${name} worker error: ${error}, stack: ${error.stack}`);
  }

  onExit(name: ImmichWorker, exitCode: number | null) {
    // restart immich server
    if (exitCode === ExitCode.AppRestart || this.restarting) {
      this.restarting = true;

      console.info(`${name} worker shutdown for restart`);
      delete this.workers[name];

      // once all workers shut down, bootstrap again
      if (Object.keys(this.workers).length === 0) {
        void this.bootstrap();
        this.restarting = false;
      }

      return;
    }

    // shutdown the entire process
    delete this.workers[name];

    if (exitCode !== 0) {
      console.error(`${name} worker exited with code ${exitCode}`);

      if (Object.hasOwn(this.workers, ImmichWorker.Api) && name !== ImmichWorker.Api) {
        console.error('Killing api process');
        void this.workers[ImmichWorker.Api]!.kill('SIGTERM');
      }
    }

    process.exit(exitCode);
  }
}

async function main() {
  const immichApp = process.argv[2];
  if (immichApp) {
    process.argv.splice(2, 1);
  }

  if (immichApp === 'immich-admin') {
    process.title = 'immich_admin_cli';
    process.env.IMMICH_CONFIG_LOGGING_LEVEL = LogLevel.Warn;

    // imported lazily, so that the supervisor process does not build the whole application
    // graph on every start.
    const { ImmichAdminModule } = await import('./app.module.js');

    return CommandFactory.run(ImmichAdminModule);
  }

  if (immichApp === 'immich' || immichApp === 'microservices') {
    console.error(
      `Using "start.sh ${immichApp}" has been deprecated. See https://github.com/immich-app/immich/releases/tag/v1.118.0 for more information.`,
    );
    process.exit(1);
  }

  if (immichApp) {
    console.error(`Unknown command: "${immichApp}"`);
    process.exit(1);
  }

  process.title = 'immich';
  void new Workers().bootstrap();
}

void main();
