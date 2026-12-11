import mongoose from 'mongoose';
import Booking from '../models/booking';
import Payment from '../models/payment';
import StripeEvent from '../models/stripeEvent';
import { stripe } from '../services/stripe';
import { convertFromStripeAmount } from './payment';
import { buildPaymentDiscountLedgerEntry } from './paymentDiscountLedger';
import User from '../models/user';
import PointTransaction from '../models/pointTransaction';
import DiscountCodeUsage from '../models/discountCodeUsage';
import Referral from '../models/referral';
import { buildMilestoneChargePlan } from './milestoneCharges';
import { computeGrossBookingAmount } from './payment';
import { calculateAutoDiscount, calculateDiscountedPayouts } from './discountEngine';
import { withReferralDiscount } from './referralDiscount';
import { getCheckoutCommissionPercent } from './checkoutCommission';

/**
 * 19E round 5: self-healing of milestone charges, without an admin.
 *
 * A milestone could end up "Paid" while no customer charge was recorded for it
 * (the Payment row stayed pending and no ledger entry was written), which
 * blocked the completion payout ("transfer of an earlier milestone failed")
 * and the invoices ("historical settled payment rows are missing"). A charge
 * could also succeed on Stripe without being recorded at all, when the
 * customer's checkout was replaced by a new PaymentIntent before the success
 * was applied (the webhook then only records an operator reconciliation item).
 *
 * The reconciliation only trusts Stripe: a PaymentIntent of this booking that
 * succeeded is recorded on its milestone; a milestone marked paid whose intent
 * never succeeded is reopened so the customer can pay it again. It is
 * idempotent and safe to run from the customer, the professional, the
 * completion flow and the payment page.
 */

const SETTLED_ROW_STATUSES = ['authorized', 'completed', 'partially_refunded', 'refunded'];
const UNSETTLED_ROW_STATUSES = ['pending', 'failed'];

const roundMoney = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;
const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
/** Filter value matching a stored intent id as read (a missing id matches a missing one). */
const sameIntent = (value: unknown) => str(value) || { $in: [null, ''] };

export type MilestoneReconcileOutcome = {
  /** Milestones whose succeeded charge is now recorded. */
  recorded: number[];
  /** Milestones marked paid without a succeeded charge, reopened for payment. */
  reopened: number[];
  /** Milestones that still need an operator (no recordable charge found). */
  unresolved: number[];
  /** The current checkout succeeded on Stripe and is now applied. */
  currentIntentSettled: boolean;
  /**
   * Round 6 E: Stripe's PaymentIntent search was unavailable, so a paid
   * checkout only Stripe knows about may have been missed (and no milestone
   * was reopened). The other sources were still used; run the check again.
   */
  retryRecommended: boolean;
  retryReason?: 'stripe_search_unavailable';
};

type StripeIntent = {
  id: string;
  status: string;
  amount: number;
  currency: string;
  latest_charge?: string | { id?: string } | null;
  metadata?: Record<string, string>;
};

const chargeIdOf = (intent: StripeIntent): string | undefined => {
  const latest = intent.latest_charge;
  return typeof latest === 'string' ? latest : latest?.id || undefined;
};

const retrieveIntent = async (intentId: string): Promise<StripeIntent | null> => {
  if (!intentId) return null;
  try {
    return await stripe.paymentIntents.retrieve(intentId) as unknown as StripeIntent;
  } catch (error: any) {
    if (error?.code === 'resource_missing' || error?.statusCode === 404) return null;
    throw error;
  }
};

const intentAmount = (intent: StripeIntent): number =>
  roundMoney(convertFromStripeAmount(intent.amount, intent.currency || 'eur'));

/**
 * The milestone a PaymentIntent was created for (its `milestoneIndex`
 * metadata); null when it carries none (a whole-booking checkout, or an
 * intent created before the metadata existed). An amount match alone never
 * identifies the milestone: two milestones can cost the same.
 */
export const intentMilestoneIndex = (intent: StripeIntent): number | null => {
  const raw = intent.metadata?.milestoneIndex;
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const index = Number(raw);
  return Number.isInteger(index) && index >= 0 ? index : null;
};

/** Whether a Payment row or ledger entry records a charge for this milestone. */
export const milestoneChargeRecorded = (booking: any, rows: any[], index: number): boolean => {
  const row = rows.find((candidate) => Number(candidate.milestoneIndex) === index);
  if (row && SETTLED_ROW_STATUSES.includes(String(row.status)) && Number(row.totalWithVat) > 0) return true;
  const ledger: any[] = Array.isArray(booking.paymentDiscountLedger) ? booking.paymentDiscountLedger : [];
  return ledger.some((entry) => Number(entry?.milestoneIndex) === index && Number(entry?.totalWithVat) > 0);
};

const DISCOUNT_KEYS = ['loyaltyAmount', 'repeatBuyerAmount', 'pointsDiscountAmount', 'codeDiscountAmount', 'referralDiscountAmount'] as const;
const cents = (value: unknown): number => roundMoney(Number(value) || 0);

/**
 * A discount snapshot explains a charge when it has a positive original
 * amount, its parts add up to its total, and the original minus that total is
 * the net the customer was charged.
 */
const snapshotExplainsNet = (discount: any, net: number): boolean => {
  if (!discount || !(Number(discount.originalAmount) > 0)) return false;
  const parts = roundMoney(DISCOUNT_KEYS.reduce((sum, key) => sum + cents(discount[key]), 0));
  return Math.abs(parts - cents(discount.totalDiscount)) < 0.01
    && Math.abs(cents(discount.originalAmount) - cents(discount.totalDiscount) - net) < 0.01;
};

