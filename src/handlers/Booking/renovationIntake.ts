import { Request, Response } from "express";
import mongoose from "mongoose";
import Booking from "../../models/booking";
import { notify } from "../../utils/notifications/notify";
import { getProfessionalDisplayName } from "../../utils/displayName";
import { bookingForRequest } from "../../utils/invoiceVisibility";
import { params } from "../../utils/requestParams";
import { addWorkingDays } from "../../utils/workingDays";
import { withAnonymizationWriteFence } from "../../utils/support/accountGuard";
import { IntakeSlotTakenError, releaseIntakeCalendar, reserveIntakeCalendar } from "../../utils/support/bookingCalendar";
import { formatIntakeWindow, INTAKE_SLOT_TAKEN_MESSAGE, intakeStatusOf, isIntakeLive } from "../../utils/renovationPlanning";
import { listRenovationIntakeSlots, resolveRenovationIntakeSelection } from "../../utils/scheduleEngine";

/**
 * Renovation RFQ intake (Notion "Renovation RFQ" 1c). The customer picks the
 * intake slot in the RFQ wizard (status "requested"); the professional then:
 * - accepts the intake: it stays on the intake team's calendars and either
 *   party may cancel it or ask to move it; at its start the professional gets
 *   the quotation request (utils/renovationIntakeStart.ts);
 * - declines the intake and accepts the quotation request: the intake is
 *   cancelled and the RFQ is accepted (status rfq_accepted);
 * - rejects the RFQ (Quotation respondToRFQ), which cancels the intake too.
 */

type Role = "customer" | "professional";

const POPULATE = [
  { path: "customer", select: "name email isAnonymized deletedAt" },
  { path: "professional", select: "name username email businessInfo isAnonymized deletedAt" },
];

const fail = (res: Response, status: number, code: string, message: string) =>
  res.status(status).json({ success: false, error: { code, message } });

const idOf = (value: any): string => String(value?._id ?? value ?? "");

const loadIntakeBooking = async (req: Request, res: Response) => {
  const { bookingId } = params(req.params);
  const userId = (req as any).user?._id?.toString();
  if (!userId) {
    fail(res, 401, "UNAUTHORIZED", "Authentication required");
    return null;
  }
  if (!mongoose.isValidObjectId(bookingId)) {
    fail(res, 404, "BOOKING_NOT_FOUND", "Booking not found");
    return null;
  }
  const booking: any = await Booking.findById(bookingId).populate(POPULATE);
  if (!booking) {
    fail(res, 404, "BOOKING_NOT_FOUND", "Booking not found");
    return null;
  }
  const role: Role | null = idOf(booking.customer) === userId
    ? "customer"
    : idOf(booking.professional) === userId ? "professional" : null;
  if (!role) {
    fail(res, 403, "UNAUTHORIZED", "You do not have access to this booking");
    return null;
  }
  if (!booking.intakeSchedule?.startDate) {
    fail(res, 400, "NO_INTAKE", "This request has no intake meeting.");
    return null;
  }
  return { booking, userId, role };
};

const names = (booking: any) => ({
  customerName: booking.customer?.name ? String(booking.customer.name) : undefined,
  professionalName: getProfessionalDisplayName(booking.professional),
});

/** Notify the other party; a failed notification never fails the action. */
const notifyParty = async (booking: any, to: Role, actorId: string, event: string, context: Record<string, unknown> = {}) => {
  const userId = idOf(to === "customer" ? booking.customer : booking.professional);
  if (!userId) return;
  try {
    await notify({
      userId,
      actorId,
      eventKey: `${to}.${event}`,
      entityType: "booking",
      entityId: String(booking._id),
      context: { bookingId: String(booking._id), ...names(booking), ...context },
    });
  } catch (error) {
    console.error(`Failed to notify ${to}.${event}:`, (error as Error)?.name || typeof error);
  }
};

const otherRole = (role: Role): Role => (role === "customer" ? "professional" : "customer");

