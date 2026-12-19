//fixtract-server/src/utils/scheduleEngine.ts
import mongoose from "mongoose";
import Booking from "../models/booking";
import Project from "../models/project";
import User from "../models/user";
import { DEFAULT_AVAILABILITY, resolveAvailability } from "./availabilityHelpers";
import { BUSINESS_COUNTRY_PRIMARY_TIMEZONES, primaryTimeZoneForCountry } from "./hourScheduleRepair";
import { DateTime } from "luxon";
import { bookingCalendarOccupancies } from "./support/bookingCalendar";
import { loadSharedCalendarBusy } from "./support/calendarBusy";
import { getRenovationIntakePlan } from "./renovationPlanning";
import { activeScheduleHoldClause } from "./scheduleHold";

type DurationUnit = "hours" | "days";

type Duration = {
  value: number;
  unit: DurationUnit;
};

type ProposalWindow = {
  start: string;
  end: string;
  executionEnd: string;
};

export type ScheduleProposals = {
  mode: DurationUnit;
  earliestBookableDate: string;
  earliestProposal?: ProposalWindow;
  shortestThroughputProposal?: ProposalWindow;
  _debug?: {
    subprojectIndex?: number;
    projectId?: string;
    prepEnd: string;
    searchStart: string;
    preparationDuration: string;
    executionDuration: string;
    timeZone: string;
    useMultiResource: boolean;
    resourcePolicy: {
      minResources: number;
      totalResources: number;
      minOverlapPercentage: number;
    } | null;
    earliestBookableDateRaw: string;
    usedFallback: boolean;
  };
};

type CustomerBlocks = {
  dates?: Array<{ date: string | Date; reason?: string }>;
  windows?: Array<{
    date: string | Date;
    startTime: string;
    endTime: string;
    reason?: string;
  }>;
};

// Multi-resource availability types (exported for planning-board consumers).
export type MemberBlockedData = {
  blockedDates: Set<string>;
  blockedRanges: Array<{ start: Date; end: Date; reason?: string }>;
};

export type PerMemberBlockedData = Map<string, MemberBlockedData>;

export type ResourcePolicy = {
  minResources: number;
  minOverlapPercentage: number;
  totalResources: number;
};

export const DEFAULT_MIN_OVERLAP_PERCENTAGE = 90;

export const DAY_KEYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];

export const PARTIAL_BLOCK_THRESHOLD_HOURS = 4;

/**
 * Day-mode availability rule (client bug list #2): a day counts as available
 * for planning only when at least this many hours are free within the working
 * schedule. A day with only 2 free hours is therefore blocked.
 */
export const MIN_FREE_HOURS_FOR_DAY_AVAILABILITY = 3;

/**
 * Day-mode day-blocked rule shared by availability and planning: the day is
 * blocked when the free time left inside the working schedule drops below
 * MIN_FREE_HOURS_FOR_DAY_AVAILABILITY.
 */
export const isDayBlockedByCoveredMinutes = (
  coveredMinutes: number,
  scheduleMinutes: number
): boolean => {
  if (!Number.isFinite(coveredMinutes) || !(scheduleMinutes > 0)) return true;
  return scheduleMinutes - coveredMinutes < MIN_FREE_HOURS_FOR_DAY_AVAILABILITY * 60;
};

/**
 * Safely convert string IDs to MongoDB ObjectIds, filtering out invalid IDs.
 */
const toValidObjectIds = (ids: string[]): mongoose.Types.ObjectId[] => {
  return ids
    .filter((id) => mongoose.isValidObjectId(id))
    .map((id) => new mongoose.Types.ObjectId(id));
};

/**
 * Normalize, validate, and deduplicate resource IDs while preserving input order.
 */
const getOrderedResourceIds = (resources: any[] | undefined): string[] => {
  if (!resources || !Array.isArray(resources) || resources.length === 0) {
    return [];
  }

  const seenIds = new Set<string>();
  const orderedIds: string[] = [];

  for (const id of resources) {
    if (id == null) continue;

    const idStr = typeof id === "string" ? id : String(id);
    if (!mongoose.isValidObjectId(idStr)) continue;
    if (seenIds.has(idStr)) continue;

    seenIds.add(idStr);
    orderedIds.push(idStr);
  }

  return orderedIds;
};

/**
 * Validate and deduplicate resource IDs, converting to ObjectIds.
 * Handles both string IDs and existing ObjectId instances.
 * Returns validated, deduplicated ObjectIds.
 */
export const validateAndDedupeResourceIds = (
  resources: any[] | undefined
): mongoose.Types.ObjectId[] => {
  const orderedIds = getOrderedResourceIds(resources);
  return orderedIds.map((id) => new mongoose.Types.ObjectId(id));
};

/**
 * Convert a UTC Date to a "zoned" Date where UTC methods return local time values.
 * This is equivalent to date-fns-tz's toZonedTime.
 *
 * Example: If utcDate is 2024-03-15T10:00:00Z and timeZone is "America/New_York" (UTC-4),
 * the result's getUTCHours() will return 6 (the local hour in New York).
 *
 * @throws Error if the timezone is invalid or the DateTime cannot be created
 */
export const toZonedTime = (date: Date, timeZone: string): Date => {
  const dt = DateTime.fromJSDate(date, { zone: "utc" }).setZone(timeZone);
  if (!dt.isValid) {
    throw new Error(
      `toZonedTime: Invalid DateTime produced for timezone "${timeZone}". ` +
      `Reason: ${dt.invalidReason || "unknown"}, Explanation: ${dt.invalidExplanation || "none"}`
    );
  }
  // Create a new Date using the local time components as if they were UTC
  return new Date(Date.UTC(
    dt.year,
    dt.month - 1, // Luxon months are 1-indexed, Date.UTC expects 0-indexed
    dt.day,
    dt.hour,
    dt.minute,
    dt.second,
    dt.millisecond
  ));
};

/**
 * Convert a "zoned" Date (where UTC methods represent local time) back to actual UTC.
 * This is equivalent to date-fns-tz's fromZonedTime.
 *
 * Example: If zonedDate's getUTCHours() returns 6 and timeZone is "America/New_York" (UTC-4),
 * the result will be the actual UTC time: 2024-03-15T10:00:00Z.
 *
 * @throws Error if the timezone is invalid or the DateTime cannot be created
 */
export const fromZonedTime = (zonedDate: Date, timeZone: string): Date => {
  // Interpret the UTC components of zonedDate as local time in the target timezone
  const dt = DateTime.fromObject(
    {
      year: zonedDate.getUTCFullYear(),
      month: zonedDate.getUTCMonth() + 1, // Luxon months are 1-indexed
      day: zonedDate.getUTCDate(),
      hour: zonedDate.getUTCHours(),
      minute: zonedDate.getUTCMinutes(),
      second: zonedDate.getUTCSeconds(),
      millisecond: zonedDate.getUTCMilliseconds(),
    },
    { zone: timeZone }
  );
  if (!dt.isValid) {
    throw new Error(
      `fromZonedTime: Invalid DateTime produced for timezone "${timeZone}". ` +
      `Reason: ${dt.invalidReason || "unknown"}, Explanation: ${dt.invalidExplanation || "none"}`
    );
  }
  return dt.toJSDate();
};

export const startOfDayZoned = (zonedDate: Date) =>
  new Date(
    Date.UTC(
      zonedDate.getUTCFullYear(),
      zonedDate.getUTCMonth(),
      zonedDate.getUTCDate(),
      0,
      0,
      0,
      0
    )
  );

const addDaysZoned = (zonedDate: Date, days: number) => {
  const next = new Date(zonedDate.getTime());
  next.setUTCDate(next.getUTCDate() + days);
  return next;
};

export const isExactMidnightUtc = (date: Date) =>
  date.getUTCHours() === 0 &&
  date.getUTCMinutes() === 0 &&
  date.getUTCSeconds() === 0 &&
  date.getUTCMilliseconds() === 0;

export const normalizeRangeEndInclusive = (rangeEnd: Date, timeZone: string) => {
  if (!isExactMidnightUtc(rangeEnd)) return rangeEnd;
  const endZoned = toZonedTime(rangeEnd, timeZone);
  const endDayStart = startOfDayZoned(endZoned);
  const endDayNextStart = addDaysZoned(endDayStart, 1);
  return fromZonedTime(endDayNextStart, timeZone);
};