/**
 * F1 round 5: rebuild the discount a milestone checkout gave when no stored
 * snapshot exists (Payment rows written before they kept one). The checkout
 * charged the milestone's plan amount minus its share of the booking's
 * loyalty, repeat-buyer and referral discounts: a prorated share, or for the
 * last milestone the remainder after the earlier recorded shares. That
 * computation is repeated here, and a candidate is accepted only when it
 * reproduces the row exactly: the net charged, the professional payout and
 * the platform commission, and only when the booking shows no points or code
 * and another snapshot of it records the same tier. Anything else returns null, and the charge is left for an operator instead of
 * being recorded as "no discount".
 */
export const recoverMilestoneDiscount = async (booking: any, index: number, row: any): Promise<Record<string, any> | null> => {
  const net = cents(row?.netAmount);
  if (!(net > 0)) return null;
  const commissions = [...new Set([
    Number(row?.commissionPercent), Number(booking.payment?.commissionPercent),
    await getCheckoutCommissionPercent().catch(() => NaN),
  ].filter((value) => Number.isFinite(value) && value >= 0))];
  const customerId = String(booking.customer?._id || booking.customer || '');
  const professionalId = String(booking.professional?._id || booking.professional || '');
  const projectId = booking.project ? String(booking.project?._id || booking.project) : null;
  if (!customerId || !professionalId) return null;
  const customer: any = await User.findById(customerId).select('totalSpent').lean();
  const ledger: any[] = Array.isArray(booking.paymentDiscountLedger) ? booking.paymentDiscountLedger : [];
  const earlier = ledger.filter((entry) => Number.isInteger(entry?.milestoneIndex) && entry.milestoneIndex !== index);
  for (const commissionPercent of commissions) {
    const original = buildMilestoneChargePlan(booking, commissionPercent).find((entry) => entry.index === index)?.expectedCustomerGross;
    const fullAmount = computeGrossBookingAmount(booking, commissionPercent);
    if (!(Number(original) > 0) || !(fullAmount > 0) || original! < net) continue;
    const none = { loyaltyAmount: 0, repeatBuyerAmount: 0, referralDiscountAmount: 0 };
    let full: any = null;
    let candidates: Array<Record<string, number>> = [none];
    if (Math.abs(original! - net) >= 0.01) {
      // Charged below the plan amount: repeat the checkout's discount.
      try {
        full = await withReferralDiscount(
          await calculateAutoDiscount(customerId, professionalId, projectId, fullAmount, customer?.totalSpent || 0, 0, null),
          customerId, String(booking._id), false,
        );
      } catch (error: any) {
        console.error(`[RECONCILE] Booking ${booking._id} milestone ${index}: discount rebuild failed:`, error?.message || error);
        return null;
      }
      // CodeRabbit round 5: the totals alone cannot tell loyalty from points
      // or a code, and the current tier may not be the one that priced this
      // charge. Rebuild only with evidence: no points or code on this
      // booking, no referral bound to it, and another discount snapshot of
      // this booking that records the same tier and percentages. A legacy row
      // never stored its own split, so this is the strongest proof left.
      const [pointsUsed, codeUsed, referralUsed, siblings] = await Promise.all([
        PointTransaction.exists({ relatedBooking: booking._id, source: 'redemption' }),
        DiscountCodeUsage.exists({ booking: booking._id }),
        Referral.exists({ discountBooking: booking._id }),
        Payment.find({ booking: booking._id, milestoneIndex: { $ne: index }, discount: { $exists: true } }).select('discount').lean(),
      ]);
      const pct = (value: unknown) => Number(value) || 0;
      const sameTerms = (snapshot: any) => Boolean(snapshot?.loyaltyTier)
        && snapshot.loyaltyTier === full.loyaltyDiscount.tier
        && pct(snapshot.loyaltyPercentage) === pct(full.loyaltyDiscount.percentage)
        && pct(snapshot.repeatBuyerPercentage) === pct(full.repeatBuyerDiscount.percentage);
      const snapshots = [booking.payment?.discount, ...(siblings as any[]).map((sibling) => sibling.discount)];
      if (pointsUsed || codeUsed || referralUsed || !snapshots.some(sameTerms)) {
        console.error(`[RECONCILE] Booking ${booking._id} milestone ${index}: no evidence for the discount split; left for an operator.`);
        return null;
      }
      const fullParts = {
        loyaltyAmount: full.loyaltyDiscount.amount || 0,
        repeatBuyerAmount: full.repeatBuyerDiscount.amount || 0,
        referralDiscountAmount: full.referralDiscount?.amount || 0,
      };
      const ratio = original! / fullAmount;
      candidates = [
        Object.fromEntries(Object.entries(fullParts).map(([key, amount]) => [key, roundMoney(amount * ratio)])),
        Object.fromEntries(Object.entries(fullParts).map(([key, amount]) =>
          [key, Math.max(0, roundMoney(amount - earlier.reduce((sum, entry) => sum + cents(entry?.[key]), 0)))])),
      ];
    }
    for (const parts of candidates) {
      const totalDiscount = roundMoney(parts.loyaltyAmount + parts.repeatBuyerAmount + parts.referralDiscountAmount);
      const discount = {
        ...(full ? { loyaltyTier: full.loyaltyDiscount.tier, loyaltyPercentage: full.loyaltyDiscount.percentage,
          repeatBuyerPercentage: full.repeatBuyerDiscount.percentage } : {}),
        loyaltyAmount: parts.loyaltyAmount,
        repeatBuyerAmount: parts.repeatBuyerAmount,
        pointsRedeemed: 0,
        pointsDiscountAmount: 0,
        referralDiscountAmount: parts.referralDiscountAmount,
        codeDiscountAmount: 0,
        totalDiscount,
        originalAmount: original!,
      };
      if (!snapshotExplainsNet(discount, net)) continue;
      const payouts = calculateDiscountedPayouts({
        originalAmount: original!,
        finalAmount: net,
        loyaltyDiscount: { amount: parts.loyaltyAmount },
        repeatBuyerDiscount: { amount: parts.repeatBuyerAmount },
        pointsDiscount: { discountAmount: 0 },
        referralDiscount: { amount: parts.referralDiscountAmount },
      }, commissionPercent);
      if (Math.abs(payouts.professionalPayout - cents(row.professionalPayout)) < 0.01
        && Math.abs(payouts.platformCommission - cents(row.platformCommission)) < 0.01) {
        return discount;
      }
    }
  }
  return null;
};