/** An accepted intake can be changed until it starts, while the RFQ is open. */
const isChangeableIntake = (booking: any, now: Date) =>
  booking.status === "rfq"
  && isIntakeLive(booking)
  && intakeStatusOf(booking.intakeSchedule) === "accepted"
  && new Date(booking.intakeSchedule.startDate).getTime() > now.getTime();

const reload = async (bookingId: unknown) => Booking.findById(bookingId).populate(POPULATE);

/**
 * GET /api/bookings/:bookingId/intake/slots
 * Intake slots for moving this booking's intake (its own intake never blocks).
 */
export const getBookingIntakeSlots = async (req: Request, res: Response) => {
  try {
    const loaded = await loadIntakeBooking(req, res);
    if (!loaded) return;
    const { booking } = loaded;
    const days = Number(req.query.days);
    const result = await listRenovationIntakeSlots({
      projectId: idOf(booking.project),
      subprojectIndex: typeof booking.selectedSubprojectIndex === "number" ? booking.selectedSubprojectIndex : undefined,
      from: typeof req.query.from === "string" ? req.query.from : undefined,
      days: Number.isFinite(days) && days > 0 ? days : undefined,
      excludeBookingId: String(booking._id),
    });
    if (!result) return res.json({ success: true, hasIntake: false });
    return res.json({ success: true, hasIntake: true, ...result });
  } catch (error) {
    console.error("Error fetching booking intake slots:", (error as Error)?.name || typeof error);
    return fail(res, 500, "SERVER_ERROR", "We couldn't complete this request. Please try again.");
  }
};

/**
 * POST /api/bookings/:bookingId/intake/respond { action: "accept" | "decline" }
 * The professional accepts the requested intake, or declines it and accepts
 * the quotation request straight away.
 */
export const respondToIntakeRequest = async (req: Request, res: Response) => {
  try {
    const action = req.body?.action;
    if (action !== "accept" && action !== "decline") {
      return fail(res, 400, "INVALID_ACTION", "Action must be 'accept' or 'decline'");
    }
    const loaded = await loadIntakeBooking(req, res);
    if (!loaded) return;
    const { booking, userId, role } = loaded;
    if (role !== "professional") {
      return fail(res, 403, "UNAUTHORIZED", "Only the assigned professional can respond to this intake request");
    }
    if (booking.status !== "rfq" || !isIntakeLive(booking) || intakeStatusOf(booking.intakeSchedule) !== "requested") {
      return fail(res, 409, "INVALID_INTAKE_STATUS", "This intake request was already answered.");
    }
    const now = new Date();
    const professionalId = new mongoose.Types.ObjectId(userId);
    const requested = {
      _id: booking._id,
      status: "rfq",
      "intakeSchedule.startDate": { $ne: null },
      "intakeSchedule.status": { $nin: ["accepted", "cancelled"] },
    };

    if (action === "accept") {
      // An intake whose time passed unanswered cannot be accepted any more:
      // the professional declines it (and quotes) or rejects the request.
      if (new Date(booking.intakeSchedule.startDate).getTime() <= now.getTime()) {
        return fail(res, 409, "INTAKE_TIME_PASSED", "The time of this intake meeting has passed. Decline the intake to go straight to a quotation, or reject the request.");
      }
      const updated = await Booking.findOneAndUpdate(
        { ...requested, "intakeSchedule.startDate": { $gt: now } },
        { $set: { "intakeSchedule.status": "accepted", "intakeSchedule.acceptedAt": now } },
        { new: true },
      );
      if (!updated) return fail(res, 409, "INVALID_INTAKE_STATUS", "This intake request was already answered.");
      await notifyParty(booking, "customer", userId, "renovation_intake_accepted", {
        intakeTime: formatIntakeWindow(updated.intakeSchedule) || undefined,
      });
      return res.json({ success: true, data: { booking: bookingForRequest(await reload(booking._id), (req as any).user) } });
    }

    // Decline the intake and accept the quotation request (like a normal RFQ accept).
    const rfqDeadline = addWorkingDays(now, 4);
    const updated = await withAnonymizationWriteFence([userId], async (session) => {
      const result = await Booking.findOneAndUpdate(
        requested,
        {
          $set: {
            "intakeSchedule.status": "cancelled",
            "intakeSchedule.cancelledAt": now,
            "intakeSchedule.cancelledBy": professionalId,
            "intakeSchedule.cancellationKind": "declined",
            rfqResponse: { action: "accepted", respondedAt: now, respondedBy: professionalId },
            rfqDeadline,
            status: "rfq_accepted",
          },
          $push: {
            statusHistory: {
              status: "rfq_accepted",
              timestamp: now,
              updatedBy: professionalId,
              note: "Professional declined the intake meeting and accepted the RFQ",
            },
          },
        },
        { new: true, ...(session ? { session } : {}) },
      );
      if (result) await releaseIntakeCalendar(result._id, session);
      return result;
    });
    if (!updated) return fail(res, 409, "INVALID_INTAKE_STATUS", "This intake request was already answered.");
    await notifyParty(booking, "customer", userId, "renovation_intake_declined");
    return res.json({
      success: true,
      data: {
        booking: bookingForRequest(await reload(booking._id), (req as any).user),
        rfqDeadline: updated.rfqDeadline,
      },
    });
  } catch (error) {
    console.error("Error responding to intake request:", (error as Error)?.name || typeof error);
    return fail(res, 500, "SERVER_ERROR", "We couldn't complete this request. Please try again.");
  }
};

