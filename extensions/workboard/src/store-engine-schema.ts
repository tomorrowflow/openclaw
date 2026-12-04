import {
  postgresIndexOrderingMigration,
  withLegacyPostgresIndexOrdering,
  type StoreSchema,
} from "openclaw/plugin-sdk/database-engine-worker-runtime";
import { WORKBOARD_POSTGRES_SCHEMA_SQL } from "./workboard-postgres-schema.js";
import { SCHEMA_VERSION, WORKBOARD_SCHEMA_SQL } from "./workboard-schema.js";

// Schema 5 added the start request table, schema 6 the review decision table
// and schema 7 the changelog entry table. Generated DDL is one statement per
// block, and each of a table's statements names it on its first line.
const statements = WORKBOARD_POSTGRES_SCHEMA_SQL.split("\n\n");
const owns = (table: string) => (statement: string) =>
  new RegExp(`^(?:CREATE|ALTER) [^\n]*"${table}"`).test(statement);
const ownsStartRequests = owns("workboard_start_requests");
const ownsReviewDecisions = owns("workboard_review_decisions");
const ownsChangelogEntries = owns("workboard_changelog_entries");
const without = (sql: string, owned: (statement: string) => boolean) =>
  sql
    .split("\n\n")
    .filter((statement) => !owned(statement))
    .join("\n\n");
const postgresV6Sql = without(WORKBOARD_POSTGRES_SCHEMA_SQL, ownsChangelogEntries);
const postgresV5Sql = without(postgresV6Sql, ownsReviewDecisions);
const postgresV4Sql = without(postgresV5Sql, ownsStartRequests);

// A stored timestamp is a non-negative JSON number, as the SQLite move reads it.
const storedMs = (field: string) => {
  const value = `("automation_json"::jsonb #> '{startRequest,${field}}')`;
  return `CASE WHEN jsonb_typeof(${value}) = 'number'
      AND (${value} #>> '{}')::numeric BETWEEN 0 AND 9007199254740991
    THEN trunc((${value} #>> '{}')::numeric)::bigint END`;
};

/** The PostgreSQL form of `migrateStartRequestsFromAutomationJson`. */
const startRequestsFromAutomationJsonSql = `
  INSERT INTO "workboard_start_requests"
    ("id", "card_id", "source", "status", "requested_at", "wait_kind", "wait_until")
  SELECT gen_random_uuid()::text, "id",
    CASE WHEN resets_at IS NULL THEN 'migrated' ELSE 'usage_limit_retry' END,
    'open', requested_at,
    CASE WHEN resets_at IS NULL THEN NULL ELSE 'usage_limit' END, resets_at
  FROM (
    SELECT "id", ${storedMs("requestedAt")} AS requested_at,
      ${storedMs("usageLimitResetsAt")} AS resets_at
    FROM "workboard_cards"
    WHERE jsonb_exists("automation_json"::jsonb, 'startRequest')
  ) AS stored
  WHERE requested_at IS NOT NULL;
  UPDATE "workboard_cards"
  SET "automation_json" = NULLIF(("automation_json"::jsonb - 'startRequest')::text, '{}')
  WHERE jsonb_exists("automation_json"::jsonb, 'startRequest');`;

// The agent a session key names, as `sessionAgent` reads it.
const sessionAgentSql = (key: string) =>
  `'agent:' || COALESCE(NULLIF(split_part(${key}, ':', 2), ''), 'verifier')`;
const detailSql = (fields: string) =>
  `NULLIF(jsonb_strip_nulls(jsonb_build_object(${fields}))::text, '{}')`;
const verificationRowSql = (kind: string, record: string, visual: string) => `
    ${kind}, ${record} ->> 'verdict', ${sessionAgentSql(`${record} ->> 'sessionKey'`)},
    ${record} ->> 'sessionKey', NULL, (${record} ->> 'endedAt')::bigint,
    ${detailSql(`'model', ${record} -> 'model', 'startedAt', ${record} -> 'startedAt', 'visual', ${visual}`)}`;
// `reviewVerdictOf`'s pattern; the emphasis marker is a group only where it is present.
const verdictPattern = String.raw`^(?:(\*{1,2}|_{1,2})Verdict\1?:\1?|Verdict:)\s*(?:\*{1,2}|_{1,2})?(accept|rework)(?![a-z0-9])`;

