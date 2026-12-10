import mongoose, { Types, type ClientSession } from "mongoose";
import CalendarReservation, {
  type CalendarReservationSource,
} from "../../models/calendarReservation";
import { UserFacingError } from "../appErrors";

const OCCUPANCY_BUCKET_MINUTES = 15;
const OCCUPANCY_BUCKET_MS = OCCUPANCY_BUCKET_MINUTES * 60 * 1000;

export interface CalendarReservationKey {
  key: string;
  role: "admin" | "professional";
  userId: Types.ObjectId | string;
  startAt: Date;
  endAt: Date;
}

export function calendarReservationKey(
  role: "admin" | "professional",
  userId: Types.ObjectId | string,
  start: Date,
): string {
  return `${role}:${String(userId)}:${start.toISOString()}`;
}

export function buildCalendarReservationKey(input: {
  role: "admin" | "professional";
  userId: Types.ObjectId | string;
  startAt: Date;
  endAt: Date;
}): CalendarReservationKey {
  return {
    key: calendarReservationKey(input.role, input.userId, input.startAt),
    role: input.role,
    userId: input.userId,
    startAt: input.startAt,
    endAt: input.endAt,
  };
}

/**
 * Reserve every 15-minute bucket the interval touches. Two writers with
 * partially overlapping intervals (e.g. a legacy 09:15 meeting vs a 09:30
 * support slot) then collide even when their start instants differ.
 */
export function buildCalendarReservationKeysForInterval(input: {
  role: "admin" | "professional";
  userId: Types.ObjectId | string;
  startAt: Date;
  endAt: Date;
}): CalendarReservationKey[] {
  const startMs = input.startAt.getTime();
  const endMs = Math.max(input.endAt.getTime(), startMs + 1);
  const firstBucket = Math.floor(startMs / OCCUPANCY_BUCKET_MS) * OCCUPANCY_BUCKET_MS;
  const keys: CalendarReservationKey[] = [];
  for (let cursor = firstBucket; cursor < endMs; cursor += OCCUPANCY_BUCKET_MS) {
    keys.push(
      buildCalendarReservationKey({
        role: input.role,
        userId: input.userId,
        startAt: new Date(cursor),
        endAt: new Date(cursor + OCCUPANCY_BUCKET_MS),
      }),
    );
  }
  return keys;
}

export const CALENDAR_SLOT_UNAVAILABLE_MESSAGE =
  "That time was just reserved. Refresh the available slots and choose another one.";

export const calendarSlotUnavailableError = () =>
  new UserFacingError(409, CALENDAR_SLOT_UNAVAILABLE_MESSAGE, "SLOT_UNAVAILABLE");

function isDuplicateKey(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return code === 11000 || code === 11001;
}

/**
 * Rows that no longer hold the calendar, among the given keys:
 * - an RFQ intake (sourceType "intake") whose RFQ was cancelled or refunded.
 *   The save hook and the RFQ reject handler release those; another writer
 *   ending an RFQ with a plain update would leave them behind;
 * - an unpaid schedule hold (utils/scheduleHold.ts) past its lease while the
 *   booking is still unpaid. Paying never needs to touch the rows: a paid
 *   booking's rows keep blocking whatever their expiry says.
 * The booking is read to decide, so a live intake or a paid booking keeps
 * its rows and the writer collides as usual.
 */
export async function findStaleReservationIds(
  rows: Array<{ _id: unknown; sourceType: string; sourceId: unknown; expiresAt?: Date | null }>,
  session?: ClientSession,
  now = new Date(),
): Promise<Set<string>> {
  const candidates = rows.filter((row) =>
    row.sourceType === "intake"
    || (row.sourceType === "booking" && row.expiresAt && new Date(row.expiresAt).getTime() <= now.getTime()));
  const stale = new Set<string>();
  if (candidates.length === 0) return stale;
  // Lazy: the booking model imports this module for its release hook.
  const { default: Booking } = await import("../../models/booking");
  const { INTAKE_RELEASED_STATUSES } = await import("../renovationPlanning");
  const { isUnpaidHoldStatus } = await import("../scheduleHold");
  const bookingIds = Array.from(new Set(candidates.map((row) => String(row.sourceId))))
    .filter((id) => Types.ObjectId.isValid(id));
  const bookingsQuery = Booking.find({ _id: { $in: bookingIds.map((id) => new Types.ObjectId(id)) } })
    .select("_id status intakeSchedule.startDate")
    .lean();
  if (session) bookingsQuery.session(session);
  const bookings = new Map(
    ((await bookingsQuery) as Array<{ _id: unknown; status?: string; intakeSchedule?: { startDate?: Date } }>)
      .map((booking) => [String(booking._id), booking]),
  );
  for (const row of candidates) {
    const booking = bookings.get(String(row.sourceId));
    const released = row.sourceType === "intake"
      ? !booking || (INTAKE_RELEASED_STATUSES as readonly string[]).includes(String(booking.status)) || !booking.intakeSchedule?.startDate
      : !booking || isUnpaidHoldStatus(booking.status);
    if (released) stale.add(String(row._id));
  }
  return stale;
}

/**
 * Remove stale rows (see findStaleReservationIds) among the keys a writer is
 * about to claim. It must run before the insert: a duplicate key aborts the
 * surrounding transaction. Returns the number of rows removed.
 */
