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
| 1 | Booking seeds templates | |
| 2 | Departure recalculates | |
| 3 | Lunas boundary | |
| 4 | List filters | |
| 5 | Owner-only delete/remove | |
| 6 | No invented facts | |