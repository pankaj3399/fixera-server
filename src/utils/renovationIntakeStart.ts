import Booking from "../models/booking";
import { notify } from "./notifications/notify";

/**
 * Renovation RFQ (Notion "Renovation RFQ" 1c): when an accepted intake
 * meeting starts, the professional gets the "quotation request" to accept or
 * reject like a normal RFQ. Accepting is gated on the start time itself
 * (renovationPlanning.intakeQuotationBlock), so a late sweep only delays the
 * notification. Each booking is claimed once via quotationRequestedAt.
 */
export const runRenovationIntakeStartSweep = async (now = new Date()) => {
  const due = {
    status: "rfq",
    "intakeSchedule.status": "accepted",
    "intakeSchedule.startDate": { $lte: now },
    "intakeSchedule.quotationRequestedAt": { $exists: false },
  };
  const bookings = await Booking.find(due)
    .select("_id customer professional")
    .populate("customer", "name")
    .limit(200);
  let notified = 0;
  const errors: string[] = [];
  for (const booking of bookings as any[]) {
    try {
      const claimed = await Booking.findOneAndUpdate(
        { ...due, _id: booking._id },
        { $set: { "intakeSchedule.quotationRequestedAt": now } },
      );
      if (!claimed) continue;
      const customerId = booking.customer?._id ? String(booking.customer._id) : undefined;
      await notify({
        userId: String(booking.professional),
        subjectUserId: customerId,
        eventKey: "professional.renovation_quotation_request",
        entityType: "booking",
        entityId: String(booking._id),
        context: {
          bookingId: String(booking._id),
          customerName: booking.customer?.name ? String(booking.customer.name) : undefined,
        },
      });
      notified += 1;
    } catch (error) {
      errors.push(`intakeStart ${String(booking._id)}: ${(error as Error)?.message || error}`);
    }
  }
  return { checked: bookings.length, notified, errors };
};

/** How often one server instance checks for started intakes while it serves requests. */
export const REQUEST_SWEEP_INTERVAL_MS = 60 * 1000;
let lastRequestSweepAt = 0;
let requestSweep: Promise<unknown> | null = null;

/**
 * The backend runs on Vercel serverless: no timer survives between requests,
 * and Vercel's own cron runs once a day. So any API request also checks, at
 * most once a minute per instance, for accepted intakes that have started,
 * and sends their quotation request; the caller keeps the function alive
 * until it finishes (waitUntil) without delaying its response. The daily
 * cron and the 5-minute timer of a long-running server stay as backstops.
 * Off in tests unless `enabled` is passed.
 */
export const sweepIntakeStartsOnRequest = (
  { now = Date.now(), enabled = !process.env.VITEST && process.env.NODE_ENV !== "test" }: { now?: number; enabled?: boolean } = {},
): Promise<unknown> | null => {
  if (!enabled || requestSweep || now - lastRequestSweepAt < REQUEST_SWEEP_INTERVAL_MS) return null;
  lastRequestSweepAt = now;
  requestSweep = runRenovationIntakeStartSweep(new Date(now))
    .then((result) => {
      if (result.errors.length) console.error("Renovation intake start sweep errors:", result.errors);
    })
    .catch((error) => console.error("Renovation intake start sweep failed:", (error as Error)?.message || error))
    .finally(() => { requestSweep = null; });
  return requestSweep;
};

/** Tests: forget the last request sweep. */
export const resetIntakeStartRequestSweep = () => {
  lastRequestSweepAt = 0;
  requestSweep = null;
};