/**
 * Record a succeeded PaymentIntent as milestone `index`'s charge: milestone,
 * Payment row, per-payment ledger and (when it is the current checkout) the
 * booking payment. Returns false when no amounts can be recorded for it.
 */
const recordMilestoneCharge = async (bookingId: any, index: number, intent: StripeIntent): Promise<boolean> => {
  const booking: any = await Booking.findById(bookingId).select('+paymentDiscountLedger');
  if (!booking?.milestonePayments?.[index]) return false;
  const now = new Date();
  const chargeId = chargeIdOf(intent);
  const isCurrent = str(booking.payment?.stripePaymentIntentId) === intent.id;
  const gross = intentAmount(intent);

  let row: any = await Payment.findOne({ booking: booking._id, milestoneIndex: index }).lean();
  if (row && str(row.stripePaymentIntentId) && str(row.stripePaymentIntentId) !== intent.id
    && SETTLED_ROW_STATUSES.includes(String(row.status))) {
    // The row records another settled charge: never overwrite it.
    return false;
  }
  const rowAmountsMatch = row && Math.abs((Number(row.totalWithVat) || 0) - gross) < 0.01;
  const currentMatches = isCurrent && Number(booking.payment?.milestoneIndex) === index
    && Math.abs((Number(booking.payment?.totalWithVat) || 0) - gross) < 0.01;
  // F1 round 5: the ledger entry needs the discount this charge's checkout
  // gave. `booking.payment` holds it only while this is the current checkout;
  // otherwise the row's own snapshot, else a rebuilt one. A charge whose
  // discount cannot be established is not recorded: an entry with no
  // discount let the next milestone give the same discount again.
  const ledger: any[] = Array.isArray(booking.paymentDiscountLedger) ? booking.paymentDiscountLedger : [];
  const hasEntry = ledger.some((entry) => entry?.paymentIntentId === intent.id || Number(entry?.milestoneIndex) === index);
  let source: any = null;
  if (!hasEntry && (rowAmountsMatch || currentMatches)) {
    const charged = currentMatches && !rowAmountsMatch ? booking.payment : row;
    const plain = (value: any) => (value?.toObject?.() || value);
    const candidates = [currentMatches ? plain(booking.payment)?.discount : undefined, plain(row?.discount)];
    const stored = candidates.find((discount) => snapshotExplainsNet(discount, cents(charged?.netAmount)));
    const discount = stored || await recoverMilestoneDiscount(booking, index, charged);
    if (!discount) {
      console.error(`[RECONCILE] Booking ${booking._id} milestone ${index}: the discount of intent ${intent.id} cannot be established; left for an operator.`);
      return false;
    }
    source = { ...plain(charged), discount };
  }
  if (!rowAmountsMatch && !currentMatches) {
    console.error(`[RECONCILE] Booking ${booking._id} milestone ${index}: intent ${intent.id} (${gross}) has no matching recorded amounts.`);
    return false;
  }
  // CodeRabbit round 5: the milestone is marked paid with this intent BEFORE
  // its row is settled. A reopen of the milestone matches only while the
  // milestone still holds the intents it read, so once this write lands it
  // can no longer reopen a milestone whose charge is being recorded; a stop
  // between the two writes leaves a paid milestone that the next run records.
  const milestoneSet: Record<string, any> = {
    [`milestonePayments.${index}.status`]: 'paid',
    [`milestonePayments.${index}.stripePaymentIntentId`]: intent.id,
    [`milestonePayments.${index}.paidStripePaymentIntentId`]: intent.id,
  };
  const read = booking.milestonePayments[index];
  if (!read.paidAt) milestoneSet[`milestonePayments.${index}.paidAt`] = now;
  // Compare-and-set on the milestone this run read: a reopen (or another
  // recorder) that landed meanwhile wins, and this charge stays for an
  // operator instead of marking a reopened milestone paid next to its new
  // checkout.
  const marked = await Booking.updateOne({
    _id: booking._id,
    [`milestonePayments.${index}.status`]: read.status,
    [`milestonePayments.${index}.paidStripePaymentIntentId`]: sameIntent(read.paidStripePaymentIntentId),
    [`milestonePayments.${index}.stripePaymentIntentId`]: sameIntent(read.stripePaymentIntentId),
  }, { $set: milestoneSet });
  if (marked.matchedCount !== 1) {
    console.warn(`[RECONCILE] Booking ${booking._id} milestone ${index} changed while recording intent ${intent.id}; not recorded.`);
    return false;
  }
  if (row && rowAmountsMatch) {
    await Payment.updateOne(
      { _id: row._id, status: { $in: [...UNSETTLED_ROW_STATUSES, null] } },
      { $set: {
        status: 'authorized',
        stripePaymentIntentId: intent.id,
        ...(chargeId ? { stripeChargeId: chargeId } : {}),
        authorizedAt: row.authorizedAt || now,
        capturedAt: row.capturedAt || now,
      } },
    );
  } else {
    const { buildPaymentUpsertBase } = await import('../handlers/Stripe/payment');
    const base = buildPaymentUpsertBase(booking, {
      status: 'authorized',
      stripePaymentIntentId: intent.id,
      ...(chargeId ? { stripeChargeId: chargeId } : {}),
      authorizedAt: now,
      capturedAt: now,
      milestoneIndex: index,
    });
    delete (base as any).booking;
    await Payment.updateOne(
      { booking: booking._id, milestoneIndex: index },
      { $set: base, $setOnInsert: { booking: booking._id } },
      { upsert: true },
    );
  }
  if (isCurrent && UNSETTLED_ROW_STATUSES.includes(String(booking.payment?.status))) {
    // Booking-level payment fields only while the booking still stores this
    // intent: a replacement checkout saved after the read above stays
    // unpaid and never gets this intent's charge.
    const paymentSet: Record<string, any> = {
      'payment.status': 'authorized',
      'payment.authorizedAt': booking.payment.authorizedAt || now,
      'payment.capturedAt': booking.payment.capturedAt || now,
    };
    if (chargeId) paymentSet['payment.stripeChargeId'] = chargeId;
    await Booking.updateOne(
      { _id: booking._id, 'payment.stripePaymentIntentId': intent.id, 'payment.status': { $in: UNSETTLED_ROW_STATUSES } },
      { $set: paymentSet },
    );
    if (['quote_accepted', 'payment_pending'].includes(String(booking.status))) {
      const flipped = await Booking.updateOne(
        { _id: booking._id, 'payment.stripePaymentIntentId': intent.id, status: { $in: ['quote_accepted', 'payment_pending'] } },
        { $set: { status: 'booked' } },
      );
      if (flipped?.modifiedCount && booking.scheduleHoldExpiresAt) {
        const { settlePaidScheduleHoldSafely } = await import('./scheduleHoldSettlement');
        await settlePaidScheduleHoldSafely(booking._id);
      }
    }
  }

  if (source) {
    const entry = buildPaymentDiscountLedgerEntry({ ...source, stripePaymentIntentId: intent.id, milestoneIndex: index }, now);
    if (entry) {
      await Booking.updateOne(
        { _id: booking._id, 'paymentDiscountLedger.paymentIntentId': { $ne: intent.id }, 'paymentDiscountLedger.milestoneIndex': { $ne: index } },
        { $push: { paymentDiscountLedger: entry } },
      );
    }
  }
  // An operator item raised for this intent (superseded checkout) is settled.
  await StripeEvent.updateMany(
    { 'reconciliation.paymentIntentId': intent.id, 'reconciliation.resolvedAt': null },
    { $set: { 'reconciliation.resolvedAt': now, 'reconciliation.note': `Recorded as milestone ${index + 1} payment by automatic reconciliation` } },
  ).catch(() => undefined);
  return true;
};