const formatDateKey = (zonedDate: Date) => {
  const year = zonedDate.getUTCFullYear();
  const month = String(zonedDate.getUTCMonth() + 1).padStart(2, "0");
  const day = String(zonedDate.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

export const parseTimeToMinutes = (value?: string) => {
  if (!value) return null;
  const [hours, minutes] = value.split(":").map(Number);
  if (Number.isNaN(hours) || Number.isNaN(minutes)) return null;
  return hours * 60 + minutes;
};

const formatMinutesToTime = (minutesFromMidnight: number) => {
  const hours = Math.floor(minutesFromMidnight / 60);
  const minutes = minutesFromMidnight % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
};

const buildZonedTime = (zonedDate: Date, minutesFromMidnight: number) => {
  const base = startOfDayZoned(zonedDate);
  const hours = Math.floor(minutesFromMidnight / 60);
  const minutes = minutesFromMidnight % 60;
  base.setUTCHours(hours, minutes, 0, 0);
  return base;
};

const getWorkingHoursForDate = (
  availability: Record<string, any>,
  zonedDate: Date
) => {
  const dayKey = DAY_KEYS[zonedDate.getUTCDay()];
  const dayAvailability = availability?.[dayKey];
  if (!dayAvailability || dayAvailability.available === false) {
    return {
      available: false,
      startMinutes: null,
      endMinutes: null,
      startTime: null,
      endTime: null,
    };
  }

  const defaultDay = DEFAULT_AVAILABILITY[dayKey];
  const startTime = dayAvailability.startTime || defaultDay.startTime || "09:00";
  const endTime = dayAvailability.endTime || defaultDay.endTime || "17:00";
  const startMinutes = parseTimeToMinutes(startTime);
  const endMinutes = parseTimeToMinutes(endTime);

  if (startMinutes === null || endMinutes === null || endMinutes <= startMinutes) {
    return {
      available: false,
      startMinutes: null,
      endMinutes: null,
      startTime: null,
      endTime: null,
    };
  }

  return {
    available: true,
    startMinutes,
    endMinutes,
    startTime,
    endTime,
  };
};

const getPrepHoursForDate = (
  availability: Record<string, any>,
  zonedDate: Date
) => {
  const dayKey = DAY_KEYS[zonedDate.getUTCDay()];
  const dayAvailability = availability?.[dayKey] || {};
  const defaultDay = DEFAULT_AVAILABILITY[dayKey];
  const startTime = dayAvailability.startTime || defaultDay.startTime || "09:00";
  const endTime = dayAvailability.endTime || defaultDay.endTime || "17:00";
  const startMinutes = parseTimeToMinutes(startTime);
  const endMinutes = parseTimeToMinutes(endTime);

  if (startMinutes === null || endMinutes === null || endMinutes <= startMinutes) {
    return {
      startMinutes: null,
      endMinutes: null,
      startTime: null,
      endTime: null,
    };
  }

  return {
    startMinutes,
    endMinutes,
    startTime,
    endTime,
  };
};

export type DurationOverride = {
  execution?: { value: number; unit: 'hours' | 'days' };
  preparation?: { value: number; unit: 'hours' | 'days' };
  buffer?: { value: number; unit: 'hours' | 'days' };
};

export const resolveProjectScheduleQuantity = (project: any, subprojectIndex: number | undefined, rawQuantity: unknown) => {
  const subproject = typeof subprojectIndex === 'number' ? project?.subprojects?.[subprojectIndex] : undefined;
  if (subproject?.pricing?.type !== 'unit') return { valid: true as const, quantity: 1 };
  if (rawQuantity != null && typeof rawQuantity !== 'number' && typeof rawQuantity !== 'string') {
    return { valid: false as const, error: 'Quantity must be a single number' };
  }
  const minimum = Number(subproject.pricing.minOrderQuantity) > 0 ? Number(subproject.pricing.minOrderQuantity) : 1;
  // An omitted quantity means "the smallest orderable amount", not 1: a unit
  // package with minOrderQuantity > 1 would otherwise be rejected as invalid.
  const quantity = rawQuantity == null ? minimum : Number(rawQuantity);
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity < minimum) {
    return { valid: false as const, error: `Quantity must be a positive number of at least ${minimum}` };
  }
  return { valid: true as const, quantity };
};

/** Persisted duration overrides are already scaled; missing prep/buffer means zero. */
const quoteDuration = (value: any): { value: number; unit: 'hours' | 'days' } | undefined => {
  const numeric = Number(value?.value);
  return Number.isFinite(numeric) && numeric >= 0 && (value?.unit === 'hours' || value?.unit === 'days')
    ? { value: numeric, unit: value.unit }
    : undefined;
};

/**
 * Durations agreed in the quotation the customer accepted (or the current
 * version). A quote booking's RFQ package has no execution of its own, so
 * these are what the schedule engine must plan, reserve and end with.
 */
export const getQuoteScheduleDurationOverride = (booking: any): DurationOverride | undefined => {
  const versions = Array.isArray(booking?.quoteVersions) ? booking.quoteVersions : [];
  const wanted = booking?.acceptedQuoteVersion ?? booking?.currentQuoteVersion;
  const version = versions.find((entry: any) => Number(entry?.version) === Number(wanted))
    || versions[versions.length - 1];
  const execution = quoteDuration(version?.executionDuration);
  if (!execution || execution.value <= 0) return undefined;
  return {
    execution,
    preparation: quoteDuration(version?.preparationDuration) || { value: 0, unit: 'hours' },
    buffer: quoteDuration(version?.bufferDuration) || { value: 0, unit: 'hours' },
  } as DurationOverride;
};

export const getBookingScheduleOptions = (booking: any): { quantity: number; durationOverride?: DurationOverride } => {
  const quantity = Number(booking.scheduleSnapshot?.quantity ?? booking.checkoutSnapshot?.quantity) || 1;
  // A quotation's agreed durations win: they are what the customer accepted.
  const quoteOverride = getQuoteScheduleDurationOverride(booking);
  if (quoteOverride) return { quantity, durationOverride: quoteOverride };
  const snapshot = booking.scheduleSnapshot;
  if (!snapshot?.executionDuration) return { quantity };
  return {
    quantity,
    durationOverride: {
      execution: snapshot.executionDuration,
      preparation: snapshot.preparationDuration || { value: 0, unit: 'hours' },
      buffer: snapshot.bufferDuration || { value: 0, unit: 'hours' },
    },
  };
};

const HOUR_PRICING_UNIT = /^(h|hr|hrs|hour|hours|hur)$/;

/** Unit-pricing spellings that mean "hour" (mirrored in the FE packageDuration). */
export const isHourPricingUnit = (unit: unknown) =>
  typeof unit === 'string' && HOUR_PRICING_UNIT.test(unit.toLowerCase());

/**
 * True when the package's execution is derived from the booked quantity:
 * customer-determined hours (hour-unit unit pricing) or a per-unit duration
 * that the quantity multiplies. Only such executions are re-planned in day
 * mode when they outgrow a working day (see applyWorkingDayExecutionMode).
 */
export const isQuantityDerivedExecution = (project: any, subprojectIndex?: number) => {
  const pricing = typeof subprojectIndex === 'number' ? project?.subprojects?.[subprojectIndex]?.pricing : undefined;
  if (pricing?.type !== 'unit') return false;
  return isHourPricingUnit(pricing.unit) || pricing.durationBasis === 'per_unit';
};

/**
 * Longest working window (hours) over the week of a resolved availability,
 * computed with the same per-day rules the slot search uses. 0 when the
 * professional has no working day.
 */
export const getLongestWorkingDayHours = (availability: Record<string, any>) => {
  let longest = 0;
  for (let weekday = 0; weekday < 7; weekday += 1) {
    // 2024-01-07 is a Sunday, so the offset matches DAY_KEYS.
    const hours = getWorkingHoursForDate(availability, new Date(Date.UTC(2024, 0, 7 + weekday)));
    if (!hours.available || hours.startMinutes === null || hours.endMinutes === null) continue;
    longest = Math.max(longest, (hours.endMinutes - hours.startMinutes) / 60);
  }
  return longest;
};

/**
 * FT1 6B: an hour-mode execution has to fit inside one working day, so a
 * quantity-derived execution in hours that exceeds the professional's longest
 * working day is scheduled in DAY mode instead:
 * ceil(totalHours / longestWorkingDayHours) working days (min 1). Executions
 * that fit in a day stay in hour mode, and other packages are untouched.
 */
export const applyWorkingDayExecutionMode = <T extends { execution: Duration } | null>(
  durations: T,
  availability: Record<string, any>,
  quantityDerived: boolean
): T => {
  if (!durations || !quantityDerived || durations.execution.unit !== 'hours') return durations;
  const totalHours = durations.execution.value;
  const longest = getLongestWorkingDayHours(availability);
  if (!(longest > 0) || !(totalHours > longest)) return durations;
  // Round away float noise first so 16 / 8 is exactly 2 days, not 3.
  const days = Math.max(1, Math.ceil(Math.round((totalHours / longest) * 1e6) / 1e6));
  return { ...durations, execution: { value: days, unit: 'days' } as Duration };
};

/**
 * The durations the schedule engine actually plans with: getProjectDurations
 * plus the working-day rule above. Every proposal, validation, window and
 * blocking path goes through this so they agree on the mode.
 */
export const resolveScheduleDurations = (
  project: any,
  subprojectIndex: number | undefined,
  override: DurationOverride | undefined,
  quantity: number,
  availability: Record<string, any>
) =>
  applyWorkingDayExecutionMode(
    getProjectDurations(project, subprojectIndex, override, quantity),
    availability,
    isQuantityDerivedExecution(project, subprojectIndex)
  );

export const getProjectDurations = (project: any, subprojectIndex?: number, override?: DurationOverride, quantity = 1) => {
  const subproject =
    typeof subprojectIndex === "number" &&
    Array.isArray(project.subprojects) &&
    project.subprojects[subprojectIndex]
      ? project.subprojects[subprojectIndex]
      : null;
  const unitPricing = subproject?.pricing?.type === 'unit';
  const scalesDuration = unitPricing && subproject?.pricing?.durationBasis === 'per_unit';
  // FT1 6A: an hour-unit unit package is always customer-determined (the
  // booked hours are the execution), also for legacy packages saved without a
  // duration basis: the professional cannot know the hours in advance.
  const customerDeterminedHours = unitPricing && isHourPricingUnit(subproject?.pricing?.unit);
  if (unitPricing && (!Number.isFinite(quantity) || quantity <= 0)) return null;

  const hasValidExecutionOverride =
    override?.execution &&
    typeof override.execution.value === 'number' &&
    override.execution.value > 0 &&
    (override.execution.unit === 'hours' || override.execution.unit === 'days');
  let execution = hasValidExecutionOverride
    ? override!.execution
    : customerDeterminedHours
    ? { value: quantity, unit: 'hours' }
    : (subproject?.executionDuration || project.executionDuration);
  const isRfqPackage = subproject?.pricing?.type === "rfq";
  let executionValue =
    typeof execution?.value === "number" && execution.value > 0
      ? execution.value
      : isRfqPackage
      ? execution?.range?.max || execution?.range?.min
      : execution?.range?.min || execution?.range?.max;
  if (scalesDuration && !customerDeterminedHours && !hasValidExecutionOverride && typeof executionValue === 'number' && executionValue > 0) executionValue *= quantity;

  if (!isRfqPackage && (!execution || typeof executionValue !== "number" || executionValue <= 0)) {
    return null;
  }

  const rfqFallbackUnit = execution?.unit || "days";
  const resolvedValue = typeof executionValue === "number" && executionValue > 0 ? executionValue : isRfqPackage ? 1 : 0;
  if (resolvedValue <= 0) {
    return null;
  }

  const hasValidBufferOverride =
    override?.buffer &&
    typeof override.buffer.value === 'number' &&
    override.buffer.value >= 0 &&
    (override.buffer.unit === 'hours' || override.buffer.unit === 'days');
  const buffer = hasValidBufferOverride
    ? override!.buffer
    : (subproject?.buffer || project.bufferDuration || null);

  const effectiveUnit = execution?.unit || rfqFallbackUnit;
  const overridePrep =
    override?.preparation &&
    typeof override.preparation.value === "number" &&
    override.preparation.value >= 0 &&
    (override.preparation.unit === 'hours' || override.preparation.unit === 'days')
      ? override.preparation
      : null;
  const prepValue = overridePrep?.value ?? subproject?.preparationDuration?.value;
  const prepUnit = overridePrep?.unit || subproject?.preparationDuration?.unit || effectiveUnit;

  const preparation =
    typeof prepValue === "number"
      ? ({ value: prepValue, unit: prepUnit } as Duration)
      : null;

  return {
    execution: { value: resolvedValue, unit: effectiveUnit } as Duration,
    buffer: buffer
      ? ({ value: buffer.value, unit: buffer.unit } as Duration)
      : null,
    preparation,
  };
};

const buildHolidayChecker = (professional: any, timeZone: string) => {
  const holidayDates = new Set<string>();
  const holidayRanges: Array<{ start: Date; end: Date }> = [];

  professional?.companyBlockedDates?.forEach((blocked: any) => {
    if (!blocked?.isHoliday || !blocked?.date) return;
    const zoned = toZonedTime(new Date(blocked.date), timeZone);
    holidayDates.add(formatDateKey(zoned));
  });

  professional?.companyBlockedRanges?.forEach((range: any) => {
    if (!range?.isHoliday || !range.startDate || !range.endDate) return;
    const start = new Date(range.startDate);
    const end = new Date(range.endDate);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return;
    holidayRanges.push({ start, end });
  });

  const isHoliday = (zonedDate: Date) => {
    const key = formatDateKey(zonedDate);
    if (holidayDates.has(key)) return true;

    if (holidayRanges.length === 0) return false;
    const dayStartUtc = fromZonedTime(startOfDayZoned(zonedDate), timeZone);
    const dayEndUtc = fromZonedTime(addDaysZoned(startOfDayZoned(zonedDate), 1), timeZone);

    return holidayRanges.some((range) => {
      const rangeEnd = normalizeRangeEndInclusive(range.end, timeZone);
      return rangeEnd > dayStartUtc && range.start < dayEndUtc;
    });
  };

  return { isHoliday };
};

const buildBlockedData = async (
  project: any,
  professional: any,
  timeZone: string,
  customerBlocks?: CustomerBlocks,
  excludeBookingId?: string
) => {
  const blockedDates = new Set<string>();
  const blockedRanges: Array<{ start: Date; end: Date; reason?: string }> = [];

  professional?.companyBlockedDates?.forEach((blocked: any) => {
    if (!blocked?.date) return;
    const zoned = toZonedTime(new Date(blocked.date), timeZone);
    blockedDates.add(formatDateKey(zoned));
  });

  professional?.companyBlockedRanges?.forEach((range: any) => {
    if (!range?.startDate || !range?.endDate) return;
    const start = new Date(range.startDate);
    const end = new Date(range.endDate);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return;
    blockedRanges.push({ start, end, reason: range.reason });
  });

  const teamMemberIds = getOrderedResourceIds(project.resources);
  if (teamMemberIds.length > 0) {
    const teamMembers = await User.find({
      _id: { $in: teamMemberIds },
    }).select("blockedDates blockedRanges");

    teamMembers.forEach((member) => {
      member.blockedDates?.forEach((blocked: any) => {
        if (!blocked?.date) return;
        const zoned = toZonedTime(new Date(blocked.date), timeZone);
        blockedDates.add(formatDateKey(zoned));
      });

      member.blockedRanges?.forEach((range: any) => {
        if (!range?.startDate || !range?.endDate) return;
        const start = new Date(range.startDate);
        const end = new Date(range.endDate);
        if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return;
        blockedRanges.push({ start, end, reason: range.reason });
      });
    });
  }

  const bookingFilter: any = {
    status: { $nin: ["completed", "cancelled", "refunded"] },
    scheduledStartDate: { $exists: true, $ne: null },
    $or: [{ project: project._id }],
    $and: [
      {
        $or: [
          { scheduledBufferEndDate: { $exists: true, $ne: null } },
          { scheduledExecutionEndDate: { $exists: true, $ne: null } },
        ],
      },
    ],
  };

  // An unpaid schedule hold stops blocking once its lease expires.
  bookingFilter.$and.push(activeScheduleHoldClause());
  if (excludeBookingId && mongoose.isValidObjectId(excludeBookingId)) {
    bookingFilter._id = { $ne: new mongoose.Types.ObjectId(excludeBookingId) };
  }

  if (teamMemberIds.length > 0) {
    // Convert string IDs to ObjectIds for proper MongoDB matching (filtering invalid IDs)
    const teamMemberObjectIds = toValidObjectIds(teamMemberIds);
    if (teamMemberObjectIds.length > 0) {
      bookingFilter.$or.push(
        { assignedTeamMembers: { $in: teamMemberObjectIds } },
        { 'resourcePlan.resourceId': { $in: teamMemberObjectIds } },
        { professional: { $in: teamMemberObjectIds } }
      );
    }
  }

  const bookings = await Booking.find(bookingFilter).select(
    "scheduledStartDate scheduledExecutionEndDate scheduledBufferStartDate scheduledBufferEndDate scheduledBufferUnit status"
  );

  bookings.forEach((booking) => {
    // Block the execution period
    if (booking.scheduledStartDate && booking.scheduledExecutionEndDate) {
      blockedRanges.push({
        start: new Date(booking.scheduledStartDate),
        end: new Date(booking.scheduledExecutionEndDate),
        reason: "booking",
      });
    }
    // Block the buffer period (if exists)
    if (booking.scheduledBufferStartDate && booking.scheduledBufferEndDate && booking.scheduledExecutionEndDate) {
      blockedRanges.push({
        start: new Date(booking.scheduledBufferStartDate),
        end: new Date(booking.scheduledBufferEndDate),
        reason: "booking-buffer",
      });
    }
  });

  // Support meetings, project Meetings and legacy requests occupy the same
  // calendar as bookings. In single-resource mode the project-wide block list
  // is that member's calendar, so include only that member's intervals. In
  // multi-resource mode each member's own intervals are added per member, so an
  // unrelated employee is never marked busy.
  if (teamMemberIds.length === 1) {
    const sharedBusy = await loadSharedCalendarBusy([teamMemberIds[0]], { excludeBookingId });
    for (const interval of sharedBusy.byUser.get(teamMemberIds[0]) || []) {
      blockedRanges.push({
        start: new Date(interval.start),
        end: new Date(interval.end),
        reason: "shared-calendar",
      });
    }
  }

  if (customerBlocks?.dates) {
    customerBlocks.dates.forEach((blocked) => {
      if (!blocked?.date) return;
      const zoned = toZonedTime(new Date(blocked.date), timeZone);
      blockedDates.add(formatDateKey(zoned));
    });
  }

  if (customerBlocks?.windows) {
    customerBlocks.windows.forEach((window) => {
      if (!window?.date) return;
      const startMinutes = parseTimeToMinutes(window.startTime);
      const endMinutes = parseTimeToMinutes(window.endTime);
      if (startMinutes === null || endMinutes === null || endMinutes <= startMinutes) {
        return;
      }

      const zonedDay = toZonedTime(new Date(window.date), timeZone);
      const dayStart = startOfDayZoned(zonedDay);
      const startZoned = buildZonedTime(dayStart, startMinutes);
      const endZoned = buildZonedTime(dayStart, endMinutes);
      blockedRanges.push({
        start: fromZonedTime(startZoned, timeZone),
        end: fromZonedTime(endZoned, timeZone),
        reason: "customer-block",
      });
    });
  }

  return { blockedDates, blockedRanges };
};

/**
 * Collect company-level blocked dates and ranges, including customer blocks.
 * These blocks apply to all team members.
 */
const collectCompanyBlocks = (
  professional: any,
  timeZone: string,
  customerBlocks?: CustomerBlocks
): {
  companyBlockedDates: Set<string>;
  companyBlockedRanges: Array<{ start: Date; end: Date; reason?: string }>;
} => {
  const companyBlockedDates = new Set<string>();
  const companyBlockedRanges: Array<{ start: Date; end: Date; reason?: string }> = [];

  // Add professional's company-level blocked dates
  professional?.companyBlockedDates?.forEach((blocked: any) => {
    if (!blocked?.date) return;
    const zoned = toZonedTime(new Date(blocked.date), timeZone);
    companyBlockedDates.add(formatDateKey(zoned));
  });

  // Add professional's company-level blocked ranges
  professional?.companyBlockedRanges?.forEach((range: any) => {
    if (!range?.startDate || !range?.endDate) return;
    const start = new Date(range.startDate);
    const end = new Date(range.endDate);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return;
    companyBlockedRanges.push({ start, end, reason: range.reason });
  });

  // Add customer blocked dates (applies to all members)
  if (customerBlocks?.dates) {
    customerBlocks.dates.forEach((blocked) => {
      if (!blocked?.date) return;
      const zoned = toZonedTime(new Date(blocked.date), timeZone);
      companyBlockedDates.add(formatDateKey(zoned));
    });
  }

  // Add customer blocked windows as ranges (applies to all members)
  if (customerBlocks?.windows) {
    customerBlocks.windows.forEach((window) => {
      if (!window?.date) return;
      const startMinutes = parseTimeToMinutes(window.startTime);
      const endMinutes = parseTimeToMinutes(window.endTime);
      if (startMinutes === null || endMinutes === null || endMinutes <= startMinutes) {
        return;
      }
      const zonedDay = toZonedTime(new Date(window.date), timeZone);
      const dayStart = startOfDayZoned(zonedDay);
      const startZoned = buildZonedTime(dayStart, startMinutes);
      const endZoned = buildZonedTime(dayStart, endMinutes);
      companyBlockedRanges.push({
        start: fromZonedTime(startZoned, timeZone),
        end: fromZonedTime(endZoned, timeZone),
        reason: "customer-block",
      });
    });
  }

  return { companyBlockedDates, companyBlockedRanges };
};

/**
 * Company-level blocks only (closures, holidays), for accumulating an
 * hour-mode buffer in multi-resource mode: a personal day off of one
 * resource must not move the buffer of a window others attend.
 */
const companyBufferBlocks = (professional: any, timeZone: string) => {
  const { companyBlockedDates, companyBlockedRanges } = collectCompanyBlocks(professional, timeZone);
  return { blockedDates: companyBlockedDates, blockedRanges: companyBlockedRanges };
};

/**
 * Fetch team members from database and build their personal blocked data.
 * Each member inherits company blocks and adds their own personal blocks.
 */
const collectTeamMemberBlocks = async (
  teamMemberIds: string[],
  companyBlockedDates: Set<string>,
  companyBlockedRanges: Array<{ start: Date; end: Date; reason?: string }>,
  timeZone: string
): Promise<Map<string, MemberBlockedData>> => {
  const memberBlocksMap = new Map<string, MemberBlockedData>();

  if (teamMemberIds.length === 0) {
    return memberBlocksMap;
  }

  const teamMembers = await User.find({ _id: { $in: teamMemberIds } }).select(
    "blockedDates blockedRanges"
  );

  teamMembers.forEach((member: any) => {
    const memberId = member._id.toString();
    const blockedDates = new Set<string>(companyBlockedDates);
    const blockedRanges = [...companyBlockedRanges];

    // Add member's personal blocked dates
    member.blockedDates?.forEach((blocked: any) => {
      if (!blocked?.date) return;
      const zoned = toZonedTime(new Date(blocked.date), timeZone);
      blockedDates.add(formatDateKey(zoned));
    });

    // Add member's personal blocked ranges
    member.blockedRanges?.forEach((range: any) => {
      if (!range?.startDate || !range?.endDate) return;
      const start = new Date(range.startDate);
      const end = new Date(range.endDate);
      if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return;
      blockedRanges.push({ start, end, reason: range.reason });
    });

    memberBlocksMap.set(memberId, { blockedDates, blockedRanges });
  });

  return memberBlocksMap;
};

/**
 * Process bookings and assign blocked periods to affected team members.
 * Updates memberBlocksMap in place with booking-related blocks.
 */
const assignBookingBlocks = (
  bookings: any[],
  teamMemberIdsSet: Set<string>,
  projectId: any,
  memberBlocksMap: Map<string, MemberBlockedData>,
  companyBlockedDates: Set<string>,
  companyBlockedRanges: Array<{ start: Date; end: Date; reason?: string }>,
  teamMemberIds: string[]
): void => {
  bookings.forEach((booking) => {
    if (booking.resourcePlan?.some((entry: any) => entry.days?.length)) {
      for (const occupancy of bookingCalendarOccupancies(booking)) {
        if (!teamMemberIdsSet.has(occupancy.userId)) continue;
        memberBlocksMap.get(occupancy.userId)?.blockedRanges.push({
          // Scheduler ranges have inclusive ends; calendar occupancies are exclusive.
          start: occupancy.startAt, end: new Date(occupancy.endAt.getTime() - 1), reason: 'booking',
        });
      }
      return;
    }
    // Determine which team members are affected by this booking
    const affectedMembers = new Set<string>();

    const hasAssignedMembers =
      booking.assignedTeamMembers && booking.assignedTeamMembers.length > 0;

    // If booking has assignedTeamMembers, use those
    if (hasAssignedMembers) {
      booking.assignedTeamMembers.forEach((memberId: any) => {
        const id = memberId.toString();
        if (teamMemberIdsSet.has(id)) {
          affectedMembers.add(id);
        }
      });
    } else {
      // Legacy bookings without assignedTeamMembers: fall back to professional/project data
      if (booking.professional) {
        const profId = booking.professional.toString();
        if (teamMemberIdsSet.has(profId)) {
          affectedMembers.add(profId);
        }
      }

      // If booking is for this project, assume all team members were involved (legacy)
      if (booking.project?.toString() === projectId?.toString()) {
        teamMemberIds.forEach((id) => affectedMembers.add(id));
      }
    }

    // Add blocks only to affected members
    affectedMembers.forEach((memberId) => {
      let memberData = memberBlocksMap.get(memberId);
      if (!memberData) {
        memberData = {
          blockedDates: new Set<string>(companyBlockedDates),
          blockedRanges: [...companyBlockedRanges],
        };
        memberBlocksMap.set(memberId, memberData);
      }

      // Block the execution period
      if (booking.scheduledStartDate && booking.scheduledExecutionEndDate) {
        memberData.blockedRanges.push({
          start: new Date(booking.scheduledStartDate),
          end: new Date(booking.scheduledExecutionEndDate),
          reason: "booking",
        });
      }

      // Block the buffer period (if exists)
      if (booking.scheduledBufferStartDate && booking.scheduledBufferEndDate && booking.scheduledExecutionEndDate) {
        memberData.blockedRanges.push({
          start: new Date(booking.scheduledBufferStartDate),
          end: new Date(booking.scheduledBufferEndDate),
          reason: "booking-buffer",
        });
      }
    });
  });
};

/**
 * Build blocked data per individual team member for multi-resource availability.
 * Returns a Map keyed by member ID with each member's blocked dates and ranges.
 * Composes collectCompanyBlocks, collectTeamMemberBlocks, and assignBookingBlocks.
 * Exported for the planning board's hour-mode attendance checks.
 */
export const buildPerMemberBlockedData = async (
  project: any,
  professional: any,
  timeZone: string,
  customerBlocks?: CustomerBlocks,
  excludeBookingId?: string
): Promise<PerMemberBlockedData> => {
  const perMemberData: PerMemberBlockedData = new Map();

  // Normalize all resource IDs to strings up-front using a Set for O(1) lookups
  const teamMemberIds = getOrderedResourceIds(project.resources);
  const teamMemberIdsSet = new Set<string>(teamMemberIds);

  // Step 1: Collect company-level blocks (including customer blocks)
  const { companyBlockedDates, companyBlockedRanges } = collectCompanyBlocks(
    professional,
    timeZone,
    customerBlocks
  );

  // Step 2: Collect team member personal blocks
  const memberBlocksMap = await collectTeamMemberBlocks(
    teamMemberIds,
    companyBlockedDates,
    companyBlockedRanges,
    timeZone
  );

  // Step 3: Fetch and process bookings
  const teamMemberObjectIds = toValidObjectIds(teamMemberIds);
  const bookingFilter: any = {
    status: { $nin: ["completed", "cancelled", "refunded"] },
    scheduledStartDate: { $exists: true, $ne: null },
    $or: [{ project: project._id }],
    $and: [
      {
        $or: [
          { scheduledBufferEndDate: { $exists: true, $ne: null } },
          { scheduledExecutionEndDate: { $exists: true, $ne: null } },
        ],
      },
    ],
  };

  // An unpaid schedule hold stops blocking once its lease expires.
  bookingFilter.$and.push(activeScheduleHoldClause());
  if (excludeBookingId && mongoose.isValidObjectId(excludeBookingId)) {
    bookingFilter._id = { $ne: new mongoose.Types.ObjectId(excludeBookingId) };
  }

  // Only add team member filters if we have valid ObjectIds
  if (teamMemberObjectIds.length > 0) {
    bookingFilter.$or.push(
      { assignedTeamMembers: { $in: teamMemberObjectIds } },
      { 'resourcePlan.resourceId': { $in: teamMemberObjectIds } },
      { professional: { $in: teamMemberObjectIds } }
    );
  }

  const bookings = await Booking.find(bookingFilter).select(
    "scheduledStartDate scheduledExecutionEndDate scheduledBufferStartDate scheduledBufferEndDate scheduledBufferUnit assignedTeamMembers professional project status resourcePlan"
  );

  // Step 4: Assign booking blocks to affected members
  assignBookingBlocks(
    bookings,
    teamMemberIdsSet,
    project._id,
    memberBlocksMap,
    companyBlockedDates,
    companyBlockedRanges,
    teamMemberIds
  );

  // Step 4b: Add each member's own support/Meeting/legacy-request intervals.
  // Batched once; intervals are attached only to the members they belong to.
  if (teamMemberIds.length > 0) {
    const sharedBusy = await loadSharedCalendarBusy(teamMemberIds, { excludeBookingId });
    for (const memberId of teamMemberIds) {
      const intervals = sharedBusy.byUser.get(memberId) || [];
      if (intervals.length === 0) continue;
      let memberData = memberBlocksMap.get(memberId);
      if (!memberData) {
        memberData = {
          blockedDates: new Set<string>(companyBlockedDates),
          blockedRanges: [...companyBlockedRanges],
        };
        memberBlocksMap.set(memberId, memberData);
      }
      for (const interval of intervals) {
        memberData.blockedRanges.push({
          start: new Date(interval.start),
          end: new Date(interval.end),
          reason: "shared-calendar",
        });
      }
    }
  }

  // Step 5: Ensure all team members have entries and populate perMemberData
  teamMemberIds.forEach((memberId) => {
    if (!memberBlocksMap.has(memberId)) {
      memberBlocksMap.set(memberId, {
        blockedDates: new Set<string>(companyBlockedDates),
        blockedRanges: [...companyBlockedRanges],
      });
    }
    perMemberData.set(memberId, memberBlocksMap.get(memberId)!);
  });

  return perMemberData;
};

/**
 * Check if a specific member is blocked on a given day.
 */
const isMemberDayBlocked = (
  memberData: MemberBlockedData,
  availability: Record<string, any>,
  zonedDate: Date,
  timeZone: string
): boolean => {
  const dateKey = formatDateKey(zonedDate);
  if (memberData.blockedDates.has(dateKey)) return true;
  if (!isWorkingDay(availability, zonedDate)) return true;

  const workingRange = getWorkingRangeUtc(availability, zonedDate, timeZone);
  if (!workingRange) return true;
  // A working schedule shorter than MIN_FREE_HOURS_FOR_DAY_AVAILABILITY can
  // never leave enough free time, even with nothing booked or blocked.
  if (isDayBlockedByCoveredMinutes(0, getWorkingRangeMinutes(workingRange))) return true;

  const dayStartUtc = fromZonedTime(startOfDayZoned(zonedDate), timeZone);
  const dayEndUtc = fromZonedTime(addDaysZoned(startOfDayZoned(zonedDate), 1), timeZone);

  const intervals = memberData.blockedRanges
    .map((range) => {
      const rangeEnd = normalizeRangeEndInclusive(range.end, timeZone);
      if (rangeEnd <= dayStartUtc || range.start >= dayEndUtc) {
        return null;
      }
      const start = range.start > dayStartUtc ? range.start : dayStartUtc;
      const end = rangeEnd < dayEndUtc ? rangeEnd : dayEndUtc;
      return { start, end };
    })
    .filter(Boolean) as Array<{ start: Date; end: Date }>;

  if (intervals.length === 0) return false;

  const clamped = intervals
    .map((interval) => {
      const start = Math.max(interval.start.getTime(), workingRange.startUtc.getTime());
      const end = Math.min(interval.end.getTime(), workingRange.endUtc.getTime());
      return { start, end };
    })
    .filter((interval) => interval.end > interval.start)
    .sort((a, b) => a.start - b.start);

  if (clamped.length === 0) return false;

  let totalMinutes = 0;
  let currentStart = clamped[0].start;
  let currentEnd = clamped[0].end;

  for (let i = 1; i < clamped.length; i++) {
    const interval = clamped[i];
    if (interval.start <= currentEnd) {
      currentEnd = Math.max(currentEnd, interval.end);
    } else {
      totalMinutes += (currentEnd - currentStart) / (1000 * 60);
      currentStart = interval.start;
      currentEnd = interval.end;
    }
  }

  totalMinutes += (currentEnd - currentStart) / (1000 * 60);
  return isDayBlockedByCoveredMinutes(totalMinutes, getWorkingRangeMinutes(workingRange));
};

/**
 * Count how many resources are available for a given day.
 */
const countAvailableResourcesForDay = (
  perMemberBlocked: PerMemberBlockedData,
  availability: Record<string, any>,
  zonedDate: Date,
  timeZone: string
): number => {
  let count = 0;
  perMemberBlocked.forEach((memberData) => {
    if (!isMemberDayBlocked(memberData, availability, zonedDate, timeZone)) {
      count++;
    }
  });
  return count;
};

export type PerResourceBlockedDays = Map<string, Set<string>>;

export const buildPerResourceBlockedDays = async (
  project: any,
  professional: any,
  resourceIds: string[],
  windowFrom: Date,
  windowTo: Date,
  timeZone: string,
  excludeBookingId?: string,
  customerBlocks?: CustomerBlocks
): Promise<PerResourceBlockedDays> => {
  const result: PerResourceBlockedDays = new Map();

  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const id of resourceIds) {
    if (!id) continue;
    const idStr = typeof id === 'string' ? id : String(id);
    if (!mongoose.isValidObjectId(idStr)) continue;
    if (seen.has(idStr)) continue;
    seen.add(idStr);
    orderedIds.push(idStr);
  }

  if (orderedIds.length === 0) {
    return result;
  }

  const availability = resolveAvailability(
    professional?.companyAvailability || professional?.availability
  );

  const { companyBlockedDates, companyBlockedRanges } = collectCompanyBlocks(
    professional,
    timeZone,
    customerBlocks
  );

  const memberBlocksMap = await collectTeamMemberBlocks(
    orderedIds,
    companyBlockedDates,
    companyBlockedRanges,
    timeZone
  );

  for (const id of orderedIds) {
    if (!memberBlocksMap.has(id)) {
      memberBlocksMap.set(id, {
        blockedDates: new Set<string>(companyBlockedDates),
        blockedRanges: [...companyBlockedRanges],
      });
    }
  }

  const resourceObjectIds = toValidObjectIds(orderedIds);
  const bookingFilter: any = {
    status: { $nin: ['completed', 'cancelled', 'refunded'] },
    scheduledStartDate: { $exists: true, $ne: null, $lte: windowTo },
    $and: [
      {
        $or: [
          { scheduledBufferEndDate: { $gte: windowFrom } },
          { scheduledExecutionEndDate: { $gte: windowFrom } },
        ],
      },
    ],
    $or: [
      { assignedTeamMembers: { $in: resourceObjectIds } },
      { 'resourcePlan.resourceId': { $in: resourceObjectIds } },
      { professional: { $in: resourceObjectIds } },
    ],
  };

  // An unpaid schedule hold stops blocking once its lease expires.
  bookingFilter.$and.push(activeScheduleHoldClause());
  if (excludeBookingId && mongoose.isValidObjectId(excludeBookingId)) {
    bookingFilter._id = { $ne: new mongoose.Types.ObjectId(excludeBookingId) };
  }

  const bookings = await Booking.find(bookingFilter).select(
    'scheduledStartDate scheduledExecutionEndDate scheduledBufferStartDate scheduledBufferEndDate assignedTeamMembers professional resourcePlan'
  );

  const resourceIdSet = new Set<string>(orderedIds);

  bookings.forEach((booking: any) => {
    if (booking.resourcePlan?.some((entry: any) => entry.days?.length)) {
      for (const occupancy of bookingCalendarOccupancies(booking)) {
        memberBlocksMap.get(occupancy.userId)?.blockedRanges.push({
          // Scheduler ranges have inclusive ends; calendar occupancies are exclusive.
          start: occupancy.startAt, end: new Date(occupancy.endAt.getTime() - 1), reason: 'booking',
        });
      }
      return;
    }

    const affected = new Set<string>();
    if (Array.isArray(booking.assignedTeamMembers) && booking.assignedTeamMembers.length > 0) {
      booking.assignedTeamMembers.forEach((m: any) => {
        const id = (m?._id || m)?.toString?.();
        if (id && resourceIdSet.has(id)) affected.add(id);
      });
    }
    const profId = (booking.professional?._id || booking.professional)?.toString?.();
    if (profId && resourceIdSet.has(profId)) affected.add(profId);

    affected.forEach((rid) => {
      const memberData = memberBlocksMap.get(rid);
      if (!memberData) return;

      if (booking.scheduledStartDate && booking.scheduledExecutionEndDate) {
        memberData.blockedRanges.push({
          start: new Date(booking.scheduledStartDate),
          end: new Date(booking.scheduledExecutionEndDate),
          reason: 'booking',
        });
      }
      if (booking.scheduledBufferStartDate && booking.scheduledBufferEndDate) {
        memberData.blockedRanges.push({
          start: new Date(booking.scheduledBufferStartDate),
          end: new Date(booking.scheduledBufferEndDate),
          reason: 'booking-buffer',
        });
      }
    });
  });

  for (const id of orderedIds) {
    result.set(id, new Set<string>());
  }

  const fromZoned = startOfDayZoned(toZonedTime(windowFrom, timeZone));
  const toZoned = startOfDayZoned(toZonedTime(windowTo, timeZone));

  for (const id of orderedIds) {
    const memberData = memberBlocksMap.get(id);
    const blockedSet = result.get(id)!;
    if (!memberData) continue;
    let cursor = fromZoned;
    let iterations = 0;
    const maxIterations = 366 * 2;
    while (cursor <= toZoned && iterations < maxIterations) {
      iterations++;
      if (isMemberDayBlocked(memberData, availability, cursor, timeZone)) {
        blockedSet.add(formatDateKey(cursor));
      }
      cursor = addDaysZoned(cursor, 1);
    }
  }

  return result;
};