/**
 * POST /api/bookings/:bookingId/intake/cancel { reason? }
 * Either party cancels an accepted intake before it starts. The RFQ stays
 * open: the professional then accepts or rejects it like a normal RFQ.
 */
export const cancelIntake = async (req: Request, res: Response) => {
  try {
    const loaded = await loadIntakeBooking(req, res);
    if (!loaded) return;
    const { booking, userId, role } = loaded;
    const now = new Date();
    if (!isChangeableIntake(booking, now)) {
      return fail(res, 409, "INVALID_INTAKE_STATUS", "Only an accepted intake meeting that has not started can be changed.");
    }
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 1000) : "";
    const updated = await withAnonymizationWriteFence([idOf(booking.customer), idOf(booking.professional)], async (session) => {
      const result = await Booking.findOneAndUpdate(
        { _id: booking._id, status: "rfq", "intakeSchedule.status": "accepted", "intakeSchedule.startDate": { $gt: now } },
        {
          $set: {
            "intakeSchedule.status": "cancelled",
            "intakeSchedule.cancelledAt": now,
            "intakeSchedule.cancelledBy": new mongoose.Types.ObjectId(userId),
            "intakeSchedule.cancellationKind": "cancelled",
            ...(reason ? { "intakeSchedule.cancellationReason": reason } : {}),
          },
          $unset: { "intakeSchedule.rescheduleRequest": 1 },
        },
        { new: true, ...(session ? { session } : {}) },
      );
      if (result) await releaseIntakeCalendar(result._id, session);
      return result;
    });
    if (!updated) {
      return fail(res, 409, "INVALID_INTAKE_STATUS", "Only an accepted intake meeting that has not started can be changed.");
    }
    await notifyParty(booking, otherRole(role), userId, "renovation_intake_cancelled", {
      intakeTime: formatIntakeWindow(booking.intakeSchedule) || undefined,
      reason: reason || undefined,
    });
    return res.json({ success: true, data: { booking: bookingForRequest(await reload(booking._id), (req as any).user) } });
  } catch (error) {
    console.error("Error cancelling intake:", (error as Error)?.name || typeof error);
    return fail(res, 500, "SERVER_ERROR", "We couldn't complete this request. Please try again.");
  }
};

/**
 * POST /api/bookings/:bookingId/intake/reschedule { date, startTime?, reason? }
 * Either party asks to move an accepted intake to a free intake slot; the
 * other party accepts or declines. The current slot stays booked meanwhile.
 */
