import { Types, type ClientSession } from "mongoose";
import CalendarReservation from "../../models/calendarReservation";
import { findSharedCalendarConflicts, type SharedCalendarBusySource } from "./calendarBusy";
import { intakeBlockedInterval } from "../renovationPlanning";
import {
  buildCalendarReservationKeysForInterval,
  calendarSlotUnavailableError,
  pruneStaleReservations,
  findStaleReservationIds,
  releaseCalendarReservations,
  reserveCalendarKeys,
  type CalendarReservationKey,
} from "./calendarReservations";

// Lazy: bookingDayCapacity imports scheduleEngine, which imports this module.
const loadDayCapacity = () => import("./bookingDayCapacity");

/**
 * Final Touches Part 3, point 2: whether a day-mode booking may share its
 * execution days with what other calendar sources already hold for one member.
 * The scheduler offers a day while at least 3 working hours stay free, so the
 * reservation and the conflict probe accept the same overlap (another booking's
 * buffer, a meeting) and reject anything that leaves less. Hour-mode bookings
 * are never tolerant: any overlap is a conflict.
 */
async function dayModeTolerance(booking: BookingCalendarSchedule) {
  const capacity = await loadDayCapacity();
  const schedule = await capacity.loadDayModeWorkingSchedule(booking);
  if (!schedule) return null;
  const occupancies = bookingCalendarOccupancies(booking);
  return (userId: string, busy: Array<{ start: number; end: number }>) =>
    capacity.dayModeBusyLeavesMinimumFreeTime({
      booking,
      schedule,
      occupancies: occupancies.filter((occupancy) => occupancy.userId === userId),
      busy,
    });
}

export interface BookingCalendarSchedule {
  _id: Types.ObjectId | string;
  professional?: Types.ObjectId | string | null;
  assignedTeamMembers?: Array<Types.ObjectId | string | null> | null;
  resourcePlan?: Array<{
    resourceId?: Types.ObjectId | string | null;
    days?: Array<Date | string> | null;
  }> | null;
  scheduledStartDate?: Date | string | null;
  scheduledExecutionEndDate?: Date | string | null;
  scheduledBufferStartDate?: Date | string | null;
  scheduledBufferEndDate?: Date | string | null;
  /** Hour-mode bookings carry their start time; day-mode bookings do not. */
  scheduledStartTime?: string | null;
  scheduleTimeZone?: string | null;
  /** Unpaid schedule hold lease end: the reservation rows expire with it. */
  scheduleHoldExpiresAt?: Date | null;
  /** Offline renovation planning: the schedule is shown, never held. */
  offlinePlanning?: boolean | null;
}

/**
 * True when the booking's schedule blocks no calendar (renovation with
 * offline planning). A candidate without the flag is looked up, so writers
 * that rebuild a schedule from the request still honour it.
 */
export async function isOfflinePlannedBooking(
  booking: Pick<BookingCalendarSchedule, "_id" | "offlinePlanning"> | null | undefined,
): Promise<boolean> {
  if (typeof booking?.offlinePlanning === "boolean") return booking.offlinePlanning;
  const id = String(booking?._id ?? "");
  if (!Types.ObjectId.isValid(id)) return false;
  // Lazy: the booking model imports this module's reservation helpers.
  const { default: Booking } = await import("../../models/booking");
  return Boolean(await Booking.exists({ _id: new Types.ObjectId(id), offlinePlanning: true }));
}

