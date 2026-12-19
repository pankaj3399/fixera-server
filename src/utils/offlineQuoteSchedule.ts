import { buildPredefinedExecutionWindow } from "./scheduleEngine";

/**
 * Renovation with offline planning (Notion "Renovation RFQ" 2b). Fixtract is
 * blind to the professional's availability, so the professional sets the
 * execution start date in the quotation, next to the execution duration and
 * buffer. Accepting the quotation fixes the booking's schedule to it: the
 * customer picks no date, and the window is shown on the booking timeline
 * without blocking any calendar (offlinePlanning).
 */

type QuoteDuration = { value: number; unit: "hours" | "days" };

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

/** Shown when the customer accepts a quotation whose start date has passed. */
export const QUOTE_START_DATE_PASSED_MESSAGE =
  "The start date in this quotation has passed. Ask the professional for a revised quotation.";

/** The accepted quotation version, else the current (or last) one. */
export const acceptedOrCurrentQuoteVersion = (booking: any): any => {
  const versions = Array.isArray(booking?.quoteVersions) ? booking.quoteVersions : [];
  const wanted = booking?.acceptedQuoteVersion ?? booking?.currentQuoteVersion;
  return versions.find((entry: any) => Number(entry?.version) === Number(wanted))
    || versions[versions.length - 1]
    || null;
};

/** The professional-set execution start day of a quotation version, if any. */
export const quoteExecutionStartDate = (version: any): string | null => {
  const value = typeof version?.executionStartDate === "string" ? version.executionStartDate.trim() : "";
  return DAY_KEY.test(value) ? value : null;
};

const duration = (value: any): QuoteDuration | null => {
  const numeric = Number(value?.value);
  return Number.isFinite(numeric) && numeric > 0 && (value?.unit === "hours" || value?.unit === "days")
    ? { value: numeric, unit: value.unit }
    : null;
};

/** A date from a schedule request ("2027-01-06" or an ISO instant) as a day key. */
export const toDayKey = (value: unknown): string | null => {
  const text = typeof value === "string" ? value.trim().slice(0, 10) : "";
  return DAY_KEY.test(text) ? text : null;
};

export type OfflineQuoteScheduleResult =
  | { ok: true; fields: Record<string, any> }
  | { ok: false; code: string; message: string };

/**
 * Booking schedule fields for an offline-planned renovation: the window from
 * `startDate` (default: the quotation's execution start date) for the quoted
 * execution and buffer, flagged so it blocks no calendar. The start must still
 * lie in the future.
 */
export const buildOfflineQuoteSchedule = async (
  booking: any,
  version: any,
  startDate: string | null = quoteExecutionStartDate(version),
  now = new Date(),
): Promise<OfflineQuoteScheduleResult> => {
  const execution = duration(version?.executionDuration);
  const window = startDate && execution
    ? await buildPredefinedExecutionWindow({
        professionalId: booking?.professional,
        startDate,
        execution,
        buffer: duration(version?.bufferDuration),
      })
    : null;
  if (!window || window.scheduledStartDate.getTime() <= now.getTime()) {
    return { ok: false, code: "INVALID_DATE", message: "Start date must be a valid future date" };
  }
  return {
    ok: true,
    fields: {
      scheduledStartDate: window.scheduledStartDate,
      scheduledExecutionEndDate: window.scheduledExecutionEndDate,
      scheduledBufferStartDate: window.scheduledBufferStartDate,
      scheduledBufferEndDate: window.scheduledBufferEndDate,
      scheduledBufferUnit: window.scheduledBufferUnit,
      scheduledStartTime: window.scheduledStartTime,
      scheduledEndTime: window.scheduledEndTime,
      scheduleTimeZone: window.timeZone,
      offlinePlanning: true,
    },
  };
};