/**
 * Check if a time range overlaps with any blocked ranges for a member.
 */
const memberTimeOverlapsRanges = (
  memberData: MemberBlockedData,
  startUtc: Date,
  endUtc: Date,
  timeZone: string
): boolean => {
  return memberData.blockedRanges.some((range) => {
    const rangeEnd = normalizeRangeEndInclusive(range.end, timeZone);
    return startUtc < rangeEnd && endUtc > range.start;
  });
};

/**
 * Count how many resources are available during a specific time window (hours mode).
 */
const countAvailableResourcesForWindow = (
  perMemberBlocked: PerMemberBlockedData,
  availability: Record<string, any>,
  startUtc: Date,
  endUtc: Date,
  timeZone: string
): number => {
  let count = 0;
  const startZoned = toZonedTime(startUtc, timeZone);

  perMemberBlocked.forEach((memberData) => {
    // Check if it's a working day
    if (!isWorkingDay(availability, startZoned)) return;

    // Check if date is blocked
    const dateKey = formatDateKey(startZoned);
    if (memberData.blockedDates.has(dateKey)) return;

    // Check if window overlaps with blocked ranges
    if (!memberTimeOverlapsRanges(memberData, startUtc, endUtc, timeZone)) {
      count++;
    }
  });

  return count;
};

/**
 * Check if a specific member is available during a time window.
 * Exported for the planning board's hour-mode attendance checks.
 */
export const isMemberAvailableForWindow = (
  memberData: MemberBlockedData | undefined,
  availability: Record<string, any>,
  startUtc: Date,
  endUtc: Date,
  timeZone: string
): boolean => {
  if (!memberData) return false;
  const startZoned = toZonedTime(startUtc, timeZone);

  if (!isWorkingDay(availability, startZoned)) return false;

  const dateKey = formatDateKey(startZoned);
  if (memberData.blockedDates.has(dateKey)) return false;

  return !memberTimeOverlapsRanges(memberData, startUtc, endUtc, timeZone);
};

type DaysOverlapResult = {
  overlapPercentage: number;
  canComplete: boolean;
};

/**
 * Compute overlap percentage for days mode with an optional throughput cap.
 * Overlap is measured against required execution days. Completion is only
 * possible if enough fully-available days are found within the evaluated window.
 * When no cap is provided, we evaluate up to a generous safety ceiling.
 */
const computeDaysOverlapPercentage = (
  perMemberBlocked: PerMemberBlockedData,
  availability: Record<string, any>,
  startZoned: Date,
  executionDays: number,
  memberIds: string[],
  timeZone: string,
  maxThroughputDays?: number
): DaysOverlapResult => {
  if (executionDays <= 0) {
    return { overlapPercentage: 100, canComplete: true };
  }

  let availableDays = 0;
  let workingDays = 0;
  let cursor = startZoned;
  const workingDayCap =
    typeof maxThroughputDays === 'number'
      ? Math.max(executionDays, maxThroughputDays)
      : Number.POSITIVE_INFINITY;
  const maxIterations = 366 * 5; // Guard against infinite loops without capping throughput
  let iterations = 0;

  while (
    iterations < maxIterations &&
    availableDays < executionDays &&
    workingDays < workingDayCap
  ) {
    checkScheduleWork();
    iterations++;
    if (isWorkingDay(availability, cursor)) {
      workingDays++;
      const allAvailable = memberIds.every((memberId) => {
        const memberData = perMemberBlocked.get(memberId);
        return memberData
          ? !isMemberDayBlocked(memberData, availability, cursor, timeZone)
          : false;
      });
      if (allAvailable) {
        availableDays++;
      }
    }
    cursor = addDaysZoned(cursor, 1);
  }

  return {
    overlapPercentage: (availableDays / executionDays) * 100,
    canComplete: availableDays >= executionDays,
  };
};

const getRequiredOverlapPercentage = (resourcePolicy: ResourcePolicy): number =>
  resourcePolicy.minResources <= 1 ? 100 : resourcePolicy.minOverlapPercentage;

const binomial = (n: number, k: number): number => {
  if (k < 0 || k > n) return 0;
  if (k === 0 || k === n) return 1;
  if (k > n - k) k = n - k;

  let result = 1;
  for (let i = 0; i < k; i++) {
    result = (result * (n - i)) / (i + 1);
    if (result > Number.MAX_SAFE_INTEGER) return Infinity;
  }
  return Math.round(result);
};

const DEFAULT_MAX_COMBINATIONS = 10000;

const forEachSubset = (
  resourceIds: string[],
  subsetSize: number,
  callback: (subset: string[]) => boolean,
  maxIterations: number = DEFAULT_MAX_COMBINATIONS
): boolean => {
  if (subsetSize <= 0 || resourceIds.length < subsetSize) {
    return false;
  }

  const totalCombinations = binomial(resourceIds.length, subsetSize);
  if (totalCombinations > maxIterations) {
    console.warn(
      `forEachSubset: combination count (${totalCombinations}) exceeds maxIterations (${maxIterations}). ` +
        `Aborting enumeration to prevent combinatorial explosion.`
    );
    return false;
  }

  const subset: string[] = [];
  const maxStart = resourceIds.length;
  let iterationCount = 0;

  const walk = (startIndex: number): boolean => {
    if (subset.length === subsetSize) {
      checkScheduleWork();
      iterationCount++;
      if (iterationCount > maxIterations) {
        return false;
      }
      return callback([...subset]);
    }

    const remainingNeeded = subsetSize - subset.length;
    for (let i = startIndex; i <= maxStart - remainingNeeded; i++) {
      subset.push(resourceIds[i]);
      if (walk(i + 1)) {
        return true;
      }
      subset.pop();
    }

    return false;
  };

  return walk(0);
};

export type DayAssignment = {
  dayKey: string;
  zonedDay: Date;
  resourceIds: string[];
};

export type CoveringAssignment = {
  assignment: DayAssignment[];
  endZonedDay: Date;
  assignedResourceIds: string[];
};

/**
 * Resources available on a zoned day (day-mode), in pool order.
 */
const getAvailableMembersForZonedDay = (
  perMemberBlocked: PerMemberBlockedData,
  availability: Record<string, any>,
  zonedDay: Date,
  timeZone: string,
  resourceIds: string[]
): string[] => {
  if (!isWorkingDay(availability, zonedDay)) return [];
  return resourceIds.filter((id) => {
    const memberData = perMemberBlocked.get(id);
    return memberData ? !isMemberDayBlocked(memberData, availability, zonedDay, timeZone) : false;
  });
};

/**
 * Per-day resource planning walk (client bug list #22a/#22b, day-mode).
 *
 * Covers `executionDays` working days starting at `startZoned`, choosing for
 * every day whichever assigned resources are available that day, so the
 * execution finishes as early as possible (e.g. Michal on 6 Nov instead of
 * prolonging the booking until Mo is back on 16 Nov).
 *
 * Staffing follows the client's minimum-execution rule: one resource works
 * every execution day ("full time") and the other (minResources - 1) slots
 * are staffed on ceil(executionDays * overlap%) days, i.e.
 *   executionDays + executionDays * (minResources - 1) * overlap%
 * resource-days in total. Team days are taken as early as possible; once the
 * overlap quota is met the remaining days need a single resource. A day with
 * fewer than minResources available can only be a single-resource day while
 * the (executionDays - overlap days) budget lasts; otherwise it is skipped.
 * The walk is greedy and finishes on the earliest possible day.
 *
 * Continuity is preferred: the previous day's lead (and team) is kept when
 * available, otherwise resources are taken in pool order (professional first).
 *
 * Returns the per-day assignment plus the union of resources used, or null
 * when the window cannot be covered within the iteration cap.
 */
export const findCoveringAssignmentForDays = ({
  perMemberBlocked,
  availability,
  startZoned,
  executionDays,
  minResources,
  minOverlapPercentage,
  resourceIds,
  timeZone,
  maxIterations = 366 * 2,
}: {
  perMemberBlocked: PerMemberBlockedData;
  availability: Record<string, any>;
  startZoned: Date;
  executionDays: number;
  minResources: number;
  minOverlapPercentage: number;
  resourceIds: string[];
  timeZone: string;
  maxIterations?: number;
}): CoveringAssignment | null => {
  if (!Number.isFinite(executionDays) || executionDays <= 0) return null;
  if (!Number.isFinite(minResources) || minResources <= 0) return null;
  if (!Array.isArray(resourceIds) || resourceIds.length === 0) return null;

  const overlap = minResources <= 1 ? 100 : Math.min(Math.max(minOverlapPercentage, 0), 100);
  // Days that need the full team (minResources); the rest need one resource.
  const requiredTeamDays = minResources <= 1
    ? 0
    : Math.min(executionDays, Math.ceil((executionDays * overlap) / 100));
  const allowedSoloDays = minResources <= 1 ? executionDays : executionDays - requiredTeamDays;
  let teamDaysUsed = 0;
  let soloDaysUsed = 0;

  const assignment: DayAssignment[] = [];
  let previousLead: string | null = null;
  let previousOthers: string[] = [];
  let cursor = startZoned;
  let iterations = 0;

  while (assignment.length < executionDays && iterations < maxIterations) {
    checkScheduleWork();
    iterations++;
    const available = getAvailableMembersForZonedDay(
      perMemberBlocked,
      availability,
      cursor,
      timeZone,
      resourceIds
    );

    let teamSize = 0;
    if (available.length >= minResources && teamDaysUsed < requiredTeamDays) {
      teamSize = minResources;
      teamDaysUsed++;
    } else if (available.length >= 1 && soloDaysUsed < allowedSoloDays) {
      teamSize = 1;
      soloDaysUsed++;
    }

    if (teamSize > 0) {
      const lead: string = previousLead && available.includes(previousLead) ? previousLead : available[0];
      const subset: string[] = [lead];
      for (const id of [...previousOthers, ...available]) {
        if (subset.length >= teamSize) break;
        if (available.includes(id) && !subset.includes(id)) subset.push(id);
      }
      previousLead = lead;
      if (subset.length > 1) previousOthers = subset.slice(1);
      assignment.push({ dayKey: formatDateKey(cursor), zonedDay: cursor, resourceIds: subset });
    }
    cursor = addDaysZoned(cursor, 1);
  }

  if (assignment.length < executionDays) return null;
  const assignedResourceIds = resourceIds.filter((id) =>
    assignment.some((day) => day.resourceIds.includes(id))
  );
  return { assignment, endZonedDay: assignment[assignment.length - 1].zonedDay, assignedResourceIds };
};

