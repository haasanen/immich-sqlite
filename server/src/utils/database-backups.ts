export function isValidDatabaseBackupName(filename: string) {
  return /^[\d\w-.]+\.(?:sql|sqlite)(?:\.gz)?$/.exec(filename);
}

export function isValidDatabaseRoutineBackupName(filename: string) {
  const oldBackupStyle = /^immich-db-backup-\d+\.sql\.gz$/.exec(filename);
  //immich-db-backup-20250729T114018-v1.136.0-pg14.17.sql.gz
  const newBackupStyle = /^immich-db-backup-\d{8}T\d{6}-v.*-pg.*\.sql\.gz$/.exec(filename);
  // SQLite port: immich-db-backup-20261028T114018-v3.3.5-sqlite3.53.2.sqlite.gz
  const sqliteBackupStyle = /^immich-db-backup-\d{8}T\d{6}-v.*-sqlite.*\.sqlite\.gz$/.exec(filename);
  return oldBackupStyle || newBackupStyle || sqliteBackupStyle;
}

export function isFailedDatabaseBackupName(filename: string) {
  // Partial PG dumps and SQLite snapshots are both reaped by retention.
  return /^immich-db-backup-.*\.tmp$/.exec(filename);
}

export function findDatabaseBackupVersion(filename: string) {
  return /-v(.*)-/.exec(filename)?.[1];
}

export class UnsupportedPostgresError extends Error {
  constructor(databaseVersion: string) {
    super(`Unsupported PostgreSQL version: ${databaseVersion}`);
  }
}
