import { sql } from 'kysely';
import { SCHEMA_VERSION, bootstrapSqliteSchema } from 'src/utils/sqlite-database.js';
import { getKyselyDB } from 'test/utils.js';

// Owner live bug 2026-12-16: v3.4.2-h1 fresh-boot schema snapshot predated the
// upstream passkey/auth_challenge tables (no such table: passkey -> 500 on GET
// /passkeys), and an existing database never re-applied the bootstrap because
// re-apply was not idempotent. The v6 -> v7 bump re-runs the bootstrap on
// upgrade; this pins that path.
describe('SQLite schema upgrade re-apply', () => {
  it('re-creates objects missing from an older-schema database without failing on existing ones', async () => {
    const db = await getKyselyDB();

    // Simulate an 3.3-era database: everything exists except the objects the
    // 3.4 snapshot adds, and its user_version sits one below current.
    for (const stmt of [
      'drop trigger if exists "passkey_updated_at_update"',
      'drop index if exists "passkey_userId_idx"',
      'drop index if exists "passkey_updateId_idx"',
      'drop table if exists "passkey"',
      'drop index if exists "auth_challenge_userId_idx"',
      'drop table if exists "auth_challenge"',
      'drop index if exists "asset_ownerId_updateId_idx"',
      'drop index if exists "workflow_updateId_idx"',
      'drop index if exists "stack_updateId_idx"',
      'drop index if exists "asset_face_updateId_idx"',
      `pragma user_version = ${SCHEMA_VERSION - 1}`,
    ]) {
      await sql.raw(stmt).execute(db);
    }

    const applied = await bootstrapSqliteSchema(db);
    expect(applied).toBe(true);

    // Missing tables are back (a missing one would throw "no such table").
    await db.selectFrom('passkey').select('id').limit(1).execute();
    await db.selectFrom('auth_challenge').select('id').limit(1).execute();

    // Missing indexes/triggers are back as well.
    const objects = await sql<{ name: string }>`
      select "name" from sqlite_master where "name" in (
        'passkey_userId_idx', 'auth_challenge_userId_idx', 'asset_ownerId_updateId_idx',
        'workflow_updateId_idx', 'stack_updateId_idx', 'asset_face_updateId_idx',
        'passkey_updated_at_update'
      )
    `.execute(db);
    expect(objects.rows.map((r) => r.name).sort()).toEqual(
      [
        'asset_face_updateId_idx',
        'asset_ownerId_updateId_idx',
        'auth_challenge_userId_idx',
        'passkey_updated_at_update',
        'passkey_userId_idx',
        'stack_updateId_idx',
        'workflow_updateId_idx',
      ].sort(),
    );

    // Version is recorded; a second run is a no-op (existing objects untouched).
    const again = await bootstrapSqliteSchema(db);
    expect(again).toBe(false);
    const rows = await sql<{ user_version: number }>`pragma user_version`.execute(db);
    expect(rows.rows[0]?.user_version).toBe(SCHEMA_VERSION);
  });
});