/** Round 6 F: the Payment row of a milestone charge only the ledger records. */
const recordMilestoneRowFromLedger = async (booking: any, index: number, entry: any, intent: StripeIntent): Promise<boolean> => {
  const now = new Date();
  const chargeId = chargeIdOf(intent);
  const discountKeys = ['originalAmount', 'loyaltyAmount', 'repeatBuyerAmount', 'pointsDiscountAmount',
    'codeDiscountAmount', 'referralDiscountAmount', 'totalDiscount'];
  const discount = Object.fromEntries(discountKeys
    .filter((key) => entry[key] != null && Number.isFinite(Number(entry[key])))
    .map((key) => [key, Number(entry[key])]));
  const net = Number(entry.netAmount);
  const row: Record<string, any> = {
    booking: booking._id,
    bookingNumber: booking.bookingNumber,
    customer: booking.customer?._id || booking.customer,
    ...(booking.professional ? { professional: booking.professional?._id || booking.professional } : {}),
    milestoneIndex: index,
    ...(booking.milestonePayments?.[index]?.title ? { milestoneTitle: String(booking.milestonePayments[index].title).slice(0, 200) } : {}),
    status: 'authorized',
    method: 'card',
    currency: str(entry.currency) || String(intent.currency || booking.payment?.currency || 'EUR').toUpperCase(),
    amount: Number.isFinite(net) ? net : Number(entry.totalWithVat),
    ...Object.fromEntries(['netAmount', 'vatAmount', 'vatRate', 'totalWithVat', 'platformCommission', 'professionalPayout']
      .filter((key) => entry[key] != null && Number.isFinite(Number(entry[key])))
      .map((key) => [key, Number(entry[key])])),
    ...(typeof entry.reverseCharge === 'boolean' ? { reverseCharge: entry.reverseCharge } : {}),
    ...(Object.keys(discount).length ? { discount } : {}),
    stripePaymentIntentId: intent.id,
    ...(chargeId ? { stripeChargeId: chargeId } : {}),
    authorizedAt: now,
    capturedAt: now,
  };
  try {
    const result = await Payment.updateOne(
      { booking: booking._id, milestoneIndex: index },
      { $setOnInsert: row },
      { upsert: true },
    );
    return result.upsertedCount === 1;
  } catch (error: any) {
    // Another row already holds this intent: an operator decides.
    console.error(`[RECONCILE] Booking ${booking._id} milestone ${index}: could not record the row of intent ${intent.id}:`, error?.message || error);
    return false;
  }
};

