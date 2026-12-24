import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { careMigrationManifest, runCareMigrations } from "./CareMigrations.ts";
import { migrationManifest, runMigrations } from "./Migrations.ts";

it.effect(
  "runs Care migrations in an isolated ledger without altering upstream migration history",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();

      const upstreamRows = yield* sql<{ readonly id: number; readonly name: string }>`
      SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
    `;
      assert.deepStrictEqual(
        upstreamRows.map((row) => [row.id, row.name] as const),
        migrationManifest,
      );

      const careRows = yield* sql<{ readonly id: number; readonly name: string }>`
      SELECT migration_id AS id, name FROM care_sql_migrations ORDER BY migration_id
    `;
      assert.deepStrictEqual(
        careRows.map((row) => [row.id, row.name] as const),
        careMigrationManifest,
      );

      const tables = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (
        'orchestration_v2_swarm_activity',
        'quota_policies',
        'quota_bindings',
        'quota_grants',
        'quota_run_accounts',
        'quota_waits'
      )
      ORDER BY name
    `;
      assert.deepStrictEqual(
        tables.map((row) => row.name),
        [
          "orchestration_v2_swarm_activity",
          "quota_bindings",
          "quota_grants",
          "quota_policies",
          "quota_run_accounts",
          "quota_waits",
        ],
      );

      // Re-running under PRAGMA query_only must be a read-only no-op.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runCareMigrations(), []);
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