/**
 * Hour-mode attendance (client bug list #24a/#24b): the attending resources
 * are the first `minResources` assigned resources (pool order, professional
 * first) that are free for the WHOLE execution window and its buffer.
 *
 * An hour booking blocks each attendee's calendar for the full window, so a
 * partially busy resource can never attend (that is a double booking); the
 * day-mode overlap percentage therefore does not apply to an hour window.
 * A busy professional is simply replaced by free employees, and a resource
 * that is not needed to reach the minimum is not blocked at all.
 */
/** Exported for tests. */
export const findFirstEligibleSubsetForHours = (
  perMemberBlocked: PerMemberBlockedData,
  availability: Record<string, any>,
  startUtc: Date,
  endUtc: Date,
  resourcePolicy: ResourcePolicy,
  resourceIds: string[],
  timeZone: string,
  bufferStartUtc?: Date,
  bufferEndUtc?: Date
): string[] | null => {
  const needed = Math.max(1, resourcePolicy.minResources);
  const attending: string[] = [];
  for (const id of resourceIds) {
    if (attending.length >= needed) break;
    checkScheduleWork();
    const memberData = perMemberBlocked.get(id);
    if (!isMemberAvailableForWindow(memberData, availability, startUtc, endUtc, timeZone)) continue;
    if (bufferStartUtc && bufferEndUtc && bufferEndUtc > bufferStartUtc) {
      // Every local date the buffer touches (end exclusive), not only its
      // endpoints: a multi-day buffer can hide a personal absence in between.
      const lastBufferKey = formatDateKey(toZonedTime(new Date(bufferEndUtc.getTime() - 1), timeZone));
      let bufferDay = startOfDayZoned(toZonedTime(bufferStartUtc, timeZone));
      let bufferDayBlocked = false;
      // No fixed cap: a long day buffer spans more than 400 dates. The walk
      // ends at lastBufferKey; a step that does not advance is treated as
      // blocked instead of looping.
      for (let key = formatDateKey(bufferDay); ; ) {
        if (memberData!.blockedDates.has(key)) { bufferDayBlocked = true; break; }
        if (key >= lastBufferKey) break;
        bufferDay = addDaysZoned(bufferDay, 1);
        const nextKey = formatDateKey(bufferDay);
        if (nextKey <= key) { bufferDayBlocked = true; break; }
        key = nextKey;
      }
      if (bufferDayBlocked) continue;
      if (memberTimeOverlapsRanges(memberData!, bufferStartUtc, bufferEndUtc, timeZone)) continue;
    }
    attending.push(id);
  }
  return attending.length >= needed ? attending : null;
};

const computeBestOverlapPercentageForDays = (
  perMemberBlocked: PerMemberBlockedData,
  availability: Record<string, any>,
  startZoned: Date,
  executionDays: number,
  resourcePolicy: ResourcePolicy,
  resourceIds: string[],
  timeZone: string
): number => {
  let bestOverlap = 0;

  forEachSubset(resourceIds, resourcePolicy.minResources, (subset) => {
    const { overlapPercentage } = computeDaysOverlapPercentage(
      perMemberBlocked,
      availability,
      startZoned,
      executionDays,
      subset,
      timeZone
    );
    if (overlapPercentage > bestOverlap) {
      bestOverlap = overlapPercentage;
    }
    return false;
  });

  return bestOverlap;
};

/**
 * Get resource policy from project with defaults applied.
 * totalResources is the count of validated resources in the project.
 */
export const getResourcePolicy = (project: any): ResourcePolicy => {
  const totalResources = getOrderedResourceIds(project.resources).length;
  const minResources = Math.min(
    Math.max(project.minResources || 1, 1),
    totalResources || 1
  );
  const minOverlapPercentage = Math.min(
    Math.max(project.minOverlapPercentage ?? DEFAULT_MIN_OVERLAP_PERCENTAGE, 10),
    100
  );

  return { minResources, minOverlapPercentage, totalResources };
};

/**
 * Check if resource-based availability should be used (any resources present).
 */
const isMultiResourceMode = (project: any): boolean => {
  const { totalResources } = getResourcePolicy(project);
  return totalResources > 0;
};

/**
 * Client bug list #23b/c (hour mode): a wall-clock time picked by the customer
 * ("14:00") must become a UTC instant in the professional's real zone.
 * `businessInfo.timezone` is the authority, but nothing in the product writes
 * it today, so most rows persist the schema default `'UTC'`. A stored `'UTC'`
 * is therefore treated as unset (none of the mapped business countries
 * BE/NL/LU/FR/DE observes UTC, so no genuine-UTC pro is mis-zoned; unmapped
 * countries still resolve to UTC below). Without this, converting in UTC
 * silently stores wall-as-UTC and every consumer renders +offset (14:00 shows
 * as 15:00 in Brussels). The same engine path serves booking creation and
 * rescheduling, hence the same +1h after a reschedule to 12:00.
 *
 * Resolve the effective scheduling zone in this single place: a real stored
 * professional zone, then an explicitly passed request zone, then the
 * business-country primary zone, then UTC as a last resort. Callers must
 * never add their own compensating offsets.
 */
/** Last-resort scheduling zone (platform home market, Belgium). */
export const DEFAULT_SCHEDULE_TIME_ZONE = 'Europe/Brussels';

export const isValidScheduleTimeZone = (value: unknown): value is string => {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
};

// Country mapping lives in hourScheduleRepair (kept light: no model imports).
export { BUSINESS_COUNTRY_PRIMARY_TIMEZONES, primaryTimeZoneForCountry } from "./hourScheduleRepair";

export const resolveEffectiveScheduleTimeZone = (
  professional:
    | {
        businessInfo?: {
          timezone?: string | null;
          country?: string | null;
        } | null;
      }
    | null
    | undefined,
  requestTimeZone?: unknown
): string => {
  const stored = professional?.businessInfo?.timezone;
  // A stored 'UTC' is the untouched schema default, not evidence of a London
  // professional: fall through to the request zone, then the country zone.
  if (isValidScheduleTimeZone(stored) && (stored as string).trim().toUpperCase() !== 'UTC') {
    return (stored as string).trim();
  }
  // A request zone of 'UTC' is the same untouched default echoed back by a
  // client (or a legacy booking's recorded zone), never a real wall clock.
  if (isValidScheduleTimeZone(requestTimeZone) && (requestTimeZone as string).trim().toUpperCase() !== 'UTC') {
    return (requestTimeZone as string).trim();
  }
  const mapped = primaryTimeZoneForCountry(professional?.businessInfo?.country);
  if (mapped) return mapped;
  // FT3.2 #23b/c: nothing in the product writes businessInfo.timezone and the
  // business country is free text ("België", "Belgie", ...). Falling back to
  // UTC stored a 14:00 Brussels booking as 14:00Z, which every calendar then
  // rendered at 15:00 (16:00 in summer). The platform's home market zone is
  // the safe last resort.
  return DEFAULT_SCHEDULE_TIME_ZONE;
};

const loadProjectAndProfessional = async (projectId: string) => {
  const project = await Project.findOne({
    _id: projectId,
    status: "published",
  }).lean();

  if (!project) {
    return { project: null, professional: null };
  }

  // NOTE: lean on purpose. A full document would materialize the schema
  // default `businessInfo.timezone: 'UTC'`, hiding a missing zone from
  // resolveEffectiveScheduleTimeZone (client bug list #23b/c).
  const professional = await User.findById(project.professionalId)
    .select(
      "companyAvailability availability companyBlockedDates companyBlockedRanges businessInfo.timezone businessInfo.country"
    )
    .lean();

  return { project, professional: professional || null };
};

/**
 * Renovation intake as a schedule: the intake team attends together for the
 * package's intake duration + intake buffer, after the intake lead time.
 */
const toIntakeProject = (project: any, resources: mongoose.Types.ObjectId[]) => ({
  ...project,
  resources: resources.map(String),
  minResources: resources.length,
  minOverlapPercentage: 100,
});

/**
 * Project and professional to plan with. With `intake`, the project becomes
 * its renovation intake (see toIntakeProject) and the intake durations
 * replace the package's; null project when there is no intake to plan.
 */
const loadScheduleSubject = async (projectId: string, subprojectIndex?: number, intake?: boolean) => {
  const loaded = await loadProjectAndProfessional(projectId);
  if (!intake || !loaded.project) return { ...loaded, intakeOverride: undefined as DurationOverride | undefined };
  const plan = getRenovationIntakePlan(loaded.project, subprojectIndex);
  if (!plan) return { project: null, professional: loaded.professional, intakeOverride: undefined };
  return {
    project: toIntakeProject(loaded.project, plan.resources) as typeof loaded.project,
    professional: loaded.professional,
    intakeOverride: plan.durationOverride as DurationOverride,
  };
};

export const getWorkingRangeUtc = (
  availability: Record<string, any>,
  zonedDate: Date,
  timeZone: string
) => {
  const hours = getWorkingHoursForDate(availability, zonedDate);
  if (!hours.available || hours.startMinutes === null || hours.endMinutes === null) {
    return null;
  }

  const startZoned = buildZonedTime(zonedDate, hours.startMinutes);
  const endZoned = buildZonedTime(zonedDate, hours.endMinutes);
  const startUtc = fromZonedTime(startZoned, timeZone);
  const endUtc = fromZonedTime(endZoned, timeZone);
  if (endUtc <= startUtc) return null;
  return { startUtc, endUtc };
};

/** Length of a working range (from getWorkingRangeUtc) in minutes. */
export const getWorkingRangeMinutes = (workingRange: { startUtc: Date; endUtc: Date }) =>
  (workingRange.endUtc.getTime() - workingRange.startUtc.getTime()) / (1000 * 60);

/**
 * Day-mode availability for a day with nothing booked or blocked: false for
 * non-working days and for working schedules shorter than
 * MIN_FREE_HOURS_FOR_DAY_AVAILABILITY (e.g. Saturday 09:00-11:00).
 */
export const hasMinimumFreeWorkingSchedule = (
  availability: Record<string, any>,
  zonedDate: Date,
  timeZone: string
): boolean => {
  const workingRange = getWorkingRangeUtc(availability, zonedDate, timeZone);
  return Boolean(workingRange) && !isDayBlockedByCoveredMinutes(0, getWorkingRangeMinutes(workingRange!));
};

const isWorkingDay = (availability: Record<string, any>, zonedDate: Date) => {
  const hours = getWorkingHoursForDate(availability, zonedDate);
  return hours.available;
};

/**
 * Check if a day is blocked (strict intersection mode - all resources must be free).
 * This is the original behavior when minResources <= 1.
 * Day-mode callers use the MIN_FREE_HOURS_FOR_DAY_AVAILABILITY rule by default.
 * Pass useLegacyThreshold=true only for the hours-mode buffer accumulation in
 * addWorkingHours, whose behaviour is owned by another workstream.
 */
const isDayBlocked = (
  availability: Record<string, any>,
  zonedDate: Date,
  blockedDates: Set<string>,
  blockedRanges: Array<{ start: Date; end: Date }>,
  timeZone: string,
  useLegacyThreshold = false
) => {
  const dateKey = formatDateKey(zonedDate);
  if (blockedDates.has(dateKey)) return true;
  if (!isWorkingDay(availability, zonedDate)) return true;

  const workingRange = getWorkingRangeUtc(availability, zonedDate, timeZone);
  if (!workingRange) return true;
  // Day-mode rule applies to untouched days too: a schedule shorter than
  // MIN_FREE_HOURS_FOR_DAY_AVAILABILITY is never an available day. The legacy
  // hours-mode buffer accumulation keeps its own threshold unchanged.
  if (!useLegacyThreshold && isDayBlockedByCoveredMinutes(0, getWorkingRangeMinutes(workingRange))) {
    return true;
  }

  const dayStartUtc = fromZonedTime(startOfDayZoned(zonedDate), timeZone);
  const dayEndUtc = fromZonedTime(addDaysZoned(startOfDayZoned(zonedDate), 1), timeZone);

  const intervals = blockedRanges
    .map((range) => {
      const rangeEnd = normalizeRangeEndInclusive(range.end, timeZone);
      if (rangeEnd <= dayStartUtc || range.start >= dayEndUtc) {
        return null;
      }
      const start = range.start > dayStartUtc ? range.start : dayStartUtc;
      const end = rangeEnd < dayEndUtc ? rangeEnd : dayEndUtc;
      return { start, end };
    })
    .filter(Boolean) as Array<{ start: Date; end: Date }>;

  if (intervals.length === 0) return false;

  const clamped = intervals
    .map((interval) => {
      const start = Math.max(interval.start.getTime(), workingRange.startUtc.getTime());
      const end = Math.min(interval.end.getTime(), workingRange.endUtc.getTime());
      return { start, end };
    })
    .filter((interval) => interval.end > interval.start)
    .sort((a, b) => a.start - b.start);

  if (clamped.length === 0) return false;

  let totalMinutes = 0;
  let currentStart = clamped[0].start;
  let currentEnd = clamped[0].end;

  for (let i = 1; i < clamped.length; i++) {
    const interval = clamped[i];
    if (interval.start <= currentEnd) {
      currentEnd = Math.max(currentEnd, interval.end);
    } else {
      totalMinutes += (currentEnd - currentStart) / (1000 * 60);
      currentStart = interval.start;
      currentEnd = interval.end;
    }
  }

  totalMinutes += (currentEnd - currentStart) / (1000 * 60);

  if (useLegacyThreshold) {
    return totalMinutes / 60 >= PARTIAL_BLOCK_THRESHOLD_HOURS;
  }
  return isDayBlockedByCoveredMinutes(totalMinutes, getWorkingRangeMinutes(workingRange));
};

/**
 * Check if a day is blocked in multi-resource mode.
 * A day is blocked if fewer than minResources are available.
 */
const isDayBlockedMultiResource = (
  perMemberBlocked: PerMemberBlockedData,
  availability: Record<string, any>,
  zonedDate: Date,
  minResources: number,
  timeZone: string
): boolean => {
  if (!isWorkingDay(availability, zonedDate)) return true;

  const availableCount = countAvailableResourcesForDay(
    perMemberBlocked,
    availability,
    zonedDate,
    timeZone
  );

  return availableCount < minResources;
};

/**
 * Unified day blocked check that uses multi-resource mode when applicable.
 */
const isDayBlockedWithPolicy = (
  availability: Record<string, any>,
  zonedDate: Date,
  blockedDates: Set<string>,
  blockedRanges: Array<{ start: Date; end: Date }>,
  timeZone: string,
  perMemberBlocked?: PerMemberBlockedData,
  resourcePolicy?: ResourcePolicy
): boolean => {
  // Use multi-resource mode if applicable
  if (
    perMemberBlocked &&
    resourcePolicy &&
    resourcePolicy.totalResources > 0
  ) {
    return isDayBlockedMultiResource(
      perMemberBlocked,
      availability,
      zonedDate,
      resourcePolicy.minResources,
      timeZone
    );
  }

  // Fall back to strict intersection mode
  return isDayBlocked(availability, zonedDate, blockedDates, blockedRanges, timeZone);
};

/**
 * Count how many members from a specific subset are available on a given day.
 */
const countAvailableSubsetMembersForDay = (
  perMemberBlocked: PerMemberBlockedData,
  availability: Record<string, any>,
  zonedDate: Date,
  timeZone: string,
  subset: string[]
): number => {
  let count = 0;
  for (const memberId of subset) {
    const memberData = perMemberBlocked.get(memberId);
    if (memberData && !isMemberDayBlocked(memberData, availability, zonedDate, timeZone)) {
      count++;
    }
  }
  return count;
};

