import type { Pack } from "../packs/types";
import type {
  AddBookingInput,
  AddTravellerInput,
  Booking,
  BookingDetail,
  BookingFilter,
  BookingPatch,
  BookingStatus,
  BookingSummary,
  ChecklistItem,
  ChecklistStatus,
  Payment,
  PaymentStage,
  RecordPaymentInput,
  Traveller,
  TravellerDetail,
  TravellerPatch,
} from "./types";

type BookingRow = {
  id: number;
  nickname: string;
  package: string;
  agreed_total: number;
  departure_date: string | null;
  status: string;
  notes: string;
  created_at: number;
  updated_at: number;
};

type TravellerRow = {
  id: number;
  booking_id: number;
  nickname: string;
  relation: string;
  notes: string;
  created_at: number;
  updated_at: number;
};

type ChecklistRow = {
  id: number;
  traveller_id: number;
  key: string;
  label: string;
  status: string;
  due_date: string | null;
  updated_at: number;
};

type StageRow = {
  id: number;
  booking_id: number;
  key: string;
  label: string;
  amount: number;
  due_date: string | null;
  days_before_departure: number | null;
  is_override: number;
  created_at: number;
  updated_at: number;
};

type PaymentRow = {
  id: number;
  booking_id: number;
  amount: number;
  date_paid: string;
  note: string;
  created_at: number;
  updated_at: number;
};

const BOOKING_COLUMNS =
  "id, nickname, package, agreed_total, departure_date, status, notes, created_at, updated_at";
const TRAVELLER_COLUMNS = "id, booking_id, nickname, relation, notes, created_at, updated_at";
const CHECKLIST_COLUMNS = "id, traveller_id, key, label, status, due_date, updated_at";
const STAGE_COLUMNS =
  "id, booking_id, key, label, amount, due_date, days_before_departure, is_override, created_at, updated_at";
const PAYMENT_COLUMNS = "id, booking_id, amount, date_paid, note, created_at, updated_at";

