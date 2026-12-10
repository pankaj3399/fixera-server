import { Types } from 'mongoose';
import Payment from '../models/payment';
import { basePaymentRowDefaults } from './paymentRefunds';
import { paymentRowFilter } from './paymentRowFilter';
import {
  overviewLedgerFromPaymentRows,
  type OverviewRefundLedger,
} from './bookingDetails/overviewRows';

const str = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value : null;

/**
 * The Payment row that holds the refund ledger of `booking.payment`'s charge:
 * the booking-level row, or on a milestone booking the row of the current
 * milestone checkout (round 6). The booking-level row of a milestone booking
 * would copy the milestone's PaymentIntent id, which the unique intent index
 * refuses, so the refund fact was silently dropped (recordBasePaymentRefund
 * returned false) and only the booking aggregate knew about it.
 */
export const refundLedgerRowFilter = (booking: any): { booking: any; milestoneIndex: number | null } =>
  paymentRowFilter(booking);

/**
 * Load every Payment row that represents the booking-level charge. A legacy
 * row may omit `milestoneIndex`; a milestone row has a numeric index. Rows for
 * another PaymentIntent (milestones/extra-cost) are excluded; the milestone
 * row of the charge itself (same intent) holds that charge's refunds.
 */
export const loadBasePaymentRows = async (
  booking: any,
  paymentIntentId?: string | null,
): Promise<any[]> => {
  if (!booking?._id) return [];
  const rows = await Payment.find({ booking: booking._id })
    .select('_id booking milestoneIndex stripePaymentIntentId currency refunds status')
    .lean();
  const intent = str(paymentIntentId) || str(booking?.payment?.stripePaymentIntentId);
  return (rows as any[]).filter((row) => {
    if (!row || typeof row !== 'object') return false;
    if (row.milestoneIndex !== null && row.milestoneIndex !== undefined
      && Number.isFinite(Number(row.milestoneIndex))) {
      return Boolean(intent && str(row.stripePaymentIntentId) === intent);
    }
    return true;
  }).filter((row) => {
    if (!intent) return true;
    const rowIntent = str(row.stripePaymentIntentId);
    // Legacy base rows can predate the intent id. A missing id is still the
    // base row only when it is not a milestone row (already filtered above).
    return !rowIntent || rowIntent === intent;
  });
};

/**
 * Refund ledger facts for a page of already-authorized bookings, in one query
 * (no per-row reads). Reads only the booking-level Payment rows (the refund
 * ledger; milestone rows hold no refunds) and only the refund amount, kind,
 * status and provider id needed to deduplicate. Every requested id gets an
 * entry: a booking without stored rows has a loaded, empty ledger.
 */
export const loadOverviewRefundLedgers = async (
  bookingIds: Array<Types.ObjectId | string>,
): Promise<Map<string, OverviewRefundLedger>> => {
  const ids = [...new Set(bookingIds.map((id) => String(id)))].filter((id) => Types.ObjectId.isValid(id));
  const ledgers = new Map<string, OverviewRefundLedger>();
  if (ids.length === 0) return ledgers;
  // Every row: a milestone booking records its refunds on the milestone row
  // of the refunded charge (see refundLedgerRowFilter).
  const rows = await Payment.find({
    booking: { $in: ids.map((id) => new Types.ObjectId(id)) },
  })
    .select('_id booking refunds.amount refunds.kind refunds.status refunds.refundId refunds.refundedAt')
    .lean();
  const byBooking = new Map<string, any[]>();
  for (const row of rows as any[]) {
    const key = String(row.booking);
    const list = byBooking.get(key) || [];
    list.push(row);
    byBooking.set(key, list);
  }
  for (const id of ids) ledgers.set(id, overviewLedgerFromPaymentRows(byBooking.get(id) || []));
  return ledgers;
};

