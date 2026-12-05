import type { ContentItem, ContentPatch, ContentStatus, NewContentItem } from "./types";

type ContentRow = {
  id: number;
  chat_id: number;
  format: string;
  angle: string;
  pillar: string;
  draft: string;
  status: string;
  scheduled_date: string | null;
  created_at: number;
  updated_at: number;
};

const COLUMNS = "id, chat_id, format, angle, pillar, draft, status, scheduled_date, created_at, updated_at";

function toItem(r: ContentRow): ContentItem {
  return {
    id: Number(r.id),
    chatId: Number(r.chat_id),
    format: r.format as ContentItem["format"],
    angle: r.angle as ContentItem["angle"],
    pillar: r.pillar,
    draft: r.draft,
    status: r.status as ContentStatus,
    scheduledDate: r.scheduled_date,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

/**
 * Saved content ideas and drafts in `content_items`, keyed by chat. Dates are `YYYY-MM-DD` strings in the
 * pack's timezone; `updated_at` is set on every write. The core stays business-type agnostic: `pillar` and
 * `draft` are free text shaped by the pack's skills.
 */
export class ContentItemStore {
  constructor(
    private readonly sql: SqlStorage,
    private readonly now: () => number,
  ) {}

  insert(input: NewContentItem): number {
    const now = this.now();
    const row = this.sql
      .exec<{ id: number }>(
        `INSERT INTO content_items
           (chat_id, format, angle, pillar, draft, status, scheduled_date, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING id`,
        input.chatId,
        input.format,
        input.angle,
        input.pillar ?? "",
        input.draft ?? "",
        input.status ?? "idea",
        input.scheduledDate ?? null,
        now,
        now,
      )
      .one();
    return Number(row.id);
  }

  get(id: number): ContentItem | null {
    const row = this.sql.exec<ContentRow>(`SELECT ${COLUMNS} FROM content_items WHERE id = ?`, id).toArray()[0];
    return row ? toItem(row) : null;
  }

  /** Items for a chat, oldest first, optionally filtered by status and by an inclusive scheduled-date range. */
  list(opts: { chatId: number; status?: ContentStatus; from?: string; to?: string }): ContentItem[] {
    const where = ["chat_id = ?"];
    const args: SqlStorageValue[] = [opts.chatId];
    if (opts.status !== undefined) {
      where.push("status = ?");
      args.push(opts.status);
    }
    if (opts.from !== undefined) {
      where.push("scheduled_date >= ?");
      args.push(opts.from);
    }
    if (opts.to !== undefined) {
      where.push("scheduled_date <= ?");
      args.push(opts.to);
    }
    return this.sql
      .exec<ContentRow>(`SELECT ${COLUMNS} FROM content_items WHERE ${where.join(" AND ")} ORDER BY id`, ...args)
      .toArray()
      .map(toItem);
  }

  /** Apply a partial patch; fields absent from the patch keep their stored value. */
  update(id: number, patch: ContentPatch): void {
    const sets: string[] = [];
    const args: SqlStorageValue[] = [];
    if (patch.format !== undefined) {
      sets.push("format = ?");
      args.push(patch.format);
    }
    if (patch.angle !== undefined) {
      sets.push("angle = ?");
      args.push(patch.angle);
    }
    if (patch.pillar !== undefined) {
      sets.push("pillar = ?");
      args.push(patch.pillar);
    }
    if (patch.draft !== undefined) {
      sets.push("draft = ?");
      args.push(patch.draft);
    }
    if (patch.status !== undefined) {
      sets.push("status = ?");
      args.push(patch.status);
    }
    if (patch.scheduledDate !== undefined) {
      sets.push("scheduled_date = ?");
      args.push(patch.scheduledDate);
    }
    sets.push("updated_at = ?");
    args.push(this.now());
    args.push(id);
    this.sql.exec(`UPDATE content_items SET ${sets.join(", ")} WHERE id = ?`, ...args);
  }

  remove(id: number): void {
    this.sql.exec("DELETE FROM content_items WHERE id = ?", id);
  }

  /** Move an item to the calendar: status becomes "scheduled" for the given `YYYY-MM-DD` date. */
  schedule(id: number, date: string): void {
    this.sql.exec("UPDATE content_items SET status = 'scheduled', scheduled_date = ?, updated_at = ? WHERE id = ?", date, this.now(), id);
  }

  /** Mark a scheduled item as published, leaving the calendar but keeping its date. */
  markPosted(id: number): void {
    this.sql.exec("UPDATE content_items SET status = 'posted', updated_at = ? WHERE id = ?", this.now(), id);
  }
}