export const requestIntakeReschedule = async (req: Request, res: Response) => {
  try {
    const loaded = await loadIntakeBooking(req, res);
    if (!loaded) return;
    const { booking, userId, role } = loaded;
    const now = new Date();
    if (!isChangeableIntake(booking, now)) {
      return fail(res, 409, "INVALID_INTAKE_STATUS", "Only an accepted intake meeting that has not started can be changed.");
    }
    if (booking.intakeSchedule.rescheduleRequest?.status === "pending") {
      return fail(res, 409, "INTAKE_RESCHEDULE_PENDING", "A request to move this intake meeting is already waiting for an answer.");
    }
    const date = typeof req.body?.date === "string" ? req.body.date : "";
    const startTime = typeof req.body?.startTime === "string" ? req.body.startTime : undefined;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return fail(res, 400, "INTAKE_SLOT_REQUIRED", "Please choose a time slot for the intake meeting.");
    }
    const selection = await resolveRenovationIntakeSelection({
      projectId: idOf(booking.project),
      subprojectIndex: typeof booking.selectedSubprojectIndex === "number" ? booking.selectedSubprojectIndex : undefined,
      date,
      startTime,
      excludeBookingId: String(booking._id),
    });
    if (!selection.ok) return fail(res, 409, "INTAKE_SLOT_TAKEN", INTAKE_SLOT_TAKEN_MESSAGE);
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 1000) : "";
    const updated = await Booking.findOneAndUpdate(
      {
        _id: booking._id,
        status: "rfq",
        "intakeSchedule.status": "accepted",
        "intakeSchedule.rescheduleRequest.status": { $ne: "pending" },
      },
      {
        $set: {
          "intakeSchedule.rescheduleRequest": {
            status: "pending",
            requestedBy: new mongoose.Types.ObjectId(userId),
            requestedByRole: role,
            requestedAt: now,
            ...(reason ? { reason } : {}),
            startDate: selection.intake.startDate,
            endDate: selection.intake.endDate,
            bufferEndDate: selection.intake.bufferEndDate,
          },
        },
      },
      { new: true },
    );
    if (!updated) {
      return fail(res, 409, "INTAKE_RESCHEDULE_PENDING", "A request to move this intake meeting is already waiting for an answer.");
    }
    await notifyParty(booking, otherRole(role), userId, "renovation_intake_reschedule_requested", {
      intakeTime: formatIntakeWindow({ ...selection.intake, timeZone: booking.intakeSchedule.timeZone }) || undefined,
    });
    return res.json({ success: true, data: { booking: bookingForRequest(await reload(booking._id), (req as any).user) } });
  } catch (error) {
    console.error("Error requesting intake reschedule:", (error as Error)?.name || typeof error);
    return fail(res, 500, "SERVER_ERROR", "We couldn't complete this request. Please try again.");
  }
};

/**
 * POST /api/bookings/:bookingId/intake/reschedule/respond { action: "accept" | "decline" }
 * The other party answers a request to move the intake. Accepting moves the
 * intake on every intake team member's calendar, if the slot is still free.
 */