const advanceWorkingDays = (
  startDate: Date,
  workingDays: number,
  availability: Record<string, any>,
  blockedDates: Set<string>,
  blockedRanges: Array<{ start: Date; end: Date }>,
  timeZone: string,
  // Optional multi-resource parameters
  perMemberBlocked?: PerMemberBlockedData,
  resourcePolicy?: ResourcePolicy,
  // Optional: the selected subset of resources for this execution
  selectedSubset?: string[]
) => {
  if (workingDays <= 0) {
    return startDate;
  }

  let cursor = startDate;
  let counted = 0;
  const maxIterations = 366 * 2; // Guard against infinite loops
  let iterations = 0;

  // Calculate allowed solo days based on overlap percentage
  // For example: 75% overlap with 5 days = ceil(5 * 0.75) = 4 overlap days, 1 solo day allowed
  // Solo days are days where at least 1 resource can work alone (not all minResources available)
  let allowedSoloDays = 0;
  let soloDaysUsed = 0;
  const minResources = resourcePolicy?.minResources ?? 1;

  if (
    perMemberBlocked &&
    resourcePolicy &&
    resourcePolicy.totalResources > 0 &&
    selectedSubset &&
    selectedSubset.length > 0 &&
    resourcePolicy.minOverlapPercentage < 100
  ) {
    // Calculate: requiredOverlapDays = ceil(workingDays * overlapPercentage / 100)
    // allowedSoloDays = workingDays - requiredOverlapDays
    const requiredOverlapDays = Math.ceil(
      workingDays * resourcePolicy.minOverlapPercentage / 100
    );
    allowedSoloDays = Math.max(0, workingDays - requiredOverlapDays);

    console.log('[ADVANCE_WORKING_DAYS] Solo day calculation:', {
      workingDays,
      overlapPercentage: resourcePolicy.minOverlapPercentage,
      requiredOverlapDays,
      allowedSoloDays,
      subsetSize: selectedSubset.length,
      minResources,
    });
  }

  while (counted < workingDays && iterations < maxIterations) {
    checkScheduleWork();
    iterations++;

    let dayIsBlocked = false;
    let isSoloDay = false;

    if (
      perMemberBlocked &&
      resourcePolicy &&
      resourcePolicy.totalResources > 0 &&
      selectedSubset &&
      selectedSubset.length > 0
    ) {
      // Multi-resource mode with subset: check availability against the selected subset
      if (!isWorkingDay(availability, cursor)) {
        dayIsBlocked = true;
      } else {
        const availableInSubset = countAvailableSubsetMembersForDay(
          perMemberBlocked,
          availability,
          cursor,
          timeZone,
          selectedSubset
        );

        if (availableInSubset >= minResources) {
          // Full overlap day - all required resources available
          dayIsBlocked = false;
        } else if (availableInSubset >= 1 && soloDaysUsed < allowedSoloDays) {
          // Solo day - at least 1 resource available and we have budget for solo days
          dayIsBlocked = false;
          isSoloDay = true;
        } else {
          // Not enough resources and no solo day budget remaining
          dayIsBlocked = true;
        }
      }
    } else if (perMemberBlocked && resourcePolicy && resourcePolicy.totalResources > 0) {
      // Multi-resource mode without subset: use original logic (minResources check)
      dayIsBlocked = isDayBlockedMultiResource(
        perMemberBlocked,
        availability,
        cursor,
        minResources,
        timeZone
      );
    } else {
      // Single resource mode: use simple block check
      dayIsBlocked = isDayBlocked(availability, cursor, blockedDates, blockedRanges, timeZone);
    }

    if (!dayIsBlocked) {
      counted += 1;
      if (isSoloDay) {
        soloDaysUsed += 1;
      }
      if (counted >= workingDays) {
        if (allowedSoloDays > 0) {
          console.log('[ADVANCE_WORKING_DAYS] Final result:', {
            startDate: formatDateKey(startDate),
            endDate: formatDateKey(cursor),
            totalDaysCounted: counted,
            soloDaysUsed,
            allowedSoloDays,
          });
        }
        return cursor;
      }
    }
    cursor = addDaysZoned(cursor, 1);
  }

  return cursor;
};

/**
 * Count working days between two dates (inclusive) for throughput calculation.
 * Counts all days that are working days based on availability schedule (e.g., Mon-Fri).
 * Does NOT skip blocked days - blocked days still count as time passing (throughput).
 * Only skips weekends and non-working days based on the professional's availability.
 */
const countWorkingDaysBetween = (
  startDate: Date,
  endDate: Date,
  availability: Record<string, any>,
): number => {
  let cursor = startDate;
  let count = 0;
  const maxIterations = 366 * 2; // Guard against infinite loops
  let iterations = 0;

  while (cursor <= endDate && iterations < maxIterations) {
    iterations++;
    // Only check if it's a working day (Mon-Fri based on availability), not if it's blocked
    if (isWorkingDay(availability, cursor)) {
      count++;
    }
    cursor = addDaysZoned(cursor, 1);
  }

  return count;
};

const calculatePrepEnd = (
  preparation: Duration | null,
  availability: Record<string, any>,
  timeZone: string,
  isHoliday: (date: Date) => boolean
) => {
  const zonedNow = toZonedTime(new Date(), timeZone);

  if (!preparation || !preparation.value || preparation.value <= 0) {
    return zonedNow;
  }

  const isWeekend = (date: Date) => {
    const day = date.getUTCDay();
    return day === 0 || day === 6;
  };

  const isPrepWorkingDay = (date: Date) => {
    if (isWeekend(date)) return false;
    if (isHoliday(date)) return false;
    return true;
  };

  if (preparation.unit === "days") {
    let cursor = startOfDayZoned(zonedNow);
    let nowMinutes = zonedNow.getUTCHours() * 60 + zonedNow.getUTCMinutes();
    const todayHours = getPrepHoursForDate(availability, cursor);

    if (!isPrepWorkingDay(cursor)) {
      cursor = addDaysZoned(cursor, 1);
      nowMinutes = 0;
    } else if (todayHours.endMinutes === null) {
      cursor = addDaysZoned(cursor, 1);
      nowMinutes = 0;
    } else if (nowMinutes >= todayHours.endMinutes) {
      cursor = addDaysZoned(cursor, 1);
      nowMinutes = 0;
    }

    let counted = 0;
    let lastPrepDay = cursor;
    const maxIterations = 366 * 2; // Guard against infinite loops (2 years of days)
    let iterations = 0;

    while (counted < preparation.value && iterations < maxIterations) {
      iterations += 1;
      if (isPrepWorkingDay(cursor)) {
        counted += 1;
        lastPrepDay = cursor;
      }
      cursor = addDaysZoned(cursor, 1);
    }

    return addDaysZoned(startOfDayZoned(lastPrepDay), 1);
  }

  let remainingMinutes = preparation.value * 60;
  let cursor = zonedNow;
  const maxIterations = 366 * 2; // Guard against infinite loops
  let iterations = 0;

  while (remainingMinutes > 0 && iterations < maxIterations) {
    iterations += 1;
    const dayStart = startOfDayZoned(cursor);
    if (!isPrepWorkingDay(dayStart)) {
      cursor = addDaysZoned(dayStart, 1);
      continue;
    }

    const hours = getPrepHoursForDate(availability, dayStart);
    if (hours.startMinutes === null || hours.endMinutes === null) {
      cursor = addDaysZoned(dayStart, 1);
      continue;
    }

    let currentMinutes =
      cursor.getUTCHours() * 60 + cursor.getUTCMinutes();
    if (currentMinutes < hours.startMinutes) {
      currentMinutes = hours.startMinutes;
    }
    if (currentMinutes >= hours.endMinutes) {
      cursor = addDaysZoned(dayStart, 1);
      continue;
    }

    const availableMinutes = hours.endMinutes - currentMinutes;
    if (remainingMinutes <= availableMinutes) {
      return buildZonedTime(dayStart, currentMinutes + remainingMinutes);
    }

    remainingMinutes -= availableMinutes;
    cursor = addDaysZoned(dayStart, 1);
  }

  return cursor;
};

const getAvailableSlotsForDate = (
  zonedDate: Date,
  executionHours: number,
  availability: Record<string, any>,
  blockedDates: Set<string>,
  blockedRanges: Array<{ start: Date; end: Date }>,
  timeZone: string,
  notBefore?: Date,
  buffer?: Duration | null,
  perMemberBlocked?: PerMemberBlockedData,
  resourcePolicy?: ResourcePolicy,
  orderedResourceIds?: string[],
  // Blocks the buffer accumulates over. Multi-resource callers pass the
  // company-level blocks: one resource's day off must not push the buffer of
  // a window other resources attend into later days (client bug list #24a).
  bufferBlocked?: { blockedDates: Set<string>; blockedRanges: Array<{ start: Date; end: Date }> }
) => {
  const dateKey = formatDateKey(zonedDate);
  const useResourcePolicy =
    perMemberBlocked &&
    resourcePolicy &&
    orderedResourceIds &&
    orderedResourceIds.length > 0;

  // In strict mode, check if date is fully blocked
  if (!useResourcePolicy && blockedDates.has(dateKey)) return [];

  const hours = getWorkingHoursForDate(availability, zonedDate);
  if (!hours.available || hours.startMinutes === null || hours.endMinutes === null) {
    return [];
  }

  const executionMinutes = executionHours * 60;
  const lastSlotStart = hours.endMinutes - executionMinutes;
  if (lastSlotStart < hours.startMinutes) {
    return [];
  }

  const zonedNow = toZonedTime(new Date(), timeZone);
  const isToday = formatDateKey(zonedNow) === dateKey;
  const nowMinutes =
    zonedNow.getUTCHours() * 60 + zonedNow.getUTCMinutes();

  const notBeforeMinutes =
    notBefore && formatDateKey(notBefore) === dateKey
      ? notBefore.getUTCHours() * 60 + notBefore.getUTCMinutes()
      : null;

  let currentStart = hours.startMinutes;
  if (isToday) {
    currentStart = Math.max(currentStart, nowMinutes);
  }
  if (notBeforeMinutes !== null) {
    currentStart = Math.max(currentStart, notBeforeMinutes);
  }

  const roundToSlot = (minutes: number) => Math.ceil(minutes / 30) * 30;
  currentStart = roundToSlot(currentStart);

  const dayStart = startOfDayZoned(zonedDate);
  const slots: Array<{ startZoned: Date; startTime: string }> = [];

  for (let startMinutes = currentStart; startMinutes <= lastSlotStart; startMinutes += 30) {
    checkScheduleWork();
    const slotStartZoned = buildZonedTime(dayStart, startMinutes);
    const slotStartUtc = fromZonedTime(slotStartZoned, timeZone);
    const slotEndUtc = new Date(slotStartUtc.getTime() + executionMinutes * 60000);

    let bufferStartUtc: Date | undefined;
    let bufferEndUtc: Date | undefined;
    if (buffer && buffer.value > 0) {
      const executionEndZoned = new Date(
        slotStartZoned.getTime() + executionMinutes * 60000
      );
      const bufferStartZoned = getBufferStartZoned(
        executionEndZoned,
        "hours",
        buffer
      );
      const bufferEndZoned = calculateBufferEnd(
        executionEndZoned,
        buffer,
        "hours",
        availability,
        bufferBlocked?.blockedDates ?? blockedDates,
        bufferBlocked?.blockedRanges ?? blockedRanges,
        timeZone
      );

      if (bufferStartZoned && bufferEndZoned > bufferStartZoned) {
        bufferStartUtc = fromZonedTime(bufferStartZoned, timeZone);
        bufferEndUtc = fromZonedTime(bufferEndZoned, timeZone);
      }
    }

    let selectedSubset: string[] | null = null;
    if (useResourcePolicy) {
      // Resource policy mode: find a single subset that covers the execution window
      selectedSubset = findFirstEligibleSubsetForHours(
        perMemberBlocked!,
        availability,
        slotStartUtc,
        slotEndUtc,
        resourcePolicy!,
        orderedResourceIds!,
        timeZone,
        bufferStartUtc,
        bufferEndUtc
      );

      if (!selectedSubset) {
        continue;
      }
    } else {
      // Strict intersection mode: check if window overlaps any blocked ranges
      const overlaps = windowOverlapsRanges(
        slotStartUtc,
        slotEndUtc,
        blockedRanges,
        timeZone
      );

      if (overlaps) {
        continue;
      }
      if (bufferStartUtc && bufferEndUtc) {
        if (windowOverlapsRanges(bufferStartUtc, bufferEndUtc, blockedRanges, timeZone)) {
          continue;
        }
      }
    }

    const timeLabel = formatMinutesToTime(startMinutes);
    slots.push({ startZoned: slotStartZoned, startTime: timeLabel });
  }

  return slots;
};

const getBufferStartZoned = (
  executionEndZoned: Date,
  executionMode: DurationUnit,
  buffer: Duration | null
) => {
  if (!buffer || !buffer.value || buffer.value <= 0) {
    return null;
  }

  if (executionMode === "hours" && buffer.unit === "hours") {
    return executionEndZoned;
  }

  return addDaysZoned(startOfDayZoned(executionEndZoned), 1);
};

const addWorkingHours = (
  startZoned: Date,
  hoursToAdd: number,
  availability: Record<string, any>,
  blockedDates: Set<string>,
  blockedRanges: Array<{ start: Date; end: Date }>,
  timeZone: string
) => {
  let remainingMinutes = hoursToAdd * 60;
  let cursor = startZoned;
  const maxIterations = 366 * 3;
  let iterations = 0;

  while (remainingMinutes > 0 && iterations < maxIterations) {
    iterations += 1;
    const dayStart = startOfDayZoned(cursor);
    // Hours-mode buffer accumulation keeps the legacy absolute threshold.
    if (isDayBlocked(availability, dayStart, blockedDates, blockedRanges, timeZone, true)) {
      cursor = addDaysZoned(dayStart, 1);
      continue;
    }

    const hours = getWorkingHoursForDate(availability, dayStart);
    if (!hours.available || hours.startMinutes === null || hours.endMinutes === null) {
      cursor = addDaysZoned(dayStart, 1);
      continue;
    }

    let currentMinutes = cursor.getUTCHours() * 60 + cursor.getUTCMinutes();
    if (currentMinutes < hours.startMinutes) {
      currentMinutes = hours.startMinutes;
    }
    if (currentMinutes >= hours.endMinutes) {
      cursor = addDaysZoned(dayStart, 1);
      continue;
    }

    const availableMinutes = hours.endMinutes - currentMinutes;
    if (remainingMinutes <= availableMinutes) {
      return buildZonedTime(dayStart, currentMinutes + remainingMinutes);
    }

    remainingMinutes -= availableMinutes;
    cursor = addDaysZoned(dayStart, 1);
  }

  return cursor;
};

const windowOverlapsRanges = (
  windowStartUtc: Date,
  windowEndUtc: Date,
  blockedRanges: Array<{ start: Date; end: Date }>,
  timeZone: string
) => blockedRanges.some((range) => {
  const rangeEnd = normalizeRangeEndInclusive(range.end, timeZone);
  return windowStartUtc < rangeEnd && windowEndUtc > range.start;
});

const calculateBufferEnd = (
  executionEndZoned: Date,
  buffer: Duration | null,
  executionMode: DurationUnit,
  availability: Record<string, any>,
  blockedDates: Set<string>,
  blockedRanges: Array<{ start: Date; end: Date }>,
  timeZone: string
) => {
  if (!buffer || !buffer.value || buffer.value <= 0) {
    return executionEndZoned;
  }

  if (buffer.unit === "hours") {
    const bufferStart = getBufferStartZoned(
      executionEndZoned,
      executionMode,
      buffer
    );
    if (!bufferStart) {
      return executionEndZoned;
    }
    return addWorkingHours(
      bufferStart,
      buffer.value,
      availability,
      blockedDates,
      blockedRanges,
      timeZone
    );
  }

  const bufferStart = getBufferStartZoned(executionEndZoned, executionMode, buffer);
  if (!bufferStart) {
    return executionEndZoned;
  }

  let bufferDays = buffer.value;
  const bufferEndDay = advanceWorkingDays(
    bufferStart,
    Math.ceil(bufferDays),
    availability,
    blockedDates,
    blockedRanges,
    timeZone
  );
  const workingHours = getWorkingHoursForDate(availability, bufferEndDay);
  const endMinutes =
    workingHours.endMinutes ??
    parseTimeToMinutes(DEFAULT_AVAILABILITY.monday.endTime) ??
    1020;
  return buildZonedTime(bufferEndDay, endMinutes);
};

/**
 * The day-mode buffer that follows an execution ending on `executionEndDayKey`
 * (YYYY-MM-DD in the schedule zone), computed exactly like a new booking's
 * window (buildProjectScheduleWindow): the buffer starts the next day and runs
 * for the project's buffer duration in working days. Used when the planning
 * board moves the last execution day, so the execution end never absorbs the
 * buffer and the buffer is kept in its own fields (FT3.2 #22c round 3b).
 * Returns null for hour-mode executions or a project without a buffer.
 */
export const buildDayModeBufferAfterExecution = async ({
  project,
  professional,
  subprojectIndex,
  executionEndDayKey,
  timeZone,
  durationOverride,
  quantity = 1,
  excludeBookingId,
}: {
  project: any;
  professional: any;
  subprojectIndex?: number;
  executionEndDayKey: string;
  timeZone: string;
  durationOverride?: DurationOverride;
  quantity?: number;
  excludeBookingId?: string;
}): Promise<{ scheduledBufferStartDate: Date; scheduledBufferEndDate: Date; scheduledBufferUnit: DurationUnit } | null> => {
  const parts = executionEndDayKey.split("-").map(Number);
  if (parts.length !== 3 || parts.some((part) => !Number.isFinite(part))) return null;
  const availability = resolveAvailability(professional?.companyAvailability);
  const durations = resolveScheduleDurations(project, subprojectIndex, durationOverride, quantity, availability);
  if (!durations?.execution?.value || durations.execution.unit === "hours") return null;
  if (!durations.buffer?.value || durations.buffer.value <= 0) return null;
  const blocked = await buildBlockedData(project, professional, timeZone, undefined, excludeBookingId);
  const executionEndDay = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  const executionEndMinutes =
    getWorkingHoursForDate(availability, executionEndDay).endMinutes ??
    parseTimeToMinutes(DEFAULT_AVAILABILITY.monday.endTime) ??
    1020;
  const executionEndZoned = buildZonedTime(executionEndDay, executionEndMinutes);
  const bufferStartZoned = getBufferStartZoned(executionEndZoned, durations.execution.unit, durations.buffer);
  if (!bufferStartZoned) return null;
  const bufferEndZoned = calculateBufferEnd(
    executionEndZoned,
    durations.buffer,
    durations.execution.unit,
    availability,
    blocked.blockedDates,
    blocked.blockedRanges,
    timeZone,
  );
  return {
    scheduledBufferStartDate: fromZonedTime(bufferStartZoned, timeZone),
    scheduledBufferEndDate: fromZonedTime(bufferEndZoned, timeZone),
    scheduledBufferUnit: durations.buffer.unit,
  };
};

/**
 * Cooperative cancellation and a wall-clock budget for a schedule search.
 * The day search is synchronous CPU work, so a caller's timer alone
 * (Promise.race) cannot stop it.
 * - `signal`: the search yields to the event loop once per searched day
 *   (letting the caller's timer run) and stops at the next day once the
 *   signal is aborted.
 * - `deadlineAt`: a `performance.now()` timestamp. Besides the per-day
 *   checks, the hot subset/overlap/working-day/slot loops check it every
 *   SCHEDULE_WORK_CHECK_INTERVAL iterations, so one multi-resource day (up to
 *   C(n,k) subsets x 1,830 calendar days) cannot run past it even though no
 *   timer can fire during that synchronous work. `performance.now()` is
 *   monotonic and unaffected by a faked or adjusted `Date`.
 * Either option enables the yields and checks. Without options the search
 * runs exactly as before: no yields, no checks.
 */
export type ScheduleSearchOptions = {
  signal?: { readonly aborted: boolean };
  deadlineAt?: number;
};

/** Thrown when a schedule search stops because its signal or deadline ran out. */
export class ScheduleSearchAbortedError extends Error {
  constructor(
    readonly reason: "aborted" | "deadline" = "aborted",
    /** Day offset being searched when it stopped; null before the day loop. */
    readonly dayOffset: number | null = null,
  ) {
    super(reason === "deadline" ? "Schedule search deadline exceeded" : "Schedule search aborted");
    this.name = "ScheduleSearchAbortedError";
  }
}

/** Hot-loop iterations between wall-clock checks (a power of two). */
export const SCHEDULE_WORK_CHECK_INTERVAL = 256;

type ScheduleWorkBudget = {
  signal?: { readonly aborted: boolean };
  deadlineAt?: number;
  dayOffset: number | null;
  ticks: number;
};

