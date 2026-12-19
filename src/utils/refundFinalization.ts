import { bookingCalendarMemberIds, releaseBookingCalendar, replaceBookingCalendar } from "./support/bookingCalendar";
import { DateTime } from 'luxon';
import { Types } from 'mongoose';

const DAY_MS = 24 * 60 * 60 * 1000;

const startOfUtcDay = (value: Date): Date =>
  new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate(), 0, 0, 0, 0));

/** A booking counts as started once work began (or the status proves it). */
export const isBookingStarted = (booking: any): boolean => {
  if (!booking) return false;
  if (booking.actualStartDate || booking.refundPreservesPastPlanning) return true;
  const started = ["in_progress", "professional_completed", "completed"];
  return started.includes(String(booking.status))
    || started.includes(String(booking.statusBeforeDispute))
    || (booking.statusHistory || []).some((entry: any) => started.includes(String(entry.status)));
};

/** Capture the started state before a refund changes the booking status. */
export const preparePartialRefundCancellation = (booking: any, wasStarted: boolean): void => {
  if (isPreCompletionStatus(booking.status)) booking.status = 'cancelled';
  booking.refundPreservesPastPlanning = wasStarted;
  if (wasStarted) pruneFutureResourcePlanDays(booking);
};

/** Today's local calendar day in the booking zone, encoded as a UTC day start. */
const bookingTodayStart = (booking: any, now: Date): number => {
  const localNow = DateTime.fromJSDate(now).setZone(booking?.scheduleTimeZone || 'UTC');
  return localNow.isValid
    ? Date.UTC(localNow.year, localNow.month - 1, localNow.day)
    : startOfUtcDay(now).getTime();
};

/** A JS date's local calendar day in `zone`, encoded as a UTC day start. */
const localDayKey = (value: Date, zone: string): number => {
  const local = DateTime.fromJSDate(value).setZone(zone);
  return local.isValid
    ? Date.UTC(local.year, local.month - 1, local.day)
    : startOfUtcDay(value).getTime();
};

/**
 * A booking was never planned per resource when its plan has no entries at
 * all. A plan whose entries were already pruned to empty days (an earlier
 * partial-refund pass) is still a plan and must not be re-materialised.
 */
const hasResourcePlan = (booking: any): boolean =>
  Array.isArray(booking?.resourcePlan) && booking.resourcePlan.length > 0;

/**
 * FT3 #5: a started booking without a resource plan holds its whole scheduled
 * window for the assigned resources. On a partial refund the already-passed
 * part of that window (scheduled start through the day before the refund)
 * must stay blocked instead of being fully released, so it is materialised as
 * a resource plan of past days for every assigned resource. Returns the
 * number of member-days written (0 when nothing passed yet).
 */
