import Booking from "../models/booking";
import { SYSTEM_USER_ID } from "../constants/system";
import { notify } from "./notifications/notify";
import {
  findBookingCalendarConflictsForSchedule,
  releaseBookingCalendar,
  replaceBookingCalendar,
} from "./support/bookingCalendar";
import { withCalendarTransactionIfConnected } from "./support/calendarReservations";
import { isUnpaidHoldStatus } from "./scheduleHold";

export type PaidScheduleHoldOutcome = "unchanged" | "reclaimed" | "needs_new_date";

const SCHEDULE_FIELDS =
  "status customer professional assignedTeamMembers resourcePlan scheduledStartDate scheduledExecutionEndDate "
  + "scheduledBufferStartDate scheduledBufferEndDate scheduledStartTime scheduleTimeZone scheduleHoldExpiresAt needsNewStartDate";

const isSlotTaken = (error: any) => error?.code === "SLOT_UNAVAILABLE";

/**
 * Runs after a payment turned an unpaid quotation booking into a paid one.
 * The schedule hold is a one-hour lease; when it ran out before the payment
 * arrived, another booking may have taken the dates. Still free: claim them
 * again (for good this time). Taken: keep the payment, never double-book,
 * free the dates and ask both parties to agree a new start date.
 */
export async function settlePaidScheduleHold(
  bookingId: unknown,
  now = new Date(),
): Promise<PaidScheduleHoldOutcome> {
  const booking: any = await Booking.findById(bookingId).select(SCHEDULE_FIELDS).lean();
  if (!booking || booking.needsNewStartDate || !booking.scheduledStartDate) return "unchanged";
  if (isUnpaidHoldStatus(booking.status)) return "unchanged";
  const holdEnd = booking.scheduleHoldExpiresAt ? new Date(booking.scheduleHoldExpiresAt) : null;
  // No lease, or the lease still ran when the payment landed: the rows held
  // the dates all along and the paid booking keeps them.
  if (!holdEnd || holdEnd.getTime() > now.getTime()) return "unchanged";

  const schedule = {
    _id: booking._id,
    professional: booking.professional,
    assignedTeamMembers: booking.assignedTeamMembers || [],
    resourcePlan: booking.resourcePlan || [],
    scheduledStartDate: booking.scheduledStartDate,
    scheduledExecutionEndDate: booking.scheduledExecutionEndDate,
    scheduledBufferStartDate: booking.scheduledBufferStartDate,
    scheduledBufferEndDate: booking.scheduledBufferEndDate,
    scheduledStartTime: booking.scheduledStartTime,
    scheduleTimeZone: booking.scheduleTimeZone,
  };

  let taken = (await findBookingCalendarConflictsForSchedule({ bookingId: booking._id, booking: schedule as any })).length > 0;
  if (!taken) {
    try {
      await withCalendarTransactionIfConnected(async (session) => {
        await replaceBookingCalendar(schedule as any, session);
        await Booking.updateOne(
          { _id: booking._id },
          { $unset: { scheduleHoldExpiresAt: 1 } },
          { timestamps: false, ...(session ? { session } : {}) },
        );
        return true;
      });
      return "reclaimed";
    } catch (error) {
      if (!isSlotTaken(error)) throw error;
      taken = true;
    }
  }

  await withCalendarTransactionIfConnected(async (session) => {
    await releaseBookingCalendar(booking._id, session);
    await Booking.updateOne(
      { _id: booking._id },
      {
        $set: { needsNewStartDate: true },
        $unset: { scheduleHoldExpiresAt: 1 },
        $push: {
          statusHistory: {
            status: booking.status,
            timestamp: now,
            updatedBy: SYSTEM_USER_ID,
            note: "Paid after the start date hold expired; another booking took the dates. A new start date is needed.",
          },
        },
      },
      session ? { session } : undefined,
    );
    return true;
  });

  const bookingRef = String(booking._id);
  const recipients: Array<[unknown, string]> = [
    [booking.customer, "customer.booking_needs_new_date"],
    [booking.professional, "professional.booking_needs_new_date"],
  ];
  for (const [userId, eventKey] of recipients) {
    if (!userId) continue;
    await notify({
      userId: String(userId),
      eventKey,
      entityType: "booking",
      entityId: bookingRef,
      context: { bookingId: bookingRef },
      idempotencyKey: `${eventKey}:${bookingRef}`,
    }).catch((error) => console.error(`[schedule-hold] ${eventKey} for ${bookingRef} failed:`, error?.message || error));
  }
  return "needs_new_date";
}

/** Payment paths call this; it never fails a payment that succeeded. */
export async function settlePaidScheduleHoldSafely(bookingId: unknown): Promise<PaidScheduleHoldOutcome | null> {
  try {
    return await settlePaidScheduleHold(bookingId);
  } catch (error: any) {
    console.error(`[schedule-hold] settling paid booking ${String(bookingId)} failed:`, error?.message || error);
    return null;
  }
}
