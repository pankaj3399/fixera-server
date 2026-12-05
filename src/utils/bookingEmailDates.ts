// Light imports only: emailService depends on this module.
import { primaryTimeZoneForCountry } from "./hourScheduleRepair";

/** Platform home market zone (same last resort as scheduleEngine). */
const DEFAULT_SCHEDULE_TIME_ZONE = "Europe/Brussels";

const isValidScheduleTimeZone = (value: unknown): value is string => {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value.trim() }).format();
    return true;
  } catch {
    return false;
  }
};

/**
 * Booking dates in emails (round 5, Final Touches Part 4 item 7).
 *
 * Schedule instants are stored in UTC. A day-mode start is the
 * professional's local midnight (2 Dec 00:00 in Brussels = 1 Dec 23:00Z), so
 * formatting it with the server's zone (UTC on the host) printed
 * "01 Dec 2026, 23:00". Emails must format in the booking's zone, and
 * day-mode starts carry no meaningful hour: they show the date only.
 */

export interface EmailScheduleFormat {
  /** IANA zone the booking is planned in. Defaults to the platform zone. */
  timeZone?: string | null;
  /**
   * true: hour-mode start, print the time. false: day mode, date only.
   * Undefined: date only when the instant is local midnight in the zone.
   */
  showTime?: boolean;
}

const UTC_DAY_MS = 24 * 60 * 60 * 1000;

const usableZone = (value: unknown): value is string =>
  isValidScheduleTimeZone(value) && value.trim().toUpperCase() !== "UTC";

/**
 * Zone a booking's schedule is read in: the zone recorded with the schedule,
 * else the zone captured at booking time, else the professional's effective
 * scheduling zone (business zone, country zone, then Europe/Brussels). A
 * stored "UTC" is the untouched schema default, never a real wall clock.
 */
export function resolveBookingEmailTimeZone(
  booking: {
    scheduleTimeZone?: unknown;
    bookingSnapshot?: { schedule?: { timeZone?: unknown } | null; parties?: { professional?: { timezone?: unknown } | null } | null } | null;
  } | null | undefined,
  professional?: { businessInfo?: { timezone?: string | null; country?: string | null } | null } | null,
): string {
  const candidates = [
    booking?.scheduleTimeZone,
    booking?.bookingSnapshot?.schedule?.timeZone,
    booking?.bookingSnapshot?.parties?.professional?.timezone,
  ];
  const recorded = candidates.find(usableZone);
  if (recorded) return recorded.trim();
  // Same order as scheduleEngine.resolveEffectiveScheduleTimeZone.
  const stored = professional?.businessInfo?.timezone;
  if (usableZone(stored)) return stored.trim();
  return primaryTimeZoneForCountry(professional?.businessInfo?.country) || DEFAULT_SCHEDULE_TIME_ZONE;
}

/**
 * Zone a pending reschedule proposal's start was built in: the zone stored
 * with the proposal, else the booking's own zone (proposals made before the
 * zone was stored were built in the booking zone or its fallback).
 */
export function rescheduleProposalTimeZone(
  booking: Parameters<typeof resolveBookingEmailTimeZone>[0] & {
    rescheduleRequest?: { proposedSchedule?: { scheduleTimeZone?: unknown } | null } | null;
  } | null | undefined,
  professional?: Parameters<typeof resolveBookingEmailTimeZone>[1],
): string {
  const proposed = booking?.rescheduleRequest?.proposedSchedule?.scheduleTimeZone;
  if (usableZone(proposed)) return proposed.trim();
  return resolveBookingEmailTimeZone(booking, professional);
}

/** True when a schedule carries a real start time (hour mode). */
export function scheduleHasStartTime(schedule: { scheduledStartTime?: unknown } | null | undefined): boolean {
  return typeof schedule?.scheduledStartTime === "string" && /^\d{2}:\d{2}$/.test(schedule.scheduledStartTime.trim());
}

const wallClock = (date: Date, timeZone: string) => {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const hour = parts.find((part) => part.type === "hour")?.value ?? "00";
  const minute = parts.find((part) => part.type === "minute")?.value ?? "00";
  return { hour, minute };
};

/**
 * "02 Dec 2026" (day mode) or "02 Dec 2026, 09:00" (hour mode), in the
 * booking's zone. Dates stored as a UTC midnight (date-only values) keep
 * their own calendar day.
 */
export function formatEmailScheduleStart(
  value: Date | string | null | undefined,
  options: EmailScheduleFormat = {},
): string {
  if (!value) return "TBD";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "TBD";
  const timeZone = isValidScheduleTimeZone(options.timeZone) ? options.timeZone.trim() : DEFAULT_SCHEDULE_TIME_ZONE;

  const dateOnlyUtc = date.getTime() % UTC_DAY_MS === 0;
  const local = wallClock(date, timeZone);
  const localMidnight = local.hour === "00" && local.minute === "00";
  const showTime = options.showTime ?? !(localMidnight || dateOnlyUtc);

  const dayZone = !showTime && dateOnlyUtc ? "UTC" : timeZone;
  const day = new Intl.DateTimeFormat("en-GB", {
    timeZone: dayZone,
    year: "numeric",
    month: "short",
    day: "2-digit",
  }).format(date);
  if (!showTime) return day;
  return `${day}, ${local.hour}:${local.minute}`;
}

/**
 * Date-only label for customer documents (invoice PDF, UBL notes), in the
 * booking's zone: "02/12/2026" (dmy) or "2026-12-02" (iso). A start stored as
 * Brussels midnight (1 Dec 23:00Z) used to print as 01/12/2026 on a UTC host.
 * Values stored as a UTC midnight (date-only values) keep their own day.
 */
export function formatBookingDocumentDate(
  value: Date | string | null | undefined,
  timeZone?: string | null,
  style: "dmy" | "iso" = "dmy",
): string | undefined {
  if (!value) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  const zone = date.getTime() % UTC_DAY_MS === 0
    ? "UTC"
    : isValidScheduleTimeZone(timeZone) ? timeZone.trim() : DEFAULT_SCHEDULE_TIME_ZONE;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return style === "iso"
    ? `${pick("year")}-${pick("month")}-${pick("day")}`
    : `${pick("day")}/${pick("month")}/${pick("year")}`;
}