/**
 * Budget of the search whose synchronous segment is running right now. It is
 * set only between two awaits of one budgeted search (JavaScript runs one
 * synchronous segment at a time, so no other search can observe it) and is
 * cleared before that search awaits, returns or throws. It stays null for
 * unbudgeted searches, whose hot loops then do one null check and nothing
 * else.
 */
let activeWorkBudget: ScheduleWorkBudget | null = null;

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

const createWorkBudget = (options?: ScheduleSearchOptions): ScheduleWorkBudget | null => {
  const deadlineAt = typeof options?.deadlineAt === "number" && !Number.isNaN(options.deadlineAt)
    ? options.deadlineAt
    : undefined;
  if (!options?.signal && deadlineAt === undefined) return null;
  return { signal: options?.signal, deadlineAt, dayOffset: null, ticks: 0 };
};

const deadlinePassed = (budget: ScheduleWorkBudget) =>
  budget.deadlineAt !== undefined && performance.now() >= budget.deadlineAt;

/** Full check at a yield point: the signal, then the deadline. */
const throwIfWorkBudgetExhausted = (budget: ScheduleWorkBudget | null) => {
  if (!budget) return;
  if (budget.signal?.aborted) throw new ScheduleSearchAbortedError("aborted", budget.dayOffset);
  if (deadlinePassed(budget)) throw new ScheduleSearchAbortedError("deadline", budget.dayOffset);
};

/**
 * Hot-loop check: the wall clock only. A signal cannot change while a
 * synchronous segment runs (its abort needs the event loop), so the signal is
 * read at the yield points.
 */
const checkScheduleWork = () => {
  const budget = activeWorkBudget;
  if (budget === null) return;
  budget.ticks += 1;
  if ((budget.ticks & (SCHEDULE_WORK_CHECK_INTERVAL - 1)) !== 0) return;
  if (deadlinePassed(budget)) throw new ScheduleSearchAbortedError("deadline", budget.dayOffset);
};

/**
 * Build schedule proposals using pre-loaded project and professional data.
 * This avoids N+1 queries when called in bulk.
 * Supports resource policy mode when project has resources.
 * `options.signal` makes the search cooperatively cancellable (see
 * ScheduleSearchOptions); results are unchanged when it is not aborted.
 */
export const buildProjectScheduleProposalsWithData = async (
  project: any,
  professional: any,
  subprojectIndex?: number,
  durationOverride?: DurationOverride,
  excludeBookingId?: string,
  quantity = 1,
  options?: ScheduleSearchOptions,
  requestTimeZone?: unknown
): Promise<ScheduleProposals | null> => {
  if (!project || !professional) {
    return null;
  }
  const workBudget = createWorkBudget(options);
  throwIfWorkBudgetExhausted(workBudget);

  const availability = resolveAvailability(
    professional.companyAvailability
  );
  const durations = resolveScheduleDurations(project, subprojectIndex, durationOverride, quantity, availability);
  if (!durations || !durations.execution?.value) {
    return null;
  }

  const timeZone = resolveEffectiveScheduleTimeZone(professional, requestTimeZone);
  const { isHoliday } = buildHolidayChecker(professional, timeZone);

  // Get resource policy and determine if multi-resource mode is active
  const resourcePolicy = getResourcePolicy(project);
  const useMultiResource = isMultiResourceMode(project);
  const orderedResourceIds = getOrderedResourceIds(project.resources);

  if (orderedResourceIds.length === 0) {
    return null;
  }

  // Build blocked data (merged for strict mode, per-member for multi-resource)
  const { blockedDates, blockedRanges } = await buildBlockedData(
    project,
    professional,
    timeZone,
    undefined,
    excludeBookingId
  );

  throwIfWorkBudgetExhausted(workBudget);

  // Collect company-only blocked dates and ranges for multi-resource start date validation
  // Personal/customer blocks should not veto multi-resource start dates - only company-level blocks should
  const { companyBlockedDates, companyBlockedRanges } = collectCompanyBlocks(professional, timeZone);

  // Debug flag for verbose schedule proposal logging (set via environment variable)
  const enableScheduleDebug = process.env.ENABLE_SCHEDULE_DEBUG === "true";

  // Build per-member blocked data if in multi-resource mode
  let perMemberBlocked: PerMemberBlockedData | undefined;
  if (useMultiResource) {
    perMemberBlocked = await buildPerMemberBlockedData(
      project,
      professional,
      timeZone,
      undefined,
      excludeBookingId
    );
    throwIfWorkBudgetExhausted(workBudget);
  }

  const prepEnd = calculatePrepEnd(
    durations.preparation,
    availability,
    timeZone,
    isHoliday
  );

  const execution = durations.execution;
  const executionMode = execution.unit;
  const searchStart =
    executionMode === "hours" ? prepEnd : startOfDayZoned(prepEnd);
  const maxDays = 180;

  const _debugInfo = {
    subprojectIndex,
    prepEnd: prepEnd.toISOString(),
    searchStart: searchStart.toISOString(),
    preparationDuration: durations.preparation ? `${durations.preparation.value} ${durations.preparation.unit}` : 'none',
    executionDuration: `${execution.value} ${execution.unit}`,
    timeZone,
    useMultiResource,
    resourcePolicy: resourcePolicy ? {
      minResources: resourcePolicy.minResources,
      totalResources: resourcePolicy.totalResources,
      minOverlapPercentage: resourcePolicy.minOverlapPercentage,
    } : null,
    projectId: project._id?.toString(),
  };

  let earliestBookableDate: Date | null = null;
  let earliestProposal: ProposalWindow | undefined;
  let shortestProposal: ProposalWindow | undefined;
  let shortestThroughput: number | null = null;

  try {
  for (let dayOffset = 0; dayOffset <= maxDays; dayOffset += 1) {
    if (workBudget) {
      // Yield once per searched day so a caller's timer can run, then check
      // the signal and deadline. Within the day the hot loops check the
      // deadline themselves (checkScheduleWork via activeWorkBudget).
      activeWorkBudget = null;
      await yieldToEventLoop();
      workBudget.dayOffset = dayOffset;
      throwIfWorkBudgetExhausted(workBudget);
      activeWorkBudget = workBudget;
    }
    const currentDay = addDaysZoned(searchStart, dayOffset);

    if (executionMode === "hours") {
      // Pass multi-resource params to getAvailableSlotsForDate
      const slots = getAvailableSlotsForDate(
        currentDay,
        execution.value,
        availability,
        blockedDates,
        blockedRanges,
        timeZone,
        prepEnd,
        durations.buffer,
        perMemberBlocked,
        useMultiResource ? resourcePolicy : undefined,
        useMultiResource ? orderedResourceIds : undefined,
        useMultiResource ? { blockedDates: companyBlockedDates, blockedRanges: companyBlockedRanges } : undefined
      );

      if (slots.length === 0) {
        continue;
      }

      if (!earliestBookableDate) {
        earliestBookableDate = startOfDayZoned(currentDay);
      }

      if (!earliestProposal) {
        const slot = slots[0];
        const startUtc = fromZonedTime(slot.startZoned, timeZone);
        const executionEndZoned = new Date(
          slot.startZoned.getTime() + execution.value * 60 * 60000
        );
        const executionEndUtc = fromZonedTime(executionEndZoned, timeZone);
        const bufferEndZoned = calculateBufferEnd(
          executionEndZoned,
          durations.buffer,
          executionMode,
          availability,
          useMultiResource ? companyBlockedDates : blockedDates,
          useMultiResource ? companyBlockedRanges : blockedRanges,
          timeZone
        );
        const bufferEndUtc = fromZonedTime(bufferEndZoned, timeZone);
        earliestProposal = {
          start: startUtc.toISOString(),
          end: bufferEndUtc.toISOString(),
          executionEnd: executionEndUtc.toISOString(),
        };
        shortestProposal = earliestProposal;
        break;
      }
    } else {
      const currentDayStr = currentDay.toISOString();
      const executionDays = Math.max(1, Math.ceil(execution.value));

      // Per-day plan for multi-resource mode (null in single-resource mode).
      let coveringAssignment: CoveringAssignment | null = null;

      // For multi-resource days mode, use window-based overlap check, but still
      // enforce that the chosen start day has at least minResources available.
      if (useMultiResource && perMemberBlocked && resourcePolicy) {
        // Still require it to be a working day
        const isWorking = isWorkingDay(availability, currentDay);
        if (enableScheduleDebug) {
          const dayOfWeekNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
          const dayOfWeek = dayOfWeekNames[currentDay.getUTCDay()];
          console.log(`[SCHEDULE_PROPOSALS] Checking date: ${formatDateKey(currentDay)} (${dayOfWeek}), isWorkingDay: ${isWorking}`);
        }

        if (!isWorking) {
          continue;
        }

        // Skip dates that are company-blocked (dates or ranges) - they cannot be start dates
        // Only company-level blocks veto multi-resource start dates (not personal/customer blocks)
        // Personal blocks are handled by the per-member overlap calculation
        const dateKey = formatDateKey(currentDay);
        if (companyBlockedDates.has(dateKey)) {
          if (enableScheduleDebug) {
            console.log(`[SCHEDULE_PROPOSALS] Skipping ${dateKey} - date is company-blocked`);
          }
          continue;
        }

        // Also check company blocked ranges (e.g., holiday weeks)
        const currentDayUtc = fromZonedTime(currentDay, timeZone);
        const isInCompanyBlockedRange = companyBlockedRanges.some((range) => {
          return currentDayUtc >= range.start && currentDayUtc <= range.end;
        });
        if (isInCompanyBlockedRange) {
          if (enableScheduleDebug) {
            console.log(`[SCHEDULE_PROPOSALS] Skipping ${dateKey} - date is within a company-blocked range`);
          }
          continue;
        }

        // Start day must have enough resources available for the project's minResources.
        // This prevents proposing windows that begin on an unavailable day.
        const availableOnStartDay = countAvailableResourcesForDay(
          perMemberBlocked,
          availability,
          currentDay,
          timeZone
        );
        if (availableOnStartDay < resourcePolicy.minResources) {
          if (enableScheduleDebug) {
            console.log(
              `[SCHEDULE_PROPOSALS] Skipping ${dateKey} - insufficient start-day resources ` +
              `(available=${availableOnStartDay}, required=${resourcePolicy.minResources})`
            );
          }
          continue;
        }

        // Same per-day planning as the booking window (client bug list
        // #22a): proposals must not suggest a window the booking would plan
        // differently.
        coveringAssignment = findCoveringAssignmentForDays({
          perMemberBlocked,
          availability,
          startZoned: currentDay,
          executionDays,
          minResources: resourcePolicy.minResources,
          minOverlapPercentage: resourcePolicy.minOverlapPercentage,
          resourceIds: orderedResourceIds,
          timeZone,
        });

        if (!coveringAssignment) {
          continue;
        }
      } else {
        // Single-resource or no policy: use strict per-day check
        const dayIsBlocked = isDayBlockedWithPolicy(
          availability,
          currentDay,
          blockedDates,
          blockedRanges,
          timeZone,
          perMemberBlocked,
          undefined
        );

        if (dayIsBlocked) {
          continue;
        }
      }

      // Only set earliestBookableDate after passing ALL checks
      if (!earliestBookableDate) {
        earliestBookableDate = startOfDayZoned(currentDay);
        if (enableScheduleDebug) {
          console.log('[SCHEDULE_PROPOSALS] Earliest bookable date found:', formatDateKey(earliestBookableDate));
        }
      }

      const executionEndDay = coveringAssignment
        ? coveringAssignment.endZonedDay
        : advanceWorkingDays(
          currentDay,
          executionDays,
          availability,
          blockedDates,
          blockedRanges,
          timeZone
        );
      // Count working days (excluding only weekends) for throughput calculation
      // Blocked days still count as throughput time - they delay but don't reduce throughput
      const throughputDays = countWorkingDaysBetween(
        currentDay,
        executionEndDay,
        availability
      );

      if (!earliestProposal && throughputDays <= executionDays * 2) {
        const executionEndUtc = fromZonedTime(executionEndDay, timeZone);
        const bufferEndZoned = calculateBufferEnd(
          executionEndDay,
          durations.buffer,
          executionMode,
          availability,
          blockedDates,
          blockedRanges,
          timeZone
        );
        const bufferEndUtc = fromZonedTime(bufferEndZoned, timeZone);
        earliestProposal = {
          start: fromZonedTime(currentDay, timeZone).toISOString(),
          end: bufferEndUtc.toISOString(),
          executionEnd: executionEndUtc.toISOString(),
        };
      }

      if (throughputDays <= executionDays * 1.2) {
        if (shortestThroughput === null || throughputDays < shortestThroughput) {
          shortestThroughput = throughputDays;
          const executionEndUtc = fromZonedTime(executionEndDay, timeZone);
          const bufferEndZoned = calculateBufferEnd(
            executionEndDay,
            durations.buffer,
            executionMode,
            availability,
            blockedDates,
            blockedRanges,
            timeZone
          );
          const bufferEndUtc = fromZonedTime(bufferEndZoned, timeZone);
          const startUtc = fromZonedTime(currentDay, timeZone);
          if (enableScheduleDebug) {
            const dayOfWeekNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
            const zonedDayOfWeek = dayOfWeekNames[currentDay.getUTCDay()];
            const utcDayOfWeek = dayOfWeekNames[startUtc.getUTCDay()];
            console.log('[SCHEDULE_PROPOSALS] New shortest window found:', {
              startDateZoned: formatDateKey(currentDay),
              zonedDayOfWeek,
              startDateUtc: startUtc.toISOString(),
              utcDayOfWeek,
              executionEndDateZoned: formatDateKey(executionEndDay),
              throughputDays,
              executionDays,
              timeZone,
            });
          }
          shortestProposal = {
            start: startUtc.toISOString(),
            end: bufferEndUtc.toISOString(),
            executionEnd: executionEndUtc.toISOString(),
          };
        }
      }

      if (earliestProposal && shortestProposal) {
        break;
      }
    }
  }
  } finally {
    if (workBudget) activeWorkBudget = null;
  }

  const fallbackDate = earliestBookableDate || startOfDayZoned(prepEnd);

  return {
    mode: executionMode,
    earliestBookableDate: fromZonedTime(fallbackDate, timeZone).toISOString(),
    earliestProposal,
    shortestThroughputProposal: shortestProposal,
    _debug: {
      ..._debugInfo,
      earliestBookableDateRaw: fallbackDate.toISOString(),
      usedFallback: !earliestBookableDate,
    },
  };
};

export type RenovationIntakeSlot = { startTime: string; startDate: string; endDate: string };

export type RenovationIntakeSlots = {
  mode: "hours" | "days";
  timeZone: string;
  /** Intake length without the buffer (hours mode: minutes, days mode: working days). */
  duration: { value: number; unit: "hours" | "days" };
  /** Bookable days in the range; hours mode lists the start times of each. */
  days: Array<{ date: string; slots: RenovationIntakeSlot[] }>;
};

export const INTAKE_SLOT_RANGE_MAX_DAYS = 92;

/**
 * Renovation RFQ wizard (Notion "Renovation RFQ" 1b): the intake slots the
 * customer may pick, for the whole intake team together, from `from` (a date
 * in the professional's zone, default today) for `days` days. Uses the same
 * blocked data and slot rules as validation, so a listed slot validates.
 * Null when the project has no intake to plan.
 */
export const listRenovationIntakeSlots = async ({
  projectId,
  subprojectIndex,
  from,
  days = 42,
  excludeBookingId,
}: {
  projectId: string;
  subprojectIndex?: number;
  from?: string;
  days?: number;
  excludeBookingId?: string;
}): Promise<RenovationIntakeSlots | null> => {
  const { project, professional, intakeOverride } = await loadScheduleSubject(projectId, subprojectIndex, true);
  if (!project || !professional || !intakeOverride) return null;
  const availability = resolveAvailability(professional.companyAvailability);
  const durations = resolveScheduleDurations(project, subprojectIndex, intakeOverride, 1, availability);
  if (!durations || !durations.execution?.value) return null;
  const timeZone = resolveEffectiveScheduleTimeZone(professional);
  const { isHoliday } = buildHolidayChecker(professional, timeZone);
  const prepEnd = calculatePrepEnd(durations.preparation, availability, timeZone, isHoliday);
  const prepEndDay = startOfDayZoned(prepEnd);

  const today = startOfDayZoned(toZonedTime(new Date(), timeZone));
  let startDay = today;
  if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) {
    const [year, month, day] = from.split("-").map(Number);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    if (!Number.isNaN(parsed.getTime()) && parsed > startDay) startDay = parsed;
  }
  const span = Math.min(INTAKE_SLOT_RANGE_MAX_DAYS, Math.max(1, Math.floor(days)));
  const lastDay = addDaysZoned(startDay, span - 1);
  const execution = durations.execution;
  const result: RenovationIntakeSlots = { mode: execution.unit, timeZone, duration: { value: execution.value, unit: execution.unit }, days: [] };
  if (lastDay < prepEndDay) return result;

  if (execution.unit === "days") {
    const unbookable = new Set(await getUnbookableStartDates({
      projectId,
      subprojectIndex,
      from: fromZonedTime(startDay, timeZone),
      to: fromZonedTime(lastDay, timeZone),
      excludeBookingId,
      intake: true,
    }));
    for (let cursor = startDay; cursor <= lastDay; cursor = addDaysZoned(cursor, 1)) {
      const key = formatDateKey(cursor);
      if (cursor < prepEndDay || !isWorkingDay(availability, cursor) || unbookable.has(key)) continue;
      result.days.push({ date: key, slots: [] });
    }
    return result;
  }

  const orderedResourceIds = getOrderedResourceIds(project.resources);
  const resourcePolicy = getResourcePolicy(project);
  const { blockedDates, blockedRanges } = await buildBlockedData(project, professional, timeZone, undefined, excludeBookingId);
  const perMemberBlocked = await buildPerMemberBlockedData(project, professional, timeZone, undefined, excludeBookingId);
  const bufferBlocks = companyBufferBlocks(professional, timeZone);
  const executionMs = execution.value * 60 * 60000;
  for (let cursor = startDay; cursor <= lastDay; cursor = addDaysZoned(cursor, 1)) {
    if (cursor < prepEndDay) continue;
    const slots = getAvailableSlotsForDate(
      cursor,
      execution.value,
      availability,
      blockedDates,
      blockedRanges,
      timeZone,
      prepEnd,
      durations.buffer,
      perMemberBlocked,
      resourcePolicy,
      orderedResourceIds,
      bufferBlocks,
    );
    if (slots.length === 0) continue;
    result.days.push({
      date: formatDateKey(cursor),
      slots: slots.map((slot) => {
        const start = fromZonedTime(slot.startZoned, timeZone);
        return {
          startTime: slot.startTime,
          startDate: start.toISOString(),
          endDate: new Date(start.getTime() + executionMs).toISOString(),
        };
      }),
    });
  }
  return result;
};

