import * as Effect from "effect/Effect";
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

export const runCareMigrations = Effect.fn("runCareMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'care_sql_migrations'
  `;

  let latestRecordedId = 0;
  if (tables.length > 0) {
    const [row] = yield* sql<{ readonly latestId: number | null }>`
      SELECT MAX(migration_id) AS latestId FROM care_sql_migrations
    `;
    latestRecordedId = row?.latestId ?? 0;
  }

  const pending = careMigrationEntries.filter(([id]) => id > latestRecordedId);
  // Keep no-op checks completely read-only so PRAGMA query_only callers succeed.
  if (pending.length === 0) {
    return [] as ReadonlyArray<readonly [id: number, name: string]>;
  }

  yield* sql`
    CREATE TABLE IF NOT EXISTS care_sql_migrations (
      migration_id INTEGER PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL
    )
  `;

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
