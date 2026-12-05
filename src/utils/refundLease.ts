import Booking from '../models/booking';

/**
 * CodeRabbit round 5: one refund at a time per booking, never next to a payout
 * transfer of the same charge whose outcome is open.
 *
 * A refund holds `booking.refundLease` while it computes and issues its
 * amount. Taking the lease fails while another holder's lease is live or a
 * payout transfer is in flight (its idempotency key is saved, it has no
 * transfer id yet and is not settled). The payout saves that key only while no
 * lease is live, and milestone completion saves only while no lease is live,
 * so each pair is ordered by one conditional write on the booking. The lease
 * expires after REFUND_LEASE_MS, longer than any request may run.
 */
export const REFUND_LEASE_MS = 15 * 60 * 1000;

/** Filter: no refund lease is live at `now`. */
export const noLiveRefundLease = (now: Date = new Date()) => ({
  $or: [{ 'refundLease.until': null }, { 'refundLease.until': { $lte: now } }],
});

const payoutTransferInFlight = {
  'payment.transferIdempotencyKey': { $nin: [null, ''] },
  'payment.stripeTransferId': { $in: [null, ''] },
  'payment.transferStatus': { $ne: 'succeeded' },
};

export type RefundLeaseOutcome = 'held' | 'busy' | 'payout_in_flight' | 'missing';

/** Take (or renew, for the same holder) the booking's refund lease. */
export const acquireRefundLease = async (bookingId: unknown, holder: string): Promise<RefundLeaseOutcome> => {
  const now = new Date();
  const taken = await Booking.updateOne(
    {
      _id: bookingId,
      $and: [{ $or: [...noLiveRefundLease(now).$or, { 'refundLease.holder': holder }] }, { $nor: [payoutTransferInFlight] }],
    },
    { $set: { refundLease: { holder, until: new Date(now.getTime() + REFUND_LEASE_MS) } } },
  );
  if (taken.matchedCount === 1) return 'held';
  const booking: any = await Booking.findById(bookingId).select('payment.transferIdempotencyKey payment.stripeTransferId payment.transferStatus').lean();
  if (!booking) return 'missing';
  const payment = booking.payment || {};
  return payment.transferIdempotencyKey && !payment.stripeTransferId && payment.transferStatus !== 'succeeded'
    ? 'payout_in_flight'
    : 'busy';
};

export const releaseRefundLease = (bookingId: unknown, holder: string) =>
  Booking.updateOne({ _id: bookingId, 'refundLease.holder': holder }, { $unset: { refundLease: '' } }).catch(() => null);