function toBooking(r: BookingRow): Booking {
  return {
    id: Number(r.id),
    nickname: r.nickname,
    package: r.package,
    agreedTotal: Number(r.agreed_total),
    departureDate: r.departure_date,
    status: r.status as BookingStatus,
    notes: r.notes,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function toTraveller(r: TravellerRow): Traveller {
  return {
    id: Number(r.id),
    bookingId: Number(r.booking_id),
    nickname: r.nickname,
    relation: r.relation,
    notes: r.notes,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function toChecklist(r: ChecklistRow): ChecklistItem {
  return {
    id: Number(r.id),
    travellerId: Number(r.traveller_id),
    key: r.key,
    label: r.label,
    status: r.status as ChecklistStatus,
    dueDate: r.due_date,
    updatedAt: Number(r.updated_at),
  };
}

function toStage(r: StageRow): PaymentStage {
  return {
    id: Number(r.id),
    bookingId: Number(r.booking_id),
    key: r.key,
    label: r.label,
    amount: Number(r.amount),
    dueDate: r.due_date,
    isOverride: r.is_override !== 0,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function toPayment(r: PaymentRow): Payment {
  return {
    id: Number(r.id),
    bookingId: Number(r.booking_id),
    amount: Number(r.amount),
    datePaid: r.date_paid,
    note: r.note,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

/** `YYYY-MM-DD` for the calendar day of `ms` in `timeZone` (e.g. WIB for Asia/Jakarta). */
function toDateStrInZone(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function shiftDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Customer records in `bookings` and its child tables. A booking seeds one checklist row per document
 * item per traveller from the active pack, and one payment stage per pack stage (DP at booking, the final
 * payment due `daysBeforeDeparture` before departure). Dates are `YYYY-MM-DD` strings; `updated_at` is set
 * on every write. The core stays business-type agnostic: the pack supplies the checklist and stages.
 */
export class BookingStore {
  constructor(
    private readonly sql: SqlStorage,
    private pack: Pack,
    private readonly now: () => number,
  ) {}

  /** Adopt a new active pack, so bookings added after a `/packs` switch seed from its checklist and stages. */
  setPack(pack: Pack): void {
    this.pack = pack;
  }

  addBooking(input: AddBookingInput): number {
    const now = this.now();
    const id = Number(
      this.sql
        .exec<{ id: number }>(
          `INSERT INTO bookings (nickname, package, agreed_total, departure_date, status, notes, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
          input.nickname,
          input.package,
          input.agreedTotal,
          input.departureDate,
          input.status ?? "active",
          input.notes ?? "",
          now,
          now,
        )
        .one().id,
    );
    for (const traveller of input.travellers ?? []) {
      this.insertTraveller(id, traveller, now);
    }
    this.seedStages(id, input.departureDate, input.dpAmount ?? 0, now);
    return id;
  }

  get(id: number): BookingDetail | null {
    const row = this.sql.exec<BookingRow>(`SELECT ${BOOKING_COLUMNS} FROM bookings WHERE id = ?`, id).toArray()[0];
    if (!row) return null;

    const travellers: TravellerDetail[] = this.sql
      .exec<TravellerRow>(`SELECT ${TRAVELLER_COLUMNS} FROM travellers WHERE booking_id = ? ORDER BY id`, id)
      .toArray()
      .map((t) => ({
        ...toTraveller(t),
        checklist: this.sql
          .exec<ChecklistRow>(`SELECT ${CHECKLIST_COLUMNS} FROM traveller_checklist WHERE traveller_id = ? ORDER BY id`, t.id)
          .toArray()
          .map(toChecklist),
      }));

    const stages = this.sql
      .exec<StageRow>(`SELECT ${STAGE_COLUMNS} FROM payment_stages WHERE booking_id = ? ORDER BY id`, id)
      .toArray()
      .map(toStage);

    const payments = this.sql
      .exec<PaymentRow>(`SELECT ${PAYMENT_COLUMNS} FROM payments WHERE booking_id = ? ORDER BY id`, id)
      .toArray()
      .map(toPayment);

    return { booking: toBooking(row), travellers, stages, payments };
  }

  list(filter: BookingFilter = {}): BookingSummary[] {
    const today = toDateStrInZone(this.now(), this.pack.meta.timezone);
    const rows = this.sql.exec<BookingRow>(`SELECT ${BOOKING_COLUMNS} FROM bookings ORDER BY id`).toArray();
    const summaries: BookingSummary[] = [];

    for (const row of rows) {
      const booking = toBooking(row);

      if (filter.status !== undefined && booking.status !== filter.status) continue;

      const paid = Number(
        this.sql.exec<{ total: number }>("SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE booking_id = ?", booking.id).one()
          .total,
      );
      const lunas = paid >= booking.agreedTotal;
      if (filter.notLunas === true && lunas) continue;

      const missing = Number(
        this.sql
          .exec<{ n: number }>(
            `SELECT COUNT(*) AS n FROM traveller_checklist c
             JOIN travellers t ON t.id = c.traveller_id
             WHERE t.booking_id = ? AND c.status != 'received'`,
            booking.id,
          )
          .one().n,
      );
      if (filter.documentsMissing === true && missing === 0) continue;

      if (filter.departingWithinDays !== undefined) {
        const limit = shiftDays(today, filter.departingWithinDays);
        if (booking.departureDate === null || booking.departureDate < today || booking.departureDate > limit) continue;
      }

      if (filter.stageDueWithinDays !== undefined) {
        const limit = shiftDays(today, filter.stageDueWithinDays);
        const dueSoon = this.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM payment_stages WHERE booking_id = ? AND due_date IS NOT NULL AND due_date <= ?",
            booking.id,
            limit,
          )
          .one().n;
        if (Number(dueSoon) === 0) continue;
      }

      summaries.push({ booking, lunas, missingDocuments: missing });
    }

    return summaries;
  }

  updateBooking(id: number, patch: BookingPatch): void {
    const existing = this.sql.exec<BookingRow>(`SELECT ${BOOKING_COLUMNS} FROM bookings WHERE id = ?`, id).toArray()[0];
    if (!existing) return;
    const now = this.now();

    for (const [key, dueDate] of Object.entries(patch.stageDueDates ?? {})) {
      this.sql.exec(
        "UPDATE payment_stages SET due_date = ?, is_override = 1, updated_at = ? WHERE booking_id = ? AND key = ?",
        dueDate,
        now,
        id,
        key,
      );
    }

    const sets: string[] = [];
    const args: SqlStorageValue[] = [];
    if (patch.nickname !== undefined) {
      sets.push("nickname = ?");
      args.push(patch.nickname);
    }
    if (patch.package !== undefined) {
      sets.push("package = ?");
      args.push(patch.package);
    }
    if (patch.agreedTotal !== undefined) {
      sets.push("agreed_total = ?");
      args.push(patch.agreedTotal);
    }
    if (patch.departureDate !== undefined) {
      sets.push("departure_date = ?");
      args.push(patch.departureDate);
    }
    if (patch.status !== undefined) {
      sets.push("status = ?");
      args.push(patch.status);
    }
    if (patch.notes !== undefined) {
      sets.push("notes = ?");
      args.push(patch.notes);
    }
    sets.push("updated_at = ?");
    args.push(now);
    args.push(id);
    this.sql.exec(`UPDATE bookings SET ${sets.join(", ")} WHERE id = ?`, ...args);

    const departureChanged = patch.departureDate !== undefined && patch.departureDate !== existing.departure_date;
    if (departureChanged) {
      const nextDeparture = patch.departureDate ?? null;
      const stages = this.sql
        .exec<StageRow>(`SELECT ${STAGE_COLUMNS} FROM payment_stages WHERE booking_id = ? AND is_override = 0`, id)
        .toArray();
      for (const stage of stages) {
        let days = stage.days_before_departure;
        if (days === null) {
          const packStage = this.pack.paymentStages.find((s) => s.key === stage.key);
          days = packStage && packStage.due !== "at_booking" ? packStage.due.daysBeforeDeparture : null;
        }
        const dueDate = days !== null && nextDeparture !== null ? shiftDays(nextDeparture, -days) : null;
        this.sql.exec(
          "UPDATE payment_stages SET due_date = ?, updated_at = ? WHERE id = ?",
          dueDate,
          now,
          stage.id,
        );
      }
    }
  }

  addTraveller(bookingId: number, input: AddTravellerInput): number {
    return this.insertTraveller(bookingId, input, this.now());
  }

  updateTraveller(id: number, patch: TravellerPatch): void {
    const sets: string[] = [];
    const args: SqlStorageValue[] = [];
    if (patch.nickname !== undefined) {
      sets.push("nickname = ?");
      args.push(patch.nickname);
    }
    if (patch.relation !== undefined) {
      sets.push("relation = ?");
      args.push(patch.relation);
    }
    if (patch.notes !== undefined) {
      sets.push("notes = ?");
      args.push(patch.notes);
    }
    sets.push("updated_at = ?");
    args.push(this.now());
    args.push(id);
    this.sql.exec(`UPDATE travellers SET ${sets.join(", ")} WHERE id = ?`, ...args);
  }

  removeTraveller(id: number): void {
    this.sql.exec("DELETE FROM traveller_checklist WHERE traveller_id = ?", id);
    this.sql.exec("DELETE FROM travellers WHERE id = ?", id);
  }

  setChecklistItem(id: number, status: ChecklistStatus, dueDate?: string): void {
    if (dueDate === undefined) {
      this.sql.exec("UPDATE traveller_checklist SET status = ?, updated_at = ? WHERE id = ?", status, this.now(), id);
    } else {
      this.sql.exec(
        "UPDATE traveller_checklist SET status = ?, due_date = ?, updated_at = ? WHERE id = ?",
        status,
        dueDate,
        this.now(),
        id,
      );
    }
  }

  recordPayment(bookingId: number, input: RecordPaymentInput): number {
    const now = this.now();
    const row = this.sql
      .exec<{ id: number }>(
        `INSERT INTO payments (booking_id, amount, date_paid, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
        bookingId,
        input.amount,
        input.datePaid,
        input.note ?? "",
        now,
        now,
      )
      .one();
    return Number(row.id);
  }

  deleteBooking(id: number): void {
    this.sql.exec(
      `DELETE FROM traveller_checklist WHERE traveller_id IN (SELECT id FROM travellers WHERE booking_id = ?)`,
      id,
    );
    this.sql.exec("DELETE FROM travellers WHERE booking_id = ?", id);
    this.sql.exec("DELETE FROM payment_stages WHERE booking_id = ?", id);
    this.sql.exec("DELETE FROM payments WHERE booking_id = ?", id);
    this.sql.exec("DELETE FROM bookings WHERE id = ?", id);
  }

  isLunas(id: number): boolean {
    const row = this.sql.exec<BookingRow>(`SELECT ${BOOKING_COLUMNS} FROM bookings WHERE id = ?`, id).toArray()[0];
    if (!row) return false;
    const paid = Number(
      this.sql.exec<{ total: number }>("SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE booking_id = ?", id).one()
        .total,
    );
    return paid >= Number(row.agreed_total);
  }

  private insertTraveller(bookingId: number, input: AddTravellerInput, now: number): number {
    const id = Number(
      this.sql
        .exec<{ id: number }>(
          `INSERT INTO travellers (booking_id, nickname, relation, notes, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
          bookingId,
          input.nickname,
          input.relation ?? "",
          input.notes ?? "",
          now,
          now,
        )
        .one().id,
    );
    this.seedChecklist(id, now);
    return id;
  }

  private seedChecklist(travellerId: number, now: number): void {
    for (const item of this.pack.checklist) {
      this.sql.exec(
        `INSERT INTO traveller_checklist (traveller_id, key, label, status, due_date, updated_at)
         VALUES (?, ?, ?, 'missing', NULL, ?)`,
        travellerId,
        item.key,
        item.label,
        now,
      );
    }
  }

  private seedStages(bookingId: number, departureDate: string | null, dpAmount: number, now: number): void {
    for (const stage of this.pack.paymentStages) {
      const daysBeforeDeparture = stage.due === "at_booking" ? null : stage.due.daysBeforeDeparture;
      const dueDate =
        daysBeforeDeparture === null || departureDate === null ? null : shiftDays(departureDate, -daysBeforeDeparture);
      const amount = stage.due === "at_booking" ? dpAmount : 0;
      this.sql.exec(
        `INSERT INTO payment_stages (booking_id, key, label, amount, due_date, days_before_departure, is_override, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        bookingId,
        stage.key,
        stage.label,
        amount,
        dueDate,
        daysBeforeDeparture,
        now,
        now,
      );
    }
  }
}