export async function pruneStaleReservations(
  keys: string[],
  session?: ClientSession,
): Promise<number> {
  if (keys.length === 0) return 0;
  const now = new Date();
  const rowsQuery = CalendarReservation.find({
    key: { $in: keys },
    $or: [{ sourceType: "intake" }, { sourceType: "booking", expiresAt: { $lte: now } }],
  })
    .select("_id sourceType sourceId expiresAt")
    .lean();
  if (session) rowsQuery.session(session);
  const rows = (await rowsQuery) as Array<{ _id: Types.ObjectId; sourceType: string; sourceId: Types.ObjectId; expiresAt?: Date }>;
  if (!rows || rows.length === 0) return 0;
  const stale = await findStaleReservationIds(rows, session, now);
  if (stale.size === 0) return 0;
  await CalendarReservation.deleteMany(
    { _id: { $in: Array.from(stale).map((id) => new Types.ObjectId(id)) } },
    session ? { session } : undefined,
  );
  return stale.size;
}

export async function reserveCalendarKeys(
  input: {
    sourceType: CalendarReservationSource;
    sourceId: Types.ObjectId | string;
    keys: CalendarReservationKey[];
    /** Unpaid schedule hold lease end (bookings only). */
    expiresAt?: Date;
  },
  session?: ClientSession,
): Promise<void> {
  if (input.keys.length === 0) return;
  await pruneStaleReservations(input.keys.map((entry) => entry.key), session);
  const docs = input.keys.map((entry) => ({
    key: entry.key,
    sourceType: input.sourceType,
    sourceId: new Types.ObjectId(String(input.sourceId)),
    role: entry.role,
    userId: new Types.ObjectId(String(entry.userId)),
    startAt: entry.startAt,
    endAt: entry.endAt,
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
  }));
  try {
    await CalendarReservation.insertMany(docs, { session, ordered: true });
  } catch (error) {
    if (isDuplicateKey(error)) {
      throw calendarSlotUnavailableError();
    }
    throw error;
  }
}

export async function releaseCalendarReservations(
  sourceType: CalendarReservationSource,
  sourceId: Types.ObjectId | string,
  session?: ClientSession,
): Promise<void> {
  await CalendarReservation.deleteMany(
    { sourceType, sourceId: new Types.ObjectId(String(sourceId)) },
    session ? { session } : undefined,
  );
}

const commitReplayResetMarker = Symbol("calendarCommitReplayReset");

/**
 * A throw from the transaction callback is the only public signal that makes
 * `Connection#transaction()` restore documents saved by an aborted attempt.
 * The driver retries the whole transaction for a `TransientTransactionError`,
 * which is exactly the commit-phase replay that skips Mongoose's own reset.
 */
const commitReplayResetError = () => {
  const error = new mongoose.mongo.MongoServerError({
    message: "Calendar transaction commit-phase replay needs a document reset",
    code: 112,
    errorLabels: ["TransientTransactionError"],
  });
  (error as unknown as Record<symbol, boolean>)[commitReplayResetMarker] = true;
  return error;
};

const isCommitReplayResetError = (error: unknown): boolean =>
  Boolean((error as Record<symbol, boolean> | null)?.[commitReplayResetMarker]);

/**
 * Serializes the check+write with other calendar writers through the unique
 * reservation collection. Mongo retries transient write conflicts itself.
 *
 * The driver may replay the callback after a transient conflict. A captured
 * Mongoose document that was already saved by the aborted attempt has had its
 * modified paths and in-memory `__v` reset, so a plain `session.withTransaction`
 * replay makes `doc.save()` an empty-update no-op: the other commands commit
 * while the document transition is silently lost. `Connection#transaction()`
 * wires Mongoose's change tracking into the driver's retry loop, restoring the
 * pre-attempt modified paths/version before the callback runs again. Callbacks
 * must therefore only assign absolute values (no network or external side
 * effects); every calendar writer follows that rule.
 *
 * Mongoose only restores documents when the callback rejects. `commitTransaction`
 * may also fail with a `TransientTransactionError` after the callback already
 * succeeded; the driver then re-runs the callback without that restoration. Detect
 * that replay and reject once with a transient error so Mongoose restores the
 * tracked documents before the driver re-runs the real callback. Without this,
 * a replayed `doc.save()` is an empty-update no-op and the transaction can commit
 * the other commands while reporting success with the document write missing.
 */
export async function withCalendarTransaction<T>(
  fn: (session: ClientSession) => Promise<T>,
): Promise<T> {
  let callbackCompleted = false;

  let result: T;
  try {
    result = await mongoose.connection.transaction(async (session) => {
      if (callbackCompleted) {
        // The previous attempt's callback finished, so this invocation only
        // happens when commitTransaction returned TransientTransactionError.
        // Throw before the callback so _wrapUserTransaction resets the tracked
        // documents; the driver then retries the whole transaction.
        callbackCompleted = false;
        throw commitReplayResetError();
      }
      const value = await fn(session);
      callbackCompleted = true;
      return value;
    });
  } catch (error) {
    if (isCommitReplayResetError(error)) {
      throw new Error(
        "Calendar transaction could not reset captured documents after a commit-phase transient error",
      );
    }
    throw error;
  }

  if (result === undefined) {
    throw new Error("Calendar transaction finished without a result");
  }
  return result;
}

/**
 * Booking handlers use this variant so unit tests (no DB) can exercise the
 * handler logic without opening a transaction, while every connected server
 * still gets the same atomic reservation+write boundary.
 */
export async function withCalendarTransactionIfConnected<T>(
  fn: (session: ClientSession | undefined) => Promise<T>,
): Promise<T> {
  if (mongoose.connection.readyState !== 1) {
    if (process.env.NODE_ENV === "test") {
      return fn(undefined);
    }
    throw new Error("Calendar transaction requires a MongoDB connection");
  }
  return withCalendarTransaction(fn);
}