export const retainPastScheduledWindow = (booking: any, now: Date = new Date()): number => {
  if (!booking || hasResourcePlan(booking)) return 0;
  // Dates lost to an expired schedule hold belong to another booking now;
  // nothing of that window was ever worked or held.
  if (booking.needsNewStartDate) return 0;
  // A renovation planned offline never held its quoted window.
  if (booking.offlinePlanning) return 0;
  const start = booking.scheduledStartDate ? new Date(booking.scheduledStartDate) : null;
  const rawEnd = booking.scheduledExecutionEndDate || booking.executionEndDate;
  const end = rawEnd ? new Date(rawEnd) : null;
  if (!start || !end || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return 0;
  if (end.getTime() <= start.getTime()) return 0;
  const zone = booking.scheduleTimeZone || 'UTC';
  const firstDay = localDayKey(start, zone);
  // The execution end is exclusive: a window ending at midnight does not
  // occupy the following day.
  const lastDay = Math.min(
    localDayKey(new Date(end.getTime() - 1), zone),
    bookingTodayStart(booking, now) - DAY_MS,
  );
  if (lastDay < firstDay) return 0;
  const members = bookingCalendarMemberIds(booking);
  if (members.length === 0) return 0;
  const days: number[] = [];
  for (let day = firstDay; day <= lastDay; day += DAY_MS) days.push(day);
  booking.resourcePlan = members.map((id) => ({
    resourceId: new Types.ObjectId(id),
    days: days.map((day) => new Date(day)),
  }));
  return days.length * members.length;
};

/**
 * Drop every planned day that has not passed yet from the in-memory resource
 * plan. Days that already passed stay exactly as they are so their resources
 * keep the block in their calendars. A booking that was never planned per
 * resource keeps the past part of its scheduled window instead (see
 * retainPastScheduledWindow).
 * Returns the kept/removed day counts.
 */
export const pruneFutureResourcePlanDays = (
  booking: any,
  now: Date = new Date(),
): { keptDays: number; removedDays: number } => {
  let keptDays = 0;
  let removedDays = 0;
  if (!hasResourcePlan(booking)) {
    return { keptDays: retainPastScheduledWindow(booking, now), removedDays };
  }
  const todayStart = bookingTodayStart(booking, now);
  for (const entry of booking.resourcePlan) {
    if (!Array.isArray(entry?.days)) continue;
    const kept: Date[] = [];
    for (const raw of entry.days) {
      const day = raw instanceof Date ? raw : new Date(raw);
      if (Number.isNaN(day.getTime())) continue;
      if (startOfUtcDay(day).getTime() < todayStart) {
        kept.push(day instanceof Date ? day : new Date(day));
        keptDays += 1;
      } else {
        removedDays += 1;
      }
    }
    entry.days = kept;
  }
  return { keptDays, removedDays };
};

/**
 * After a partial refund on a started booking: past planned days keep their
 * calendar blocks, future days are freed. Replaces the whole reservation set
 * from the (already pruned) plan: release-all + re-reserve is exactly what
 * keeps past blocks while dropping future ones. Never throws; a calendar
 * failure must not roll back an already-issued refund.
 */
export const retainPastBookingCalendar = async (booking: any): Promise<void> => {
  try {
    if (booking.resourcePlan?.some((entry: any) => entry.days?.length > 0)) {
      await replaceBookingCalendar(booking);
    } else {
      // An empty retained plan must not invoke the whole-window fallback.
      await releaseBookingCalendar(booking._id);
    }
  } catch (error) {
    console.error(
      `Partial refund kept past calendar blocks for booking ${booking?._id}, but the reservation replace failed:`,
      error instanceof Error ? error.message : error,
    );
  }
};

/**
 * Generate FIX + SUP invoices for a partially refunded booking, or partial
 * credit notes when the invoices were already issued. Fully idempotent:
 * existing artifacts are never regenerated, retries converge, and a stale
 * generation claim recovers through the shared machinery. Never throws.
 */
/**
 * Point 5 round 5: a partial refund that ends the booking leaves the rest of
 * the professional's share (their price minus the refund) to be paid out; it
 * used to stay "Pending" with nothing transferred. Idempotent: a recorded
 * transfer is never repeated.
 */
/** First background payout retry after a failure; doubles up to a day. */
const PAYOUT_RETRY_BASE_MS = 15 * 60 * 1000;
const PAYOUT_RETRY_MAX_MS = 24 * 60 * 60 * 1000;

/**
 * A failed background payout is due again only after a backoff, so bookings
 * that keep failing cannot fill every bounded batch of the daily retry.
 */
export const schedulePayoutRetry = async (bookingId: string, now = new Date()): Promise<void> => {
  try {
    const Booking = (await import('../models/booking')).default;
    const current: any = await Booking.findById(bookingId).select('payment.payoutRetryCount').lean();
    const count = Math.max(0, Math.floor(Number(current?.payment?.payoutRetryCount) || 0)) + 1;
    const delay = Math.min(PAYOUT_RETRY_MAX_MS, PAYOUT_RETRY_BASE_MS * 2 ** Math.min(count - 1, 20));
    await Booking.updateOne({ _id: bookingId }, { $set: {
      'payment.payoutRetryAt': new Date(now.getTime() + delay),
      'payment.payoutRetryCount': count,
    } });
  } catch (error) {
    console.error(`Could not schedule the payout retry for booking ${bookingId}:`, error instanceof Error ? error.message : error);
  }
};

const clearPayoutRetry = async (bookingId: string, extraUnset: Record<string, ''> = {}): Promise<void> => {
  const Booking = (await import('../models/booking')).default;
  await Booking.updateOne({ _id: bookingId }, { $unset: {
    'payment.payoutRetryAt': '', 'payment.payoutRetryCount': '', ...extraUnset,
  } }).catch((error: any) => console.error(`Could not clear the payout retry for booking ${bookingId}:`, error?.message || error));
};

/**
 * Round 7 B: a completion whose payout failed stays completed; the payout is
 * owed until a transfer attempt succeeds (retried by retryPendingRefundInvoices).
 */
export const markCompletionPayoutDue = async (bookingId: string): Promise<void> => {
  try {
    const Booking = (await import('../models/booking')).default;
    await Booking.updateOne({ _id: bookingId }, { $set: { 'payment.completionPayoutDue': true } });
  } catch (error) {
    console.error(`Could not mark the completion payout of booking ${bookingId} as due:`, error instanceof Error ? error.message : error);
  }
  await schedulePayoutRetry(bookingId);
};

export const payOutCompletedBooking = async (bookingId: string): Promise<void> => {
  try {
    const Booking = (await import('../models/booking')).default;
    const booking: any = await Booking.findById(bookingId).select('status payment.completionPayoutDue').lean();
    if (!booking?.payment?.completionPayoutDue) return;
    // Only a completed booking is paid out here (a later refund or dispute takes over).
    if (booking.status !== 'completed') {
      await clearPayoutRetry(bookingId, { 'payment.completionPayoutDue': '' });
      return;
    }
    const { captureAndTransferPayment } = await import('../handlers/Stripe/payment');
    const result = await captureAndTransferPayment(bookingId);
    if (!result.success) {
      console.error(`Completion payout retry failed for booking ${bookingId}:`, result.error);
      await schedulePayoutRetry(bookingId);
      return;
    }
    await clearPayoutRetry(bookingId, { 'payment.completionPayoutDue': '' });
  } catch (error) {
    console.error(`Completion payout retry failed for booking ${bookingId}:`, error instanceof Error ? error.message : error);
    await schedulePayoutRetry(bookingId);
  }
};

export const payOutPartialRefundRemainder = async (bookingId: string): Promise<void> => {
  try {
    const Booking = (await import('../models/booking')).default;
    const booking: any = await Booking.findById(bookingId).select('status payment.status payment.stripeTransferId payment.transferStatus');
    if (!booking || booking.payment?.status !== 'partially_refunded') return;
    if (booking.payment.stripeTransferId || booking.payment.transferStatus === 'succeeded') return;
    if (!['cancelled', 'refunded', 'completed'].includes(String(booking.status))) return;
    const { captureAndTransferPayment } = await import('../handlers/Stripe/payment');
    const result = await captureAndTransferPayment(bookingId);
    if (!result.success) {
      console.error(`Partial-refund remainder payout failed for booking ${bookingId}:`, result.error);
      await schedulePayoutRetry(bookingId);
    } else {
      await clearPayoutRetry(bookingId);
    }
  } catch (error) {
    console.error(
      `Partial-refund remainder payout failed for booking ${bookingId}:`,
      error instanceof Error ? error.message : error,
    );
    await schedulePayoutRetry(bookingId);
  }
};

/**
 * A milestone booking ended by a refund request with no cash to refund (only
 * completed or unpaid milestones): an unpaid checkout still open is cancelled
 * (it must not be payable after the booking ended) and the professional is
 * paid for the paid milestones. Retried by retryPendingRefundInvoices while
 * `payment.milestonePayoutDue` is set.
 */
export const payOutEndedMilestoneBooking = async (bookingId: string): Promise<void> => {
  try {
    const Booking = (await import('../models/booking')).default;
    const booking: any = await Booking.findById(bookingId).select('payment.status payment.stripePaymentIntentId payment.milestonePayoutDue').lean();
    if (!booking?.payment?.milestonePayoutDue) return;
    if (booking.payment.status === 'pending' && booking.payment.stripePaymentIntentId) {
      const { stripe } = await import('../services/stripe');
      await Promise.resolve().then(() => stripe.paymentIntents.cancel(booking.payment.stripePaymentIntentId)).catch((error: any) => {
        // Already cancelled or gone is fine; a success that raced is applied
        // by its webhook and paid out with the booking.
        console.warn(`Could not cancel the open checkout of ended booking ${bookingId}:`, error?.message || error);
      });
    }
    const { captureAndTransferPayment } = await import('../handlers/Stripe/payment');
    const transfer = await captureAndTransferPayment(bookingId);
    if (!transfer.success) {
      console.error(`Payout after milestone refund failed for booking ${bookingId}:`, transfer.error);
      await schedulePayoutRetry(bookingId);
      return;
    }
    // The marker is cleared only once the customer invoice and the self-bill
    // both exist: until then the daily sweep retries the payout (already
    // recorded, so nothing is paid twice) and the invoices.
    const { ensureBookingInvoiceArtifacts } = await import('../services/invoiceArtifacts');
    const invoices = await ensureBookingInvoiceArtifacts(bookingId);
    if (!invoices?.invoiceNumber || !invoices?.supplierInvoiceNumber) {
      await schedulePayoutRetry(bookingId);
      return;
    }
    await clearPayoutRetry(bookingId, { 'payment.milestonePayoutDue': '' });
  } catch (error) {
    console.error(`Payout after milestone refund failed for booking ${bookingId}:`, error instanceof Error ? error.message : error);
    await schedulePayoutRetry(bookingId);
  }
};

export const ensureRefundInvoices = async (bookingId: string): Promise<void> => {
  try {
    const startedAt = new Date();
    const { ensureBookingInvoiceArtifacts, ensurePartialRefundCreditArtifacts, CREDIT_GENERATION_CLAIM_TTL_MS } = await import("../services/invoiceArtifacts");
    const outcome = await ensurePartialRefundCreditArtifacts(bookingId);
    const Booking = (await import('../models/booking')).default;
    if (outcome === 'busy') {
      // Durable retry: this survives worker/process shutdown and is picked up
      // by the existing reminder cron after the competing lease can expire.
      const retryAt = new Date(Date.now() + CREDIT_GENERATION_CLAIM_TTL_MS + 1000);
      await Booking.updateOne({ _id: bookingId, $or: [
        { 'payment.refundInvoiceRetryAt': null },
        { 'payment.refundInvoiceRetryAt': { $gt: retryAt } },
      ] }, { $set: { 'payment.refundInvoiceRetryAt': retryAt } });
      return;
    }
    if (outcome === "generate") {
      await ensureBookingInvoiceArtifacts(bookingId);
    }
    await Booking.updateOne({ _id: bookingId, 'payment.refundInvoiceRetryAt': { $lte: startedAt } },
      { $unset: { 'payment.refundInvoiceRetryAt': '' } });
  } catch (error) {
    console.error(
      `Failed to generate refund invoices for booking ${bookingId}:`,
      error instanceof Error ? error.message : error,
    );
  }
};

/**
 * Booking states a partial refund may still close. Terminal, dispute-managed
 * and post-completion states keep the status their own flow assigned.
 * Shared by executeRefund and the negotiation finalizer so neither can
 * clobber a status owned by another flow.
 */
export const isPreCompletionStatus = (status: unknown): boolean =>
  [
    'booked',
    'in_progress',
    'professional_completed',
    'payment_pending',
    'quote_accepted',
    'rescheduling_requested',
  ].includes(String(status));

/** True when the refund leaves a billable remainder (i.e. it is partial).
 * Any positive remainder counts, including sub-cent dust: Stripe cannot move
 * fractions of a cent, so a remainder below €0.01 rounds to zero in the
 * documents while the refund block is still shown for the exact amount. */
export const leavesBillableRemainder = (totalWithVat: unknown, refundAmount: unknown): boolean => {
  const total = Number(totalWithVat);
  const refund = Number(refundAmount);
  return (
    Number.isFinite(total) &&
    Number.isFinite(refund) &&
    refund > 0 &&
    total - refund > 0
  );
};

/** Whole UTC days from today until the given date (negative when past). */
export const utcDaysUntil = (value: Date | string | undefined | null, now: Date = new Date()): number | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return Math.round((startOfUtcDay(date).getTime() - startOfUtcDay(now).getTime()) / DAY_MS);
};