export const respondToIntakeReschedule = async (req: Request, res: Response) => {
  try {
    const action = req.body?.action;
    if (action !== "accept" && action !== "decline") {
      return fail(res, 400, "INVALID_ACTION", "Action must be 'accept' or 'decline'");
    }
    const loaded = await loadIntakeBooking(req, res);
    if (!loaded) return;
    const { booking, userId, role } = loaded;
    const now = new Date();
    const request = booking.intakeSchedule.rescheduleRequest;
    if (!request || request.status !== "pending" || !isChangeableIntake(booking, now)) {
      return fail(res, 409, "INVALID_INTAKE_STATUS", "There is no request to move this intake meeting.");
    }
    if (request.requestedByRole === role) {
      return fail(res, 403, "UNAUTHORIZED", "The other party answers this request.");
    }
    const responder = new mongoose.Types.ObjectId(userId);
    const pending = {
      _id: booking._id,
      status: "rfq",
      "intakeSchedule.status": "accepted",
      "intakeSchedule.rescheduleRequest.status": "pending",
      "intakeSchedule.rescheduleRequest.requestedAt": request.requestedAt,
    };

    if (action === "decline") {
      const updated = await Booking.findOneAndUpdate(
        pending,
        { $set: {
          "intakeSchedule.rescheduleRequest.status": "declined",
          "intakeSchedule.rescheduleRequest.respondedAt": now,
          "intakeSchedule.rescheduleRequest.respondedBy": responder,
        } },
        { new: true },
      );
      if (!updated) return fail(res, 409, "INVALID_INTAKE_STATUS", "There is no request to move this intake meeting.");
      await notifyParty(booking, request.requestedByRole, userId, "renovation_intake_reschedule_answered", {
        rescheduleAction: "decline",
        intakeTime: formatIntakeWindow(booking.intakeSchedule) || undefined,
      });
      return res.json({ success: true, data: { booking: bookingForRequest(await reload(booking._id), (req as any).user) } });
    }

    // The slot must still be free for the whole intake team.
    const timeZone = booking.intakeSchedule.timeZone || undefined;
    const proposed = new Date(request.startDate);
    const dateParts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timeZone || "Europe/Brussels", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(proposed);
    const part = (type: string) => dateParts.find((entry) => entry.type === type)?.value || "";
    const selection = await resolveRenovationIntakeSelection({
      projectId: idOf(booking.project),
      subprojectIndex: typeof booking.selectedSubprojectIndex === "number" ? booking.selectedSubprojectIndex : undefined,
      date: `${part("year")}-${part("month")}-${part("day")}`,
      startTime: `${part("hour")}:${part("minute")}`,
      excludeBookingId: String(booking._id),
    });
    if (!selection.ok || selection.intake.startDate.getTime() !== proposed.getTime()) {
      return fail(res, 409, "INTAKE_SLOT_TAKEN", INTAKE_SLOT_TAKEN_MESSAGE);
    }
    const moved = { ...selection.intake, resources: booking.intakeSchedule.resources };
    let updated: any = null;
    try {
      updated = await withAnonymizationWriteFence([idOf(booking.customer), idOf(booking.professional)], async (session) => {
        const result = await Booking.findOneAndUpdate(
          pending,
          {
            $set: {
              "intakeSchedule.startDate": moved.startDate,
              "intakeSchedule.endDate": moved.endDate,
              "intakeSchedule.bufferEndDate": moved.bufferEndDate,
              "intakeSchedule.scheduledAt": now,
              "intakeSchedule.rescheduleRequest.status": "accepted",
              "intakeSchedule.rescheduleRequest.respondedAt": now,
              "intakeSchedule.rescheduleRequest.respondedBy": responder,
            },
            $unset: { "intakeSchedule.quotationRequestedAt": 1, "intakeSchedule.quotationRetryAt": 1 },
          },
          { new: true, ...(session ? { session } : {}) },
        );
        if (!result) return null;
        // Move the reservation keys with the intake, atomically.
        await releaseIntakeCalendar(result._id, session);
        await reserveIntakeCalendar(result._id, moved, session);
        return result;
      });
    } catch (error) {
      if (error instanceof IntakeSlotTakenError) return fail(res, 409, "INTAKE_SLOT_TAKEN", INTAKE_SLOT_TAKEN_MESSAGE);
      throw error;
    }
    if (!updated) return fail(res, 409, "INVALID_INTAKE_STATUS", "There is no request to move this intake meeting.");
    await notifyParty(booking, request.requestedByRole, userId, "renovation_intake_reschedule_answered", {
      rescheduleAction: "accept",
      intakeTime: formatIntakeWindow(updated.intakeSchedule) || undefined,
    });
    return res.json({ success: true, data: { booking: bookingForRequest(await reload(booking._id), (req as any).user) } });
  } catch (error) {
    console.error("Error responding to intake reschedule:", (error as Error)?.name || typeof error);
    return fail(res, 500, "SERVER_ERROR", "We couldn't complete this request. Please try again.");
  }
};