/** The PostgreSQL form of `migrateReviewDecisionsFromAutomationJson`. */
const reviewDecisionsFromAutomationJsonSql = `
  WITH cards AS (
    SELECT "id" AS card_id, worktree,
      COALESCE((worktree #>> '{rework,round}')::bigint, 0) AS rework_round,
      CASE WHEN jsonb_typeof(worktree -> 'reviews') = 'array'
        THEN worktree -> 'reviews' ELSE '[]'::jsonb END AS reviews
    FROM (
      SELECT "id", "automation_json"::jsonb #> '{target,worktree}' AS worktree
      FROM "workboard_cards"
      WHERE "automation_json" IS NOT NULL
        AND "id" NOT IN (SELECT "card_id" FROM "workboard_review_decisions")
    ) AS stored
    WHERE jsonb_typeof(worktree) = 'object'
  ), published AS (
    SELECT card_id, rework_round, entry, (idx - 1) * 4 AS base, (entry ->> 'round')::bigint AS round
    FROM cards, jsonb_array_elements(reviews) WITH ORDINALITY AS listed(entry, idx)
  ), imported AS (
    SELECT card_id, worktree, rework_round AS round, worktree -> 'handoff' AS handoff,
      jsonb_array_length(reviews) * 4 AS base
    FROM cards
    WHERE worktree #>> '{handoff,phase}' = 'imported'
  ), slots AS (
    SELECT card_id, round, base + slot.ordinal AS ordinal, slot.kind, worktree -> slot.field AS record
    FROM imported, (VALUES (0, 'verification', 'verification'),
      (1, 'cross_verification', 'crossVerification')) AS slot(ordinal, kind, field)
  ), verdicts AS (
    SELECT imported.card_id, round, base + 2 + comment."ordinal" AS ordinal, comment."id" AS comment_id,
      comment."source" AS source, comment."created_at" AS created_at, handoff ->> 'verdictSessionKey' AS session_key,
      lower((regexp_match(btrim(comment."body", E' \\t\\n\\r'), '${verdictPattern}', 'i'))[2]) AS outcome,
      row_number() OVER (PARTITION BY imported.card_id ORDER BY comment."ordinal" DESC) AS newest
    FROM imported
    JOIN "workboard_card_comments" AS comment ON comment."card_id" = imported.card_id
    WHERE comment."created_at" >= (handoff ->> 'importedAt')::bigint
      AND comment."source" LIKE 'agent:%'
      AND btrim(comment."body", E' \\t\\n\\r') ~* '${verdictPattern}'
  )
  INSERT INTO "workboard_review_decisions"
    ("id", "card_id", "ordinal", "round", "kind", "outcome", "actor", "session_key", "comment_id",
     "decided_at", "detail_json")
  SELECT gen_random_uuid()::text, decisions.*
  FROM (
    SELECT card_id, base AS ordinal, round,${verificationRowSql("'verification'", "(entry -> 'verification')", "entry #> '{verification,visual}'")}
    FROM published WHERE jsonb_exists(entry, 'verification')
    UNION ALL
    SELECT card_id, base + 1, round,${verificationRowSql("'cross_verification'", "(entry -> 'crossVerification')", "NULL")}
    FROM published WHERE jsonb_exists(entry, 'crossVerification')
    UNION ALL
    SELECT card_id, base + 2, round, 'verdict', entry ->> 'verdict',
      CASE WHEN jsonb_exists(entry, 'verdictSessionKey')
        THEN ${sessionAgentSql("entry ->> 'verdictSessionKey'")} ELSE 'agent:unknown' END,
      entry ->> 'verdictSessionKey', NULL, (entry ->> 'verdictAt')::bigint, NULL
    FROM published WHERE entry ->> 'verdict' <> 'missed'
    UNION ALL
    SELECT card_id, base + 3, round, 'operator_decision',
      CASE WHEN CASE WHEN entry ->> 'decidedBy' = 'agent' THEN entry ->> 'verdict' = 'rework'
        ELSE rework_round > round END THEN 'rework' ELSE 'accept' END,
      CASE WHEN entry ->> 'decidedBy' = 'agent' THEN 'agent:unknown' ELSE 'operator' END,
      NULL, NULL, (entry ->> 'publishedAt')::bigint,
      ${detailSql(`'published', true, 'importedAt', entry -> 'importedAt', 'publishedAt', entry -> 'publishedAt', 'sampled', entry -> 'sampled', 'readAt', entry -> 'readAt', 'rung', entry -> 'rung'`)}
    FROM published
    UNION ALL
    SELECT slots.card_id, slots.ordinal, slots.round,${verificationRowSql(
      "slots.kind",
      "record",
      `CASE WHEN jsonb_exists(record, 'visual') AND jsonb_exists(record, 'visualCheck')
        THEN jsonb_build_object('verifier', record #> '{visual,verdict}', 'operator', record #> '{visualCheck,verdict}') END`,
    )}
    FROM slots JOIN imported ON imported.card_id = slots.card_id
    WHERE record ->> 'phase' = 'done' AND (record ->> 'round')::bigint = slots.round
      AND record ->> 'headCommit' = imported.handoff ->> 'headCommit'
    UNION ALL
    SELECT card_id, ordinal, round, 'verdict', outcome, source,
      CASE WHEN newest = 1 THEN session_key END, comment_id, created_at, NULL
    FROM verdicts
  ) AS decisions(card_id, ordinal, round, kind, outcome, actor, session_key, comment_id,
    decided_at, detail_json);
  UPDATE "workboard_cards"
  SET "automation_json" = ("automation_json"::jsonb #- '{target,worktree,reviews}')::text
  WHERE jsonb_exists("automation_json"::jsonb #> '{target,worktree}', 'reviews');`;

export const workboardEngineSchema: StoreSchema = {
  id: "workboard",
  version: SCHEMA_VERSION,
  sqlite: WORKBOARD_SCHEMA_SQL,
  postgres: WORKBOARD_POSTGRES_SCHEMA_SQL,
  postgresMigrations: [
    {
      version: 4,
      fromSchema: { postgres: withLegacyPostgresIndexOrdering(postgresV4Sql) },
      schema: { postgres: postgresV4Sql },
      sql: postgresIndexOrderingMigration(postgresV4Sql),
    },
    {
      version: 5,
      fromSchema: { postgres: postgresV4Sql },
      schema: { postgres: postgresV5Sql },
      sql: `${statements.filter(ownsStartRequests).join("\n")}\n${startRequestsFromAutomationJsonSql}`,
    },
    {
      version: 6,
      fromSchema: { postgres: postgresV5Sql },
      schema: { postgres: postgresV6Sql },
      sql: `${statements.filter(ownsReviewDecisions).join("\n")}\n${reviewDecisionsFromAutomationJsonSql}`,
    },
    {
      version: 7,
      fromSchema: { postgres: postgresV6Sql },
      schema: { postgres: WORKBOARD_POSTGRES_SCHEMA_SQL },
      sql: statements.filter(ownsChangelogEntries).join("\n"),
    },
  ],
};