/** Drain due durable retries in stable pages; a busy attempt moves into the future. */
export const retryPendingRefundInvoices = async (now = new Date()): Promise<void> => {
  const Booking = (await import('../models/booking')).default;
  // A remainder payout that failed after a partial refund is retried here too.
  // QA1 F2: a failed attempt keeps "partially_refunded" now, so it is found
  // again; the booking states are the ones payOutPartialRefundRemainder pays.
  // Bounded batch in due order: a booking whose payout failed waits for its
  // backoff (payment.payoutRetryAt), so repeated failures cannot starve the
  // bookings behind them.
  const due = { $or: [{ 'payment.payoutRetryAt': null }, { 'payment.payoutRetryAt': { $lte: now } }] };
  const owed = await Booking.find({
    status: { $in: ['cancelled', 'refunded', 'completed'] },
    'payment.status': 'partially_refunded',
    'payment.stripeTransferId': { $in: [null, ''] },
    'payment.transferStatus': { $ne: 'succeeded' },
    'payment.refundedAt': { $lte: new Date(now.getTime() - 10 * 60 * 1000) },
    ...due,
  }).select('_id').sort({ 'payment.payoutRetryAt': 1, _id: 1 }).limit(200);
  for (const candidate of owed) await payOutPartialRefundRemainder(String(candidate._id));
  const endedMilestoneBookings = await Booking.find({ 'payment.milestonePayoutDue': true, ...due })
    .select('_id').sort({ 'payment.payoutRetryAt': 1, _id: 1 }).limit(200);
  for (const candidate of endedMilestoneBookings) await payOutEndedMilestoneBooking(String(candidate._id));
  const completedPayouts = await Booking.find({ 'payment.completionPayoutDue': true, ...due })
    .select('_id').sort({ 'payment.payoutRetryAt': 1, _id: 1 }).limit(200);
  for (const candidate of completedPayouts) await payOutCompletedBooking(String(candidate._id));
  let after: unknown;
  while (true) {
    const due = await Booking.find({ 'payment.refundInvoiceRetryAt': { $lte: now },
      ...(after ? { _id: { $gt: after } } : {}),
    }).select('_id').sort({ _id: 1 }).limit(200);
    if (!due.length) return;
    for (const candidate of due) {
      after = candidate._id;
      await ensureRefundInvoices(String(candidate._id));
    }
  }
};
