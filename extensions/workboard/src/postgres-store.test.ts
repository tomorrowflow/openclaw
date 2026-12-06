import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  openEngineStore,
  withEngineStoreAdmission,
} from "openclaw/plugin-sdk/database-engine-worker-runtime";
import { readSqliteDatabaseWriteTokenForPath } from "openclaw/plugin-sdk/sqlite-runtime";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { Client, type QueryResultRow } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { unwrapWorkboardSqliteResult } from "./sqlite-store-errors.js";
import { createWorkboardDatabase } from "./sqlite-store-schema.js";
import { workboardEngineSchema } from "./store-engine-schema.js";
import { workboardTestDatabaseInput } from "./test/database-config.js";
import { openPostgresFixture } from "./test/postgres-fixture.js";
import { SCHEMA_VERSION } from "./workboard-schema.js";

const postgresInput = workboardTestDatabaseInput();
const postgresUrl = postgresInput?.connection;
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe.skipIf(!postgresUrl)("experimental PostgreSQL workboard admission and receipts", () => {
  const observer = new Client({ connectionString: postgresUrl });
  const owners: Array<{ close: () => Promise<void> }> = [];
  const schemas = new Set<string>();

  beforeAll(async () => {
    await observer.connect();
  });

  afterEach(async () => {
    try {
      for (const owner of owners.splice(0).toReversed()) {
        await owner.close();
      }
    } finally {
      for (const schema of schemas) {
        await observer.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE`);
      }
      schemas.clear();
    }
  });

  afterAll(async () => {
    await observer.end();
  });

  function databasePath(): string {
    return path.join(tempDirs.make("openclaw-workboard-postgres-"), "workboard.sqlite");
  }

  async function openDatabase(dbPath: string) {
    const owner = createWorkboardDatabase(dbPath, undefined, postgresInput);
    if (owner.db instanceof DatabaseSync) {
      owner.close();
      throw new Error("Experimental workboard open did not select PostgreSQL");
    }
    // The host anchor owns admission until the worker has released its connections.
    const fixture = openPostgresFixture({ dbPath, postgresInput });
    let closed = false;
    async function close() {
      if (closed) {
        return;
      }
      try {
        await fixture.close();
      } finally {
        owner.close();
        closed = true;
      }
    }
    owners.push({ close });
    const { schema } = await fixture.state();
    schemas.add(schema);
    return { fixture, schema, close };
  }

  const insertBoard = (id: string) => ({
    sql: "INSERT INTO workboard_boards (id, created_at, updated_at) VALUES (?, ?, ?)",
    method: "run" as const,
    args: [id, 1, 2],
  });

  const get = (sql: string, args: string[] = []) => ({ sql, args, method: "get" as const });
  async function rows<Row extends QueryResultRow = QueryResultRow>(sql: string, args?: string[]) {
    return (await observer.query<Row>(sql, args)).rows;
  }
  async function boardIds(schema: string) {
    return await rows(`SELECT id FROM ${quoteIdentifier(schema)}.workboard_boards ORDER BY id`);
  }
  async function readName(
    fixture: Awaited<ReturnType<typeof openDatabase>>["fixture"],
    id: string,
  ) {
    return await fixture.statements([get("SELECT name FROM workboard_boards WHERE id = ?", [id])]);
  }

  it("refuses an unreachable configured server without creating SQLite workboard tables", async () => {
    const dbPath = databasePath();
    expect(() =>
      createWorkboardDatabase(dbPath, undefined, {
        connection: "postgresql://127.0.0.1:1/unreachable",
        schemaPrefix: "openclaw",
      }),
    ).toThrow(/database.postgres.connection.*server availability/);
    using anchor = new DatabaseSync(dbPath, { readOnly: true });
    expect(
      anchor.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'workboard_%'").all(),
    ).toEqual([]);
  });

  it("retains a real SQLite anchor and reopens the same PostgreSQL schema", async () => {
    const dbPath = databasePath();
    const first = await openDatabase(dbPath);
    await first.fixture.statements(
      [
        {
          sql: "INSERT INTO workboard_boards (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
          method: "run",
          args: ["board", "Persisted remotely", 1, 2],
        },
      ],
      true,
    );
    const persisted = await observer.query<{ name: string }>(
      `SELECT name FROM ${quoteIdentifier(first.schema)}.workboard_boards WHERE id = $1`,
      ["board"],
    );
    expect(persisted.rows).toEqual([{ name: "Persisted remotely" }]);
    const schema = first.schema;
    await first.close();
    const reopened = await openDatabase(dbPath);
    expect(reopened.schema).toBe(schema);
    expect(await readName(reopened.fixture, "board")).toEqual([{ name: "Persisted remotely" }]);
    await reopened.close();
    using anchor = new DatabaseSync(dbPath, { readOnly: true });
    expect(anchor.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(
      anchor.prepare("SELECT name FROM sqlite_schema WHERE name = 'workboard_boards'").get(),
    ).toBeUndefined();
  });

  it("invalidates anchor revisions for attempted writes while retaining only committed rows", async () => {
    const dbPath = databasePath();
    const { fixture, schema } = await openDatabase(dbPath);
    const before = readSqliteDatabaseWriteTokenForPath(dbPath);
    expect(before).toBeDefined();
    await fixture.statements([insertBoard("committed")], true);
    const committed = readSqliteDatabaseWriteTokenForPath(dbPath);
    expect(committed).toBeDefined();
    expect(committed).not.toBe(before);
    expect(await boardIds(schema)).toEqual([{ id: "committed" }]);
    await expect(
      fixture.statements([insertBoard("rolled-back")], true, "roll back this write"),
    ).rejects.toThrow("roll back this write");
    const rolledBack = readSqliteDatabaseWriteTokenForPath(dbPath);
    expect(rolledBack).not.toBe(committed);
    await expect(
      fixture.statements([insertBoard("failed"), insertBoard("committed")], true),
    ).rejects.toThrow("UNIQUE constraint failed");
    const failed = readSqliteDatabaseWriteTokenForPath(dbPath);
    expect(failed).not.toBe(rolledBack);
    await expect(
      fixture.statements(
        [insertBoard("caught"), { ...insertBoard("committed"), catchError: true }],
        true,
      ),
    ).rejects.toThrow("rolled back instead of committing");
    expect(readSqliteDatabaseWriteTokenForPath(dbPath)).not.toBe(failed);
    expect(await boardIds(schema)).toEqual([{ id: "committed" }]);
  });

  it.each([
    ["COMMIT", true],
    ["SELECT 1", false],
  ] as const)("classifies terminated PostgreSQL sessions before %s", async (statement, unknown) => {
    const dbPath = databasePath();
    const { fixture, schema } = await openDatabase(dbPath);
    const [process] = await fixture.statements([get("SELECT pg_backend_pid() AS pid")]);
    const pid = (process as { pid: number }).pid;
    expect(typeof pid).toBe("number");
    const token = readSqliteDatabaseWriteTokenForPath(dbPath);
    await fixture.statements([
      { sql: "BEGIN ISOLATION LEVEL READ COMMITTED" },
      insertBoard("discarded"),
    ]);
    const terminated = await observer.query<{ terminated: boolean }>(
      "SELECT pg_terminate_backend($1, 5000) AS terminated",
      [pid],
    );
    expect(terminated.rows).toEqual([{ terminated: true }]);
    const reply = await fixture.request({ kind: "statements", statements: [{ sql: statement }] });
    const message = unknown
      ? "PostgreSQL connection lost; outcome unknown"
      : "PostgreSQL connection lost; transaction rolled back";
    expect(() => unwrapWorkboardSqliteResult(reply.result)).toThrow(message);
    expect(reply.outcomeUnknown).toBe(unknown);
    expect((await fixture.state()).isOpen).toBe(false);
    expect(await fixture.execute({ kind: "assertClosed", sql: "SELECT 2" })).toEqual({
      sent: false,
      failure: message,
    });
    // Like SQLite, attempted writes keep their cache witness even after a known rollback.
    expect(readSqliteDatabaseWriteTokenForPath(dbPath)).not.toBe(token);
    expect(await rows(`SELECT id FROM ${quoteIdentifier(schema)}.workboard_boards`)).toEqual([]);
  });

  it("keeps the connection usable after a deferred constraint fails at COMMIT", async () => {
    const { fixture } = await openDatabase(databasePath());
    const [pid] = await fixture.statements([get("SELECT pg_backend_pid() AS pid")]);
    await fixture.statements([
      { sql: "CREATE TABLE deferred_unique (id INTEGER UNIQUE DEFERRABLE INITIALLY DEFERRED)" },
      { sql: "BEGIN" },
      { sql: "INSERT INTO deferred_unique VALUES (1), (1)" },
    ]);
    const reply = await fixture.request({ kind: "statements", statements: [{ sql: "COMMIT" }] });
    expect(reply.result.ok).toBe(false);
    if (!reply.result.ok) {
      expect(reply.result.failure).toMatchObject({
        code: "ERR_SQLITE_ERROR",
        errcode: 2067,
        cause: { code: "23505" },
      });
    }
    expect(reply.outcomeUnknown).toBe(false);
    expect(await fixture.state()).toMatchObject({ isTransaction: false, isOpen: true });
    expect(await fixture.statements([get("SELECT pg_backend_pid() AS pid")])).toEqual([pid]);
    await fixture.statements([{ sql: "INSERT INTO deferred_unique VALUES (2)" }], true);
    expect(
      await fixture.statements([{ sql: "SELECT id FROM deferred_unique", method: "all" }]),
    ).toEqual([[{ id: 2 }]]);
  });

  it("refuses a PostgreSQL anchor when the PostgreSQL config is absent without creating SQLite data", async () => {
    const dbPath = databasePath();
    const opened = await openDatabase(dbPath);
    const schema = opened.schema;
    await opened.fixture.statements(
      [
        {
          sql: "INSERT INTO workboard_boards (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
          method: "run",
          args: ["remote", "Keep remote data", 1, 2],
        },
      ],
      true,
    );
    await opened.close();
    const snapshotAnchor = () => {
      using anchor = new DatabaseSync(dbPath, { readOnly: true });
      return {
        schema: anchor.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all(),
        rows: anchor.prepare("SELECT * FROM openclaw_engine_anchor").all(),
        workboardTables: anchor
          .prepare(
            "SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'workboard_%'",
          )
          .all(),
      };
    };
    const before = snapshotAnchor();
    expect(before.workboardTables).toEqual([]);
    expect(() => createWorkboardDatabase(dbPath)).toThrow(schema);
    expect(() => createWorkboardDatabase(dbPath)).toThrow("database.families.workboard.engine");
    expect(snapshotAnchor()).toEqual(before);
    const reopened = await openDatabase(dbPath);
    expect(reopened.schema).toBe(schema);
    expect(await readName(reopened.fixture, "remote")).toEqual([{ name: "Keep remote data" }]);
  });

  // External metadata changes are visible on the next physical-store admission, not warm reopen.
  function replaceAnchorForFreshAdmission(dbPath: string) {
    fs.copyFileSync(dbPath, `${dbPath}.replacement`);
    fs.renameSync(`${dbPath}.replacement`, dbPath);
  }

  it("upgrades version 3 index ordering once while retaining board rows and nullable indexes", async () => {
    const dbPath = databasePath();
    const schema = withEngineStoreAdmission(() => {
      using anchor = new DatabaseSync(dbPath);
      const db = openEngineStore({
        anchor,
        input: postgresInput,
        schema: {
          ...workboardEngineSchema,
          ...workboardEngineSchema.postgresMigrations![0]!.fromSchema,
          version: 3,
        },
        prepareAnchor: () => {},
        inspectSqlite: () => ({ hasEngineAnchor: false, hasExistingData: false }),
        openSqlite: () => {},
      });
      try {
        db.prepare(
          "INSERT INTO workboard_boards (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
        ).run("retained", "Retained board", 1, 2);
        return String(anchor.prepare("SELECT schema FROM openclaw_engine_anchor").get()?.schema);
      } finally {
        db.close();
      }
    });
    schemas.add(schema);
    const indexRows = () =>
      rows<{ name: string; oid: string; definition: string }>(
        `SELECT relname AS name, oid::text, pg_get_indexdef(oid) AS definition
       FROM pg_class WHERE relnamespace = $1::regnamespace
       AND relname IN ('workboard_cards_board_status_idx', 'workboard_cards_session_idx')
       ORDER BY relname`,
        [schema],
      );
    const before = await indexRows();
    const upgraded = await openDatabase(dbPath);
    await upgraded.close();
    const after = await indexRows();
    expect(after[0]!.definition).not.toContain("NULLS FIRST");
    expect(after[0]!.oid).not.toBe(before[0]!.oid);
    expect(after[1]).toEqual(before[1]);
    expect(await rows(`SELECT name FROM ${quoteIdentifier(schema)}.workboard_boards`)).toEqual([
      { name: "Retained board" },
    ]);
    expect(
      await rows(`SELECT version::integer FROM ${quoteIdentifier(schema)}.openclaw_schema_meta`),
    ).toEqual([{ version: SCHEMA_VERSION }]);
    await (await openDatabase(dbPath)).close();
    expect(await indexRows()).toEqual(after);
  });

  it("upgrades version 4: adds the start request table and moves JSON start requests to rows", async () => {
    const dbPath = databasePath();
    const schema = withEngineStoreAdmission(() => {
      using anchor = new DatabaseSync(dbPath);
      const db = openEngineStore({
        anchor,
        input: postgresInput,
        schema: {
          ...workboardEngineSchema,
          ...workboardEngineSchema.postgresMigrations![1]!.fromSchema,
          version: 4,
        },
        prepareAnchor: () => {},
        inspectSqlite: () => ({ hasEngineAnchor: false, hasExistingData: false }),
        openSqlite: () => {},
      });
      try {
        const insertCard = db.prepare(
          `INSERT INTO workboard_cards
             (id, board_id, title, status, priority, position, created_at, updated_at, automation_json)
           VALUES (?, 'default', ?, 'todo', 'normal', 1, 1, 2, ?)`,
        );
        insertCard.run(
          "queued",
          "Queued",
          '{"boardId":"default","startRequest":{"requestedAt":40}}',
        );
        insertCard.run(
          "limited",
          "Limited",
          '{"startRequest":{"requestedAt":50,"usageLimitResetsAt":90}}',
        );
        insertCard.run("plain", "Plain", '{"boardId":"default"}');
        return String(anchor.prepare("SELECT schema FROM openclaw_engine_anchor").get()?.schema);
      } finally {
        db.close();
      }
    });
    schemas.add(schema);

    const upgraded = await openDatabase(dbPath);
    await upgraded.close();

    const namespace = quoteIdentifier(schema);
    expect(
      await rows(
        `SELECT card_id, source, status, requested_at::integer, wait_kind, wait_until::integer, closed_at
         FROM ${namespace}.workboard_start_requests ORDER BY requested_at`,
      ),
    ).toEqual([
      {
        card_id: "queued",
        source: "migrated",
        status: "open",
        requested_at: 40,
        wait_kind: null,
        wait_until: null,
        closed_at: null,
      },
      {
        card_id: "limited",
        source: "usage_limit_retry",
        status: "open",
        requested_at: 50,
        wait_kind: "usage_limit",
        wait_until: 90,
        closed_at: null,
      },
    ]);
    expect(
      await rows(
        `SELECT id, automation_json::jsonb AS automation FROM ${namespace}.workboard_cards ORDER BY id`,
      ),
    ).toEqual([
      { id: "limited", automation: null },
      { id: "plain", automation: { boardId: "default" } },
      { id: "queued", automation: { boardId: "default" } },
    ]);
    expect(await rows(`SELECT version::integer FROM ${namespace}.openclaw_schema_meta`)).toEqual([
      { version: SCHEMA_VERSION },
    ]);
    await (await openDatabase(dbPath)).close();
  });

  it("upgrades version 5: adds the review decision table and moves JSON review rounds to rows", async () => {
    const dbPath = databasePath();
    const head = "c".repeat(40);
    const worktree = { path: "/wt/card", branch: "factory/card", baseCommit: "a" };
    const target = { kind: "node-claude", nodeId: "node" };
    const schema = withEngineStoreAdmission(() => {
      using anchor = new DatabaseSync(dbPath);
      const db = openEngineStore({
        anchor,
        input: postgresInput,
        schema: {
          ...workboardEngineSchema,
          ...workboardEngineSchema.postgresMigrations![2]!.fromSchema,
          version: 5,
        },
        prepareAnchor: () => {},
        inspectSqlite: () => ({ hasEngineAnchor: false, hasExistingData: false }),
        openSqlite: () => {},
      });
      try {
        const insertCard = db.prepare(
          `INSERT INTO workboard_cards
             (id, board_id, title, status, priority, position, created_at, updated_at, automation_json)
           VALUES (?, 'default', ?, 'todo', 'normal', 1, 1, 2, ?)`,
        );
        insertCard.run(
          "shipped",
          "Shipped",
          JSON.stringify({
            target: {
              ...target,
              worktree: {
                ...worktree,
                rework: { round: 2 },
                reviews: [
                  { round: 0, verdict: "missed" },
                  {
                    round: 1,
                    verdict: "accept",
                    importedAt: 10,
                    publishedAt: 50,
                    verdictAt: 40,
                    verdictSessionKey: "agent:dev:review-r1",
                    verification: {
                      verdict: "pass",
                      model: "openai/gpt-6-sol",
                      startedAt: 20,
                      endedAt: 30,
                      sessionKey: "agent:verifier:verify-r1",
                      visual: { verifier: "looks_right", operator: "problem" },
                    },
                    crossVerification: { verdict: "fail", model: "openai/gpt-6-sol" },
                  },
                  {
                    round: 2,
                    verdict: "accept",
                    importedAt: 60,
                    publishedAt: 70,
                    decidedBy: "agent",
                    sampled: true,
                    readAt: 80,
                    rung: "c",
                  },
                ],
              },
            },
          }),
        );
        insertCard.run(
          "waiting",
          "Waiting",
          JSON.stringify({
            target: {
              ...target,
              worktree: {
                ...worktree,
                handoff: {
                  phase: "imported",
                  headCommit: head,
                  importedAt: 5,
                  verdictSessionKey: "agent:dev:review-waiting",
                },
                verification: {
                  phase: "done",
                  round: 0,
                  headCommit: head,
                  startedAt: 6,
                  endedAt: 7,
                  sessionKey: "agent:verifier:verify-r0",
                  verdict: "fail",
                  summary: "pytest fails",
                  findings: [],
                },
                // A record of another head is stale.
                crossVerification: {
                  phase: "done",
                  round: 0,
                  headCommit: "d".repeat(40),
                  startedAt: 6,
                  endedAt: 7,
                  verdict: "pass",
                  summary: "",
                  findings: [],
                },
              },
            },
          }),
        );
        insertCard.run("plain", "Plain", '{"boardId":"default"}');
        const insertComment = db.prepare(
          `INSERT INTO workboard_card_comments (id, card_id, ordinal, body, created_at, source)
           VALUES (?, 'waiting', ?, ?, ?, ?)`,
        );
        insertComment.run("early", 0, "Verdict: accept", 4, "agent:dev");
        insertComment.run("first", 1, "__Verdict: rework__: empty input", 8, "agent:dev");
        insertComment.run("operator", 2, "Verdict: accept", 9, "operator");
        insertComment.run("note", 3, "The verdict: acceptable", 10, "agent:dev");
        insertComment.run("newest", 4, " Verdict: **accept**\n", 11, "agent:dev");
        return String(anchor.prepare("SELECT schema FROM openclaw_engine_anchor").get()?.schema);
      } finally {
        db.close();
      }
    });
    schemas.add(schema);

    const upgraded = await openDatabase(dbPath);
    await upgraded.close();

    const namespace = quoteIdentifier(schema);
    const decisions = await rows(
      `SELECT card_id, round::integer, kind, outcome, actor, session_key, comment_id,
         decided_at::integer, detail_json::jsonb AS detail
       FROM ${namespace}.workboard_review_decisions ORDER BY card_id, ordinal`,
    );
    const none = { session_key: null, comment_id: null, decided_at: null, detail: null };
    expect(decisions).toEqual([
      {
        ...none,
        card_id: "shipped",
        round: 0,
        kind: "operator_decision",
        outcome: "rework",
        actor: "operator",
        detail: { published: true },
      },
      {
        ...none,
        card_id: "shipped",
        round: 1,
        kind: "verification",
        outcome: "pass",
        actor: "agent:verifier",
        session_key: "agent:verifier:verify-r1",
        decided_at: 30,
        detail: {
          model: "openai/gpt-6-sol",
          startedAt: 20,
          visual: { verifier: "looks_right", operator: "problem" },
        },
      },
      {
        ...none,
        card_id: "shipped",
        round: 1,
        kind: "cross_verification",
        outcome: "fail",
        actor: "agent:verifier",
        detail: { model: "openai/gpt-6-sol" },
      },
      {
        ...none,
        card_id: "shipped",
        round: 1,
        kind: "verdict",
        outcome: "accept",
        actor: "agent:dev",
        session_key: "agent:dev:review-r1",
        decided_at: 40,
      },
      {
        ...none,
        card_id: "shipped",
        round: 1,
        kind: "operator_decision",
        outcome: "rework",
        actor: "operator",
        decided_at: 50,
        detail: { published: true, importedAt: 10, publishedAt: 50 },
      },
      {
        ...none,
        card_id: "shipped",
        round: 2,
        kind: "verdict",
        outcome: "accept",
        actor: "agent:unknown",
      },
      {
        ...none,
        card_id: "shipped",
        round: 2,
        kind: "operator_decision",
        outcome: "accept",
        actor: "agent:unknown",
        decided_at: 70,
        detail: {
          published: true,
          importedAt: 60,
          publishedAt: 70,
          sampled: true,
          readAt: 80,
          rung: "c",
        },
      },
      {
        ...none,
        card_id: "waiting",
        round: 0,
        kind: "verification",
        outcome: "fail",
        actor: "agent:verifier",
        session_key: "agent:verifier:verify-r0",
        decided_at: 7,
        detail: { startedAt: 6 },
      },
      {
        ...none,
        card_id: "waiting",
        round: 0,
        kind: "verdict",
        outcome: "rework",
        actor: "agent:dev",
        comment_id: "first",
        decided_at: 8,
      },
      {
        ...none,
        card_id: "waiting",
        round: 0,
        kind: "verdict",
        outcome: "accept",
        actor: "agent:dev",
        session_key: "agent:dev:review-waiting",
        comment_id: "newest",
        decided_at: 11,
      },
    ]);
    expect(
      await rows(
        `SELECT id, jsonb_exists(automation_json::jsonb #> '{target,worktree}', 'reviews') AS reviews
         FROM ${namespace}.workboard_cards ORDER BY id`,
      ),
    ).toEqual([
      { id: "plain", reviews: null },
      { id: "shipped", reviews: false },
      { id: "waiting", reviews: false },
    ]);
    expect(await rows(`SELECT version::integer FROM ${namespace}.openclaw_schema_meta`)).toEqual([
      { version: SCHEMA_VERSION },
    ]);
    await (await openDatabase(dbPath)).close();
  });

  it("refuses a PostgreSQL schema version mismatch without migrating it", async () => {
    const dbPath = databasePath();
    const opened = await openDatabase(dbPath);
    const schema = opened.schema;
    await opened.close();
    await observer.query(
      `UPDATE ${quoteIdentifier(schema)}.openclaw_schema_meta SET version = ${SCHEMA_VERSION + 1} WHERE store = 'workboard'`,
    );
    replaceAnchorForFreshAdmission(dbPath);
    expect(() => createWorkboardDatabase(dbPath, undefined, postgresInput)).toThrow(
      new RegExp(`supports.*${SCHEMA_VERSION}`, "i"),
    );
    expect(
      await rows<{ version: number }>(
        `SELECT version::integer FROM ${quoteIdentifier(schema)}.openclaw_schema_meta WHERE store = 'workboard'`,
      ),
    ).toEqual([{ version: SCHEMA_VERSION + 1 }]);
  });

  it("refuses PostgreSQL metadata belonging to a different anchor", async () => {
    const dbPath = databasePath();
    const opened = await openDatabase(dbPath);
    const schema = opened.schema;
    await opened.close();
    const metadata = await observer.query<{ store_id: string }>(
      `SELECT store_id FROM ${quoteIdentifier(schema)}.openclaw_schema_meta WHERE store = 'workboard'`,
    );
    expect(metadata.rows).toHaveLength(1);
    const originalId = metadata.rows[0]!.store_id;
    const otherId = "00000000-0000-4000-8000-000000000001";
    await observer.query(
      `UPDATE ${quoteIdentifier(schema)}.openclaw_schema_meta SET store_id = $1 WHERE store = 'workboard'`,
      [otherId],
    );
    replaceAnchorForFreshAdmission(dbPath);
    expect(() => createWorkboardDatabase(dbPath, undefined, postgresInput)).toThrow(
      new RegExp(`${originalId}.*${otherId}|${otherId}.*${originalId}`),
    );
    expect(
      await rows<{ store_id: string }>(
        `SELECT store_id FROM ${quoteIdentifier(schema)}.openclaw_schema_meta WHERE store = 'workboard'`,
      ),
    ).toEqual([{ store_id: otherId }]);
  });

  it("refuses an existing SQLite workboard without replacing its data", () => {
    const dbPath = databasePath();
    {
      using existing = new DatabaseSync(dbPath);
      existing.exec("CREATE TABLE workboard_boards (id TEXT PRIMARY KEY, name TEXT)");
      existing.prepare("INSERT INTO workboard_boards VALUES (?, ?)").run("local", "Keep me");
    }
    expect(() => createWorkboardDatabase(dbPath, undefined, postgresInput)).toThrow(
      "Existing SQLite workboard data cannot switch engines",
    );
    using preserved = new DatabaseSync(dbPath, { readOnly: true });
    expect(preserved.prepare("SELECT * FROM workboard_boards").all()).toEqual([
      { id: "local", name: "Keep me" },
    ]);
  });
});

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}
