import { waitUntil } from "@vercel/functions";
import Booking from "../models/booking";
import { notify } from "./notifications/notify";

const dueIntakes = (now: Date) => ({
  status: "rfq",
  "intakeSchedule.status": "accepted",
  "intakeSchedule.startDate": { $lte: now },
  "intakeSchedule.quotationRequestedAt": { $exists: false },
  $or: [{ "intakeSchedule.quotationRetryAt": { $exists: false } }, { "intakeSchedule.quotationRetryAt": { $lte: now } }],
});

const findDueIntakes = (now: Date, professionalId?: string): Promise<any[]> =>
  Booking.find({ ...dueIntakes(now), ...(professionalId ? { professional: professionalId } : {}) })
    .select("_id customer professional intakeSchedule.startDate")
    .populate("customer", "name")
    .limit(200)
    .exec();

/** One key per booking and intake start: callers at the same time share one notification. */
const quotationRequest = (booking: any) => ({
  userId: String(booking.professional),
  subjectUserId: booking.customer?._id ? String(booking.customer._id) : undefined,
  eventKey: "professional.renovation_quotation_request",
  entityType: "booking" as const,
  entityId: String(booking._id),
  context: {
    bookingId: String(booking._id),
    customerName: booking.customer?.name ? String(booking.customer.name) : undefined,
  },
  idempotencyKey: `renovation-intake-start:${booking._id}:${booking.intakeSchedule.startDate.toISOString()}`,
});

/** The request this caller read is still waiting for the professional's answer, for the same intake start. */
const stillOpen = (booking: any) => ({
  _id: booking._id,
  status: "rfq",
  "intakeSchedule.status": "accepted",
  "intakeSchedule.startDate": booking.intakeSchedule.startDate,
});

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/**
 * After a failure the next try waits as long as the intake has been running,
 * at most a day, for as long as the request is open.
 */
const tryLater = async (booking: any, now: Date) => {
  const wait = Math.min(Math.max(now.getTime() - booking.intakeSchedule.startDate.getTime(), MINUTE_MS), DAY_MS);
  await Booking.updateOne(stillOpen(booking), { $set: { "intakeSchedule.quotationRetryAt": new Date(now.getTime() + wait) } });
};

/** Puts the request in the professional's bell, unless it was answered or moved in the meantime. */
const storeQuotationRequest = async (booking: any): Promise<string | null> => {
  const { notificationId } = await notify({
    ...quotationRequest(booking),
    delivery: {
      strict: true,
      sendEmail: false,
      sendPush: false,
      onlyIf: async (session) => Boolean(await Booking.exists(stillOpen(booking)).session(session ?? null)),
    },
  });
  return notificationId;
};

/**
 * Emails and pushes a stored request, then marks the booking. The notification
 * keeps what was already sent, so callers at the same time and later tries
 * never repeat it. The push does not wait for the email.
 */
const deliverQuotationRequest = async (booking: any, storedId: string, now: Date): Promise<boolean> => {
  const [email, push] = await Promise.all([
    notify({ ...quotationRequest(booking), delivery: { storedId, sendPush: false } }),
    notify({ ...quotationRequest(booking), delivery: { storedId, sendEmail: false } }),
  ]);
  const outcomes = [email.emailOutcome, push.pushOutcome];
  if (outcomes.includes("failed")) throw new Error(`email ${email.emailOutcome}, push ${push.pushOutcome}`);
  if (outcomes.includes("in_progress")) return false; // Another caller is sending it.
  const marked = await Booking.updateOne(
    { ...stillOpen(booking), "intakeSchedule.quotationRequestedAt": { $exists: false } },
    { $set: { "intakeSchedule.quotationRequestedAt": now } },
  );
  return marked.modifiedCount === 1;
};

/**
 * Stores the requests one by one (they share the professional's account lock)
 * and returns their deliveries, already under way. True: this caller sent it.
 */
const startQuotationRequests = async (bookings: any[], now: Date, errors: string[] = []): Promise<Promise<boolean>[]> => {
  const deliveries: Promise<boolean>[] = [];
  for (const booking of bookings) {
    const failed = async (error: unknown) => {
      const text = `intakeStart ${String(booking._id)}: ${(error as Error)?.message || error}`;
      errors.push(text);
      console.error("Renovation intake start failed:", text);
      await tryLater(booking, now).catch(() => undefined); // Then it is simply still due.
      return false;
    };
    try {
      const storedId = await storeQuotationRequest(booking);
      if (storedId) deliveries.push(deliverQuotationRequest(booking, storedId, now).catch(failed));
      else await tryLater(booking, now); // Answered, or an account that is gone.
    } catch (error) {
      await failed(error);
    }
  }
  return deliveries;
};

/**
 * Renovation RFQ (Notion "Renovation RFQ" 1c): when an accepted intake
 * meeting starts, the professional gets the "quotation request" to accept or
 * reject like a normal RFQ. Accepting is gated on the start time itself
 * (renovationPlanning.intakeQuotationBlock), so a late sweep only delays the
 * notification. The booking is marked (quotationRequestedAt) only after the
 * notification went out. Requests do not wait for each other's email.
 */
export const runRenovationIntakeStartSweep = async (now = new Date()) => {
  const bookings = await findDueIntakes(now);
  const errors: string[] = [];
  const sent = await Promise.all(await startQuotationRequests(bookings, now, errors));
  return { checked: bookings.length, notified: sent.filter(Boolean).length, errors };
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
 * until it finishes (waitUntil) without delaying its response. A GitHub
 * schedule (.github/workflows/renovation-intakes.yml) sends a request every
 * 5 minutes, for when nobody is on the site. The daily cron and the 5-minute
 * timer of a long-running server stay as backstops.
 * Off in tests unless `enabled` is passed.
 */
export const sweepIntakeStartsOnRequest = (
  { now = Date.now(), enabled = !process.env.VITEST && process.env.NODE_ENV !== "test" }: { now?: number; enabled?: boolean } = {},
): Promise<unknown> | null => {
  if (!enabled || requestSweep || now - lastRequestSweepAt < REQUEST_SWEEP_INTERVAL_MS) return null;
  lastRequestSweepAt = now;
  requestSweep = runRenovationIntakeStartSweep(new Date(now))
    .catch((error) => console.error("Renovation intake start sweep failed:", (error as Error)?.message || error))
    .finally(() => { requestSweep = null; });
  return requestSweep;
};

/**
 * The professional opens or refreshes the notification bell: the requests of
 * their started intakes are stored first, so the list they get has them. Email
 * and push follow after the response.
 */
export const storeStartedIntakesOf = async (professionalId: string): Promise<void> => {
  try {
    const now = new Date();
    (await startQuotationRequests(await findDueIntakes(now, professionalId), now)).forEach((delivery) => waitUntil(delivery));
  } catch (error) {
    console.error("Renovation intake start failed:", (error as Error)?.message || error);
  }
};

/** Tests: forget the last request sweep. */
export const resetIntakeStartRequestSweep = () => {
  lastRequestSweepAt = 0;
  requestSweep = null;
};
