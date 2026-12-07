export type BookingStatus = "active" | "done" | "cancelled";
export type ChecklistStatus = "missing" | "received" | "expires";

export interface Booking {
  id: number;
  nickname: string;
  package: string;
  agreedTotal: number;
  departureDate: string | null;
  status: BookingStatus;
  notes: string;
  createdAt: number;
  updatedAt: number;
}

export interface Traveller {
  id: number;
  bookingId: number;
  nickname: string;
  relation: string;
  notes: string;
  createdAt: number;
  updatedAt: number;
}

export interface ChecklistItem {
  id: number;
  travellerId: number;
  key: string;
  label: string;
  status: ChecklistStatus;
  dueDate: string | null;
  updatedAt: number;
}

export interface PaymentStage {
  id: number;
  bookingId: number;
  key: string;
  label: string;
  amount: number;
  dueDate: string | null;
  isOverride: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface Payment {
  id: number;
  bookingId: number;
  amount: number;
  datePaid: string;
  note: string;
  createdAt: number;
  updatedAt: number;
}

export interface TravellerDetail extends Traveller {
  checklist: ChecklistItem[];
}

export interface BookingDetail {
  booking: Booking;
  travellers: TravellerDetail[];
  stages: PaymentStage[];
  payments: Payment[];
}

export interface BookingSummary {
  booking: Booking;
  lunas: boolean;
  missingDocuments: number;
}

export interface AddTravellerInput {
  nickname: string;
  relation?: string;
  notes?: string;
}

export interface AddBookingInput {
  nickname: string;
  package: string;
  agreedTotal: number;
  departureDate: string | null;
  status?: BookingStatus;
  notes?: string;
  travellers?: AddTravellerInput[];
  /** The DP stage amount captured at booking; other stages seed at 0. */
  dpAmount?: number;
}

export type BookingPatch = Partial<Pick<Booking, "nickname" | "package" | "agreedTotal" | "departureDate" | "status" | "notes">> & {
  /** Per-stage manual due dates (`YYYY-MM-DD`) keyed by stage key; each becomes an override. */
  stageDueDates?: Record<string, string>;
};

export type TravellerPatch = Partial<Pick<Traveller, "nickname" | "relation" | "notes">>;

export interface RecordPaymentInput {
  amount: number;
  datePaid: string;
  note?: string;
}

export interface BookingFilter {
  status?: BookingStatus;
  notLunas?: boolean;
  documentsMissing?: boolean;
  /** Any stage due on or before today + N days (overdue stages included). */
  stageDueWithinDays?: number;
  /** Departure on or before today + N days. */
  departingWithinDays?: number;
}