import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { careMigrationManifest, runCareMigrations } from "./CareMigrations.ts";
import SwarmActivity from "./CareMigrations/001_SwarmActivity.ts";
import QuotaProtection from "./CareMigrations/002_QuotaProtection.ts";
import {
  BUILD_MIGRATION_HEAD,
  checkMigrations,
  migrationManifest,
  runMigrations,
} from "./Migrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const seedLegacyCare = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: 135 });
  yield* Migrator.make({})({
    loader: Migrator.fromRecord({
      "136_SwarmActivity": SwarmActivity,
      "137_QuotaProtection": QuotaProtection,
    }),
  });
  yield* sql`UPDATE effect_sql_migrations SET created_at = '2026-12-01' WHERE migration_id >= 136`;
});

it.effect("upgrades old Care databases without replaying Swarm or skipping upstream indexes", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedLegacyCare;
    yield* sql`
      INSERT INTO orchestration_v2_swarm_activity
        (event_id, thread_id, run_id, instance_id, parent_id, child_id, occurred_at, body, clipped)
      VALUES ('event', 'thread', 'run', 'instance', 'parent', 'child', '2026-12-01', 'saved', 0)
    `;
    yield* sql`INSERT INTO quota_bindings VALUES ('instance', 'account', 'owner')`;
    yield* sql`PRAGMA query_only = ON`;
    assert.equal((yield* checkMigrations()).latest, 135);
    yield* sql`PRAGMA query_only = OFF`;

    assert.deepStrictEqual(
      yield* runMigrations(),
      migrationManifest.filter(([id]) => id >= 136),
    );
    const moved = yield* sql`
      SELECT migration_id, name, created_at FROM care_sql_migrations ORDER BY migration_id
    `;
    assert.deepStrictEqual(moved, [
      { migration_id: 1, name: "SwarmActivity", created_at: "2026-12-01" },
      { migration_id: 2, name: "QuotaProtection", created_at: "2026-12-01" },
    ]);
    assert.deepStrictEqual(yield* sql`SELECT body FROM orchestration_v2_swarm_activity`, [
      { body: "saved" },
    ]);
    assert.deepStrictEqual(yield* sql`SELECT account_key FROM quota_bindings`, [
      { account_key: "account" },
    ]);
    assert.deepStrictEqual(
      yield* sql`SELECT name FROM sqlite_schema WHERE name = 'orchestration_v2_projection_nodes_parent_idx'`,
      [],
    );
    const columns = yield* sql<{ name: string }>`
      SELECT name FROM pragma_index_info('orchestration_v2_effect_outbox_claim_idx') ORDER BY seqno
    `;
    assert.deepStrictEqual(
      columns.map((row) => row.name),
      ["status", "available_at", "created_at", "effect_id"],
    );
    yield* sql`PRAGMA query_only = ON`;
    assert.deepStrictEqual(yield* runMigrations(), []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("resumes a Swarm-only upgrade interrupted after the last upstream migration", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), "statev2.sqlite");
    yield* Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 135 });
      yield* Migrator.make({})({
        loader: Migrator.fromRecord({ "136_SwarmActivity": SwarmActivity }),
      });
      yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const care = yield* sql<{
        name: string;
      }>`SELECT name FROM care_sql_migrations ORDER BY migration_id`;
      assert.deepStrictEqual(
        care.map((row) => row.name),
        careMigrationManifest.map(([, name]) => name),
      );
      assert.deepStrictEqual(yield* sql`SELECT * FROM quota_bindings`, []);
    }).pipe(Effect.provide(SqlitePersistence.layerFromPath(filename)));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rejects mixed migration histories before moving any Care records", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedLegacyCare;
    yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (138, 'OtherFork')`;
    const before = yield* sql`SELECT * FROM effect_sql_migrations`;
    const failure = yield* Effect.flip(runMigrations());
    assert.equal(failure._tag, "MigrationError");
    assert.deepStrictEqual(yield* sql`SELECT * FROM effect_sql_migrations`, before);
    assert.deepStrictEqual(
      yield* sql`SELECT name FROM sqlite_schema WHERE name = 'care_sql_migrations'`,
      [],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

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
