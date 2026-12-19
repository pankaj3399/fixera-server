/**
 * Pre-payment schedule hold (quotation flow). A customer who picks a start
 * date for an accepted quotation holds that slot while paying, so nobody
 * else books it meanwhile. The hold is a lease: it lasts as long as a wizard
 * checkout (FT2-4B), is renewed while the customer is on the payment page,
 * and stops blocking once it expires unpaid. Paying turns it into a booking
 * (status booked), which blocks for good. Bookings scheduled before the lease
 * existed have no expiry and keep blocking as before.
 */
// Same length as CHECKOUT_HOLD_MS (utils/checkoutSession), kept as a literal:
// that module loads the Stripe client, which the schedule engine must not.
export const SCHEDULE_HOLD_MS = 60 * 60 * 1000;

/** Statuses in which a scheduled booking is an unpaid hold. */
export const UNPAID_HOLD_STATUSES = ["quote_accepted", "payment_pending"] as const;

export const isUnpaidHoldStatus = (status: unknown): boolean =>
  (UNPAID_HOLD_STATUSES as readonly string[]).includes(String(status));

export const nextScheduleHoldExpiry = (now = new Date()): Date => new Date(now.getTime() + SCHEDULE_HOLD_MS);

/**
 * Booking filter clause: a scheduled booking blocks the calendar unless it is
 * an unpaid hold whose lease has expired, a paid booking whose dates were
 * lost that way and now waits for a new start date, or a renovation planned
 * offline (its quoted dates are shown, the professional blocks by hand).
 */
export const activeScheduleHoldClause = (now = new Date()) => ({
  needsNewStartDate: { $ne: true },
  offlinePlanning: { $ne: true },
  $or: [
    { status: { $nin: [...UNPAID_HOLD_STATUSES] } },
    { scheduleHoldExpiresAt: { $exists: false } },
    { scheduleHoldExpiresAt: null },
    { scheduleHoldExpiresAt: { $gt: now } },
  ],
});