export interface BookingCalendarOccupancy {
  userId: string;
  startAt: Date;
  endAt: Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export interface BookingCalendarConflict {
  source: SharedCalendarBusySource["source"] | "booking";
  id: string;
  userId: string;
  start: Date;
  end: Date;
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Only members the booking actually assigns: assigned team + planned resources.
 * Client bug list #24b (hour mode): a booking must block only the resources
 * that need to attend (the minimum required, chosen from available
 * resources). The professional field alone must not block, otherwise an
 * uninvolved resource collects a double booking on its personal calendar.
 * Legacy rows without explicit attendees predate attendance tracking, so the
 * professional stays blocked as the fallback.
 */
export function bookingCalendarMemberIds(booking: BookingCalendarSchedule): string[] {
  const ids = new Set<string>();
  for (const member of booking.assignedTeamMembers || []) {
    if (member) ids.add(String(member));
  }
  for (const entry of booking.resourcePlan || []) {
    if (entry?.resourceId) ids.add(String(entry.resourceId));
  }
  if (ids.size === 0 && booking.professional) {
    ids.add(String(booking.professional));
  }
  return Array.from(ids).filter((id) => Types.ObjectId.isValid(id));
}

/** The whole window a booking holds for its members (execution through buffer). */
export function bookingCalendarInterval(
  booking: BookingCalendarSchedule,
): { startAt: Date; endAt: Date } | null {
  const startAt = toDate(booking.scheduledStartDate);
  const endAt = toDate(booking.scheduledBufferEndDate) || toDate(booking.scheduledExecutionEndDate);
  if (!startAt || !endAt || endAt.getTime() <= startAt.getTime()) return null;
  return { startAt, endAt };
}

function plannedBookingDays(booking: BookingCalendarSchedule): Map<string, Date[]> {
  const planned = new Map<string, Date[]>();
  for (const entry of booking.resourcePlan || []) {
    const resourceId = entry?.resourceId ? String(entry.resourceId) : "";
    if (!Types.ObjectId.isValid(resourceId)) continue;
    const days: Date[] = [];
    const seen = new Set<number>();
    for (const raw of entry.days || []) {
      const day = toDate(raw);
      if (!day) continue;
      // resourcePlan days are stored as UTC calendar days (the planning board
      // keeps one entry per YYYY-MM-DD). Availability in bookingBlocks uses the
      // same UTC day, so the reservation authority blocks exactly those days.
      const dayStart = new Date(Date.UTC(
        day.getUTCFullYear(),
        day.getUTCMonth(),
        day.getUTCDate(),
        0,
        0,
        0,
        0,
      ));
      const key = dayStart.getTime();
      if (seen.has(key)) continue;
      seen.add(key);
      days.push(dayStart);
    }
    if (days.length > 0) planned.set(resourceId, days);
  }
  return planned;
}

/**
 * The exact per-person windows a booking occupies.
 *
 * With a resource plan, only planned member days (plus the buffer, for the
 * planned members) are occupied; unplanned days and unplanned members stay
 * free, matching buildBookingBlockedRanges and the planning board. Without a plan (or with a stale plan that no longer overlaps
 * the booking window) every assigned member is occupied for the whole
 * execution/buffer window, which preserves the pre-plan fallback behaviour.
 */
export function bookingCalendarOccupancies(
  booking: BookingCalendarSchedule,
): BookingCalendarOccupancy[] {
  if (booking.offlinePlanning) return [];
  const interval = bookingCalendarInterval(booking);
  if (!interval) return [];
  const members = bookingCalendarMemberIds(booking);
  const planned = plannedBookingDays(booking);

  if (planned.size === 0) {
    return members.map((userId) => ({ userId, ...interval }));
  }

  const planTouchesWindow = Array.from(planned.values()).some((days) =>
    days.some((dayStart) =>
      dayStart.getTime() < interval.endAt.getTime()
      && dayStart.getTime() + DAY_MS > interval.startAt.getTime(),
    ),
  );
  if (!planTouchesWindow) {
    // A reschedule moved the booking away from every planned day. The old plan
    // is stale; conservatively protect the current window instead of leaving it
    // unbookable-free while the plan still points at another date.
    return members.map((userId) => ({ userId, ...interval }));
  }

  const occupancies: BookingCalendarOccupancy[] = [];
  for (const [userId, days] of planned.entries()) {
    for (const dayStart of days) {
      occupancies.push({
        userId,
        startAt: dayStart,
        endAt: new Date(dayStart.getTime() + DAY_MS),
      });
    }
  }
  // The buffer after the execution is held for the planned resources, as it
  // is for the assigned members of a booking without a plan. Resources stay
  // free on execution days they are not planned on.
  const bufferEnd = toDate(booking.scheduledBufferEndDate);
  const bufferStart = toDate(booking.scheduledBufferStartDate) || toDate(booking.scheduledExecutionEndDate);
  if (bufferStart && bufferEnd && bufferEnd.getTime() > bufferStart.getTime()) {
    for (const userId of planned.keys()) {
      occupancies.push({ userId, startAt: bufferStart, endAt: bufferEnd });
    }
  }
  return occupancies;
}

export function buildBookingCalendarKeys(
  booking: BookingCalendarSchedule,
): CalendarReservationKey[] {
  const keys = new Map<string, CalendarReservationKey>();
  for (const occupancy of bookingCalendarOccupancies(booking)) {
    // A buffer can share a bucket with the last planned day; hold it once.
    for (const entry of buildCalendarReservationKeysForInterval({
      role: "professional",
      userId: occupancy.userId,
      startAt: occupancy.startAt,
      endAt: occupancy.endAt,
    })) {
      if (!keys.has(entry.key)) keys.set(entry.key, entry);
    }
  }
  return Array.from(keys.values());
}

export async function reserveBookingCalendar(
  booking: BookingCalendarSchedule,
  session?: ClientSession,
): Promise<void> {
  if (!Types.ObjectId.isValid(String(booking._id))) return;
  if (await isOfflinePlannedBooking(booking)) return;
  const keys = buildBookingCalendarKeys(booking);
  if (keys.length === 0) return;
  const bookingId = new Types.ObjectId(String(booking._id));
  await pruneStaleReservations(keys.map((entry) => entry.key), session);
  const takenQuery = CalendarReservation.find({ key: { $in: keys.map((entry) => entry.key) } })
    .select("key sourceType sourceId userId startAt endAt")
    .lean();
  if (session) takenQuery.session(session);
  const taken = (await takenQuery as Array<{
    key: string;
    sourceType: string;
    sourceId: unknown;
    userId: unknown;
    startAt: Date;
    endAt: Date;
  }>).filter((row) => !(row.sourceType === "booking" && String(row.sourceId) === String(bookingId)));
  const expiresAt = booking.scheduleHoldExpiresAt ? new Date(booking.scheduleHoldExpiresAt) : undefined;
  if (taken.length === 0) {
    await reserveCalendarKeys({ sourceType: "booking", sourceId: booking._id, keys, expiresAt }, session);
    return;
  }

  // Some keys are held by another source. A day-mode booking accepts that
  // while each execution day keeps the minimum free working time (the rule
  // the availability calendar used to offer the day); it then holds only the
  // free keys. Concurrent writers still collide on those unique keys.
  const tolerates = await dayModeTolerance(booking);
  if (!tolerates) throw calendarSlotUnavailableError();
  const busyByUser = new Map<string, Array<{ start: number; end: number }>>();
  for (const row of taken) {
    const userId = String(row.userId);
    const busy = busyByUser.get(userId) || [];
    busy.push({ start: new Date(row.startAt).getTime(), end: new Date(row.endAt).getTime() });
    busyByUser.set(userId, busy);
  }
  for (const [userId, busy] of busyByUser.entries()) {
    if (!tolerates(userId, busy)) throw calendarSlotUnavailableError();
  }
  const takenKeys = new Set(taken.map((row) => row.key));
  await reserveCalendarKeys(
    {
      sourceType: "booking",
      sourceId: booking._id,
      keys: keys.filter((entry) => !takenKeys.has(entry.key)),
      expiresAt,
    },
    session,
  );
}

export async function releaseBookingCalendar(
  bookingId: Types.ObjectId | string,
  session?: ClientSession,
): Promise<void> {
  if (!Types.ObjectId.isValid(String(bookingId))) return;
  await releaseCalendarReservations("booking", bookingId, session);
}

/** Thrown when another RFQ claimed the intake slot first; the caller plans again. */
export class IntakeSlotTakenError extends Error {
  constructor() {
    super("The intake slot was just taken by another request");
    this.name = "IntakeSlotTakenError";
  }
}

/** Reservation keys an RFQ intake holds: each intake team member, intake through buffer. */
export function buildIntakeCalendarKeys(intake: unknown): CalendarReservationKey[] {
  const interval = intakeBlockedInterval(intake);
  if (!interval) return [];
  const keys = new Map<string, CalendarReservationKey>();
  for (const resource of ((intake as { resources?: unknown[] })?.resources || [])) {
    const userId = String((resource as { _id?: unknown })?._id ?? resource ?? "");
    if (!Types.ObjectId.isValid(userId)) continue;
    for (const entry of buildCalendarReservationKeysForInterval({
      role: "professional",
      userId,
      startAt: interval.start,
      endAt: interval.end,
    })) {
      keys.set(entry.key, entry);
    }
  }
  return Array.from(keys.values());
}

/**
 * Claim an RFQ intake's slot on the shared reservation keys, in the same
 * transaction as the booking row. Two RFQs planned at the same moment get the
 * same earliest slot; the unique keys let only one of them commit it.
 */
export async function reserveIntakeCalendar(
  bookingId: Types.ObjectId | string,
  intake: unknown,
  session?: ClientSession,
): Promise<void> {
  const keys = buildIntakeCalendarKeys(intake);
  if (keys.length === 0) return;
  await pruneStaleReservations(keys.map((entry) => entry.key), session);
  try {
    await reserveCalendarKeys({ sourceType: "intake", sourceId: bookingId, keys }, session);
  } catch (error) {
    if ((error as { code?: unknown })?.code === "SLOT_UNAVAILABLE") throw new IntakeSlotTakenError();
    throw error;
  }
}

export async function releaseIntakeCalendar(
  bookingId: Types.ObjectId | string,
  session?: ClientSession,
): Promise<void> {
  if (!Types.ObjectId.isValid(String(bookingId))) return;
  await releaseCalendarReservations("intake", bookingId, session);
}

/**
 * Atomically move a booking's reservation keys. Must run inside the same
 * transaction as the booking schedule write so a failed reservation rolls the
 * schedule change back.
 */
export async function replaceBookingCalendar(
  booking: BookingCalendarSchedule,
  session?: ClientSession,
): Promise<void> {
  await releaseBookingCalendar(booking._id, session);
  await reserveBookingCalendar(booking, session);
}

function overlaps(start: number, end: number, otherStart: number, otherEnd: number): boolean {
  return start < otherEnd && end > otherStart;
}

/**
 * Full conflict view for a proposed booking window: support meetings, project
 * Meetings, legacy MeetingRequests, and reservation rows written by any
 * calendar source. Bookings themselves are checked by findTeamConflicts.
 */
export async function findBookingCalendarConflicts(params: {
  bookingId?: Types.ObjectId | string;
  members: Array<Types.ObjectId | string>;
  startAt: Date;
  endAt: Date;
}): Promise<BookingCalendarConflict[]> {
  const members = Array.from(new Set(params.members.map((id) => String(id))))
    .filter((id) => Types.ObjectId.isValid(id));
  if (members.length === 0) return [];
  const startMs = params.startAt.getTime();
  const endMs = params.endAt.getTime();
  if (!(endMs > startMs)) return [];

  const shared = await findSharedCalendarConflicts(members, params.startAt, params.endAt, {
    excludeBookingId: params.bookingId ? String(params.bookingId) : undefined,
  });
  const conflicts: BookingCalendarConflict[] = shared.map((source) => ({
    source: source.source,
    id: source.id,
    userId: source.userId,
    start: new Date(source.start),
    end: new Date(source.end),
  }));

  const reservationFilter: Record<string, unknown> = {
    userId: { $in: members.map((id) => new Types.ObjectId(id)) },
    startAt: { $lt: params.endAt },
    endAt: { $gt: params.startAt },
    // Live intakes come from the shared busy sources above, which know when
    // an RFQ released its intake and skip the booking's own intake.
    sourceType: { $ne: "intake" },
  };
  if (params.bookingId) {
    reservationFilter.$nor = [
      {
        sourceType: "booking",
        sourceId: new Types.ObjectId(String(params.bookingId)),
      },
    ];
  }
  const reservationRows = await CalendarReservation.find(reservationFilter)
    .select("sourceType sourceId userId startAt endAt expiresAt")
    .lean();
  // An unpaid schedule hold past its lease no longer blocks.
  const staleIds = await findStaleReservationIds(reservationRows as any[]);
  const reservations = (reservationRows as any[]).filter((row) => !staleIds.has(String(row._id)));
  for (const reservation of reservations as Array<{
    sourceType: string;
    sourceId: unknown;
    userId: unknown;
    startAt: Date;
    endAt: Date;
  }>) {
    const id = String(reservation.sourceId);
    if (conflicts.some((conflict) => conflict.id === id && conflict.source === reservation.sourceType)) {
      continue;
    }
    const reservationStart = new Date(reservation.startAt).getTime();
    const reservationEnd = new Date(reservation.endAt).getTime();
    if (!overlaps(startMs, endMs, reservationStart, reservationEnd)) continue;
    conflicts.push({
      source: reservation.sourceType as BookingCalendarConflict["source"],
      id,
      userId: String(reservation.userId),
      start: new Date(reservationStart),
      end: new Date(reservationEnd),
    });
  }

  return conflicts;
}

/**
 * Conflict check for the exact per-person windows a booking will occupy.
 * Unlike a single whole-window probe, unplanned days and unplanned members are
 * not falsely blocked; a stale plan still falls back to the whole window in
 * bookingCalendarOccupancies.
 */
export async function findBookingCalendarConflictsForSchedule(params: {
  bookingId?: Types.ObjectId | string;
  booking: BookingCalendarSchedule;
}): Promise<BookingCalendarConflict[]> {
  if (await isOfflinePlannedBooking({ _id: params.bookingId ?? params.booking._id, offlinePlanning: params.booking.offlinePlanning })) {
    return [];
  }
  const byUser = new Map<string, BookingCalendarOccupancy[]>();
  for (const occupancy of bookingCalendarOccupancies(params.booking)) {
    const current = byUser.get(occupancy.userId) || [];
    current.push(occupancy);
    byUser.set(occupancy.userId, current);
  }

  const conflicts: BookingCalendarConflict[] = [];
  const seen = new Set<string>();
  let tolerates: Awaited<ReturnType<typeof dayModeTolerance>> | undefined;
  for (const [userId, occupancies] of byUser.entries()) {
    const userConflicts: BookingCalendarConflict[] = [];
    const startAt = new Date(Math.min(...occupancies.map((entry) => entry.startAt.getTime())));
    const endAt = new Date(Math.max(...occupancies.map((entry) => entry.endAt.getTime())));
    const found = await findBookingCalendarConflicts({
      bookingId: params.bookingId,
      members: [userId],
      startAt,
      endAt,
    });
    for (const conflict of found) {
      const overlapsAnOccupancy = occupancies.some((occupancy) =>
        occupancy.startAt.getTime() < conflict.end.getTime()
        && occupancy.endAt.getTime() > conflict.start.getTime(),
      );
      if (!overlapsAnOccupancy) continue;
      const key = [
        conflict.source,
        conflict.id,
        conflict.userId,
        conflict.start.toISOString(),
        conflict.end.toISOString(),
      ].join(":");
      if (seen.has(key)) continue;
      seen.add(key);
      userConflicts.push(conflict);
    }
    if (userConflicts.length === 0) continue;
    // Same rule as reserveBookingCalendar: a day-mode booking shares a day
    // with other sources while the minimum free working time remains.
    if (tolerates === undefined) tolerates = await dayModeTolerance(params.booking);
    if (tolerates) {
      // The conflict list keeps one entry per reservation source; judge the
      // free time on every reservation row so a long meeting counts in full.
      const startAt = new Date(Math.min(...occupancies.map((entry) => entry.startAt.getTime())));
      const endAt = new Date(Math.max(...occupancies.map((entry) => entry.endAt.getTime())));
      const reservationFilter: Record<string, unknown> = {
        userId: new Types.ObjectId(userId),
        startAt: { $lt: endAt },
        endAt: { $gt: startAt },
      };
      if (params.bookingId) {
        reservationFilter.$nor = [{
          sourceType: "booking",
          sourceId: new Types.ObjectId(String(params.bookingId)),
        }];
      }
      const allRows = await CalendarReservation.find(reservationFilter).select("sourceType sourceId startAt endAt expiresAt").lean();
      const staleRows = await findStaleReservationIds(allRows as any[]);
      const rows = (allRows as any[]).filter((row) => !staleRows.has(String(row._id)));
      const busy = [
        ...userConflicts.map((conflict) => ({ start: conflict.start.getTime(), end: conflict.end.getTime() })),
        ...(rows as Array<{ startAt: Date; endAt: Date }>).map((row) => ({
          start: new Date(row.startAt).getTime(),
          end: new Date(row.endAt).getTime(),
        })),
      ];
      if (tolerates(userId, busy)) continue;
    }
    conflicts.push(...userConflicts);
  }
  return conflicts;
}
