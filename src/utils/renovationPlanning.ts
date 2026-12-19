import { Types } from "mongoose";

/**
 * Renovation is an RFQ-only category with an intake meeting (Notion task
 * "Renovation RFQ"). The project links three teams to durations:
 * - intake team (intakeMeeting.resources): intake duration + intake buffer,
 *   blocked once the RFQ is submitted;
 * - planning team (renovationPlanning.resources): the quotation's preparation
 *   time, shown in their calendars once the quotation is accepted and paid,
 *   without blocking their availability;
 * - execution team (resources): the quotation's execution + buffer, planned
 *   by the schedule engine after preparation (FT3-19y).
 * With offline planning (renovationPlanning.mode "offline") the professional
 * plans in their own system and blocks resources by hand: Fixtract plans no
 * preparation or execution, only the intake.
 */

type Duration = { value: number; unit: "hours" | "days" };

/** Booking statuses reached only after the customer paid (first milestone or in full). */
export const PAID_BOOKING_STATUSES = [
  "booked",
  "rescheduling_requested",
  "in_progress",
  "professional_completed",
  "completed",
] as const;

/** An intake stays on the intake team's calendars unless the RFQ ended without one. */
export const INTAKE_RELEASED_STATUSES = ["cancelled", "refunded"] as const;

export const isRenovationProject = (project: any): boolean =>
  String(project?.category || "").trim().toLowerCase() === "renovation";

/**
 * True when the professional chose offline planning and blocks resources by
 * hand. Only an explicit choice counts: `fixeraManaged` defaulted to false
 * long before it changed anything, so a project without `mode` (saved before
 * the choice existed) keeps the engine planning, as it always did.
 */
export const isOfflineRenovationPlanning = (project: any): boolean =>
  isRenovationProject(project) && project?.renovationPlanning?.mode === "offline";

const validObjectIds = (values: unknown): Types.ObjectId[] => {
  const seen = new Set<string>();
  const ids: Types.ObjectId[] = [];
  for (const value of Array.isArray(values) ? values : []) {
    const id = String((value as any)?._id ?? value ?? "");
    if (!Types.ObjectId.isValid(id) || seen.has(id)) continue;
    seen.add(id);
    ids.push(new Types.ObjectId(id));
  }
  return ids;
};

const positiveDuration = (value: unknown, unit: unknown): Duration | null => {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  if (unit !== "hours" && unit !== "days") return null;
  return { value: numeric, unit };
};

/**
 * Notice before an intake: one working day, applied through the engine's
 * preparation rule (the lead time every booking gets from its preparation
 * duration). An RFQ sent during working hours gets an intake from the next
 * working day on; one sent after hours or on a day off counts the next
 * working day as the notice day.
 */
export const INTAKE_LEAD_TIME: Duration = { value: 1, unit: "days" };

/**
 * Intake team and durations for the booked package, or null when the project
 * is not a renovation or has no intake team or intake duration. The intake
 * buffer has no unit of its own: it uses the intake duration's unit.
 */
export const getRenovationIntakePlan = (project: any, subprojectIndex?: number) => {
  if (!isRenovationProject(project)) return null;
  const resources = validObjectIds(project?.intakeMeeting?.resources);
  if (resources.length === 0) return null;
  const subprojects = Array.isArray(project?.subprojects) ? project.subprojects : [];
  const subproject = subprojects[typeof subprojectIndex === "number" ? subprojectIndex : 0];
  const intake = subproject?.intakeDuration;
  const execution = positiveDuration(intake?.value, intake?.unit || "hours");
  if (!execution) return null;
  const buffer = positiveDuration(intake?.buffer, execution.unit) || { value: 0, unit: "hours" as const };
  return {
    resources,
    durationOverride: {
      execution,
      preparation: INTAKE_LEAD_TIME,
      buffer,
    },
  };
};

/** Planning team that sees the quotation's preparation time (Fixtract-managed planning only). */
export const getRenovationPlanningResources = (project: any): Types.ObjectId[] =>
  isRenovationProject(project) && !isOfflineRenovationPlanning(project)
    ? validObjectIds(project?.renovationPlanning?.resources)
    : [];

/** Window [start, end) an intake occupies on the intake team's calendars, buffer included. */
export const intakeBlockedInterval = (intake: any): { start: Date; end: Date } | null => {
  const start = intake?.startDate ? new Date(intake.startDate) : null;
  const endValue = intake?.bufferEndDate || intake?.endDate;
  const end = endValue ? new Date(endValue) : null;
  if (!start || !end || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
    return null;
  }
  return { start, end };
};

export type IntakeStatus = "requested" | "accepted" | "cancelled";

/** The intake slot picked was taken meanwhile (or is no longer free): pick again. */
export const INTAKE_SLOT_TAKEN_MESSAGE = "This intake time slot is no longer available. Please choose another time slot.";

/** Intake status; intakes planned before the professional could respond read as "requested". */
export const intakeStatusOf = (intake: any): IntakeStatus | null => {
  if (!intake?.startDate) return null;
  const status = intake.status;
  return status === "accepted" || status === "cancelled" ? status : "requested";
};

/** Mongo clause for intakes that still hold the intake team's calendars. */
export const LIVE_INTAKE_CLAUSE = { "intakeSchedule.status": { $ne: "cancelled" } } as const;

/** True while the intake holds the intake team's calendars. */
export const isIntakeLive = (booking: any): boolean => {
  const status = intakeStatusOf(booking?.intakeSchedule);
  return Boolean(status && status !== "cancelled")
    && !(INTAKE_RELEASED_STATUSES as readonly string[]).includes(String(booking?.status));
};

/**
 * Why the professional cannot answer the quotation request of an RFQ yet:
 * the intake request is unanswered, or the accepted intake has not started.
 */
export const intakeQuotationBlock = (booking: any, now = new Date()): "intake_pending" | "intake_not_started" | null => {
  if (String(booking?.status) !== "rfq" || !isIntakeLive(booking)) return null;
  const status = intakeStatusOf(booking.intakeSchedule);
  if (status === "requested") return "intake_pending";
  if (status === "accepted" && new Date(booking.intakeSchedule.startDate).getTime() > now.getTime()) return "intake_not_started";
  return null;
};

export const isPaidBookingStatus = (status: unknown): boolean =>
  (PAID_BOOKING_STATUSES as readonly string[]).includes(String(status));

/**
 * Language-neutral label for an intake: "2027-01-05 08:00-10:00
 * (Europe/Brussels)", in the zone the intake was planned in. Used in the RFQ
 * notification and email, whose text is translated around it.
 */
export const formatIntakeWindow = (intake: any): string | null => {
  const start = intake?.startDate ? new Date(intake.startDate) : null;
  const end = intake?.endDate ? new Date(intake.endDate) : null;
  if (!start || !end || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
  let timeZone = typeof intake?.timeZone === "string" && intake.timeZone.trim() ? intake.timeZone.trim() : "Europe/Brussels";
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone });
  } catch {
    timeZone = "Europe/Brussels";
  }
  const parts = (date: Date) => {
    const values = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(date).map((part) => [part.type, part.value]));
    return { day: `${values.year}-${values.month}-${values.day}`, time: `${values.hour}:${values.minute}` };
  };
  const from = parts(start);
  const to = parts(end);
  const range = from.day === to.day ? `${from.day} ${from.time}-${to.time}` : `${from.day} ${from.time} - ${to.day} ${to.time}`;
  return `${range} (${timeZone})`;
};
