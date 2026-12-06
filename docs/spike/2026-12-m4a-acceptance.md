# M4a (Customer Records) — Acceptance Checklist

Status: implemented (Tasks 1–3, 4). M4b (tasks, reminders, morning brief) is a follow-up.

## Checks

1. **Booking seeds templates** — add a booking with a traveller → the traveller gets the pack checklist items; the booking gets stages DP (at booking) and final (departure − 30).
2. **Departure change recalculates** — change the departure date → the final-payment due date moves; a stage with a manual override keeps its date.
3. **Lunas boundary** — payments sum = total − 1 → not lunas; = total → lunas.
4. **List filters** — `list_bookings` (not lunas, documents missing, stage due within N, departing within N) return the right rows.
5. **Owner-only delete/remove** — a helper's `delete_booking`/`remove_traveller` is refused; the owner's succeeds.
6. **No invented facts** — a missing booking/traveller → Cepot says so, never guesses.

## Result

| # | Check | Result |
|---|---|---|
| 1 | Booking seeds templates | Covered — `customer-store.test.ts` "seeds the checklist per traveller and the stages from the pack" |
| 2 | Departure recalculates | Covered — `customer-store.test.ts` "recalculates the final stage when the departure date changes", "…from the stored rule after a pack switch", "keeps a manually overridden stage date…" |
| 3 | Lunas boundary | Covered — `customer-store.test.ts` "flips lunas only when payments reach the agreed total", "treats an exact total as lunas" |
| 4 | List filters | Covered — `customer-store.test.ts` "lists bookings and filters by status, lunas and missing documents", "filters by departure and payment-stage due windows"; `tools.test.ts` `list_bookings` |
| 5 | Owner-only delete/remove | Covered — `tools.test.ts` "delete_booking is refused for a helper" / "delete_booking removes a booking for the owner", "remove_traveller is refused for a helper" / "remove_traveller removes a traveller for the owner" |
| 6 | No invented facts | Covered — `tools.test.ts` "… on a missing id errors for the owner" (Booking/Traveller/Checklist `#4242 tidak ditemukan`) |