/**
 * Push one actual refund fact onto the booking-level Payment row, creating the
 * row from the recorded booking payment facts when it does not exist.
 *
 * Idempotent by provider refund id. The unique base-payment index can race a
 * concurrent webhook/completion writer; a duplicate-key retry then re-checks
 * the same refund id instead of failing the refund that Stripe already made.
 */
/**
 * Refresh one recorded provider refund's status (for a pending refund that the
 * provider later settled or failed). Idempotent; only the status field changes.
 */
export const updateBasePaymentRefundStatus = async (
  booking: any,
  refundId: string,
  status: string,
): Promise<boolean> => {
  const id = str(refundId);
  if (!id || !str(status)) return false;
  const result = await Payment.updateOne(
    { ...refundLedgerRowFilter(booking), 'refunds.refundId': id },
    { $set: { 'refunds.$.status': status } },
  );
  return result.matchedCount > 0;
};

export const recordBasePaymentRefund = async (params: {
  booking: any;
  refund: Record<string, any>;
  set?: Record<string, any>;
}): Promise<boolean> => {
  const { booking, refund } = params;
  const refundId = str(refund?.refundId);
  const baseFilter: Record<string, any> = refundLedgerRowFilter(booking);
  const setFields: Record<string, any> = { ...(params.set || {}) };

  const makeFilter = () => {
    const filter: Record<string, any> = { ...baseFilter };
    if (refundId) filter['refunds.refundId'] = { $ne: refundId };
    return filter;
  };
  const makeUpdate = () => {
    const setOnInsert = basePaymentRowDefaults(booking);
    for (const key of Object.keys(setFields)) delete setOnInsert[key];
    const update: Record<string, any> = {
      $setOnInsert: setOnInsert,
      $push: { refunds: refund },
    };
    if (Object.keys(setFields).length > 0) update.$set = setFields;
    return update;
  };

  try {
    const updated = await Payment.findOneAndUpdate(makeFilter(), makeUpdate(), { upsert: true });
    return Boolean(updated);
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
    // The base row was created concurrently (or already contains this refund).
    // Retry against the existing row without upserting a duplicate base row.
    const retry = await Payment.findOneAndUpdate(
      makeFilter(),
      {
        $push: { refunds: refund },
        ...(Object.keys(setFields).length > 0 ? { $set: setFields } : {}),
      },
      { upsert: false },
    );
    return Boolean(retry);
  }
};

/**
 * Customer charges (VAT incl.) of every recorded milestone checkout, per
 * booking, from the per-payment discount ledger. booking.payment only
 * describes the latest checkout, so a quote booking's paid price would
 * otherwise show the last milestone alone (FT2-13). Bookings without
 * milestone ledger entries are absent from the map.
 */
export const loadSettledMilestoneTotals = async (
  bookingIds: Array<Types.ObjectId | string>,
): Promise<Map<string, number>> => {
  const ids = [...new Set(bookingIds.map((id) => String(id)))].filter((id) => Types.ObjectId.isValid(id));
  const totals = new Map<string, number>();
  if (ids.length === 0) return totals;
  const { default: Booking } = await import('../models/booking');
  const rows = await Booking.find({ _id: { $in: ids.map((id) => new Types.ObjectId(id)) }, 'milestonePayments.0': { $exists: true } })
    .select('_id +paymentDiscountLedger')
    .lean();
  for (const row of rows as any[]) {
    const entries = (row.paymentDiscountLedger || []).filter((entry: any) =>
      typeof entry?.milestoneIndex === 'number' && Number.isFinite(Number(entry?.totalWithVat)));
    if (entries.length === 0) continue;
    const byMilestone = new Map<number, number>();
    for (const entry of entries) byMilestone.set(entry.milestoneIndex, Number(entry.totalWithVat));
    const sum = [...byMilestone.values()].reduce((total, value) => total + value, 0);
    totals.set(String(row._id), Math.round((sum + Number.EPSILON) * 100) / 100);
  }
  return totals;
};