/**
 * Round 6 E: succeeded intents Stripe tags with this booking. A paid
 * checkout whose webhook never arrived (and whose booking was then pointed at
 * a new checkout) left no reconciliation item, so the item list alone never
 * found it (BK-2026-000152). Search can be unavailable (account region, API
 * version) or lag about a minute behind; the recheck then works from the
 * other sources.
 */
const searchSucceededIntents = async (bookingId: string): Promise<{ intents: StripeIntent[]; available: boolean }> => {
  const api: any = stripe.paymentIntents;
  if (typeof api?.search !== 'function' || !mongoose.Types.ObjectId.isValid(bookingId)) return { intents: [], available: false };
  try {
    const result: any = await api.search({ query: `metadata['bookingId']:'${bookingId}' AND status:'succeeded'`, limit: 100 });
    return { intents: Array.isArray(result?.data) ? result.data : [], available: true };
  } catch (error: any) {
    console.warn(`[RECONCILE] Booking ${bookingId}: PaymentIntent search failed:`, error?.message || error);
    return { intents: [], available: false };
  }
};

/** Succeeded intents of this booking that Stripe holds but no milestone records. */
const unappliedSucceededIntents = async (booking: any, rows: any[]): Promise<{ intents: StripeIntent[]; searchAvailable: boolean }> => {
  const items: any[] = await StripeEvent.find({
    'reconciliation.required': true,
    'reconciliation.resolvedAt': null,
    'reconciliation.bookingId': booking._id,
  }).select('reconciliation').lean();
  const applied = new Set<string>([
    ...rows.filter((row) => SETTLED_ROW_STATUSES.includes(String(row.status))).map((row) => str(row.stripePaymentIntentId)),
    ...(booking.paymentDiscountLedger || []).map((entry: any) => str(entry?.paymentIntentId)),
    ...(booking.milestonePayments || [])
      .filter((milestone: any) => milestone?.status === 'paid')
      .map((milestone: any) => str(milestone.paidStripePaymentIntentId)),
  ].filter(Boolean));
  const intents: StripeIntent[] = [];
  const seen = new Set<string>();
  const keep = (intent: StripeIntent | null) => {
    if (!intent || seen.has(intent.id) || applied.has(intent.id)) return;
    if (intent.status !== 'succeeded' || intent.metadata?.bookingId !== String(booking._id)) return;
    // An extra-cost charge is never a milestone or booking checkout.
    if (intent.metadata?.type === 'extra_cost' || intent.id === str(booking.payment?.extraCostStripePaymentIntentId)) return;
    seen.add(intent.id);
    intents.push(intent);
  };
  // Operator items, then unsettled rows (a row keeps the intent of the
  // checkout that created it), then Stripe's own list for this booking.
  const candidateIds = [
    ...items.map((item) => str(item.reconciliation?.paymentIntentId)),
    ...rows.filter((row) => UNSETTLED_ROW_STATUSES.includes(String(row.status))).map((row) => str(row.stripePaymentIntentId)),
  ];
  for (const intentId of candidateIds) {
    if (!intentId || seen.has(intentId) || applied.has(intentId)) continue;
    keep(await retrieveIntent(intentId));
  }
  const search = await searchSucceededIntents(String(booking._id));
  for (const intent of search.intents) keep(intent);
  return { intents, searchAvailable: search.available };
};

