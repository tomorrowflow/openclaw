import {
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  runSqliteImmediateTransactionSync,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import type { PersistedWorkboardAttachment } from "./persistence-types.js";
import { blobToBase64, readAttachment, requiredString, type Row } from "./sqlite-store-records.js";
import type { WorkboardSqlConnection } from "./sqlite-store-schema.js";

function readPersistedAttachment(row: Row): PersistedWorkboardAttachment {
  return {
    version: 1,
    attachment: readAttachment(row),
    contentBase64: blobToBase64(row.content),
  };
}

export class WorkboardSqliteAttachmentStore {
  private readonly rowsQuery;

  constructor(private readonly db: WorkboardSqlConnection) {
    this.rowsQuery = getNodeSqliteKysely<{
      workboard_card_attachments: Row;
      workboard_attachment_blobs: Row;
    }>(db)
      .selectFrom("workboard_card_attachments as a")
      .innerJoin("workboard_attachment_blobs as b", "b.attachment_id", "a.id")
      .selectAll("a")
      .select("b.content");
  }

  register(_key: string, value: PersistedWorkboardAttachment): void {
    const attachment = value.attachment;
    this.db
      .prepare(
        `
          INSERT INTO workboard_attachment_blobs (attachment_id, content)
          VALUES (?, ?)
          ON CONFLICT(attachment_id) DO UPDATE SET content = excluded.content
        `,
      )
      .run(attachment.id, Buffer.from(value.contentBase64, "base64"));
  }

  lookup(key: string): PersistedWorkboardAttachment | undefined {
    const row = executeSqliteQueryTakeFirstSync(this.db, this.rowsQuery.where("a.id", "=", key));
    return row ? readPersistedAttachment(row) : undefined;
  }

  delete(key: string): boolean {
    const deleted = runSqliteImmediateTransactionSync(this.db, () => {
      this.db.prepare("DELETE FROM workboard_attachment_blobs WHERE attachment_id = ?").run(key);
      return this.db.prepare("DELETE FROM workboard_card_attachments WHERE id = ?").run(key);
    });
    return deleted.changes > 0;
  }

  entries(): Array<{ key: string; value: PersistedWorkboardAttachment }> {
    // Decode each BLOB before advancing so the list never retains a second full raw payload copy.
    return Array.from(
      iterateSqliteQuerySync(
        this.db,
        this.rowsQuery.orderBy("a.created_at", "asc").orderBy("a.id", "asc"),
      ),
      (row) => ({ key: requiredString(row, "id"), value: readPersistedAttachment(row) }),
    );
  }
}