/**
 * Payout facts of each milestone booking (round 6 G): the professional
 * payout summed over every paid milestone (the current checkout's recorded
 * share, else the milestone's ledger entry, as the payout itself reads them)
 * and the latest actual transfer date of any milestone. Bookings without a
 * paid milestone with a recorded payout are absent from the map.
 */
/** The current checkout's refund net of the customer VAT, capped at its payout. */
const currentRefundNet = (payment: any, payout: number): number => {
  const refund = Number(payment?.refundAmount);
  if (!(refund > 0)) return 0;
  const total = Number(payment?.totalWithVat);
  const net = payment?.netAmount != null && Number.isFinite(Number(payment.netAmount))
    ? Number(payment.netAmount)
    : Number(payment?.totalWithVat) - Number(payment?.vatAmount);
  const refundNet = Number.isFinite(net) && total > 0 && net > 0 && net <= total ? refund * (net / total) : refund;
  return Math.min(payout, refundNet);
};

export const loadMilestonePayoutSummaries = async (
  bookingIds: Array<Types.ObjectId | string>,
): Promise<Map<string, { payout: number; currentPayout: number; payoutDate: string | null }>> => {
  const ids = [...new Set(bookingIds.map((id) => String(id)))].filter((id) => Types.ObjectId.isValid(id));
  const summaries = new Map<string, { payout: number; currentPayout: number; payoutDate: string | null }>();
  if (ids.length === 0) return summaries;
  const { default: Booking } = await import('../models/booking');
  const rows = await Booking.find({ _id: { $in: ids.map((id) => new Types.ObjectId(id)) }, 'milestonePayments.0': { $exists: true } })
    .select('_id milestonePayments payment.milestoneIndex payment.stripePaymentIntentId payment.professionalPayout payment.transferredAt'
      + ' payment.refundAmount payment.totalWithVat payment.netAmount payment.vatAmount +paymentDiscountLedger')
    .lean();
  for (const row of rows as any[]) {
    const ledger: any[] = Array.isArray(row.paymentDiscountLedger) ? row.paymentDiscountLedger : [];
    const currentIntent = row.payment?.stripePaymentIntentId;
    let payout = 0;
    let currentPayout = 0;
    let counted = 0;
    let latest = 0;
    (row.milestonePayments || []).forEach((milestone: any, index: number) => {
      if (milestone?.status !== 'paid') return;
      const intentId = String(milestone.paidStripePaymentIntentId || milestone.stripePaymentIntentId || '');
      const isCurrent = Boolean(intentId && intentId === currentIntent)
        || (!intentId && row.payment?.milestoneIndex === index);
      const entry = ledger.find((candidate) => intentId && candidate.paymentIntentId === intentId)
        || ledger.find((candidate) => candidate.milestoneIndex === index);
      const share = Number(isCurrent ? row.payment?.professionalPayout : entry?.professionalPayout);
      if (Number.isFinite(share) && share > 0) {
        payout += share;
        counted += 1;
        // Round 6 G follow-up: the payout as it stands after refunds. An
        // earlier milestone loses the net of its own refund; the current
        // checkout loses its refund net of the customer VAT (as on the
        // self-bill), never more than its payout.
        const refundedNet = isCurrent ? currentRefundNet(row.payment, share) : Number(milestone.refundedNetAmount) || 0;
        currentPayout += Math.max(0, share - refundedNet);
      }
      const transferredAt = isCurrent ? row.payment?.transferredAt ?? milestone.payoutTransferredAt : milestone.payoutTransferredAt;
      const time = transferredAt ? new Date(transferredAt).getTime() : NaN;
      if (Number.isFinite(time) && time > latest) latest = time;
    });
    if (counted === 0) continue;
    summaries.set(String(row._id), {
      payout: Math.round((payout + Number.EPSILON) * 100) / 100,
      currentPayout: Math.round((currentPayout + Number.EPSILON) * 100) / 100,
      payoutDate: latest > 0 ? new Date(latest).toISOString() : null,
    });
  }
  return summaries;
};
