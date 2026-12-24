import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Care-specific schema migrations tracked in a separate `care_sql_migrations`
 * ledger so upstream `pingdotgg/t3code` migration IDs in `effect_sql_migrations`
 * never collide across future upstream releases.
 */
const careMigrationEntries = [
  [1, "SwarmActivity", () => import("./CareMigrations/001_SwarmActivity.ts")],
  [2, "QuotaProtection", () => import("./CareMigrations/002_QuotaProtection.ts")],
] as const;

export const careMigrationManifest = careMigrationEntries.map(([id, name]) => [id, name] as const);

export const CARE_MIGRATION_HEAD = Math.max(...careMigrationManifest.map(([id]) => id));

// Care 0.1.16 wrote these after upstream 135, committing each step separately.
const legacyEntries = [
  { id: 136, name: "SwarmActivity", careId: 1 },
  { id: 137, name: "QuotaProtection", careId: 2 },
] as const;

export function legacyCareMigrations(
  history: ReadonlyArray<{ readonly id: number; readonly name: string }>,
  throughId: number,
) {
  const last = history.at(-1)?.id;
  if (throughId < 136 || (last !== 136 && last !== 137)) return [];
  const start = history.findIndex(({ id }) => id === 136);
  if (start < 1 || history[start - 1]?.id !== 135) return [];
  const tail = history.slice(start);
  if (
    !tail.every(({ id, name }, i) => legacyEntries[i]?.id === id && legacyEntries[i]?.name === name)
  ) {
    return [];
  }
  return legacyEntries.slice(0, tail.length);
}

export const latestCareMigrationId = Effect.fn("latestCareMigrationId")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'care_sql_migrations'
  `;
  if (tables.length === 0) return 0;
  const [row] = yield* sql<{ readonly latestId: number | null }>`
    SELECT MAX(migration_id) AS latestId FROM care_sql_migrations
  `;
  return row?.latestId ?? 0;
});

const ensureCareLedger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS care_sql_migrations (
      migration_id INTEGER PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL
    )
  `;
});

export const moveLegacyCareMigrations = Effect.fn("moveLegacyCareMigrations")(function* (
  entries: ReturnType<typeof legacyCareMigrations>,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* ensureCareLedger;
      for (const { id, name, careId } of entries) {
        const moved = yield* sql`
          INSERT INTO care_sql_migrations (migration_id, name, created_at)
          SELECT ${careId}, name, created_at FROM effect_sql_migrations
          WHERE migration_id = ${id} AND name = ${name}
          RETURNING migration_id
        `;
        if (moved.length !== 1) {
          return yield* new Migrator.MigrationError({
            kind: "BadState",
            message: "Care migration history changed during the upgrade.",
          });
        }
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = ${id} AND name = ${name}`;
      }
    }),
  );
});

export const runCareMigrations = Effect.fn("runCareMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const latestRecordedId = yield* latestCareMigrationId();
  const pending = careMigrationEntries.filter(([id]) => id > latestRecordedId);
  // Keep no-op checks completely read-only so PRAGMA query_only callers succeed.
  if (pending.length === 0) {
    return [] as ReadonlyArray<readonly [id: number, name: string]>;
  }

  yield* ensureCareLedger;
  const executed: Array<readonly [id: number, name: string]> = [];
  for (const [id, name, load] of pending) {
    const module = yield* Effect.promise(load);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* module.default;
        yield* sql`
          INSERT OR REPLACE INTO care_sql_migrations (migration_id, name)
          VALUES (${id}, ${name})
        `;
      }),
    );
    executed.push([id, name]);
  }

  return executed;
});
