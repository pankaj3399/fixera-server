import Booking from '../models/booking';
import Payment from '../models/payment';

/**
 * Round 6 F: what a refund request can return on a milestone booking.
 *
 * Refundable is the professional's share incl. the customer's VAT of every
 * PAID milestone, completed or not; Fixtract's fee and its VAT are never
 * refunded. Unpaid milestones are not refundable (they are simply not charged
 * once the booking ends). Each milestone is refunded on its own charge, so
 * a milestone is refundable only up to what is left of that charge, and a
 * milestone already paid out to the professional is not refundable.
 */

const money = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;
const finite = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

export type MilestoneRefundCharge = {
  index: number;
  intentId: string;
  /** The booking's current checkout (refunded through executeRefund). */
  isCurrent: boolean;
  /** Cash still refundable on this charge for this milestone. */
  refundable: number;
  /** Customer VAT rate of this charge, in percent (0 under reverse charge). */
  vatRate: number;
};

/** Customer VAT rate (percent) of a recorded charge. */
export const chargeVatRate = (charge: any, fallback = 0): number => {
  if (!charge) return fallback;
  if (charge.reverseCharge === true) return 0;
  const rate = finite(charge.vatRate);
  if (rate !== null && rate >= 0) return rate;
  const net = finite(charge.netAmount);
  const vat = finite(charge.vatAmount);
  return net !== null && net > 0 && vat !== null && vat >= 0 ? (vat / net) * 100 : fallback;
};

const withVat = (net: number, rate: number): number => money(Math.max(0, net) * (1 + rate / 100));

const paidIntentOf = (milestone: any): string =>
  String(milestone?.paidStripePaymentIntentId || milestone?.stripePaymentIntentId || '');

const SETTLED_ROW = ['authorized', 'completed', 'partially_refunded'];

const isCurrentCheckout = (booking: any, milestone: any, index: number): boolean => {
  const payment = booking?.payment || {};
  const intentId = paidIntentOf(milestone);
  return Number.isInteger(payment.milestoneIndex)
    ? payment.milestoneIndex === index
    : Boolean(intentId) && intentId === String(payment.stripePaymentIntentId || '');
};

/**
 * Paid earlier milestones, not paid out, whose charge has no recorded
 * Payment row (so they cannot be refunded yet).
 */
export const earlierMilestonesWithoutChargeRow = (booking: any, rows: any[]): number[] =>
  (Array.isArray(booking?.milestonePayments) ? booking.milestonePayments : [])
    .map((milestone: any, index: number) => {
      if (milestone?.status !== 'paid' || isCurrentCheckout(booking, milestone, index)) return -1;
      if (milestone.payoutTransferId && !milestone.payoutReversedAt) return -1;
      const intentId = paidIntentOf(milestone);
      const row = rows.find((candidate) => intentId && candidate.stripePaymentIntentId === intentId)
        || rows.find((candidate) => Number(candidate.milestoneIndex) === index);
      return row && SETTLED_ROW.includes(String(row.status)) ? -1 : index;
    })
    .filter((index: number) => index >= 0);

/**
 * The refundable part of every paid milestone. `ledger` and `rows` are the
 * booking's per-payment ledger and milestone Payment rows; without them (a
 * booking read without its ledger) an earlier milestone counts at its plan
 * amount and the current checkout's VAT rate. `currentChargeLeft` is the cash
 * still refundable on the current checkout's charge.
 */