/**
 * The intake window for a slot the customer (or a reschedule) picked: the
 * date and start time in the professional's zone. Re-validated against the
 * current calendars; `reason` when it is no longer free.
 */
export const resolveRenovationIntakeSelection = async ({
  projectId,
  subprojectIndex,
  date,
  startTime,
  excludeBookingId,
}: {
  projectId: string;
  subprojectIndex?: number;
  date: string;
  startTime?: string;
  excludeBookingId?: string;
}): Promise<
  | { ok: true; intake: { startDate: Date; endDate: Date; bufferEndDate: Date; resources: mongoose.Types.ObjectId[]; timeZone: string; scheduledAt: Date } }
  | { ok: false; reason: string }
> => {
  const { project, professional } = await loadProjectAndProfessional(projectId);
  const plan = project ? getRenovationIntakePlan(project, subprojectIndex) : null;
  if (!project || !professional || !plan) return { ok: false, reason: "no_intake" };
  const validation = await validateProjectScheduleSelection({
    projectId, subprojectIndex, startDate: date, startTime, excludeBookingId, intake: true,
  });
  if (!validation.valid) return { ok: false, reason: validation.reason || "unavailable" };
  const window = await buildProjectScheduleWindow({
    projectId, subprojectIndex, startDate: date, startTime, excludeBookingId, intake: true,
  });
  if (!window?.scheduledStartDate || !window.scheduledExecutionEndDate) return { ok: false, reason: "unavailable" };
  return {
    ok: true,
    intake: {
      startDate: new Date(window.scheduledStartDate),
      endDate: new Date(window.scheduledExecutionEndDate),
      bufferEndDate: new Date(window.scheduledBufferEndDate || window.scheduledExecutionEndDate),
      resources: plan.resources,
      timeZone: resolveEffectiveScheduleTimeZone(professional),
      scheduledAt: new Date(),
    },
  };
};

/**
 * Preparation window that starts now and ends when the given preparation has
 * passed in the professional's working time: the same end the engine uses as
 * the earliest execution start.
 */
export const computePreparationWindow = async (projectId: string, preparation: Duration) => {
  if (!(preparation?.value > 0)) return null;
  const { project, professional } = await loadProjectAndProfessional(projectId);
  if (!project || !professional) return null;
  const availability = resolveAvailability(professional.companyAvailability);
  const timeZone = resolveEffectiveScheduleTimeZone(professional);
  const { isHoliday } = buildHolidayChecker(professional, timeZone);
  const startDate = new Date();
  const endDate = fromZonedTime(calculatePrepEnd(preparation, availability, timeZone, isHoliday), timeZone);
  return endDate > startDate ? { startDate, endDate } : null;
};

/**
 * Renovation with offline planning (Notion "Renovation RFQ" 2b): the
 * professional sets the execution start day in the quotation. The window
 * starts that day and runs for the quoted execution, then the buffer, in the
 * professional's working time (company closures skipped). No resource is
 * looked at: the window is shown, never reserved or blocking.
 * `startDate` is a YYYY-MM-DD day in the professional's zone. Day mode starts
 * at the start of that day, hour mode at the start of its working hours.
 */
export const buildPredefinedExecutionWindow = async ({
  professionalId,
  startDate,
  execution,
  buffer,
}: {
  professionalId: unknown;
  startDate: string;
  execution: Duration;
  buffer?: Duration | null;
}) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(startDate || ""));
  if (!match || !(execution?.value > 0)) return null;
  const professionalKey = String((professionalId as any)?._id ?? professionalId ?? "");
  if (!mongoose.isValidObjectId(professionalKey)) return null;
  const professional: any = await User.findById(professionalKey)
    .select("companyAvailability companyBlockedDates companyBlockedRanges businessInfo.timezone businessInfo.country")
    .lean();
  if (!professional) return null;
  const availability = resolveAvailability(professional.companyAvailability);
  const timeZone = resolveEffectiveScheduleTimeZone(professional);
  const { blockedDates, blockedRanges } = companyBufferBlocks(professional, timeZone);
  const day = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (formatDateKey(day) !== match[0]) return null;

  let startZoned = day;
  let executionEndZoned: Date;
  let startTime: string | undefined;
  if (execution.unit === "hours") {
    const hours = getWorkingHoursForDate(availability, day);
    const startMinutes = (hours.available ? hours.startMinutes : null)
      ?? parseTimeToMinutes(DEFAULT_AVAILABILITY.monday.startTime)
      ?? 480;
    startZoned = buildZonedTime(day, startMinutes);
    startTime = formatMinutesToTime(startMinutes);
    executionEndZoned = addWorkingHours(startZoned, execution.value, availability, blockedDates, blockedRanges, timeZone);
  } else {
    const executionEndDay = advanceWorkingDays(
      day,
      Math.max(1, Math.ceil(execution.value)),
      availability,
      blockedDates,
      blockedRanges,
      timeZone,
    );
    const endMinutes = getWorkingHoursForDate(availability, executionEndDay).endMinutes
      ?? parseTimeToMinutes(DEFAULT_AVAILABILITY.monday.endTime)
      ?? 1020;
    executionEndZoned = buildZonedTime(executionEndDay, endMinutes);
  }

  const bufferDuration = buffer && buffer.value > 0 ? buffer : null;
  const bufferStartZoned = getBufferStartZoned(executionEndZoned, execution.unit, bufferDuration);
  const bufferEndZoned = calculateBufferEnd(
    executionEndZoned,
    bufferDuration,
    execution.unit,
    availability,
    blockedDates,
    blockedRanges,
    timeZone,
  );
  const executionEndUtc = fromZonedTime(executionEndZoned, timeZone);
  const hasBuffer = Boolean(bufferStartZoned && bufferEndZoned > bufferStartZoned);
  return {
    scheduledStartDate: fromZonedTime(startZoned, timeZone),
    scheduledExecutionEndDate: executionEndUtc,
    scheduledBufferStartDate: hasBuffer ? fromZonedTime(bufferStartZoned!, timeZone) : executionEndUtc,
    scheduledBufferEndDate: hasBuffer ? fromZonedTime(bufferEndZoned, timeZone) : executionEndUtc,
    scheduledBufferUnit: bufferDuration?.unit,
    scheduledStartTime: startTime,
    scheduledEndTime: startTime ? formatMinutesToTime(executionEndZoned.getUTCHours() * 60 + executionEndZoned.getUTCMinutes()) : undefined,
    timeZone,
  };
};

/**
 * Build schedule proposals by loading project and professional data from the database.
 * This is a convenience wrapper around buildProjectScheduleProposalsWithData.
 */
export const buildProjectScheduleProposals = async (
  projectId: string,
  subprojectIndex?: number,
  durationOverride?: DurationOverride,
  excludeBookingId?: string,
  quantity = 1,
  requestTimeZone?: unknown
): Promise<ScheduleProposals | null> => {
  const { project, professional } = await loadProjectAndProfessional(projectId);
  if (!project || !professional) {
    return null;
  }

  return buildProjectScheduleProposalsWithData(project, professional, subprojectIndex, durationOverride, excludeBookingId, quantity, undefined, requestTimeZone);
};

type ScheduleContext = {
  project: Awaited<ReturnType<typeof loadProjectAndProfessional>>["project"] & {};
  professional: Awaited<ReturnType<typeof loadProjectAndProfessional>>["professional"] & {};
  durations: NonNullable<ReturnType<typeof getProjectDurations>>;
  availability: ReturnType<typeof resolveAvailability>;
  timeZone: string;
  isHoliday: (date: Date) => boolean;
  resourcePolicy: ReturnType<typeof getResourcePolicy>;
  useMultiResource: boolean;
  orderedResourceIds: ReturnType<typeof getOrderedResourceIds>;
  prepEnd: Date;
  prepEndDay: Date;
};

type AssembleResult =
  | { ok: true; ctx: ScheduleContext }
  | { ok: false; reason: string };

const assembleScheduleContext = async (
  projectId: string,
  subprojectIndex?: number,
  quantity = 1,
  durationOverride?: DurationOverride,
  requestTimeZone?: unknown,
  intake?: boolean
): Promise<AssembleResult> => {
  const { project, professional, intakeOverride } = await loadScheduleSubject(projectId, subprojectIndex, intake);
  if (!project) return { ok: false, reason: "Project not found" };
  if (!professional) return { ok: false, reason: "Professional not found" };

  const availability = resolveAvailability(professional.companyAvailability);
  const durations = resolveScheduleDurations(project, subprojectIndex, intakeOverride || durationOverride, quantity, availability);
  if (!durations || !durations.execution?.value) {
    return { ok: false, reason: "Missing execution duration" };
  }

  const timeZone = resolveEffectiveScheduleTimeZone(professional, requestTimeZone);
  const { isHoliday } = buildHolidayChecker(professional, timeZone);
  const resourcePolicy = getResourcePolicy(project);
  const useMultiResource = isMultiResourceMode(project);
  const orderedResourceIds = getOrderedResourceIds(project.resources);
  const prepEnd = calculatePrepEnd(durations.preparation, availability, timeZone, isHoliday);
  const prepEndDay = startOfDayZoned(prepEnd);

  return {
    ok: true,
    ctx: {
      project,
      professional,
      durations,
      availability,
      timeZone,
      isHoliday,
      resourcePolicy,
      useMultiResource,
      orderedResourceIds,
      prepEnd,
      prepEndDay,
    },
  };
};

export const validateProjectScheduleSelection = async ({
  projectId,
  subprojectIndex,
  startDate,
  startTime,
  customerBlocks,
  excludeBookingId,
  quantity = 1,
  durationOverride,
  requestTimeZone,
  intake,
}: {
  projectId: string;
  subprojectIndex?: number;
  startDate?: string;
  startTime?: string;
  customerBlocks?: CustomerBlocks;
  excludeBookingId?: string;
  quantity?: number;
  durationOverride?: DurationOverride;
  requestTimeZone?: unknown;
  /** Validate the package's renovation intake instead of its execution. */
  intake?: boolean;
}) => {
  if (!startDate) {
    return { valid: true };
  }

  const assembled = await assembleScheduleContext(projectId, subprojectIndex, quantity, durationOverride, requestTimeZone, intake);
  if (!assembled.ok) {
    return { valid: false, reason: assembled.reason };
  }
  const {
    project,
    professional,
    durations,
    availability,
    timeZone,
    resourcePolicy,
    useMultiResource,
    orderedResourceIds,
    prepEnd,
  } = assembled.ctx;

  if (orderedResourceIds.length === 0) {
    return { valid: false, reason: "Project has no resources available" };
  }

  const baseBlockedData = await buildBlockedData(
    project,
    professional,
    timeZone,
    customerBlocks,
    excludeBookingId
  );
  const { blockedDates, blockedRanges } = baseBlockedData;

  let perMemberBlocked: PerMemberBlockedData | undefined;
  if (useMultiResource) {
    perMemberBlocked = await buildPerMemberBlockedData(
      project,
      professional,
      timeZone,
      customerBlocks,
      excludeBookingId
    );
  }

  const dateParts = startDate.split("-").map(Number);
  if (dateParts.length < 3) {
    return { valid: false, reason: "Invalid start date" };
  }
  const [year, month, day] = dateParts;
  let selectedZoned = new Date(Date.UTC(year, month - 1, day, 0, 0, 0));

  if (durations.execution.unit === "hours") {
    if (!startTime) {
      return { valid: false, reason: "Start time required for hours mode" };
    }
    const minutes = parseTimeToMinutes(startTime);
    if (minutes === null) {
      return { valid: false, reason: "Invalid start time" };
    }
    selectedZoned = buildZonedTime(selectedZoned, minutes);
    if (selectedZoned < prepEnd) {
      return { valid: false, reason: "Selected time is before prep window" };
    }

    // Pass multi-resource params to getAvailableSlotsForDate
    const slots = getAvailableSlotsForDate(
      selectedZoned,
      durations.execution.value,
      availability,
      blockedDates,
      blockedRanges,
      timeZone,
      prepEnd,
      durations.buffer,
      perMemberBlocked,
      useMultiResource ? resourcePolicy : undefined,
      useMultiResource ? orderedResourceIds : undefined,
      useMultiResource ? companyBufferBlocks(professional, timeZone) : undefined
    );

    const matchingSlot = slots.find((slot) => slot.startTime === startTime);
    if (!matchingSlot) {
      if (useMultiResource) {
        return { valid: false, reason: "Selected time does not meet team availability requirements" };
      }
      return { valid: false, reason: "Selected time is not available" };
    }
    return { valid: true };
  }

  // Days mode
  if (startOfDayZoned(selectedZoned) < startOfDayZoned(prepEnd)) {
    return { valid: false, reason: "Selected date is before prep window" };
  }

  const executionDays = Math.max(1, Math.ceil(durations.execution.value));

  // For multi-resource days mode, use window-based overlap check, but still
  // enforce that the selected start day has at least minResources available.
  if (useMultiResource && perMemberBlocked && resourcePolicy) {
    // Still require it to be a working day
    if (!isWorkingDay(availability, selectedZoned)) {
      return { valid: false, reason: "Selected date is not a working day" };
    }

    // Start day must satisfy minimum team availability.
    const availableOnStartDay = countAvailableResourcesForDay(
      perMemberBlocked,
      availability,
      selectedZoned,
      timeZone
    );
    if (availableOnStartDay < resourcePolicy.minResources) {
      return { valid: false, reason: "Selected date does not have enough team members available" };
    }

    const coveringAssignment = findCoveringAssignmentForDays({
      perMemberBlocked,
      availability,
      startZoned: selectedZoned,
      executionDays,
      minResources: resourcePolicy.minResources,
      minOverlapPercentage: resourcePolicy.minOverlapPercentage,
      resourceIds: orderedResourceIds,
      timeZone,
    });

    if (!coveringAssignment) {
      const requiredOverlap = getRequiredOverlapPercentage(resourcePolicy);
      const bestOverlap = computeBestOverlapPercentageForDays(
        perMemberBlocked,
        availability,
        selectedZoned,
        executionDays,
        resourcePolicy,
        orderedResourceIds,
        timeZone
      );
      if (bestOverlap > 0) {
        return {
          valid: false,
          reason: `Team availability (${Math.round(bestOverlap)}%) is below required ${requiredOverlap}%`
        };
      }
      return {
        valid: false,
        reason: "Selected date does not have enough team members available"
      };
    }
  } else {
    // Single-resource or no policy: use strict per-day check
    const dayIsBlocked = isDayBlockedWithPolicy(
      availability,
      selectedZoned,
      blockedDates,
      blockedRanges,
      timeZone,
      perMemberBlocked,
      undefined
    );

    if (dayIsBlocked) {
      return { valid: false, reason: "Selected date is blocked" };
    }
  }

  return { valid: true };
};

/**
 * Returns the start times the validator would accept for a given date.
 * Uses the same data assembly and `getAvailableSlotsForDate` that
 * `validateProjectScheduleSelection` uses, so the picker and the validator
 * agree.
 */
export const getProjectAvailableSlotsForDate = async ({
  projectId,
  subprojectIndex,
  startDate,
  customerBlocks,
  quantity,
  requestTimeZone,
}: {
  projectId: string;
  subprojectIndex?: number;
  startDate: string;
  customerBlocks?: CustomerBlocks;
  quantity?: number;
  requestTimeZone?: unknown;
}): Promise<{ slots: string[]; mode: "hours" | "days" } | null> => {
  if (!startDate) return null;

  const dateParts = startDate.split("-").map(Number);
  if (dateParts.length < 3) return null;
  const [year, month, day] = dateParts;
  const zonedDate = new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
  if (
    Number.isNaN(zonedDate.getTime()) ||
    zonedDate.getUTCFullYear() !== year ||
    zonedDate.getUTCMonth() + 1 !== month ||
    zonedDate.getUTCDate() !== day
  ) {
    return null;
  }

  const assembled = await assembleScheduleContext(projectId, subprojectIndex, quantity, undefined, requestTimeZone);
  if (!assembled.ok) return null;
  const {
    project,
    professional,
    durations,
    availability,
    timeZone,
    resourcePolicy,
    useMultiResource,
    orderedResourceIds,
    prepEnd,
    prepEndDay,
  } = assembled.ctx;

  if (durations.execution.unit !== "hours") {
    return { slots: [], mode: "days" };
  }

  if (orderedResourceIds.length === 0) {
    return { slots: [], mode: durations.execution.unit };
  }

  const queryDay = startOfDayZoned(zonedDate);
  if (queryDay.getTime() < prepEndDay.getTime()) {
    return { slots: [], mode: "hours" };
  }

  const baseBlockedData = await buildBlockedData(
    project,
    professional,
    timeZone,
    customerBlocks
  );
  const { blockedDates, blockedRanges } = baseBlockedData;

  let perMemberBlocked: PerMemberBlockedData | undefined;
  if (useMultiResource) {
    perMemberBlocked = await buildPerMemberBlockedData(
      project,
      professional,
      timeZone,
      customerBlocks
    );
  }

  const rawSlots = getAvailableSlotsForDate(
    zonedDate,
    durations.execution.value,
    availability,
    blockedDates,
    blockedRanges,
    timeZone,
    prepEnd,
    durations.buffer,
    perMemberBlocked,
    useMultiResource ? resourcePolicy : undefined,
    useMultiResource ? orderedResourceIds : undefined,
    useMultiResource ? companyBufferBlocks(professional, timeZone) : undefined
  );

  return {
    slots: rawSlots.map((s) => s.startTime),
    mode: "hours",
  };
};