export const reconcileMilestonePayments = async (bookingId: string): Promise<MilestoneReconcileOutcome> => {
  const outcome: MilestoneReconcileOutcome = { recorded: [], reopened: [], unresolved: [], currentIntentSettled: false, retryRecommended: false };
  const searchUnavailable = () => {
    outcome.retryRecommended = true;
    outcome.retryReason = 'stripe_search_unavailable';
  };
  if (!mongoose.Types.ObjectId.isValid(String(bookingId))) return outcome;
  let booking: any = await Booking.findById(bookingId).select('+paymentDiscountLedger').lean();
  if (!booking) return outcome;

  // 1. The current checkout succeeded on Stripe but was never applied (the
  //    confirm call failed and the webhook did not arrive or failed).
  const currentIntentId = str(booking.payment?.stripePaymentIntentId);
  if (currentIntentId && UNSETTLED_ROW_STATUSES.includes(String(booking.payment?.status))) {
    const intent = await retrieveIntent(currentIntentId);
    const { settleSucceededPaymentIntent } = await import('../handlers/Stripe/webhooks');
    if (intent?.status === 'succeeded') {
      // An adoption interrupted after the booking write leaves the row of
      // this checkout on the replaced intent; settlement only sets the
      // intent on insert, so point the unsettled row at it first.
      const { adoptUnsettledPaymentRow } = await import('../handlers/Stripe/payment');
      await adoptUnsettledPaymentRow(booking, intent.id);
      await settleSucceededPaymentIntent(intent as any);
      outcome.currentIntentSettled = true;
      booking = await Booking.findById(bookingId).select('+paymentDiscountLedger').lean();
    } else if (intent && !['processing', 'requires_capture'].includes(intent.status)) {
      // 0. The customer paid a checkout that was then replaced by this one
      //    (same amount, never paid): adopt the paid intent instead.
      const rows: any[] = await Payment.find({ booking: booking._id }).lean();
      const expected = Number(booking.payment?.totalWithVat);
      const currentMilestone = Number.isInteger(booking.payment?.milestoneIndex) ? Number(booking.payment.milestoneIndex) : null;
      // Same amount AND the same milestone (or a whole-booking checkout for
      // a booking without milestones); the current checkout is cancelled
      // only once such a match is confirmed.
      const found = await unappliedSucceededIntents(booking, rows);
      if (!found.searchAvailable) searchUnavailable();
      const paid = found.intents
        .filter((candidate) => Number.isFinite(expected) && Math.abs(intentAmount(candidate) - expected) < 0.01)
        .filter((candidate) => intentMilestoneIndex(candidate) === currentMilestone);
      if (paid.length === 1) {
        let replacedIsUnpaid = intent.status === 'canceled';
        if (!replacedIsUnpaid) {
          try {
            const cancelled: any = await stripe.paymentIntents.cancel(currentIntentId);
            replacedIsUnpaid = cancelled?.status === 'canceled';
          } catch (cancelError: any) {
            console.error(`[RECONCILE] Could not cancel replaced intent ${currentIntentId}:`, cancelError?.message || cancelError);
          }
        }
        if (replacedIsUnpaid) {
          const adopted = await Booking.updateOne(
            { _id: booking._id, 'payment.stripePaymentIntentId': currentIntentId, 'payment.status': { $in: UNSETTLED_ROW_STATUSES } },
            { $set: { 'payment.stripePaymentIntentId': paid[0].id }, $unset: { 'payment.stripeClientSecret': '' } },
          );
          if (adopted.modifiedCount === 1) {
            await Payment.updateOne(
              { booking: booking._id, stripePaymentIntentId: currentIntentId, status: { $in: UNSETTLED_ROW_STATUSES } },
              { $set: { stripePaymentIntentId: paid[0].id } },
            );
            await settleSucceededPaymentIntent(paid[0] as any);
            await StripeEvent.updateMany(
              { 'reconciliation.paymentIntentId': paid[0].id, 'reconciliation.resolvedAt': null },
              { $set: { 'reconciliation.resolvedAt': new Date(), 'reconciliation.note': 'Adopted as the booking payment by automatic reconciliation' } },
            ).catch(() => undefined);
            outcome.currentIntentSettled = true;
            booking = await Booking.findById(bookingId).select('+paymentDiscountLedger').lean();
          }
        }
      }
    }
  }
  const milestones: any[] = Array.isArray(booking?.milestonePayments) ? booking.milestonePayments : [];
  if (!milestones.length) return outcome;

  const rows: any[] = await Payment.find({ booking: booking._id, milestoneIndex: { $ne: null } }).lean();
  const { intents: orphans, searchAvailable } = await unappliedSucceededIntents(booking, rows);
  if (!searchAvailable) searchUnavailable();

  const belongsHere = (intent: StripeIntent | null, index: number): intent is StripeIntent =>
    Boolean(intent && intent.status === 'succeeded' && intent.metadata?.bookingId === String(booking._id)
      && [null, index].includes(intentMilestoneIndex(intent)));

  const unrecordedAtStart = milestones
    .map((milestone, index) => (milestone?.status === 'paid' && !milestoneChargeRecorded(booking, rows, index) ? index : -1))
    .filter((index) => index >= 0);

  for (let index = 0; index < milestones.length; index += 1) {
    const milestone = milestones[index];
    if (milestone?.status !== 'paid') continue;
    const ownIntentId = str(milestone.paidStripePaymentIntentId) || str(milestone.stripePaymentIntentId);
    const ledgerEntries: any[] = Array.isArray(booking.paymentDiscountLedger) ? booking.paymentDiscountLedger : [];
    // Round 6 E (BK-2026-000152): a checkout from before ledger entries
    // carried their milestone wrote an entry for this milestone's paid intent
    // without the index, so nothing counted it as this milestone's charge.
    // Tag it (Stripe confirms the intent and its amount) so every reader finds it.
    if (ownIntentId && !milestoneChargeRecorded(booking, rows, index)) {
      const untagged = ledgerEntries.find((entry) => str(entry?.paymentIntentId) === ownIntentId
        && !Number.isInteger(entry?.milestoneIndex) && Number(entry?.totalWithVat) > 0);
      const paid = untagged ? await retrieveIntent(ownIntentId) : null;
      if (untagged && belongsHere(paid, index) && Math.abs(intentAmount(paid) - Number(untagged.totalWithVat)) < 0.01) {
        const tagged = await Booking.updateOne(
          { _id: booking._id, 'paymentDiscountLedger.milestoneIndex': { $ne: index } },
          { $set: { 'paymentDiscountLedger.$[entry].milestoneIndex': index } },
          { arrayFilters: [{ 'entry.paymentIntentId': ownIntentId, 'entry.milestoneIndex': null }] },
        );
        if (tagged.modifiedCount === 1) {
          untagged.milestoneIndex = index;
          const row = rows.find((candidate) => Number(candidate.milestoneIndex) === index);
          // An unsettled row of this charge is settled just below.
          if (!row || !UNSETTLED_ROW_STATUSES.includes(String(row.status))) {
            outcome.recorded.push(index);
            continue;
          }
        }
      }
    }
    if (milestoneChargeRecorded(booking, rows, index)
      && !rows.some((candidate) => Number(candidate.milestoneIndex) === index)) {
      // Round 6 F: the ledger records this milestone's charge but it has no
      // Payment row at all, so a refund (and the invoices) could not find the
      // charge. Write the row from the ledger entry once Stripe confirms it.
      const entry = ledgerEntries.filter((candidate) => Number(candidate?.milestoneIndex) === index && Number(candidate?.totalWithVat) > 0).pop();
      const intentId = str(entry?.paymentIntentId) || ownIntentId;
      const paid = intentId ? await retrieveIntent(intentId) : null;
      const created = belongsHere(paid, index) && Math.abs(intentAmount(paid) - Number(entry?.totalWithVat)) < 0.01
        && await recordMilestoneRowFromLedger(booking, index, entry, paid);
      outcome[created ? 'recorded' : 'unresolved'].push(index);
      continue;
    }
    if (milestoneChargeRecorded(booking, rows, index)) {
      // The Payment row may have been settled with another (adopted) intent
      // while the booking write that followed failed: finish that repair
      // from the row. A row and milestone that agree are done.
      const row = rows.find((candidate) => Number(candidate.milestoneIndex) === index);
      const rowIntentId = str(row?.stripePaymentIntentId);
      // CodeRabbit round 5: confirm wrote the ledger entry, but the row still
      // held the replaced intent and the webhook arrived after the next
      // checkout (so it skipped this intent). Settle that row from Stripe,
      // only while it is still the unsettled row this run read.
      if (row && ownIntentId && UNSETTLED_ROW_STATUSES.includes(String(row.status))
        && ledgerEntries.some((entry) => str(entry?.paymentIntentId) === ownIntentId)) {
        const paid = await retrieveIntent(ownIntentId);
        let settled = false;
        if (belongsHere(paid, index) && Math.abs(intentAmount(paid) - (Number(row.totalWithVat) || 0)) < 0.01) {
          const chargeId = chargeIdOf(paid);
          const now = new Date();
          const result = await Payment.updateOne(
            { _id: row._id, status: { $in: UNSETTLED_ROW_STATUSES }, stripePaymentIntentId: rowIntentId || { $in: [null, ''] } },
            { $set: { status: 'authorized', stripePaymentIntentId: ownIntentId, ...(chargeId ? { stripeChargeId: chargeId } : {}),
              authorizedAt: row.authorizedAt || now, capturedAt: row.capturedAt || now } },
          );
          settled = result.modifiedCount === 1;
        }
        // A row that stays unsettled is reported, never silently skipped.
        outcome[settled ? 'recorded' : 'unresolved'].push(index);
        continue;
      }
      // Round 6 E: the ledger records this milestone's charge under another
      // intent than the milestone holds (the milestone was pointed at a new
      // checkout after it was paid) and the row stayed unsettled. Before, the
      // recheck skipped it silently while the booking kept showing the
      // milestone as "verifying". Record that intent, as Stripe confirms it.
      const ledgerIntentId = str(ledgerEntries.filter((entry) => Number(entry?.milestoneIndex) === index).pop()?.paymentIntentId);
      if (row && ledgerIntentId && ledgerIntentId !== ownIntentId && UNSETTLED_ROW_STATUSES.includes(String(row.status))) {
        const paid = await retrieveIntent(ledgerIntentId);
        const recorded = belongsHere(paid, index) && await recordMilestoneCharge(booking._id, index, paid);
        outcome[recorded ? 'recorded' : 'unresolved'].push(index);
        continue;
      }
      // CodeRabbit round 5: the row was settled but the ledger write after it
      // failed. The next checkout reads the ledger, so record the entry from
      // the row's own intent (recordMilestoneCharge is idempotent for a row
      // that already holds this intent).
      if (rowIntentId && SETTLED_ROW_STATUSES.includes(String(row?.status))
        && !ledgerEntries.some((entry) => Number(entry?.milestoneIndex) === index)) {
        const rowIntent = await retrieveIntent(rowIntentId);
        if (belongsHere(rowIntent, index)) {
          if (await recordMilestoneCharge(booking._id, index, rowIntent)) {
            outcome.recorded.push(index);
            const orphanAt = orphans.findIndex((intent) => intent.id === rowIntent.id);
            if (orphanAt >= 0) orphans.splice(orphanAt, 1);
          } else {
            // A confirmed charge whose discount cannot be established: an
            // operator. (The last checkout prorates while an earlier entry is
            // missing, so it never gives a discount twice meanwhile.)
            outcome.unresolved.push(index);
          }
        }
        continue;
      }
      if (!rowIntentId || !ownIntentId || rowIntentId === ownIntentId
        || !SETTLED_ROW_STATUSES.includes(String(row?.status))) continue;
      const rowIntent = await retrieveIntent(rowIntentId);
      if (belongsHere(rowIntent, index) && await recordMilestoneCharge(booking._id, index, rowIntent)) {
        outcome.recorded.push(index);
        const orphanAt = orphans.findIndex((intent) => intent.id === rowIntent.id);
        if (orphanAt >= 0) orphans.splice(orphanAt, 1);
      }
      continue;
    }
    const ownIntent = ownIntentId ? await retrieveIntent(ownIntentId) : null;
    let recorded = false;
    if (belongsHere(ownIntent, index)) {
      recorded = await recordMilestoneCharge(booking._id, index, ownIntent);
    }
    if (!recorded) {
      // A replaced checkout that succeeded: created for this milestone and
      // charging this milestone's recorded amount.
      const row = rows.find((candidate) => Number(candidate.milestoneIndex) === index);
      const expected = Number(row?.totalWithVat);
      const match = Number.isFinite(expected) && expected > 0
        ? orphans.filter((intent) => intentMilestoneIndex(intent) === index
          && Math.abs(intentAmount(intent) - expected) < 0.01)
        : [];
      if (match.length === 1) {
        recorded = await recordMilestoneCharge(booking._id, index, match[0]);
        if (recorded) orphans.splice(orphans.indexOf(match[0]), 1);
      } else if (match.length === 0 && Number.isFinite(expected) && expected > 0) {
        // Older payments: PaymentIntents created before checkouts carried a
        // `milestoneIndex` have no milestone tag (BK-2026-000152), so the rule
        // above can never match them. Such an untagged paid intent is used
        // only when nothing else could claim it: it is the only untagged
        // orphan with this milestone's amount, and this is the only paid
        // milestone without a recorded charge that costs that amount.
        // Anything ambiguous is left for an operator.
        const sameAmount = (amount: number) => Math.abs(amount - expected) < 0.01;
        const legacy = orphans.filter((intent) => intentMilestoneIndex(intent) === null
          && sameAmount(intentAmount(intent)));
        const rivals = unrecordedAtStart.filter((other) => other !== index
          && !outcome.recorded.includes(other)
          && sameAmount(Number(rows.find((candidate) => Number(candidate.milestoneIndex) === other)?.totalWithVat)));
        if (legacy.length === 1 && rivals.length === 0) {
          recorded = await recordMilestoneCharge(booking._id, index, legacy[0]);
          if (recorded) orphans.splice(orphans.indexOf(legacy[0]), 1);
        }
      }
    }
    if (recorded) {
      outcome.recorded.push(index);
      continue;
    }
    // Round 6 E: never reopen while Stripe's search was unavailable: a paid
    // replacement checkout only the search finds would be charged again.
    if (ownIntent && ['requires_payment_method', 'canceled', 'requires_confirmation', 'requires_action'].includes(ownIntent.status)
      && orphans.length === 0 && searchAvailable) {
      // Marked paid but never charged. QA1 N6: the never-paid intent must not
      // stay payable next to the new checkout of the reopened milestone, so
      // it is reopened only once Stripe confirms the cancellation (only then
      // can the intent no longer be charged).
      let cancelled = ownIntent.status === 'canceled';
      if (!cancelled) {
        try {
          const result: any = await stripe.paymentIntents.cancel(ownIntentId);
          cancelled = result?.status === 'canceled';
        } catch (cancelError: any) {
          console.warn(`[RECONCILE] Could not cancel the never-paid intent ${ownIntentId}:`, cancelError?.message || cancelError);
          // It may have succeeded in the meantime: record it then.
          const reread = await retrieveIntent(ownIntentId).catch(() => null);
          if (belongsHere(reread, index) && await recordMilestoneCharge(booking._id, index, reread)) {
            outcome.recorded.push(index);
            continue;
          }
          cancelled = reread?.status === 'canceled';
        }
      }
      // recordMilestoneCharge writes the row before the milestone: a row
      // settled meanwhile with another charge means it was paid.
      const settledRow = cancelled && await Payment.exists({ booking: booking._id, milestoneIndex: index,
        status: { $in: SETTLED_ROW_STATUSES }, stripePaymentIntentId: { $nin: [ownIntentId, null, ''] } });
      if (cancelled && !settledRow) {
        // Only while the milestone still holds the intents read above: a
        // charge recorded meanwhile (webhook, another run) changes them and
        // must never be reopened.
        const reopened = await Booking.updateOne(
          { _id: booking._id, [`milestonePayments.${index}.status`]: 'paid', [`milestonePayments.${index}.payoutTransferId`]: null,
            [`milestonePayments.${index}.paidStripePaymentIntentId`]: sameIntent(milestone.paidStripePaymentIntentId),
            [`milestonePayments.${index}.stripePaymentIntentId`]: sameIntent(milestone.stripePaymentIntentId),
            // CodeRabbit round 5: never while the booking's current checkout
            // pays this milestone with another intent. Confirm and the webhook
            // write that checkout's paid status to the booking before its row,
            // so this one write sees every recorder (see recordMilestoneCharge).
            $or: [{ 'payment.milestoneIndex': { $ne: index } }, { 'payment.stripePaymentIntentId': ownIntentId }] },
          { $set: { [`milestonePayments.${index}.status`]: 'pending' },
            $unset: { [`milestonePayments.${index}.paidAt`]: '', [`milestonePayments.${index}.paidStripePaymentIntentId`]: '' } },
        );
        if (reopened.modifiedCount === 1) {
          outcome.reopened.push(index);
          console.warn(`[RECONCILE] Booking ${booking._id} milestone ${index} was marked paid but intent ${ownIntentId} is ${ownIntent.status}; cancelled and reopened for payment.`);
          continue;
        }
      }
    }
    outcome.unresolved.push(index);
  }
  return outcome;
};

/** Paid milestones that still have no recorded customer charge. */
export const unrecordedPaidMilestones = async (bookingId: string): Promise<number[]> => {
  const booking: any = await Booking.findById(bookingId).select('+paymentDiscountLedger milestonePayments').lean();
  const milestones: any[] = Array.isArray(booking?.milestonePayments) ? booking.milestonePayments : [];
  if (!milestones.length) return [];
  const rows: any[] = await Payment.find({ booking: booking._id, milestoneIndex: { $ne: null } }).lean();
  return milestones
    .map((milestone, index) => (milestone?.status === 'paid' && !milestoneChargeRecorded(booking, rows, index) ? index : -1))
    .filter((index) => index >= 0);
};