export const milestoneRefundCharges = (
  booking: any,
  currentChargeLeft: number,
  ledger?: any[],
  rows?: any[],
): MilestoneRefundCharge[] => {
  const milestones: any[] = Array.isArray(booking?.milestonePayments) ? booking.milestonePayments : [];
  const payment = booking?.payment || {};
  const currentIntent = String(payment.stripePaymentIntentId || '');
  const currentRate = chargeVatRate(payment);
  const currentSettled = ['authorized', 'completed', 'partially_refunded'].includes(String(payment.status));
  const charges: MilestoneRefundCharge[] = [];
  milestones.forEach((milestone: any, index: number) => {
    if (milestone?.status !== 'paid') return;
    const intentId = paidIntentOf(milestone);
    const isCurrent = isCurrentCheckout(booking, milestone, index);
    if (isCurrent) {
      if (!currentSettled) return;
      const net = finite(payment.professionalPayout);
      const share = withVat(net !== null && net > 0 ? net : Number(milestone.amount) || 0, currentRate);
      const left = Math.min(share - (Number(payment.refundAmount) || 0), currentChargeLeft);
      charges.push({ index, intentId: currentIntent, isCurrent: true, refundable: money(Math.max(0, left)), vatRate: currentRate });
      return;
    }
    // Paid out already: the money is with the professional.
    if (milestone.payoutTransferId && !milestone.payoutReversedAt) return;
    const row = rows?.find((candidate) => intentId && candidate.stripePaymentIntentId === intentId)
      || rows?.find((candidate) => Number(candidate.milestoneIndex) === index);
    const entry = ledger?.find((candidate) => intentId && candidate.paymentIntentId === intentId)
      || ledger?.find((candidate) => Number(candidate.milestoneIndex) === index);
    // A refund is recorded on the milestone's Payment row (the invoices read
    // it there): without a recorded charge row it cannot be refunded here.
    if (rows && !(row && SETTLED_ROW.includes(String(row.status)))) return;
    const recorded = row || entry;
    const rate = chargeVatRate(recorded, currentRate);
    const net = finite(recorded?.professionalPayout ?? entry?.professionalPayout);
    const share = withVat(net !== null && net > 0 ? net : Number(milestone.amount) || 0, rate);
    const refunded = Number(milestone.refundedAmount) || 0;
    const total = finite(recorded?.totalWithVat);
    const chargeLeft = total !== null ? total - refunded : share;
    const left = Math.min(share - refunded, chargeLeft);
    charges.push({ index, intentId, isCurrent: false, refundable: money(Math.max(0, left)), vatRate: rate });
  });
  return charges;
};

const loadRefundSources = (booking: any) => Promise.all([
  Booking.findById(booking._id).select('+paymentDiscountLedger').lean(),
  Payment.find({ booking: booking._id, milestoneIndex: { $ne: null } })
    .select('milestoneIndex status stripePaymentIntentId professionalPayout totalWithVat netAmount vatAmount vatRate reverseCharge')
    .lean(),
]);

export const loadMilestoneRefundCharges = async (booking: any, currentChargeLeft: number): Promise<MilestoneRefundCharge[]> => {
  let [ledgerDoc, rows] = await loadRefundSources(booking);
  // Round 6 F: a paid earlier milestone whose charge was never recorded on
  // its row used to need a manual "Recheck payment" before it counted. The
  // reconciliation records it here once Stripe confirms the charge; anything
  // it cannot confirm stays out of the refund.
  if (earlierMilestonesWithoutChargeRow(booking, rows as any[]).length) {
    try {
      const { reconcileMilestonePayments } = await import('./milestonePaymentReconcile');
      const outcome = await reconcileMilestonePayments(String(booking._id));
      if (outcome.recorded.length) [ledgerDoc, rows] = await loadRefundSources(booking);
    } catch (error: any) {
      console.warn(`[REFUND] Booking ${booking._id}: could not reconcile the earlier milestone charges:`, error?.message || error);
    }
  }
  const ledger: any[] = Array.isArray((ledgerDoc as any)?.paymentDiscountLedger) ? (ledgerDoc as any).paymentDiscountLedger : [];
  return milestoneRefundCharges(booking, currentChargeLeft, ledger, rows as any[]);
};

export const totalRefundable = (charges: MilestoneRefundCharge[]): number =>
  money(charges.reduce((sum, charge) => sum + charge.refundable, 0));

/**
 * Split a refund over the charges: the current checkout first, then the
 * earlier milestones from the latest back.
 */
export const planMilestoneRefund = (charges: MilestoneRefundCharge[], amount: number): Array<{ index: number; amount: number; isCurrent: boolean }> => {
  const ordered = [...charges].sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent) || b.index - a.index);
  let left = money(Math.max(0, amount));
  const plan: Array<{ index: number; amount: number; isCurrent: boolean }> = [];
  for (const charge of ordered) {
    if (left <= 0) break;
    const part = money(Math.min(left, charge.refundable));
    if (part <= 0) continue;
    plan.push({ index: charge.index, amount: part, isCurrent: charge.isCurrent });
    left = money(left - part);
  }
  return plan;
};
