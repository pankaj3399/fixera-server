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
 * Renovation intakes hold their slots under sourceType "intake" until the RFQ
 * is cancelled or refunded. The save hook and the RFQ reject handler release
 * them; a writer ending an RFQ with another plain update would leave them
 * behind. Booking and intake writers call this before claiming keys (a
 * duplicate key aborts the surrounding transaction, so it cannot run after a
 * collision): rows of intakes that no longer hold the calendar are removed,
 * and a live intake keeps its rows so the writer collides as usual. Returns
 * the number of rows removed.
 */
export async function pruneReleasedIntakeReservations(
  keys: string[],
  session?: ClientSession,
): Promise<number> {
  if (keys.length === 0) return 0;
  const rowsQuery = CalendarReservation.find({ key: { $in: keys }, sourceType: "intake" })
    .select("_id sourceId")
    .lean();
  if (session) rowsQuery.session(session);
  const rows = (await rowsQuery) as Array<{ _id: Types.ObjectId; sourceId: Types.ObjectId }>;
  if (rows.length === 0) return 0;
  // Lazy: the booking model imports this module for its release hook.
  const { default: Booking } = await import("../../models/booking");
  const { INTAKE_RELEASED_STATUSES } = await import("../renovationPlanning");
  const bookingIds = Array.from(new Set(rows.map((row) => String(row.sourceId))));
  const liveQuery = Booking.find({
    _id: { $in: bookingIds.map((id) => new Types.ObjectId(id)) },
    status: { $nin: [...INTAKE_RELEASED_STATUSES] },
    "intakeSchedule.startDate": { $ne: null },
  }).select("_id").lean();
  if (session) liveQuery.session(session);
  const live = new Set(((await liveQuery) as Array<{ _id: unknown }>).map((row) => String(row._id)));
  const stale = rows.filter((row) => !live.has(String(row.sourceId))).map((row) => row._id);
  if (stale.length === 0) return 0;
  await CalendarReservation.deleteMany({ _id: { $in: stale } }, session ? { session } : undefined);
  return stale.length;
}

export async function reserveCalendarKeys(
  input: {
    sourceType: CalendarReservationSource;
    sourceId: Types.ObjectId | string;
    keys: CalendarReservationKey[];
  },
  session?: ClientSession,
): Promise<void> {
  if (input.keys.length === 0) return;
  const docs = input.keys.map((entry) => ({
    key: entry.key,
    sourceType: input.sourceType,
    sourceId: new Types.ObjectId(String(input.sourceId)),
    role: entry.role,
    userId: new Types.ObjectId(String(entry.userId)),
    startAt: entry.startAt,
    endAt: entry.endAt,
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