export const buildProjectScheduleWindow = async ({
  projectId,
  subprojectIndex,
  startDate,
  startTime,
  customerBlocks,
  durationOverride,
  quantity = 1,
  excludeBookingId,
  requestTimeZone,
  intake,
}: {
  projectId: string;
  subprojectIndex?: number;
  startDate?: string;
  startTime?: string;
  customerBlocks?: CustomerBlocks;
  durationOverride?: DurationOverride;
  quantity?: number;
  excludeBookingId?: string;
  requestTimeZone?: unknown;
  /** Window of the package's renovation intake instead of its execution. */
  intake?: boolean;
}) => {
  if (!startDate) {
    return null;
  }

  const { project, professional, intakeOverride } = await loadScheduleSubject(projectId, subprojectIndex, intake);
  if (!project || !professional) {
    return null;
  }

  const availability = resolveAvailability(
    professional.companyAvailability
  );
  const durations = resolveScheduleDurations(project, subprojectIndex, intakeOverride || durationOverride, quantity, availability);
  if (!durations || !durations.execution?.value) {
    return null;
  }

  const timeZone = resolveEffectiveScheduleTimeZone(professional, requestTimeZone);
  const { isHoliday } = buildHolidayChecker(professional, timeZone);
  const baseBlockedData = await buildBlockedData(
    project,
    professional,
    timeZone,
    customerBlocks,
    excludeBookingId
  );
  const { blockedDates, blockedRanges } = baseBlockedData;
  const bufferBlockedData = customerBlocks
    ? await buildBlockedData(project, professional, timeZone, undefined, excludeBookingId)
    : baseBlockedData;

  const resourcePolicy = getResourcePolicy(project);
  const useMultiResource = isMultiResourceMode(project);
  const orderedResourceIds = getOrderedResourceIds(project.resources);

  if (orderedResourceIds.length === 0) {
    return null;
  }

  let perMemberBlocked: PerMemberBlockedData | undefined;
  if (useMultiResource) {
    perMemberBlocked = await buildPerMemberBlockedData(
      project,
      professional,
      timeZone,
      customerBlocks,
      excludeBookingId
    );

    // Debug logging for resource blocked dates
    console.log('[SCHEDULE_WINDOW] Resource Policy:', {
      minResources: resourcePolicy.minResources,
      totalResources: resourcePolicy.totalResources,
      minOverlapPercentage: resourcePolicy.minOverlapPercentage,
      timeZone,
    });
    console.log('[SCHEDULE_WINDOW] Per-Resource Blocked Data:');
    perMemberBlocked.forEach((memberData, memberId) => {
      const blockedDatesList = Array.from(memberData.blockedDates).sort();
      const blockedRangesList = memberData.blockedRanges.map(r => ({
        start: r.start.toISOString(),
        end: r.end.toISOString(),
        reason: r.reason,
      }));
      console.log(`  Resource ${memberId.slice(-6)}:`, {
        blockedDates: blockedDatesList,
        blockedRangesCount: blockedRangesList.length,
        blockedRanges: blockedRangesList.slice(0, 5), // Show first 5 ranges
      });
    });
  }

  const prepEnd = calculatePrepEnd(
    durations.preparation,
    availability,
    timeZone,
    isHoliday
  );

  const dateParts = startDate.split("-").map(Number);
  if (dateParts.length < 3) {
    return null;
  }
  const [year, month, day] = dateParts;
  let selectedZoned = new Date(Date.UTC(year, month - 1, day, 0, 0, 0));

  if (durations.execution.unit === "hours") {
    if (!startTime) {
      return null;
    }
    const minutes = parseTimeToMinutes(startTime);
    if (minutes === null) {
      return null;
    }
    selectedZoned = buildZonedTime(selectedZoned, minutes);
    if (selectedZoned < prepEnd) {
      return null;
    }

    const executionEndZoned = new Date(
      selectedZoned.getTime() + durations.execution.value * 60 * 60000
    );
    const bufferStartZoned = getBufferStartZoned(
      executionEndZoned,
      durations.execution.unit,
      durations.buffer
    );
    const hourBufferBlocks = useMultiResource
      ? companyBufferBlocks(professional, timeZone)
      : bufferBlockedData;
    const bufferEndZoned = calculateBufferEnd(
      executionEndZoned,
      durations.buffer,
      durations.execution.unit,
      availability,
      hourBufferBlocks.blockedDates,
      hourBufferBlocks.blockedRanges,
      timeZone
    );

    const hasBuffer = durations.buffer?.value && durations.buffer.value > 0;
    const bufferStartUtc =
      hasBuffer && bufferStartZoned && bufferEndZoned > bufferStartZoned
        ? fromZonedTime(bufferStartZoned, timeZone)
        : undefined;
    const bufferEndUtc =
      hasBuffer && bufferStartZoned && bufferEndZoned > bufferStartZoned
        ? fromZonedTime(bufferEndZoned, timeZone)
        : undefined;

    let selectedSubset: string[] | null = null;
    if (useMultiResource && perMemberBlocked) {
      selectedSubset = findFirstEligibleSubsetForHours(
        perMemberBlocked,
        availability,
        fromZonedTime(selectedZoned, timeZone),
        fromZonedTime(executionEndZoned, timeZone),
        resourcePolicy,
        orderedResourceIds,
        timeZone,
        bufferStartUtc,
        bufferEndUtc
      );
      if (!selectedSubset) {
        return null;
      }
    }

    // Convert execution end once and reuse to avoid any precision differences
    const executionEndUtc = fromZonedTime(executionEndZoned, timeZone);
    const executionStartDay = startOfDayZoned(selectedZoned);
    const executionEndDay = startOfDayZoned(
      toZonedTime(executionEndUtc, timeZone)
    );
    const throughputDays = countWorkingDaysBetween(
      executionStartDay,
      executionEndDay,
      availability
    );

    const assignedTeamMembers = selectedSubset
      ? validateAndDedupeResourceIds(selectedSubset)
      : validateAndDedupeResourceIds(project.resources);

    return {
      scheduledStartDate: fromZonedTime(selectedZoned, timeZone),
      scheduledExecutionEndDate: executionEndUtc,
      // When no buffer, buffer dates equal execution end (0 buffer duration)
      scheduledBufferStartDate: hasBuffer && bufferStartZoned
        ? fromZonedTime(bufferStartZoned, timeZone)
        : executionEndUtc,
      scheduledBufferEndDate: hasBuffer
        ? fromZonedTime(bufferEndZoned, timeZone)
        : executionEndUtc,
      scheduledBufferUnit: durations.buffer?.unit,
      scheduledStartTime: formatMinutesToTime(minutes),
      scheduledEndTime: formatMinutesToTime(
        minutes + Math.round(durations.execution.value * 60)
      ),
      assignedTeamMembers,
      resourcePlan: undefined,
      throughputDays,
      // The effective zone the wall time was converted in (should-fix 4):
      // handlers persist it as scheduleTimeZone so details/timeline carry
      // the resolved zone even when the client sends no timeZone.
      timeZone,
    };
  }

  const prepStartDay = startOfDayZoned(prepEnd);
  selectedZoned = startOfDayZoned(selectedZoned);
  if (selectedZoned < prepStartDay) {
    return null;
  }

  const executionDays = Math.max(1, Math.ceil(durations.execution.value));
  let selectedSubset: string[] | null = null;
  let coveringAssignment: CoveringAssignment | null = null;

  console.log('[SCHEDULE_WINDOW] Calculating window for:', {
    startDate,
    startDateZoned: formatDateKey(selectedZoned),
    executionDays,
    useMultiResource,
  });

  // For multi-resource days mode, use window-based overlap check, but still
  // enforce that the selected start day has at least minResources available.
  if (useMultiResource && perMemberBlocked && resourcePolicy) {
    // Still require it to be a working day
    if (!isWorkingDay(availability, selectedZoned)) {
      console.log('[SCHEDULE_WINDOW] Start date is not a working day');
      return null;
    }

    // Start day must satisfy minimum team availability.
    const availableOnStartDay = countAvailableResourcesForDay(
      perMemberBlocked,
      availability,
      selectedZoned,
      timeZone
    );
    if (availableOnStartDay < resourcePolicy.minResources) {
      console.log('[SCHEDULE_WINDOW] Start date has insufficient available resources:', {
        availableOnStartDay,
        required: resourcePolicy.minResources,
      });
      return null;
    }

    // Log per-day resource availability for the execution window
    console.log('[SCHEDULE_WINDOW] Checking overlap for execution window:');
    let checkCursor = selectedZoned;
    for (let i = 0; i < executionDays + 3; i++) { // Check a few extra days
      const dateKey = formatDateKey(checkCursor);
      const availableResources: string[] = [];
      const blockedResources: string[] = [];
      perMemberBlocked.forEach((memberData, memberId) => {
        const isBlocked = isMemberDayBlocked(memberData, availability, checkCursor, timeZone);
        if (isBlocked) {
          blockedResources.push(memberId.slice(-6));
        } else {
          availableResources.push(memberId.slice(-6));
        }
      });
      console.log(`  ${dateKey}: available=${availableResources.length} [${availableResources.join(',')}], blocked=${blockedResources.length} [${blockedResources.join(',')}]`);
      checkCursor = addDaysZoned(checkCursor, 1);
    }

    // Per-day substitution (client bug list #22a): cover each execution day
    // with whichever assigned resources are available that day instead of
    // prolonging the booking when the running subset misses the overlap.
    coveringAssignment = findCoveringAssignmentForDays({
      perMemberBlocked,
      availability,
      startZoned: selectedZoned,
      executionDays,
      minResources: resourcePolicy.minResources,
      minOverlapPercentage: resourcePolicy.minOverlapPercentage,
      resourceIds: orderedResourceIds,
      timeZone,
    });
    if (!coveringAssignment) {
      console.log('[SCHEDULE_WINDOW] No covering assignment found - date rejected');
      return null;
    }
    selectedSubset = coveringAssignment.assignedResourceIds;
    console.log('[SCHEDULE_WINDOW] Selected subset:', selectedSubset.map(id => id.slice(-6)));
  } else {
    // Single-resource or no policy: use strict per-day check
    if (
      isDayBlockedWithPolicy(
        availability,
        selectedZoned,
        blockedDates,
        blockedRanges,
        timeZone,
        perMemberBlocked,
        undefined
      )
    ) {
      return null;
    }
  }
  const executionEndDay = coveringAssignment
    ? coveringAssignment.endZonedDay
    : advanceWorkingDays(
      selectedZoned,
      executionDays,
      availability,
      blockedDates,
      blockedRanges,
      timeZone,
      useMultiResource ? perMemberBlocked : undefined,
      useMultiResource ? resourcePolicy : undefined,
      selectedSubset ?? undefined
    );

  console.log('[SCHEDULE_WINDOW] Execution window result:', {
    startDateZoned: formatDateKey(selectedZoned),
    executionEndDateZoned: formatDateKey(executionEndDay),
    executionDays,
  });
  const throughputDays = countWorkingDaysBetween(
    selectedZoned,
    executionEndDay,
    availability
  );

  const executionHours = getWorkingHoursForDate(availability, executionEndDay);
  const executionEndMinutes =
    executionHours.endMinutes ??
    parseTimeToMinutes(DEFAULT_AVAILABILITY.monday.endTime) ??
    1020;
  const executionEndZoned = buildZonedTime(executionEndDay, executionEndMinutes);
  const bufferStartZoned = getBufferStartZoned(
    executionEndZoned,
    durations.execution.unit,
    durations.buffer
  );
  const bufferEndZoned = calculateBufferEnd(
    executionEndZoned,
    durations.buffer,
    durations.execution.unit,
    availability,
    bufferBlockedData.blockedDates,
    bufferBlockedData.blockedRanges,
    timeZone
  );

  const hasBuffer = durations.buffer?.value && durations.buffer.value > 0;
  // Convert execution end once and reuse to avoid any precision differences
  const executionEndUtc = fromZonedTime(executionEndZoned, timeZone);

  const assignedTeamMembers = selectedSubset
    ? validateAndDedupeResourceIds(selectedSubset)
    : validateAndDedupeResourceIds(project.resources);

  return {
    scheduledStartDate: fromZonedTime(selectedZoned, timeZone),
    scheduledExecutionEndDate: executionEndUtc,
    // When no buffer, buffer dates equal execution end (0 buffer duration)
    scheduledBufferStartDate: hasBuffer && bufferStartZoned
      ? fromZonedTime(bufferStartZoned, timeZone)
      : executionEndUtc,
    scheduledBufferEndDate: hasBuffer
      ? fromZonedTime(bufferEndZoned, timeZone)
      : executionEndUtc,
    scheduledBufferUnit: durations.buffer?.unit,
    assignedTeamMembers,
    // Preserve the existing window fallback for a constant team. Only a
    // changing covering assignment requires exact per-person day planning.
    resourcePlan: coveringAssignment && coveringAssignment.assignment.some(
      (day) => day.resourceIds.join(',') !== coveringAssignment!.assignment[0].resourceIds.join(','),
    ) ? assignedTeamMembers.map((resourceId) => ({
      resourceId,
      days: coveringAssignment!.assignment
        .filter((day) => day.resourceIds.includes(String(resourceId)))
        .map((day) => new Date(`${day.dayKey}T00:00:00.000Z`)),
    })) : undefined,
    throughputDays,
    // Effective conversion zone, persisted as scheduleTimeZone (should-fix 4).
    timeZone,
  };
};

/**
 * Hour mode (client bug list #24a): a date is bookable exactly when the
 * time-slot list for it is non-empty. Uses the same getAvailableSlotsForDate
 * as /available-slots, validation and booking creation, so the calendar never
 * offers a date that then shows "No Time Slots Available".
 */
const getUnbookableHourModeDates = async ({
  project,
  professional,
  durations,
  availability,
  resourcePolicy,
  useMultiResource,
  orderedResourceIds,
  from,
  to,
  excludeBookingId,
  requestTimeZone,
}: {
  project: any;
  professional: any;
  durations: NonNullable<ReturnType<typeof getProjectDurations>>;
  availability: Record<string, any>;
  resourcePolicy: ResourcePolicy;
  useMultiResource: boolean;
  orderedResourceIds: string[];
  from: Date;
  to: Date;
  excludeBookingId?: string;
  requestTimeZone?: unknown;
}): Promise<string[]> => {
  if (orderedResourceIds.length === 0) return [];
  const timeZone = resolveEffectiveScheduleTimeZone(professional, requestTimeZone);
  const { isHoliday } = buildHolidayChecker(professional, timeZone);
  const { blockedDates, blockedRanges } = await buildBlockedData(
    project,
    professional,
    timeZone,
    undefined,
    excludeBookingId
  );
  const perMemberBlocked = useMultiResource
    ? await buildPerMemberBlockedData(project, professional, timeZone, undefined, excludeBookingId)
    : undefined;
  const prepEnd = calculatePrepEnd(durations.preparation, availability, timeZone, isHoliday);
  const bufferBlocks = useMultiResource ? companyBufferBlocks(professional, timeZone) : undefined;

  const fromZoned = startOfDayZoned(toZonedTime(from, timeZone));
  const toZoned = startOfDayZoned(toZonedTime(to, timeZone));
  const prepEndDay = startOfDayZoned(prepEnd);
  const unbookable: string[] = [];
  let cursor = fromZoned;
  let iterations = 0;
  while (cursor <= toZoned && iterations < 366 * 2) {
    iterations++;
    if (isWorkingDay(availability, cursor)) {
      const slots = cursor < prepEndDay
        ? []
        : getAvailableSlotsForDate(
          cursor,
          durations.execution.value,
          availability,
          blockedDates,
          blockedRanges,
          timeZone,
          prepEnd,
          durations.buffer,
          perMemberBlocked,
          useMultiResource ? resourcePolicy : undefined,
          useMultiResource ? orderedResourceIds : undefined,
          bufferBlocks
        );
      if (slots.length === 0) unbookable.push(formatDateKey(cursor));
    }
    cursor = addDaysZoned(cursor, 1);
  }
  return unbookable;
};

export const getUnbookableStartDates = async ({
  projectId,
  from,
  to,
  subprojectIndex,
  quantity = 1,
  excludeBookingId,
  requestTimeZone,
  intake,
}: {
  projectId: string;
  from: Date;
  to: Date;
  subprojectIndex?: number;
  quantity?: number;
  excludeBookingId?: string;
  /** The caller's zone, used as /available-slots uses it (no stored zone). */
  requestTimeZone?: unknown;
  /** Dates the package's renovation intake cannot start on. */
  intake?: boolean;
}): Promise<string[]> => {
  const { project, professional, intakeOverride } = await loadScheduleSubject(projectId, subprojectIndex, intake);
  if (!project || !professional) {
    return [];
  }

  let resolvedSubprojectIndex = subprojectIndex;
  const projectExecutionValue = (project as any).executionDuration?.value;
  if (
    !intake &&
    typeof resolvedSubprojectIndex !== "number" &&
    (projectExecutionValue == null || projectExecutionValue <= 0) &&
    Array.isArray((project as any).subprojects)
  ) {
    const daysSubIdx = (project as any).subprojects.findIndex(
      (sp: any) => sp?.executionDuration?.unit === "days" && Number(sp?.executionDuration?.value) > 0
    );
    if (daysSubIdx >= 0) resolvedSubprojectIndex = daysSubIdx;
  }

  const availability = resolveAvailability(professional.companyAvailability);
  const durations = resolveScheduleDurations(project, resolvedSubprojectIndex, intakeOverride, quantity, availability);
  if (!durations || !durations.execution?.value) {
    return [];
  }

  const resourcePolicy = getResourcePolicy(project);
  const useMultiResource = isMultiResourceMode(project);
  const orderedResourceIds = getOrderedResourceIds(project.resources);

  if (durations.execution.unit === "hours") {
    return getUnbookableHourModeDates({
      project,
      professional,
      durations,
      availability,
      resourcePolicy,
      useMultiResource,
      orderedResourceIds,
      from,
      to,
      excludeBookingId,
      requestTimeZone,
    });
  }

  if (durations.execution.unit !== "days") {
    return [];
  }

  if (!useMultiResource || orderedResourceIds.length === 0) {
    return [];
  }

  const timeZone = resolveEffectiveScheduleTimeZone(professional, requestTimeZone);
  const { isHoliday } = buildHolidayChecker(professional, timeZone);

  const perMemberBlocked = await buildPerMemberBlockedData(
    project,
    professional,
    timeZone,
    undefined,
    excludeBookingId
  );

  const prepEnd = calculatePrepEnd(
    durations.preparation,
    availability,
    timeZone,
    isHoliday
  );
  const prepStartDay = startOfDayZoned(prepEnd);

  const executionDays = Math.max(1, Math.ceil(durations.execution.value));

  const fromZoned = startOfDayZoned(toZonedTime(from, timeZone));
  const toZoned = startOfDayZoned(toZonedTime(to, timeZone));

  const unbookable: string[] = [];
  let cursor = fromZoned;
  const maxIterations = 366 * 2;
  let iterations = 0;

  while (cursor <= toZoned && iterations < maxIterations) {
    iterations++;

    if (!isWorkingDay(availability, cursor)) {
      cursor = addDaysZoned(cursor, 1);
      continue;
    }

    let bookable = true;

    if (cursor < prepStartDay) {
      bookable = false;
    } else {
      const availableOnStartDay = countAvailableResourcesForDay(
        perMemberBlocked,
        availability,
        cursor,
        timeZone
      );
      if (availableOnStartDay < resourcePolicy.minResources) {
        bookable = false;
      } else {
        // Per-day substitution (client bug list #22a): a start date is
        // bookable when each execution day can be covered by whichever
        // assigned resources are available that day.
        const coveringAssignment = findCoveringAssignmentForDays({
          perMemberBlocked,
          availability,
          startZoned: cursor,
          executionDays,
          minResources: resourcePolicy.minResources,
          minOverlapPercentage: resourcePolicy.minOverlapPercentage,
          resourceIds: orderedResourceIds,
          timeZone,
        });
        if (!coveringAssignment) {
          bookable = false;
        }
      }
    }

    if (!bookable) {
      unbookable.push(formatDateKey(cursor));
    }

    cursor = addDaysZoned(cursor, 1);
  }

  return unbookable;
};
