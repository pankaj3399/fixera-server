/**
 * Stripe Payment Handlers
 * Handles payment intent creation, capture, transfer, and refunds
 */

import { Request, Response } from 'express';
import { waitUntil } from '@vercel/functions';
import mongoose from 'mongoose';
import { randomUUID } from 'crypto';
import Stripe from 'stripe';
import { stripe, STRIPE_CONFIG } from '../../services/stripe';
import Booking from '../../models/booking';
import User from '../../models/user';
import Payment from '../../models/payment';
import StripeEvent from '../../models/stripeEvent';
import { paymentRowFilter } from '../../utils/paymentRowFilter';
import {
  buildPaymentIntentIdempotencyKey,
  buildTransferIdempotencyKey,
  generateIdempotencyKey,
  convertToStripeAmount,
  convertFromStripeAmount,
  calculateProfessionalPayout,
  calculatePlatformCommission,
  calculateStripeFee,
  validatePaymentAmount,
  validateCurrency,
  buildPaymentMetadata,
  buildTransferMetadata,
  determineBookingCurrency,
  computeGrossBookingAmount,
  quoteAmountIncludesSelectedExtras,
  selectedOptionLabel,
} from '../../utils/payment';
import { getCheckoutCommissionPercent } from '../../utils/checkoutCommission';
import { buildMilestoneChargePlan } from '../../utils/milestoneCharges';
import { canRetryTransfer, getTransferStatus, requireProfessionalPayout } from '../../utils/paymentSafety';
import { chargeTransferCapacity, floorMinorAmount } from '../../utils/chargeTransferCapacity';
import { resolveSupplierPayoutVatRate, supplierVatOn, type SupplierPayoutVatRate } from '../../utils/supplierPayoutVat';
import { UserFacingError } from '../../utils/appErrors';
import { markRedemptionReservationBound, pointsReservationKey as pointsReservationKey_, releaseRedemptionPointsSafely, reserveRedemptionPoints } from '../../utils/pointsSystem';
import { bindReferralReservation, releaseReferralReservation, withReferralDiscount } from '../../utils/referralDiscount';
import { calculateVAT } from '../../utils/vat';
import { calculateVatFromPricingLines } from '../../utils/vatLineCalculation';
import { parseVatCountryCode, requiresVatRfqReview } from '../../utils/vatManagement';
import PlatformSettings from '../../models/platformSettings';
import {
  loadBasePaymentRows,
  recordBasePaymentRefund,
} from '../../utils/paymentRefundLedger';
import { summarizeBaseRefunds } from '../../utils/paymentRefunds';
import { isBookingStarted, leavesBillableRemainder, preparePartialRefundCancellation } from '../../utils/refundFinalization';
import { calculateAutoDiscount, validateDiscountCode, MINIMUM_PAYMENT_AMOUNT } from '../../utils/discountEngine';
// deductPoints moved to webhook handler (handlePaymentIntentSucceeded)
import { calculateDiscountedPayouts } from '../../utils/discountEngine';
import { recordPaymentDiscountSnapshot } from '../../utils/paymentDiscountLedger';
import { acquireRefundLease, noLiveRefundLease, releaseRefundLease } from '../../utils/refundLease';
import { commissionedPricingLines, commissionedQuoteAmount } from '../../utils/customerPricing';
import { auditLog } from '../../utils/auditLogger';
import { notifyBookingPaymentConfirmed } from '../../utils/notifications/bookingPaymentNotify';
import CheckoutSession from '../../models/checkoutSession';
import { findOpenCheckoutForCustomer, hydrateCheckoutBooking, persistCheckoutPayment } from '../../utils/checkoutSession';
import { CHECKOUT_SLOT_UNAVAILABLE_MESSAGE, promoteCheckoutSession } from './checkoutPromotion';
import { settlePaidScheduleHoldSafely } from '../../utils/scheduleHoldSettlement';

const extractParticipantIds = (booking: any, professionalOverride?: any) => {
  const customerId = (booking.customer as any)?._id || booking.customer;
  const professionalSource = professionalOverride || booking.professional;
  const professionalId = (professionalSource as any)?._id || professionalSource || undefined;
  return { customerId, professionalId };
};

/**
 * VAT-inclusive amount actually paid by the customer, matching what booking
 * details and the invoice show. `payment.amount` is the pre-VAT net and must
 * never be presented as the paid amount.
 */
const grossPaidAmount = (payment: any): number | undefined => {
  const gross = Number(payment?.totalWithVat);
  if (Number.isFinite(gross)) return gross;
  const net = Number(payment?.amount);
  return Number.isFinite(net) ? net : undefined;
};

const ALLOWED_PAYMENT_OVERRIDE_KEYS = new Set([
  'status',
  'method',
  'netAmount',
  'vatAmount',
  'vatRate',
  'totalWithVat',
  'reverseCharge',
  'vatBreakdown',
  'discount',
  'platformCommission',
  'professionalPayout',
  'professionalPayoutAfterRefund',
  'stripePaymentIntentId',
  'stripeChargeId',
  'stripeTransferId',
  'stripeDestinationPayment',
  'transferStatus',
  'transferIdempotencyKey',
  'transferAttempt',
  'transferFailureReason',
  'transferAttemptedAt',
  'authorizedAt',
  'capturedAt',
  'transferredAt',
  'transferAmount',
  'transferCurrency',
  'balanceTopUpTransferId',
  'balanceTopUpAmount',
  'refundedAt',
  'canceledAt',
  'invoiceNumber',
  'invoiceUrl',
  'invoiceUblUrl',
  'invoiceGeneratedAt',
  'supplierInvoiceNumber',
  'supplierInvoiceUrl',
  'supplierInvoiceUblUrl',
  'supplierInvoiceGeneratedAt',
  'peppolDispatchStatus',
  'peppolDispatchReason',
  'peppolDispatchReference',
  'peppolDispatchedAt',
  'supplierPeppolDispatchStatus',
  'supplierPeppolDispatchReason',
  'supplierPeppolDispatchReference',
  'supplierPeppolDispatchedAt',
  'milestoneIndex',
  'metadata',
  'notes',
  'refundReason',
  'refundSource',
  'refundNotes',
  'extraCostAmount',
  'extraCostCustomerNetAmount',
  'extraCostVatAmount',
  'extraCostPlatformFee',
  'extraCostNetAmount',
  'extraCostCustomerDiscount',
  'extraCostPlatformCommission',
  'extraCostCommissionPercent',
  'extraCostProfessionalPayout',
  'extraCostStatus',
  'extraCostPaymentSucceeded',
  'extraCostPaidAt',
  'extraCostStripePaymentIntentId',
  'extraCostStripeChargeId',
  'extraCostTransferId',
  'extraCostTransferStatus',
  'extraCostTransferFailureReason',
  'extraCostTransferAttemptedAt',
]);

/** The public part of a checkout's discount snapshot, as stored on its Payment row. */
export const paymentRowDiscountSnapshot = (discount: any) => {
  if (!discount || typeof discount !== 'object') return undefined;
  const keys = ['loyaltyTier', 'loyaltyPercentage', 'loyaltyAmount', 'repeatBuyerPercentage', 'repeatBuyerAmount',
    'pointsRedeemed', 'pointsDiscountAmount', 'referralDiscountAmount', 'codeDiscountAmount', 'codeLabel',
    'totalDiscount', 'originalAmount'];
  return Object.fromEntries(keys.filter((key) => discount[key] != null).map((key) => [key, discount[key]]));
};

const filterPaymentOverrides = (overrides: Record<string, any>) =>
  Object.entries(overrides).reduce((acc, [key, value]) => {
    if (ALLOWED_PAYMENT_OVERRIDE_KEYS.has(key)) {
      acc[key] = value;
    }
    return acc;
  }, {} as Record<string, any>);

/**
 * A transfer error is ambiguous when we cannot know whether Stripe created the
 * transfer: network-level failures (no HTTP status) and HTTP 5xx responses.
 */
const isAmbiguousTransferError = (error: any): boolean => {
  if (!error) return true;
  const status = typeof error.statusCode === 'number'
    ? error.statusCode
    : typeof error.response?.status === 'number'
      ? error.response.status
      : undefined;
  if (typeof status !== 'number') return true;
  return status >= 500;
};

/** Payment statuses that a confirmed charge may still move to `authorized`. */
export const UNSETTLED_PAYMENT_STATUSES = ['pending', 'failed'];

export const buildPaymentUpsertBase = (booking: any, overrides: Record<string, any> = {}, professionalOverride?: any) => {
  const { customerId, professionalId } = extractParticipantIds(booking, professionalOverride);
  const paymentSummary = booking.payment || {};
  const quoteSummary = booking.quote || {};

  const currency = paymentSummary.currency || quoteSummary.currency || 'EUR';
  const amount = paymentSummary.amount || quoteSummary.amount || 0;

  return {
    booking: booking._id,
    bookingNumber: booking.bookingNumber,
    customer: customerId,
    professional: professionalId,
    method: paymentSummary.method || 'card',
    currency,
    amount,
    netAmount: paymentSummary.netAmount || amount,
    vatAmount: paymentSummary.vatAmount,
    vatRate: paymentSummary.vatRate,
    totalWithVat: paymentSummary.totalWithVat || amount,
    reverseCharge: paymentSummary.reverseCharge,
    vatBreakdown: paymentSummary.vatBreakdown,
    platformCommission: paymentSummary.platformCommission,
    professionalPayout: paymentSummary.professionalPayout,
    transferStatus: paymentSummary.transferStatus,
    transferIdempotencyKey: paymentSummary.transferIdempotencyKey,
    transferAttempt: paymentSummary.transferAttempt,
    transferFailureReason: paymentSummary.transferFailureReason,
    transferAttemptedAt: paymentSummary.transferAttemptedAt,
    invoiceNumber: paymentSummary.invoiceNumber,
    invoiceUrl: paymentSummary.invoiceUrl,
    invoiceUblUrl: paymentSummary.invoiceUblUrl,
    invoiceGeneratedAt: paymentSummary.invoiceGeneratedAt,
    supplierInvoiceNumber: paymentSummary.supplierInvoiceNumber,
    supplierInvoiceUrl: paymentSummary.supplierInvoiceUrl,
    supplierInvoiceUblUrl: paymentSummary.supplierInvoiceUblUrl,
    supplierInvoiceGeneratedAt: paymentSummary.supplierInvoiceGeneratedAt,
    peppolDispatchStatus: paymentSummary.peppolDispatchStatus,
    peppolDispatchReason: paymentSummary.peppolDispatchReason,
    peppolDispatchReference: paymentSummary.peppolDispatchReference,
    peppolDispatchedAt: paymentSummary.peppolDispatchedAt,
    supplierPeppolDispatchStatus: paymentSummary.supplierPeppolDispatchStatus,
    supplierPeppolDispatchReason: paymentSummary.supplierPeppolDispatchReason,
    supplierPeppolDispatchReference: paymentSummary.supplierPeppolDispatchReference,
    supplierPeppolDispatchedAt: paymentSummary.supplierPeppolDispatchedAt,
    extraCostAmount: paymentSummary.extraCostAmount,
    extraCostCustomerNetAmount: paymentSummary.extraCostCustomerNetAmount,
    extraCostVatAmount: paymentSummary.extraCostVatAmount,
    extraCostPlatformFee: paymentSummary.extraCostPlatformFee,
    extraCostNetAmount: paymentSummary.extraCostNetAmount,
    extraCostCustomerDiscount: paymentSummary.extraCostCustomerDiscount,
    extraCostPlatformCommission: paymentSummary.extraCostPlatformCommission,
    extraCostCommissionPercent: paymentSummary.extraCostCommissionPercent,
    extraCostProfessionalPayout: paymentSummary.extraCostProfessionalPayout,
    extraCostStatus: paymentSummary.extraCostStatus,
    extraCostPaymentSucceeded: paymentSummary.extraCostPaymentSucceeded,
    extraCostPaidAt: paymentSummary.extraCostPaidAt,
    extraCostStripePaymentIntentId: paymentSummary.extraCostStripePaymentIntentId,
    extraCostStripeChargeId: paymentSummary.extraCostStripeChargeId,
    extraCostTransferId: paymentSummary.extraCostTransferId,
    extraCostTransferStatus: paymentSummary.extraCostTransferStatus,
    extraCostTransferFailureReason: paymentSummary.extraCostTransferFailureReason,
    extraCostTransferAttemptedAt: paymentSummary.extraCostTransferAttemptedAt,
    ...filterPaymentOverrides(overrides),
  };
};

/**
 * Write the booking's Payment ledger row: `set` updates an existing row, and a
 * missing row (a crash between the Booking write and this one) is inserted
 * whole from the booking with `insert` on top. With an empty `set` an
 * existing row is never changed, so a late signal can repair a missing row
 * without rolling back a newer status.
 */
/**
 * Points the unsettled row of the booking's current checkout at the intent
 * the booking now holds. An adoption of a paid replaced checkout that stopped
 * after the booking write left the row on the cancelled intent, and
 * upsertPaymentRow sets the intent only on insert. Settled rows are never
 * taken over.
 */
export const adoptUnsettledPaymentRow = async (booking: any, intentId: string) => {
  if (!intentId || booking?.payment?.stripePaymentIntentId !== intentId) return;
  await Payment.updateOne(
    { ...paymentRowFilter(booking), stripePaymentIntentId: { $nin: [intentId, null] }, status: { $in: UNSETTLED_PAYMENT_STATUSES } },
    { $set: { stripePaymentIntentId: intentId } },
  );
};

export const upsertPaymentRow = async (
  booking: any,
  set: Record<string, any>,
  insert: Record<string, any> = {},
) => {
  const setFields = Object.fromEntries(Object.entries(set).filter(([, value]) => value !== undefined));
  const onInsert: Record<string, any> = buildPaymentUpsertBase(booking, { ...insert, ...setFields });
  for (const key of [...Object.keys(setFields), 'booking']) delete onInsert[key];
  const update = {
    ...(Object.keys(setFields).length ? { $set: setFields } : {}),
    $setOnInsert: onInsert,
  };
  const options = { upsert: true, new: true, setDefaultsOnInsert: true };
  try {
    return await Payment.findOneAndUpdate(paymentRowFilter(booking), update, options);
  } catch (error: any) {
    // A concurrent writer inserted the row first: apply `set` to it.
    if (error?.code !== 11000) throw error;
    return Payment.findOneAndUpdate(paymentRowFilter(booking), update, options);
  }
};

/**
 * VAT for a quote checkout from the quotation's pricing lines. For a
 * milestone checkout (`milestone`), the quote lines are scaled to that
 * milestone's own share and the selected options are listed only on the
 * milestone that charges them (F1-8: every milestone listed every line and
 * the option, split proportionally).
 */
export const getQuotePricingVatCalculation = (
  booking: any,
  amount: number,
  commissionPercent: number,
  milestone?: { baseCustomerGross: number; includesSelectedOptions: boolean } | null,
) => {
  const quoteVersions = Array.isArray(booking.quoteVersions) ? booking.quoteVersions : [];
  const currentVersion = quoteVersions.find((version: any) => version.version === booking.currentQuoteVersion)
    || quoteVersions[quoteVersions.length - 1];
  const pricingLines = Array.isArray(currentVersion?.pricingLines)
    ? currentVersion.pricingLines
    : [];
  if (pricingLines.length === 0) {
    return null;
  }
  const hasCompleteVatMetadata = pricingLines.every((line: any) =>
    Number.isFinite(Number(line.price)) &&
    Number(line.price) > 0 &&
    Number.isFinite(Number(line.vatRate)) &&
    Number(line.vatRate) >= 0 &&
    Number(line.vatRate) <= 100
  );
  if (!hasCompleteVatMetadata) {
    return null;
  }
  // VAT is calculated on the price AFTER commission is included, mirroring
  // the recorded quote customer totals: commission each line first, then
  // allocate VAT across the customer-facing lines.
  const proTotal = pricingLines.reduce((sum: number, line: any) => sum + Number(line.price), 0);
  const customerNet = commissionedQuoteAmount(proTotal, (booking as any).checkoutSnapshot, commissionPercent);
  const commissionedLines = commissionedPricingLines(
    pricingLines.map((line: any) => ({
      description: String(line.description || ''),
      price: Number(line.price),
      vatRate: Number(line.vatRate),
      vatCountry: line.vatCountry,
      vatLabel: line.vatLabel,
    })),
    milestone ? milestone.baseCustomerGross : customerNet,
    commissionPercent,
  );
  if (!quoteAmountIncludesSelectedExtras(booking) && (!milestone || milestone.includesSelectedOptions)) {
    const options = (booking.selectedExtraOptions || []).filter((option: any) => Number(option.bookedPrice) > 0);
    const optionRate = Number(booking.vatDecision?.appliedRate ?? booking.payment?.vatRate ?? pricingLines[0].vatRate);
    if (!Number.isFinite(optionRate) || optionRate < 0 || optionRate > 100) return null;
    const optionsTotal = options.reduce((sum: number, option: any) => sum + Number(option.bookedPrice), 0);
    commissionedLines.push(...commissionedPricingLines(options.map((option: any) => ({
      description: selectedOptionLabel(booking, option),
      price: Number(option.bookedPrice), vatRate: optionRate,
      vatCountry: booking.vatDecision?.country,
    })), commissionedQuoteAmount(optionsTotal, undefined, commissionPercent), commissionPercent));
  }
  const commissionedNet = commissionedLines.reduce((sum, line) => sum + Number(line.price), 0);
  if (amount > commissionedNet + 0.005) return null;
  const discountedNet = commissionedNet > 0 && amount > 0 ? amount : undefined;
  return calculateVatFromPricingLines(commissionedLines, discountedNet);
};

const clamp = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), max);

type CreatePaymentIntentResult = {
  success: boolean;
  clientSecret?: string;
  paymentIntentId?: string;
  milestoneIndex?: number | null;
  error?: any;
};

type NormalizedBookingMilestone = {
  amount: number;
  customDueDate?: Date | string;
  dueCondition?: string;
  order?: number;
  status?: string;
  workStatus?: string;
  _originalIndex: number;
};

const normalizeBookingMilestones = (milestones: any[]): NormalizedBookingMilestone[] =>
  milestones
    .map((milestone: any, idx: number) => ({
      ...(milestone?.toObject?.() || milestone),
      _originalIndex: idx,
    }))
    .sort((a: NormalizedBookingMilestone, b: NormalizedBookingMilestone) => (a.order ?? 0) - (b.order ?? 0));

const isMilestoneCurrentlyPayable = (
  milestone: NormalizedBookingMilestone,
  sortedMilestones: NormalizedBookingMilestone[]
): boolean => {
  if (milestone.status === 'paid') return false;

  const milestoneOrder = milestone.order ?? 0;
  const hasEarlierUnpaidMilestone = sortedMilestones.some(
    (candidate) => (candidate.order ?? 0) < milestoneOrder && candidate.status !== 'paid'
  );
  if (hasEarlierUnpaidMilestone) return false;

  const dueCondition = milestone.dueCondition;
  if (dueCondition === 'on_start') return true;
  if (dueCondition === 'on_milestone_start') {
    return milestone.workStatus === 'in_progress' || milestone.workStatus === 'completed';
  }
  if (dueCondition === 'on_milestone_completion') {
    return milestone.workStatus === 'completed';
  }
  if (dueCondition === 'custom_date') {
    if (milestone.workStatus === 'completed') return true;
    return !!milestone.customDueDate && new Date(milestone.customDueDate) <= new Date();
  }

  return false;
};

/**
 * Create Payment Intent when customer accepts quote
 * Called from booking respond endpoint
 */
/** The points reservation key the stored booking or checkout payment carries. */
const storedPointsReservationKey = async (isCheckout: boolean, bookingId: string): Promise<string | undefined> => {
  const stored: any = isCheckout
    ? await CheckoutSession.findById(bookingId).select('payment.discount.pointsReservationKey').lean()
    : await Booking.findById(bookingId).select('payment.discount.pointsReservationKey').lean();
  return stored?.payment?.discount?.pointsReservationKey || undefined;
};

const markReservationBoundSafely = async (reservationKey: string | undefined) => {
  try {
    await markRedemptionReservationBound(reservationKey);
  } catch (error: any) {
    // The sweep re-checks the stored record before releasing anything.
    console.error(`Points: could not mark reservation ${reservationKey} as stored:`, error?.message || error);
  }
};

/**
 * 19E round 5: whether an open checkout intent was in fact already paid on
 * Stripe. A paid one is applied now (exactly as its webhook would); the
 * caller must then never show the payment form again or replace the intent.
 */
export const settleIfAlreadyPaid = async (intentId: string | undefined): Promise<'paid' | 'processing' | 'unknown' | null> => {
  if (!intentId) return null;
  // A lookup failure is not "unpaid": the caller must not replace (or cancel)
  // an intent whose paid state it could not read. A deleted intent is unpaid.
  let existing: any;
  try {
    existing = await stripe.paymentIntents.retrieve(intentId);
  } catch (error: any) {
    if (error?.code === 'resource_missing' || error?.statusCode === 404) return null;
    console.error(`Could not read the state of payment intent ${intentId}:`, error?.message || error);
    return 'unknown';
  }
  if (existing?.status === 'succeeded') {
    const { settleSucceededPaymentIntent } = await import('./webhooks');
    await settleSucceededPaymentIntent(existing);
    return 'paid';
  }
  if (existing && ['processing', 'requires_capture'].includes(existing.status)) return 'processing';
  return null;
};

const ALREADY_PAID_ERRORS = {
  paid: { code: 'PAYMENT_ALREADY_RECEIVED', message: 'This payment was already received. Refresh the booking.' },
  processing: { code: 'PAYMENT_PROCESSING', message: 'Your previous payment is still being processed. Try again in a moment.' },
  unknown: { code: 'PAYMENT_STATE_UNKNOWN', message: "We couldn't check your previous payment. Try again in a moment." },
} as const;

/** The checkout error for a settleIfAlreadyPaid result, or null when the intent is unpaid. */
const alreadyPaidError = (state: Awaited<ReturnType<typeof settleIfAlreadyPaid>>) =>
  (state ? { success: false as const, error: { ...ALREADY_PAID_ERRORS[state] } } : null);

export const createPaymentIntent = async (
  bookingId: string,
  userId: string,
  pointsToRedeem: number = 0,
  requestedMilestoneIndex?: number,
  discountCode?: string
): Promise<CreatePaymentIntentResult> => {
  let createdIntentId: string | undefined;
  let reservationToken: string | undefined;
  // FT3 #12 round 3b: points reserved for this attempt, returned unless the
  // attempt's payment record was persisted.
  let pointsReservationKey: string | undefined;
  let pointsReservationPersisted = false;
  // Set once the payment record write is sent: a failure after it may have
  // committed (the write's outcome is unknown) unless it reports no match.
  let paymentWriteAttempted = false;
  // FT2-4B: an unpaid wizard checkout has no Booking yet; it is priced and
  // charged from its checkout session under the same id.
  let isCheckout = false;
  try {
    let booking = await Booking.findById(bookingId)
      .populate('customer')
      .populate('professional')
      .populate('project', 'professionalId title extraOptions');

    if (!booking) {
      const checkout = await findOpenCheckoutForCustomer(bookingId, userId);
      if (checkout) {
        isCheckout = true;
        booking = await hydrateCheckoutBooking(checkout).populate([
          { path: 'customer' },
          { path: 'professional' },
          { path: 'project', select: 'professionalId title extraOptions' },
        ]) as any;
      }
    }

    if (!booking) {
      return { success: false, error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found' } };
    }

    const expectedWrite = { updatedAt: booking.updatedAt, status: booking.status, 'payment.stripePaymentIntentId': booking.payment?.stripePaymentIntentId ?? null };

    // Verify customer
    if (booking.customer._id.toString() !== userId) {
      return { success: false, error: { code: 'UNAUTHORIZED', message: 'Not authorized' } };
    }

    const hasUnpaidMilestones = Array.isArray(booking.milestonePayments)
      && booking.milestonePayments.length > 0
      && booking.milestonePayments.some((m: any) => m.status !== 'paid');

    const allowedStatuses = hasUnpaidMilestones
      ? ['quote_accepted', 'payment_pending', 'booked', 'in_progress', 'professional_completed']
      : ['quote_accepted', 'payment_pending', 'booked'];
    if (!booking.quote || !allowedStatuses.includes(booking.status)) {
      return { success: false, error: { code: 'NO_QUOTE', message: 'No quote to pay for' } };
    }

    // Get professional (direct booking or project owner)
    let professional = booking.professional as any;
    if (!professional && booking.project && (booking.project as any).professionalId) {
      professional = await User.findById((booking.project as any).professionalId);
    }

    if (!professional) {
      return {
        success: false,
        error: {
          code: 'PROFESSIONAL_NOT_FOUND',
          message: 'No professional assigned to this booking'
        }
      };
    }
    const customer = booking.customer as any;
    const projectInfo = booking.project as any;
    const selectedExtraOptionsTotal = Array.isArray(booking.selectedExtraOptions)
      ? booking.selectedExtraOptions.reduce(
          (sum: number, entry: any) => (typeof entry?.bookedPrice === 'number' ? sum + entry.bookedPrice : sum),
          0
        )
      : 0;

    // Check if professional has Stripe connected
    if (!professional.stripe?.accountId) {
      return {
        success: false,
        error: {
          code: 'PROFESSIONAL_NO_STRIPE',
          message: 'Professional hasn\'t connected their Stripe account yet. Payment cannot proceed.'
        }
      };
    }

    if (!professional.stripe.chargesEnabled) {
      return {
        success: false,
        error: {
          code: 'PROFESSIONAL_STRIPE_NOT_READY',
          message: 'Professional\'s Stripe account is not fully set up yet.'
        }
      };
    }

    // Fetch commission rate from DB early so milestone amounts include it
    let commissionPercent: number;
    try {
      commissionPercent = await getCheckoutCommissionPercent();
    } catch (configError) {
      console.warn('Failed to fetch platform config from DB, falling back to env var:', configError);
      const parsed = Number.parseFloat(process.env.STRIPE_PLATFORM_COMMISSION_PERCENT || '0');
      commissionPercent = Number.isFinite(parsed) ? parsed : 0;
    }

    // Determine currency
    const currency = determineBookingCurrency(
      booking.quote.currency,
      professional.currency,
      customer.location?.country
    );

    // The customer charge for the booking, the same amount the booking read shows as customerTotal (computeGrossBookingAmount).
    let chargeAmount = computeGrossBookingAmount(booking as any, commissionPercent);
    let milestoneIndex: number | null = null;
    if (Array.isArray(booking.milestonePayments) && booking.milestonePayments.length > 0) {
      const sorted = normalizeBookingMilestones(booking.milestonePayments as any[]);
      const nextPayable = sorted.find((milestone) => isMilestoneCurrentlyPayable(milestone, sorted));
      if (nextPayable) {
        if (
          typeof requestedMilestoneIndex === 'number'
          && nextPayable._originalIndex !== requestedMilestoneIndex
        ) {
          return {
            success: false,
            error: {
              code: 'MILESTONE_NOT_DUE',
              message: 'The selected milestone is not currently due for payment.'
            }
          };
        }
        chargeAmount = +(nextPayable.amount * (1 + commissionPercent / 100)).toFixed(2);
        milestoneIndex = nextPayable._originalIndex;
      } else {
        return {
          success: false,
          error: {
            code: 'NO_MILESTONE_DUE',
            message: 'No milestone is currently due for payment.'
          }
        };
      }
    }
    // Client bug list #19b: options are charged in full with the first
    // milestone via the shared charge plan — never split across milestones.
    let milestonePlanEntry: ReturnType<typeof buildMilestoneChargePlan>[number] | null = null;
    if (milestoneIndex !== null) {
      const planEntry = buildMilestoneChargePlan(booking, commissionPercent)
        .find((entry) => entry.index === milestoneIndex) || null;
      if (planEntry) chargeAmount = planEntry.expectedCustomerGross;
      milestonePlanEntry = planEntry;
    }

    // CodeRabbit round 5: a succeeded charge for this milestone that is not
    // applied yet (an open reconciliation item) means the milestone is paid.
    // A new checkout next to it could charge the customer twice.
    if (milestoneIndex !== null && !isCheckout) {
      const items: any[] = await StripeEvent.find({
        'reconciliation.required': true, 'reconciliation.resolvedAt': null, 'reconciliation.bookingId': booking._id,
      }).select('reconciliation.paymentIntentId').lean();
      for (const item of items) {
        const intentId = item.reconciliation?.paymentIntentId;
        const orphan: any = intentId ? await stripe.paymentIntents.retrieve(intentId).catch(() => null) : null;
        if (orphan?.status === 'succeeded' && orphan.metadata?.bookingId === String(booking._id)
          && String(orphan.metadata?.milestoneIndex) === String(milestoneIndex)) {
          return alreadyPaidError('paid')!;
        }
      }
    }

    if (booking.payment?.stripePaymentIntentId && booking.payment?.stripeClientSecret) {
      if (['authorized', 'completed'].includes(booking.payment.status) && !hasUnpaidMilestones) {
        return {
          success: false,
          error: {
            code: 'PAYMENT_ALREADY_PROCESSED',
            message: 'Payment has already been processed for this booking'
          }
        };
      }
      // 19E round 5: the customer may already have paid this intent while its
      // success is not applied yet (confirm call failed, webhook late).
      // Reusing it showed the payment form again; replacing it orphaned the
      // charge (the webhook ignores a superseded intent) and let the customer
      // pay the milestone twice.
      if (booking.payment.status === 'pending' && !isCheckout) {
        const paidError = alreadyPaidError(await settleIfAlreadyPaid(booking.payment.stripePaymentIntentId));
        if (paidError) return paidError;
      }
      const isMatchingPendingMilestoneIntent =
        typeof requestedMilestoneIndex === 'number'
          ? booking.payment.milestoneIndex === requestedMilestoneIndex
          : true;
      const storedCodeLabel = (booking.payment as any)?.discount?.codeLabel;
      const requestedCodeLabel = discountCode ? discountCode.trim().toUpperCase() : undefined;
      const codeMatches = (storedCodeLabel || undefined) === (requestedCodeLabel || undefined);
      const storedPoints = Number((booking.payment as any)?.discount?.pointsRedeemed) || 0;
      const pointsMatch = storedPoints === (Number(pointsToRedeem) || 0);

      // Verify that the charge amount matches the original amount of the pending payment intent
      const existingOriginalAmount = booking.payment?.discount?.originalAmount ?? booking.payment?.netAmount ?? 0;
      const amountMatches = Math.abs(chargeAmount - existingOriginalAmount) < 0.01;

      if (booking.payment.status === 'pending' && isMatchingPendingMilestoneIntent && codeMatches && pointsMatch && amountMatches) {
        console.log(`♻️  Reusing existing PaymentIntent for booking ${booking._id}: ${booking.payment.stripePaymentIntentId}`);
        return {
          success: true,
          clientSecret: booking.payment.stripeClientSecret,
          paymentIntentId: booking.payment.stripePaymentIntentId,
          milestoneIndex: typeof booking.payment.milestoneIndex === 'number' ? booking.payment.milestoneIndex : null,
        };
      }
      if (booking.payment.status === 'pending') {
        try {
          const cancelled = await stripe.paymentIntents.cancel(booking.payment.stripePaymentIntentId);
          if (cancelled.status === 'canceled') {
            await releaseReferralReservation(String(booking._id), booking.payment.discount?.referralReservationToken);
            await releaseRedemptionPointsSafely((booking.payment as any).discount?.pointsReservationKey, 'checkout replaced');
          }
          console.log(`🗑️  Cancelled superseded PaymentIntent ${booking.payment.stripePaymentIntentId} for booking ${booking._id}`);
        } catch (cancelErr: any) {
          if (cancelErr?.code !== 'payment_intent_unexpected_state' && cancelErr?.code !== 'resource_missing') {
            console.warn(`Failed to cancel superseded PaymentIntent: ${cancelErr?.message || cancelErr}`);
          }
          // The intent may have succeeded since it was checked: a replacement
          // would let the customer pay the same milestone twice.
          const afterCancel = alreadyPaidError(!isCheckout ? await settleIfAlreadyPaid(booking.payment.stripePaymentIntentId) : null);
          if (afterCancel) return afterCancel;
        }
      }
    }

    const fullBookingAmount = computeGrossBookingAmount(booking, commissionPercent);

    let codeInfo: any = null;
    if (discountCode) {
      const validation = await validateDiscountCode(
        discountCode,
        customer._id.toString(),
        fullBookingAmount,
        customer.location?.country,
        (booking as any).rfqData?.serviceType
      );
      if (!validation.ok) {
        return { success: false, error: { code: 'INVALID_DISCOUNT_CODE', message: validation.error || 'Invalid discount code' } };
      }
      codeInfo = validation.info;
    }


    const automaticDiscount = await calculateAutoDiscount(
      customer._id.toString(),
      professional._id.toString(),
      booking.project ? (booking.project as any)._id?.toString() || booking.project.toString() : null,
      fullBookingAmount,
      customer.totalSpent || 0,
      pointsToRedeem,
      codeInfo
    );

    const fullDiscountBreakdown = await withReferralDiscount(automaticDiscount, customer._id.toString(), String(booking._id), true);
    reservationToken = fullDiscountBreakdown.referralDiscount?.reservationToken;
    let discountBreakdown = fullDiscountBreakdown;
    if (fullBookingAmount > 0 && chargeAmount < fullBookingAmount) {
      const ratio = chargeAmount / fullBookingAmount;
      // FT3-19a: each milestone rounds its own share, so the shares could
      // drift a cent from the quoted discount. The last unpaid milestone takes
      // the remainder of each discount instead, so the milestones add up to
      // the quotation total.
      const finalMilestone = milestoneIndex !== null
        && (booking.milestonePayments as any[]).every((milestone: any, index: number) =>
          index === milestoneIndex || milestone?.status === 'paid');
      // The ledger is not selected by default.
      const ledger = finalMilestone
        ? ((await Booking.findById(booking._id).select('+paymentDiscountLedger').lean()) as any)?.paymentDiscountLedger || []
        : [];
      const earlierLedger = ledger.filter((entry: any) =>
        typeof entry?.milestoneIndex === 'number' && entry.milestoneIndex !== milestoneIndex);
      // Only with a recorded share for every earlier milestone; otherwise prorate.
      const earlierComplete = new Set(earlierLedger.map((entry: any) => entry.milestoneIndex)).size
        === (booking.milestonePayments as any[]).length - 1;
      const prorate = (fullAmount: number, ledgerKey: string) => {
        if (!finalMilestone || !earlierComplete) return Math.round(fullAmount * ratio * 100) / 100;
        const earlier = earlierLedger.reduce((sum: number, entry: any) => sum + (Number(entry?.[ledgerKey]) || 0), 0);
        return Math.max(0, Math.round((fullAmount - earlier) * 100) / 100);
      };
      const proratedLoyalty = prorate(fullDiscountBreakdown.loyaltyDiscount.amount, 'loyaltyAmount');
      const proratedRepeat = prorate(fullDiscountBreakdown.repeatBuyerDiscount.amount, 'repeatBuyerAmount');
      // A discount code can differ per checkout, so it is prorated as before.
      const proratedCode = fullDiscountBreakdown.codeDiscount
        ? Math.round(fullDiscountBreakdown.codeDiscount.amount * ratio * 100) / 100
        : 0;
      const proratedReferral = prorate(fullDiscountBreakdown.referralDiscount?.amount || 0, 'referralDiscountAmount');
      // FT3 #12: wallet points are cash-like and redeemed per checkout, so
      // they are NOT prorated: the requested points apply to this payment in
      // full, capped at what it can absorb, and only the points actually
      // used leave the wallet (pointsRedeemed is what the webhook deducts).
      // Prorating the euro amount but not the points charged the customer
      // e.g. 20 points for EUR 10 on a 50% milestone.
      const fullPoints = fullDiscountBreakdown.pointsDiscount;
      const pointsRoom = Math.max(0, Math.round((chargeAmount - MINIMUM_PAYMENT_AMOUNT
        - (proratedLoyalty + proratedRepeat + proratedCode + proratedReferral)) * 100) / 100);
      const pointsUsed = fullPoints.conversionRate > 0
        ? Math.min(fullPoints.pointsUsed, Math.floor(Math.round((pointsRoom / fullPoints.conversionRate) * 1e6) / 1e6))
        : 0;
      const proratedPoints = Math.round(pointsUsed * fullPoints.conversionRate * 100) / 100;
      const proratedTotal = proratedLoyalty + proratedRepeat + proratedPoints + proratedCode + proratedReferral;
      discountBreakdown = {
        ...fullDiscountBreakdown,
        loyaltyDiscount: { ...fullDiscountBreakdown.loyaltyDiscount, amount: proratedLoyalty },
        repeatBuyerDiscount: { ...fullDiscountBreakdown.repeatBuyerDiscount, amount: proratedRepeat },
        pointsDiscount: { ...fullPoints, discountAmount: proratedPoints, pointsUsed },
        codeDiscount: fullDiscountBreakdown.codeDiscount
          ? { ...fullDiscountBreakdown.codeDiscount, amount: proratedCode }
          : undefined,
        referralDiscount: fullDiscountBreakdown.referralDiscount ? { ...fullDiscountBreakdown.referralDiscount, amount: proratedReferral } : undefined,
        totalDiscount: proratedTotal,
        originalAmount: chargeAmount,
        finalAmount: chargeAmount - proratedTotal,
      };
    }

    // Use discounted amount for VAT and payment calculations
    const discountedQuoteAmount = discountBreakdown.finalAmount;

    // Calculate VAT on the discounted amount. Prefer the booking's service-level VAT
    // decision when the booking wizard already evaluated a configured rule.
    const configuredVatDecision = (booking as any).vatDecision;
    // A professional may enter a provisional/custom rate while preparing a
    // quotation. Once the booking wizard has resolved reverse charge, that
    // customer-side decision is authoritative and must not be overridden by
    // quotation line metadata.
    const quotePricingVatCalculation = configuredVatDecision?.reverseCharge
      ? null
      : getQuotePricingVatCalculation(booking, discountedQuoteAmount, commissionPercent, milestonePlanEntry);
    const vatCountry = parseVatCountryCode(
      configuredVatDecision?.country || booking.location?.country || customer.location?.country,
    );
    if (!vatCountry) {
      return {
        success: false,
        error: {
          code: 'VAT_COUNTRY_REQUIRED',
          message: 'A valid service or place-of-supply country is required before payment can be created.',
        },
      };
    }

    const vatCalculation = quotePricingVatCalculation
      ? quotePricingVatCalculation
      : configuredVatDecision && !requiresVatRfqReview(configuredVatDecision)
        ? (() => {
            const vatRate = Number(configuredVatDecision.appliedRate) || 0;
            const vatAmount = Math.round(((discountedQuoteAmount * vatRate) / 100) * 100) / 100;
            return {
              vatRate,
              vatAmount,
              total: Math.round((discountedQuoteAmount + vatAmount) * 100) / 100,
              reverseCharge: Boolean(configuredVatDecision.reverseCharge),
            };
          })()
        : calculateVAT({
          amount: discountedQuoteAmount,
          customerCountry: vatCountry,
          customerVATNumber: customer.isVatVerified ? customer.vatNumber || null : null,
          customerVatVerified: customer.isVatVerified === true,
          professionalCountry: professional.businessInfo?.country,
          customerType: customer.customerType || 'individual',
          propertyNature: configuredVatDecision?.propertyNature === 'immovable' ? 'immovable' : 'movable',
          exemptFromBelgianReverseCharge: Boolean(configuredVatDecision?.exemptFromBelgianReverseCharge),
        });

    // Calculate amounts
    const netAmount = discountedQuoteAmount;
    const vatAmount = vatCalculation.vatAmount;
    const totalAmount = vatCalculation.total;

    // Validate payment amount against Stripe minimums/maximums
    const amountValidation = validatePaymentAmount(totalAmount, currency);
    if (!amountValidation.valid) {
      return { success: false, error: { code: 'INVALID_AMOUNT', message: amountValidation.error! } };
    }

    // Use hybrid discount absorption model
    // A charge covering the whole booking pays the professional their own
    // price; a milestone share is derived from what it charges.
    const professionalBookingAmount = fullBookingAmount > 0 && chargeAmount >= fullBookingAmount
      ? Number(booking.quote.amount || 0) + (quoteAmountIncludesSelectedExtras(booking) ? 0 : selectedExtraOptionsTotal)
      : undefined;
    const discountedPayouts = calculateDiscountedPayouts(discountBreakdown, commissionPercent, professionalBookingAmount);
    const platformCommission = discountedPayouts.platformCommission;
    const professionalPayout = discountedPayouts.professionalPayout;
    const stripeFee = calculateStripeFee(totalAmount, currency);

    if (discountBreakdown.totalDiscount > 0) {
      console.log(`Discount applied for booking ${booking._id}: loyalty=${discountBreakdown.loyaltyDiscount.amount}, repeat=${discountBreakdown.repeatBuyerDiscount.amount}, points=${discountBreakdown.pointsDiscount.discountAmount}, total=${discountBreakdown.totalDiscount}`);
    }

    // FT3 #12 round 3b: the redeemed points leave the wallet now, atomically,
    // so two open checkouts can never spend the same points. They come back
    // when this checkout is abandoned, cancelled or replaced.
    const pointsToReserve = Math.floor(Number(discountBreakdown.pointsDiscount?.pointsUsed) || 0);
    if (pointsToReserve > 0) {
      const key = pointsReservationKey_(booking._id);
      try {
        await reserveRedemptionPoints({
          userId: customer._id,
          points: pointsToReserve,
          bookingId: booking._id,
          bookingNumber: booking.bookingNumber,
          reservationKey: key,
          pendingCheckout: true,
        });
        pointsReservationKey = key;
      } catch (reserveError: any) {
        if (reservationToken) await releaseReferralReservation(String(booking._id), reservationToken);
        reservationToken = undefined;
        if (reserveError instanceof UserFacingError) {
          return { success: false, error: { code: 'INSUFFICIENT_POINTS', message: reserveError.message } };
        }
        throw reserveError;
      }
    }

    // Capture the card payment immediately. The platform's payout transfer is
    // the escrow/release boundary and is handled separately at completion.
    const paymentIntent = await stripe.paymentIntents.create({
      amount: convertToStripeAmount(totalAmount, currency),
      currency: currency.toLowerCase(),
      payment_method_types: ['card'],
      capture_method: 'automatic',
      metadata: {
        ...buildPaymentMetadata(
          booking._id.toString(),
          booking.bookingNumber || '',
          customer._id.toString(),
          professional._id.toString(),
          professional.stripe.accountId,
          STRIPE_CONFIG.environment as 'production' | 'test'
        ),
        // The milestone this charge pays: reconciliation only records a
        // succeeded intent on the milestone it was created for.
        ...(milestoneIndex !== null ? { milestoneIndex: String(milestoneIndex) } : {}),
      },
      description: isCheckout
        ? `Fixtract checkout - ${projectInfo?.title || 'Service'}`
        : `Fixtract Booking #${booking.bookingNumber} - ${projectInfo?.title || 'Service'}`,
    }, {
      idempotencyKey: buildPaymentIntentIdempotencyKey({
        bookingId: booking._id.toString(),
        amount: totalAmount,
        currency,
        milestoneIndex,
        pointsToRedeem,
        discountCode,
        quoteVersion: booking.currentQuoteVersion,
        checkoutRevision: booking.checkoutRevision,
        previousIntentId: booking.payment?.stripePaymentIntentId,
      })
    });

    createdIntentId = paymentIntent.id;
    if (reservationToken) {
      const bound = await bindReferralReservation(bookingId, reservationToken, paymentIntent.id);
      if (!bound) {
        // Another attempt owns the reservation. This idempotent intent may be
        // shared with it, so neither cancel it nor expose its client secret.
        await releaseRedemptionPointsSafely(pointsReservationKey, 'checkout changed');
        pointsReservationKey = undefined;
        return { success: false, error: { code: 'BOOKING_CHANGED', message: 'The checkout changed. Refresh before paying.' } };
      }
      reservationToken = paymentIntent.id;
    }
    // Update booking with payment info
    const paymentRecord: any = {
      amount: netAmount,
      currency: currency,
      method: 'card',
      status: 'pending',
      transferStatus: 'pending',
      stripePaymentIntentId: paymentIntent.id,
      stripeClientSecret: paymentIntent.client_secret || undefined,
      stripeFeeAmount: stripeFee,
      platformCommission,
      commissionPercent,
      professionalPayout,
      netAmount,
      vatAmount,
      vatRate: vatCalculation.vatRate,
      totalWithVat: totalAmount,
      reverseCharge: vatCalculation.reverseCharge,
      vatBreakdown: (vatCalculation as any).vatBreakdown,
      ...(milestoneIndex !== null && { milestoneIndex }),
      // The points were deducted with the reservation above, never again by
      // the payment-succeeded webhook.
      ...(pointsReservationKey ? { pointsAppliedIntentId: paymentIntent.id } : {}),
      ...({
        discount: {
          loyaltyTier: discountBreakdown.loyaltyDiscount.tier,
          loyaltyPercentage: discountBreakdown.loyaltyDiscount.percentage,
          loyaltyAmount: discountBreakdown.loyaltyDiscount.amount,
          repeatBuyerPercentage: discountBreakdown.repeatBuyerDiscount.percentage,
          repeatBuyerAmount: discountBreakdown.repeatBuyerDiscount.amount,
          pointsRedeemed: discountBreakdown.pointsDiscount.pointsUsed,
          ...(pointsReservationKey ? { pointsReservationKey } : {}),
          pointsDiscountAmount: discountBreakdown.pointsDiscount.discountAmount,
          referralDiscountAmount: discountBreakdown.referralDiscount?.amount || 0,
          referralReservationToken: reservationToken,
          referralId: discountBreakdown.referralDiscount?.referralId ? new mongoose.Types.ObjectId(discountBreakdown.referralDiscount.referralId) : undefined,
          codeDiscountAmount: discountBreakdown.codeDiscount?.amount || 0,
          codeId: discountBreakdown.codeDiscount?.codeId
            ? new mongoose.Types.ObjectId(discountBreakdown.codeDiscount.codeId)
            : undefined,
          codeLabel: discountBreakdown.codeDiscount?.code || undefined,
          totalDiscount: discountBreakdown.totalDiscount,
          originalAmount: discountBreakdown.originalAmount,
        },
      }),
    };
    const paymentRowOverrides = {
      status: 'pending',
      transferStatus: 'pending',
      method: 'card',
      currency,
      amount: netAmount,
      netAmount,
      vatAmount,
      vatRate: vatCalculation.vatRate,
      totalWithVat: totalAmount,
      reverseCharge: vatCalculation.reverseCharge,
      vatBreakdown: (vatCalculation as any).vatBreakdown,
      // F1 round 5: the row keeps this charge's discount, so a later
      // reconcile records the true breakdown after the next checkout has
      // replaced `booking.payment`. Reservation tokens and keys stay on the booking.
      discount: paymentRowDiscountSnapshot(paymentRecord.discount),
      platformCommission,
      professionalPayout,
      stripePaymentIntentId: paymentIntent.id,
      ...(milestoneIndex !== null && { milestoneIndex }),
      metadata: {
        environment: STRIPE_CONFIG.environment,
        projectId: projectInfo?._id?.toString?.(),
      },
    };

    paymentWriteAttempted = true;
    if (isCheckout) {
      // The Payment row is written when the paid checkout is promoted.
      const persisted = await persistCheckoutPayment(
        bookingId,
        expectedWrite['payment.stripePaymentIntentId'],
        paymentRecord,
        paymentRowOverrides,
      );
      if (!persisted) {
        const lost = new Error('Checkout changed while creating its payment intent');
        lost.name = 'DocumentNotFoundError';
        throw lost;
      }
      pointsReservationPersisted = true;
      await markReservationBoundSafely(pointsReservationKey);
    } else {
      booking.payment = paymentRecord;
      if (!hasUnpaidMilestones || ['quote_accepted', 'payment_pending'].includes(booking.status)) {
        booking.status = 'payment_pending';
      }
      booking.$where = expectedWrite;
      await booking.save();
      pointsReservationPersisted = true;
      await markReservationBoundSafely(pointsReservationKey);

      // FT3 #12 round 3b: the points were reserved (deducted) above; an
      // abandoned, cancelled or replaced checkout returns them.

      await Payment.findOneAndUpdate(
        paymentRowFilter(booking),
        buildPaymentUpsertBase(booking, paymentRowOverrides, professional),
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
    }

    console.log(`✅ Payment Intent created for booking ${booking._id}: ${paymentIntent.id}`);

    return {
      success: true,
      clientSecret: paymentIntent.client_secret || undefined,
      paymentIntentId: paymentIntent.id,
      milestoneIndex,
    };

  } catch (error: any) {
    if (pointsReservationKey && !pointsReservationPersisted) {
      // DocumentNotFoundError is a definite non-commit (the fenced write
      // matched nothing). Any other error after the write was sent may have
      // committed it: keep the points while the stored record carries this
      // reservation. A release that fails, or an unknown outcome, leaves the
      // reservation flagged for releaseOrphanedRedemptionReservations.
      const definitelyNotStored = !paymentWriteAttempted || error?.name === 'DocumentNotFoundError';
      const stored = definitelyNotStored
        ? false
        : await storedPointsReservationKey(isCheckout, bookingId).then(
          (key) => key === pointsReservationKey,
          () => undefined,
        );
      if (stored === false) {
        await releaseRedemptionPointsSafely(pointsReservationKey, 'checkout not created');
      } else if (stored === true) {
        await markReservationBoundSafely(pointsReservationKey);
      }
    }
    if (error?.name === 'DocumentNotFoundError' && createdIntentId) {
      try {
        // Stripe can return the same idempotent intent to two concurrent
        // callers. A losing save must never cancel the winner's active intent.
        const latest: any = isCheckout
          ? await CheckoutSession.findById(bookingId).select('payment status').lean()
            .then((row: any) => row && { ...row, status: row.status === 'open' ? 'payment_pending' : 'cancelled' })
          : await Booking.findById(bookingId).select('payment.stripePaymentIntentId payment.discount.referralReservationToken status').lean();
        if (latest?.payment?.stripePaymentIntentId !== createdIntentId) {
          const cancelled = await stripe.paymentIntents.cancel(createdIntentId);
          // A winning checkout for this same booking keeps its reservation.
          if (cancelled.status === 'canceled' && (!latest?.payment?.stripePaymentIntentId || latest.status === 'cancelled')) {
            await releaseReferralReservation(bookingId, reservationToken);
          } else if (cancelled.status === 'canceled' && reservationToken && latest?.payment?.stripePaymentIntentId) {
            // Restore the winning checkout's fence only if we still own the
            // cancelled attempt. A later retry's token must survive this too.
            await bindReferralReservation(bookingId, reservationToken,
              latest.payment.discount?.referralReservationToken || latest.payment.stripePaymentIntentId);
          }
        }
      } catch { /* A racing success is handled by the durable superseded-intent reconciliation path. */ }
      return { success: false, error: { code: 'BOOKING_CHANGED', message: 'The booking changed. Refresh before paying.' } };
    }
    console.error('Error creating payment intent:', error);
    return {
      success: false,
      error: {
        code: 'STRIPE_ERROR',
        message: "We couldn't start the payment. Please try again."
      }
    };
  }
};

/**
 * Record the succeeded payment's discount snapshot from the confirm endpoint.
 * The webhook is the durable writer (it fails and retries); here a ledger
 * error must not turn a successful payment into a failed confirmation.
 */
const recordDiscountSnapshotSafely = async (booking: any, paymentIntentId: string) => {
  try {
    await recordPaymentDiscountSnapshot(booking._id, booking.payment, paymentIntentId);
  } catch (ledgerError: any) {
    console.error(`[PAYMENT CONFIRM] Discount ledger write failed for booking ${booking._id}:`, ledgerError?.message || ledgerError);
  }
};

/**
 * Confirm payment after customer completes payment on frontend
 * POST /api/stripe/payment/confirm
 */
export const confirmPayment = async (req: Request, res: Response) => {
  try {
    const { bookingId, paymentIntentId } = req.body;
    const userId = (req as any).user?._id?.toString();

    if (!userId) {
      return res.status(401).json({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Authentication required' }
      });
    }

    if (typeof bookingId !== 'string' || !bookingId.trim()) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_BOOKING_ID', message: 'bookingId must be a non-empty string' }
      });
    }

    if (typeof paymentIntentId !== 'string' || !paymentIntentId.trim()) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_PAYMENT_INTENT_ID', message: 'paymentIntentId must be a non-empty string' }
      });
    }

    let booking = await Booking.findById(bookingId);
    if (!booking) {
      // FT2-4B: an unpaid wizard checkout becomes a Booking only once Stripe
      // reports the payment succeeded.
      const checkout = mongoose.Types.ObjectId.isValid(bookingId)
        ? await CheckoutSession.findOne({ _id: bookingId, customer: userId, status: { $in: ['open', 'conflict'] } })
        : null;
      if (checkout) {
        if (checkout.status === 'conflict') {
          return res.status(409).json({
            success: false,
            error: { code: 'SLOT_UNAVAILABLE', message: CHECKOUT_SLOT_UNAVAILABLE_MESSAGE },
          });
        }
        if (checkout.payment?.stripePaymentIntentId !== paymentIntentId) {
          return res.status(400).json({
            success: false,
            error: { code: 'PAYMENT_INTENT_MISMATCH', message: 'Payment intent does not match this booking' }
          });
        }
        const checkoutIntent = await stripe.paymentIntents.retrieve(paymentIntentId);
        if (checkoutIntent.status !== 'succeeded') {
          return res.json({
            success: true,
            data: { status: checkoutIntent.status, message: 'Payment confirmation received, awaiting webhook' },
          });
        }
        const promotion = await promoteCheckoutSession(bookingId, checkoutIntent);
        if (promotion.status === 'conflict') {
          return res.status(409).json({
            success: false,
            error: { code: 'SLOT_UNAVAILABLE', message: promotion.message },
          });
        }
        if (promotion.status === 'promoted') booking = promotion.booking as any;
      }
    }
    if (!booking) {
      return res.status(404).json({
        success: false,
        error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found' }
      });
    }

    // Verify customer
    if (booking.customer.toString() !== userId) {
      return res.status(403).json({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Not authorized' }
      });
    }

    // Check if payment is already authorized or completed
    if (booking.payment?.status === 'authorized' || booking.payment?.status === 'completed') {
      console.log(`[PAYMENT CONFIRM] Payment already ${booking.payment.status} for booking ${booking._id}`);
      // Webhook may not have run yet — ensure post-payment notifications go out
      // exactly once (deduped via deliveryKey).
      try {
        await notifyBookingPaymentConfirmed({
          bookingId: String(booking._id),
          paymentIntentId: typeof paymentIntentId === 'string' ? paymentIntentId : undefined,
          // VAT-inclusive amount actually paid, matching booking details.
          amount: grossPaidAmount(booking.payment),
          currency: (booking.payment as any)?.currency || 'EUR',
        });
      } catch (notifyError: any) {
        console.error(`[PAYMENT CONFIRM] Post-payment notify failed for booking ${booking._id}:`, notifyError?.message || notifyError);
      }
      // Restore a Payment row a crashed promotion never wrote; an existing
      // row is left as it is. The webhook repairs it too, so a failure here
      // does not fail a payment that succeeded.
      if (booking.payment.stripePaymentIntentId === paymentIntentId) {
        try {
          await upsertPaymentRow(booking, {}, {
            status: booking.payment.status,
            stripePaymentIntentId: paymentIntentId,
            stripeChargeId: booking.payment.stripeChargeId,
            authorizedAt: booking.payment.authorizedAt,
            capturedAt: booking.payment.capturedAt,
          });
        } catch (rowError: any) {
          console.error(`[PAYMENT CONFIRM] Payment row repair failed for booking ${booking._id}:`, rowError?.message || rowError);
        }
      }
      await recordDiscountSnapshotSafely(booking, paymentIntentId);
      return res.json({
        success: true,
        data: {
          status: booking.payment.status,
          bookingId: booking._id,
          message: `Payment already ${booking.payment.status}`,
          alreadyProcessed: true
        }
      });
    }

    // Verify the payment intent ID matches the booking
    if (booking.payment?.stripePaymentIntentId && booking.payment.stripePaymentIntentId !== paymentIntentId) {
      console.warn(`[PAYMENT CONFIRM] PaymentIntent mismatch: expected ${booking.payment.stripePaymentIntentId}, got ${paymentIntentId}`);
      // 19E round 5: the customer paid a checkout that was replaced in the
      // meantime. The money is taken: record it (or raise the operator item)
      // and report success, instead of an error that showed the form again.
      const paidIntent: any = await Promise.resolve()
        .then(() => stripe.paymentIntents.retrieve(paymentIntentId))
        .catch(() => null);
      if (paidIntent?.status === 'succeeded' && paidIntent.metadata?.bookingId === String(booking._id)) {
        try {
          const { settleSucceededPaymentIntent } = await import('./webhooks');
          await settleSucceededPaymentIntent(paidIntent);
          const { reconcileMilestonePayments } = await import('../../utils/milestonePaymentReconcile');
          await reconcileMilestonePayments(String(booking._id));
        } catch (reconcileError: any) {
          console.error(`[PAYMENT CONFIRM] Reconciliation of replaced intent ${paymentIntentId} failed:`, reconcileError?.message || reconcileError);
        }
        return res.json({
          success: true,
          data: { status: 'authorized', bookingId: booking._id, message: 'Payment received', reconciled: true },
        });
      }
      return res.status(400).json({
        success: false,
        error: { code: 'PAYMENT_INTENT_MISMATCH', message: 'Payment intent does not match this booking' }
      });
    }

    // Retrieve payment intent from Stripe
    console.log(`[PAYMENT CONFIRM] Retrieving PaymentIntent ${paymentIntentId} from Stripe`);
    const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);

    if (paymentIntent.status === 'succeeded') {
      // Payment charged successfully — funds in Fixtract's Stripe account
      console.log(`[PAYMENT CONFIRM] PaymentIntent status is succeeded, updating booking`);

      const now = new Date();
      const msIdx = booking.payment!.milestoneIndex;
      const updateFields: Record<string, any> = {
        'payment.status': 'authorized',
        'payment.authorizedAt': now,
        'payment.capturedAt': now,
      };
      if (booking.status === 'quote_accepted' || booking.status === 'payment_pending') {
        updateFields.status = 'booked';
      }
      if (paymentIntent.latest_charge) {
        updateFields['payment.stripeChargeId'] = paymentIntent.latest_charge as string;
      }
      if (typeof msIdx === 'number' && Array.isArray(booking.milestonePayments) && booking.milestonePayments[msIdx]) {
        updateFields[`milestonePayments.${msIdx}.status`] = 'paid';
        updateFields[`milestonePayments.${msIdx}.paidAt`] = now;
        // Same settlement fact as the webhook path: the intent that paid.
        updateFields[`milestonePayments.${msIdx}.stripePaymentIntentId`] = paymentIntent.id;
        updateFields[`milestonePayments.${msIdx}.paidStripePaymentIntentId`] = paymentIntent.id;
      }

      // Only a payment that is still unsettled may become authorized here: if
      // the webhook authorized it and a refund (or dispute) landed while this
      // request was in flight, a stale write must not roll that back.
      const unsettledPayment = { $in: UNSETTLED_PAYMENT_STATUSES };
      const milestoneFilter: Record<string, any> = {
        _id: booking._id,
        'payment.stripePaymentIntentId': paymentIntent.id,
        'payment.status': unsettledPayment,
      };
      if (typeof msIdx === 'number') {
        milestoneFilter[`milestonePayments.${msIdx}.status`] = { $ne: 'paid' };
      }
      const flipsToBooked = updateFields.status === 'booked';
      if (flipsToBooked) {
        milestoneFilter.status = { $in: ['quote_accepted', 'payment_pending'] };
      }

      const updateOperation: Record<string, any> = { $set: updateFields };
      if (flipsToBooked) {
        updateOperation.$push = {
          statusHistory: {
            status: 'booked',
            timestamp: now,
            note: 'Payment confirmed — booking confirmed',
          },
        };
      }
      const updated = await Booking.findOneAndUpdate(milestoneFilter, updateOperation, { new: true });
      if (updated && flipsToBooked && (updated as any).scheduleHoldExpiresAt) {
        // Paid after the one-hour start date hold ran out: claim the dates
        // again, or ask for a new start date when someone else took them.
        await settlePaidScheduleHoldSafely(updated._id);
      }
      if (!updated && flipsToBooked) {
        // Another writer (usually the webhook) already flipped the status.
        // Still persist the payment fields without appending a second history row.
        const { status, ...paymentFields } = updateFields;
        await Booking.findOneAndUpdate(
          { _id: booking._id, 'payment.stripePaymentIntentId': paymentIntent.id, 'payment.status': unsettledPayment },
          { $set: paymentFields },
        );
      }
      const refreshed = await Booking.findById(booking._id);
      if (refreshed) {
        booking.status = refreshed.status;
        booking.milestonePayments = refreshed.milestonePayments;
        // The customer may already have started the next milestone's checkout:
        // everything below stays scoped to the intent confirmed here.
        if (refreshed.payment?.stripePaymentIntentId === paymentIntent.id) {
          booking.payment = refreshed.payment;
        } else {
          Object.assign(booking.payment!, {
            status: 'authorized',
            authorizedAt: booking.payment!.authorizedAt || now,
            capturedAt: booking.payment!.capturedAt || now,
            ...(paymentIntent.latest_charge ? { stripeChargeId: paymentIntent.latest_charge as string } : {}),
          });
        }
      }

      // Upsert: a promotion that stopped after creating the Booking left no
      // Payment row, and this confirmation is then the one that settles it.
      // An existing row is only moved forward from an unsettled status (never
      // over a refund that raced this request); a missing row is inserted.
      const authorizedRow = {
        status: 'authorized',
        stripePaymentIntentId: paymentIntent.id,
        stripeChargeId: (paymentIntent.latest_charge as string) || booking.payment!.stripeChargeId,
        authorizedAt: booking.payment!.authorizedAt || new Date(),
        capturedAt: booking.payment!.capturedAt || new Date(),
      };
      // 19E round 5: the per-payment ledger is the durable record of this
      // charge; write it first. A Payment row failure used to abort the
      // request with a 500 AFTER the milestone was marked paid: the customer
      // saw the payment form again and the milestone stayed "Paid" without a
      // recorded charge (no payout, no invoices). The row is repaired by the
      // webhook and by the payment reconciliation, so it never fails a
      // payment that succeeded.
      await recordDiscountSnapshotSafely(booking, paymentIntent.id);
      try {
        // Never take over a row that belongs to another intent.
        await Payment.updateOne(
          {
            ...paymentRowFilter(booking),
            status: unsettledPayment,
            stripePaymentIntentId: { $in: [paymentIntent.id, null] },
          },
          { $set: Object.fromEntries(Object.entries(authorizedRow).filter(([, value]) => value !== undefined)) },
        );
        await upsertPaymentRow(booking, {}, authorizedRow);
      } catch (rowError: any) {
        console.error(`[PAYMENT CONFIRM] Payment row write failed for booking ${booking._id}; left to reconciliation:`, rowError?.message || rowError);
      }

      console.log(`✅ Payment authorized for booking ${booking._id}`);

      // Notify both sides exactly once after payment (idempotent with webhook
      // via per-booking deliveryKey — never on checkout-page forward).
      try {
        await notifyBookingPaymentConfirmed({
          bookingId: String(booking._id),
          paymentIntentId: paymentIntent.id,
          // VAT-inclusive amount actually paid, matching booking details.
          amount: grossPaidAmount(booking.payment),
          currency: (paymentIntent.currency || (booking.payment as any)?.currency || 'EUR').toUpperCase(),
        });
        // A settled milestone can make the next one payable; the per-milestone
        // delivery key dedupes this with the webhook and the reminder sweep.
        if (typeof msIdx === 'number') {
          try {
            const { notifyMilestonePaymentDue } = await import('../../utils/notifications/milestonePaymentDue');
            await notifyMilestonePaymentDue(String(booking._id));
          } catch (milestoneDueError: any) {
            console.error(`[PAYMENT CONFIRM] Milestone-due notify failed for booking ${booking._id}:`, milestoneDueError?.message || milestoneDueError);
          }
        }
      } catch (notifyError: any) {
        console.error(`[PAYMENT CONFIRM] Post-payment notify failed for booking ${booking._id}:`, notifyError?.message || notifyError);
      }

      // Report what is stored: a refund that raced this request wins.
      const currentPaymentStatus = booking.payment?.status || 'authorized';
      return res.json({
        success: true,
        data: {
          status: currentPaymentStatus,
          bookingId: booking._id,
          message: currentPaymentStatus === 'authorized'
            ? 'Payment authorized successfully'
            : `Payment already ${currentPaymentStatus}`
        }
      });
    }

    // Handle other statuses
    res.json({
      success: true,
      data: {
        status: paymentIntent.status,
        message: 'Payment confirmation received, awaiting webhook'
      }
    });

  } catch (error: any) {
    console.error('Error confirming payment:', error);
    res.status(500).json({
      success: false,
      error: {
        code: 'STRIPE_ERROR',
        message: 'Failed to confirm payment'
      }
    });
  }
};

const roundPayoutMoney = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

type MilestonePayoutEntry = {
  index: number;
  intentId: string;
  net: number;
  total: number;
  isCurrent: boolean;
  transferred: boolean;
  gross?: number;
};

/**
 * Every paid milestone of a booking with its recorded professional payout and
 * customer charge (19D round 3b). The payout used to read `booking.payment`
 * only, i.e. the last milestone checkout, so the professional was paid for the
 * last milestone alone. Earlier milestones read their payout from the
 * per-payment ledger (written when each charge succeeded), else their own
 * Payment row.
 */
const paidMilestonePayouts = async (booking: any): Promise<MilestonePayoutEntry[]> => {
  const milestones: any[] = Array.isArray(booking.milestonePayments) ? booking.milestonePayments : [];
  if (!milestones.length) return [];
  const ledgerDoc: any = await Booking.findById(booking._id).select('+paymentDiscountLedger').lean();
  const ledger: any[] = Array.isArray(ledgerDoc?.paymentDiscountLedger) ? ledgerDoc.paymentDiscountLedger : [];
  const rows: any[] = await Payment.find({ booking: booking._id, milestoneIndex: { $ne: null } }).lean();
  const currentIntent = booking.payment?.stripePaymentIntentId;
  const entries: MilestonePayoutEntry[] = [];
  milestones.forEach((milestone: any, index: number) => {
    if (milestone?.status !== 'paid') return;
    const intentId = String(milestone.paidStripePaymentIntentId || milestone.stripePaymentIntentId || '');
    const isCurrent = Boolean(intentId && intentId === currentIntent)
      || (!intentId && booking.payment?.milestoneIndex === index);
    const entry = ledger.find((candidate) => intentId && candidate.paymentIntentId === intentId)
      || ledger.find((candidate) => candidate.milestoneIndex === index);
    const row = rows.find((candidate) => intentId && candidate.stripePaymentIntentId === intentId)
      || rows.find((candidate) => candidate.milestoneIndex === index);
    const recordedNet = Number(isCurrent ? booking.payment?.professionalPayout : (entry?.professionalPayout ?? row?.professionalPayout));
    const total = Number(isCurrent ? booking.payment?.totalWithVat : (entry?.totalWithVat ?? row?.totalWithVat));
    // Round 6 F: a refund request refunded part of this earlier milestone's
    // charge; its net part comes off the professional's payout.
    const refundedNet = isCurrent ? 0 : Number(milestone.refundedNetAmount) || 0;
    const net = roundPayoutMoney(recordedNet - refundedNet);
    if (Number.isFinite(recordedNet) && recordedNet > 0 && refundedNet > 0 && net <= 0) return;
    if (!Number.isFinite(net) || net <= 0 || !Number.isFinite(total) || total <= 0) {
      console.error(`[PAYOUT] Booking ${booking._id} milestone ${index} has no recorded payout or charge; it is not paid out.`);
      return;
    }
    entries.push({
      index,
      intentId: intentId || String(currentIntent || ''),
      net,
      total,
      isCurrent,
      // A reversed (or failed) payout is due again; its transfer id stays for
      // reconciliation until a new transfer replaces it.
      transferred: Boolean(milestone.payoutTransferId) && !milestone.payoutReversedAt,
      gross: Number.isFinite(Number(milestone.payoutGross)) ? Number(milestone.payoutGross) : undefined,
    });
  });
  return entries;
};

/**
 * Round 6 A: split a payout (minor units) so its charge funds what it can and
 * only the rest comes from the platform balance. The platform balance only
 * holds AVAILABLE funds, while a charge's own funds can be transferred at
 * once with `source_transaction`. `recordedTopUp` is a top-up already sent
 * for this payout; it is never sent again. Null when that top-up already
 * covers the whole payout.
 */
export const splitPayoutChargeFirst = (amount: number, chargeLeft: number, recordedTopUp = 0):
  { fromCharge: number; topUp: number; sourceCharge: boolean } | null => {
  const rest = amount - Math.max(0, recordedTopUp);
  if (!(rest > 0)) return null;
  if (rest <= chargeLeft) return { fromCharge: rest, topUp: 0, sourceCharge: true };
  if (chargeLeft > 0) return { fromCharge: chargeLeft, topUp: rest - chargeLeft, sourceCharge: true };
  return { fromCharge: rest, topUp: 0, sourceCharge: false };
};

/**
 * Transfer one earlier milestone's payout from its own charge. Returns the
 * gross actually paid out.
 *
 * The attempt (amount, gross, VAT) is stored before Stripe is called and every
 * retry resends exactly that attempt under the same idempotency key until it
 * is recorded or definitively rejected. Recomputing it on a retry (for example
 * after a failed VAT lookup recovered) used to send a different amount under a
 * different key, so two transfers could both succeed.
 */
const transferEarlierMilestonePayout = async (
  booking: any,
  entry: MilestonePayoutEntry,
  gross: number,
  vat: number,
  destination: string,
): Promise<number> => {
  const milestone: any = booking.milestonePayments?.[entry.index] || {};
  const attempt = Math.max(0, Math.floor(Number(milestone.payoutAttempt) || 0));
  const intent: any = await stripe.paymentIntents.retrieve(entry.intentId, { expand: ['latest_charge'] });
  const latest = intent?.latest_charge;
  const chargeId = typeof latest === 'string' ? latest : latest?.id;
  if (!chargeId) throw new Error(`Milestone ${entry.index} charge is not available`);
  let amount: number;
  let currency: string;
  const pendingAmount = Number(milestone.payoutPendingAmount);
  if (Number.isFinite(pendingAmount) && pendingAmount > 0 && milestone.payoutPendingCurrency) {
    amount = pendingAmount;
    currency = String(milestone.payoutPendingCurrency).toLowerCase();
    gross = Number(milestone.payoutPendingGross) || gross;
    vat = Number(milestone.payoutPendingVat) || 0;
    // The same attempt goes to the same account: Stripe rejects a replayed key
    // with other parameters, and a replaced connected account (connectAccount
    // recreates one after a retrieval error) must not receive a second payout.
    if (milestone.payoutPendingDestination) destination = String(milestone.payoutPendingDestination);
  } else {
    const charge: any = await stripe.charges.retrieve(chargeId, { expand: ['balance_transaction'] });
    const balance: any = typeof charge?.balance_transaction === 'string'
      ? await stripe.balanceTransactions.retrieve(charge.balance_transaction)
      : charge?.balance_transaction;
    currency = String(balance?.currency || charge?.currency || booking.payment?.currency || 'EUR').toLowerCase();
    const settled = Number(balance?.amount);
    // QA1 F1: rounded down, so a converted payout never goes a cent over.
    amount = Number.isFinite(settled) && settled > 0
      ? floorMinorAmount(settled * (gross / entry.total))
      : convertToStripeAmount(gross, currency);
    if (!(amount > 0)) {
      throw new Error(`Milestone ${entry.index} payout does not reconcile to its settled charge`);
    }
    booking.set(`milestonePayments.${entry.index}.payoutPendingAmount`, amount);
    booking.set(`milestonePayments.${entry.index}.payoutPendingCurrency`, currency.toUpperCase());
    booking.set(`milestonePayments.${entry.index}.payoutPendingGross`, gross);
    booking.set(`milestonePayments.${entry.index}.payoutPendingVat`, vat);
    booking.set(`milestonePayments.${entry.index}.payoutPendingDestination`, destination);
    if (Number.isFinite(settled) && settled > 0) {
      // QA1 F1: what is left of the charge after its refunds, not its
      // original amount (a refunded charge cannot fund the full transfer).
      booking.set(`milestonePayments.${entry.index}.payoutPendingSettled`, await chargeTransferCapacity(charge, settled));
    }
    await booking.save();
  }
  // 13B round 5 / round 6 A: a payout above what is left of its charge
  // (platform-funded discounts plus the supplier VAT, or a refund) is split:
  // the charge funds what it can, the rest is a separate top-up from the
  // platform balance (the whole payout used to go there and failed without
  // available funds). A recorded top-up is never sent again.
  const storedCapacity = booking.get(`milestonePayments.${entry.index}.payoutPendingSettled`);
  const chargeSettled = Number(storedCapacity);
  const knownCapacity = storedCapacity != null && Number.isFinite(chargeSettled) && chargeSettled >= 0;
  const recordedTopUp = milestone.payoutTopUpTransferId
    && String(milestone.payoutTopUpCurrency || '').toLowerCase() === currency
    ? Math.max(0, Number(milestone.payoutTopUpAmount) || 0) : 0;
  const split = knownCapacity
    ? splitPayoutChargeFirst(amount, chargeSettled, recordedTopUp)
    : { fromCharge: amount - recordedTopUp, topUp: 0, sourceCharge: true };
  if (!split || !(split.fromCharge > 0)) throw new Error(`Milestone ${entry.index} top-up already covers its payout`);
  const clearRejectedAttempt = async () => {
    booking.set(`milestonePayments.${entry.index}.payoutPendingAmount`, undefined);
    booking.set(`milestonePayments.${entry.index}.payoutPendingCurrency`, undefined);
    booking.set(`milestonePayments.${entry.index}.payoutPendingGross`, undefined);
    booking.set(`milestonePayments.${entry.index}.payoutPendingVat`, undefined);
    booking.set(`milestonePayments.${entry.index}.payoutPendingDestination`, undefined);
    booking.set(`milestonePayments.${entry.index}.payoutPendingSettled`, undefined);
    booking.set(`milestonePayments.${entry.index}.payoutAttempt`, attempt + 1);
    await booking.save().catch((saveError: any) => {
      console.error(`[PAYOUT] Could not clear the rejected milestone ${entry.index} payout attempt for booking ${booking._id}:`, saveError?.message || saveError);
    });
  };
  if (split.topUp > 0) {
    try {
      const topUp = await stripe.transfers.create({
        amount: split.topUp,
        currency,
        destination,
        metadata: {
          ...buildTransferMetadata(
            booking._id.toString(),
            booking.bookingNumber || '',
            '',
            STRIPE_CONFIG.environment as 'production' | 'test'
          ),
          type: 'milestone_payout_top_up',
          milestoneIndex: String(entry.index),
          paymentIntentId: entry.intentId,
        },
        description: `Payout for Booking #${booking.bookingNumber} (milestone ${entry.index + 1}, platform-funded part)`,
      }, {
        idempotencyKey: `milestone-payout-top-up:${booking._id}:${entry.intentId}:${split.topUp}:attempt-${attempt}`,
      });
      booking.set(`milestonePayments.${entry.index}.payoutTopUpTransferId`, topUp.id);
      booking.set(`milestonePayments.${entry.index}.payoutTopUpAmount`, recordedTopUp + split.topUp);
      booking.set(`milestonePayments.${entry.index}.payoutTopUpCurrency`, currency.toUpperCase());
      await booking.save();
    } catch (topUpError: any) {
      if (topUpError?.type === 'StripeInvalidRequestError') await clearRejectedAttempt();
      throw topUpError;
    }
  }
  let transfer: Stripe.Transfer;
  try {
    transfer = await stripe.transfers.create({
      amount: split.fromCharge,
      currency,
      destination,
      ...(split.sourceCharge ? { source_transaction: chargeId } : {}),
      metadata: {
        ...buildTransferMetadata(
          booking._id.toString(),
          booking.bookingNumber || '',
          '',
          STRIPE_CONFIG.environment as 'production' | 'test'
        ),
        type: 'milestone_payout',
        milestoneIndex: String(entry.index),
        paymentIntentId: entry.intentId,
      },
      description: `Payout for Booking #${booking.bookingNumber} (milestone ${entry.index + 1})`,
    }, {
      // A split payout gets its own key: an attempt stored before the split
      // existed sent the whole amount under the plain key.
      idempotencyKey: `milestone-payout:${booking._id}:${entry.intentId}:attempt-${attempt}${knownCapacity && amount > chargeSettled ? ':split' : ''}`,
    });
  } catch (transferError: any) {
    // Definitively rejected: the next retry recomputes under a new identity.
    // Any other failure keeps the stored attempt, which may have succeeded.
    if (transferError?.type === 'StripeInvalidRequestError') await clearRejectedAttempt();
    throw transferError;
  }
  const now = new Date();
  booking.set(`milestonePayments.${entry.index}.payoutTransferId`, transfer.id);
  // The charge-funded transfer; a platform-funded part is payoutTopUpAmount.
  booking.set(`milestonePayments.${entry.index}.payoutTransferAmount`, split.fromCharge);
  booking.set(`milestonePayments.${entry.index}.payoutTransferCurrency`, currency.toUpperCase());
  booking.set(`milestonePayments.${entry.index}.payoutGross`, gross);
  booking.set(`milestonePayments.${entry.index}.payoutVat`, vat);
  booking.set(`milestonePayments.${entry.index}.payoutTransferredAt`, now);
  booking.set(`milestonePayments.${entry.index}.payoutReversedAt`, undefined);
  booking.set(`milestonePayments.${entry.index}.payoutPendingAmount`, undefined);
  booking.set(`milestonePayments.${entry.index}.payoutPendingCurrency`, undefined);
  booking.set(`milestonePayments.${entry.index}.payoutPendingGross`, undefined);
  booking.set(`milestonePayments.${entry.index}.payoutPendingVat`, undefined);
  booking.set(`milestonePayments.${entry.index}.payoutPendingDestination`, undefined);
  booking.set(`milestonePayments.${entry.index}.payoutPendingSettled`, undefined);
  await booking.save();
  await recordMilestonePayoutOnPaymentRow(booking, entry.index, chargeId);
  return gross;
};

/**
 * Mirror a milestone's recorded payout transfer onto its Payment row. Also the
 * repair for a retry after this write failed: the booking already holds the
 * transfer, so Stripe is not called again.
 */
const recordMilestonePayoutOnPaymentRow = async (booking: any, index: number, chargeId?: string) => {
  const milestone: any = booking.milestonePayments?.[index] || {};
  if (!milestone.payoutTransferId) return;
  const transferFields = {
    ...(chargeId ? { stripeChargeId: chargeId } : {}),
    stripeTransferId: milestone.payoutTransferId,
    transferStatus: 'succeeded',
    transferAmount: milestone.payoutTransferAmount,
    transferCurrency: milestone.payoutTransferCurrency,
    transferredAt: milestone.payoutTransferredAt,
    ...(milestone.payoutTopUpTransferId ? {
      balanceTopUpTransferId: milestone.payoutTopUpTransferId,
      balanceTopUpAmount: milestone.payoutTopUpAmount,
    } : {}),
  };
  // A row a refund request partly refunded keeps that status (round 6 F).
  await Payment.updateOne(
    { booking: booking._id, milestoneIndex: index, stripeTransferId: { $ne: milestone.payoutTransferId }, status: { $nin: ['partially_refunded', 'refunded'] } },
    { $set: { status: 'completed', ...transferFields }, $unset: { transferFailureReason: '' } },
  );
  await Payment.updateOne(
    { booking: booking._id, milestoneIndex: index, stripeTransferId: { $ne: milestone.payoutTransferId }, status: { $in: ['partially_refunded', 'refunded'] } },
    { $set: transferFields, $unset: { transferFailureReason: '' } },
  );
};

type EarlierMilestonePayoutResult =
  | { ok: true; earlierGross: number }
  | { ok: false; error: { code: string; message: string } };

/**
 * Pay out every earlier milestone (each from its own charge) that is not, or
 * no longer, transferred; a recorded transfer only gets its Payment row.
 */
const payEarlierMilestonePayouts = async (
  booking: any,
  earlierMilestones: MilestonePayoutEntry[],
  supplierVat: SupplierPayoutVatRate,
  destinationAccountId: string,
): Promise<EarlierMilestonePayoutResult> => {
  let earlierGross = 0;
  for (const entry of earlierMilestones) {
    const vat = supplierVatOn(entry.net, supplierVat);
    let gross = entry.transferred && entry.gross != null ? entry.gross : roundPayoutMoney(entry.net + vat);
    try {
      // A recorded transfer only needs its Payment row (a failed row write
      // used to be skipped forever on retry); otherwise transfer it.
      if (entry.transferred) await recordMilestonePayoutOnPaymentRow(booking, entry.index);
      else gross = await transferEarlierMilestonePayout(booking, entry, gross, vat, destinationAccountId);
    } catch (milestoneError: any) {
      console.error(`[PAYOUT] Milestone ${entry.index} transfer failed for booking ${booking._id}:`, milestoneError?.message || milestoneError);
      // Round 7 B: the payment oversight shows why this milestone is not paid out.
      const providerReason = typeof milestoneError?.message === 'string' && milestoneError.message
        ? ` Stripe: ${milestoneError.message.slice(0, 300)}` : '';
      await Payment.updateOne(
        { booking: booking._id, milestoneIndex: entry.index, stripeTransferId: { $in: [null, ''] } },
        { $set: { transferStatus: 'failed', transferAttemptedAt: new Date(),
          transferFailureReason: `Milestone payout failed.${providerReason} Retry the transfer after correcting the issue.` } },
      ).catch(() => undefined);
      return {
        ok: false,
        error: {
          code: 'TRANSFER_FAILED',
          message: 'Payment captured but the transfer of an earlier milestone to the professional failed. Retry the transfer after correcting the issue.',
        },
      };
    }
    earlierGross = roundPayoutMoney(earlierGross + gross);
  }
  return { ok: true, earlierGross };
};

/** Supplier VAT for a payout; a lookup failure pays without VAT (see below). */
const supplierVatForPayout = async (bookingId: any): Promise<SupplierPayoutVatRate> => {
  try {
    return await resolveSupplierPayoutVatRate(bookingId);
  } catch (vatError: any) {
    // Never block the payout itself: pay the price as before and leave the
    // VAT visible as due on the self-bill for a manual follow-up.
    console.error(`[PAYOUT] Supplier VAT could not be resolved for booking ${bookingId}; paying out without VAT:`, vatError?.message || vatError);
    return { rate: 0, reverseCharge: true };
  }
};

/**
 * What a partial refund takes off the professional's share of booking.payment:
 * the net of the customer refund (see normalizeInvoiceBasis), the same amount
 * the self-bill deducts, so the transfer matches the SUP invoice total.
 */
export const partialRefundSupplierDeduction = async (booking: any): Promise<number> => {
  const refunded = Number(booking.payment?.refundAmount) || 0;
  if (!(refunded > 0)) return 0;
  const rows: any[] = await Payment.find(paymentRowFilter(booking)).lean();
  const net = Number(booking.payment?.netAmount) || 0;
  const vat = Number(booking.payment?.vatAmount) || 0;
  const facts = rows.flatMap((row) => (row.refunds || []))
    .filter((refund: any) => refund?.kind !== 'extra_cost' && !['failed', 'canceled'].includes(refund?.status));
  const netOf = (gross: number) => (net + vat > 0 ? gross * net / (net + vat) : gross);
  // Each recorded fact keeps its own net/VAT split; the part of the booking
  // aggregate no fact accounts for (legacy refunds recorded only on the
  // booking) is prorated like the aggregate itself, as executeRefund does.
  const factsGross = facts.reduce((sum: number, refund: any) => sum + (Number(refund.amount) || 0), 0);
  const residual = Math.max(0, roundPayoutMoney(refunded - factsGross));
  const refundNet = facts.reduce((sum: number, refund: any) => sum + (refund.netAmount != null
    ? Number(refund.netAmount)
    : netOf(Number(refund.amount) || 0)), 0) + netOf(residual);
  const payout = Number(booking.payment?.professionalPayout) || 0;
  return roundPayoutMoney(Math.min(Math.max(0, refundNet), payout));
};

/**
 * Capture payment and transfer to professional on booking completion
 */
/**
 * What a successful payout call did: a transfer was made now, the payout was
 * already recorded, or nothing was left to transfer (a refund took the
 * professional's whole share), which is recorded as settled without a transfer.
 */
export type PayoutOutcome = 'transferred' | 'already_transferred' | 'no_transfer_due';

const ambiguousTransferAttempt = (payment: any) => {
  const amount = Number(payment?.transferPendingAmount);
  if (!payment?.transferIdempotencyKey || !(Number.isFinite(amount) && amount > 0)
    || !payment.transferPendingCurrency || !payment.transferPendingDestination || !payment.transferPendingSource) {
    return null;
  }
  return {
    amount,
    currency: String(payment.transferPendingCurrency).toLowerCase(),
    destination: String(payment.transferPendingDestination),
    sourceTransaction: payment.transferPendingSource === 'platform-balance' ? undefined : String(payment.transferPendingSource),
    idempotencyKey: String(payment.transferIdempotencyKey),
    gross: Number(payment.transferPendingGross),
    vat: Number(payment.transferPendingVat),
  };
};

const clearAmbiguousTransferAttempt = (payment: any) => {
  payment.transferPendingAmount = undefined;
  payment.transferPendingCurrency = undefined;
  payment.transferPendingDestination = undefined;
  payment.transferPendingSource = undefined;
  payment.transferPendingGross = undefined;
  payment.transferPendingVat = undefined;
};

export const captureAndTransferPayment = async (bookingId: string): Promise<{ success: boolean; error?: any; outcome?: PayoutOutcome }> => {
  try {
    const booking = await Booking.findById(bookingId).populate('professional');
    if (!booking) {
      return { success: false, error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found' } };
    }

    if (!booking.payment?.stripePaymentIntentId) {
      return { success: false, error: { code: 'NO_PAYMENT', message: 'No payment to capture' } };
    }

    const transferStatus = getTransferStatus({
      transferStatus: booking.payment.transferStatus,
      stripeTransferId: booking.payment.stripeTransferId,
      metadata: (booking.payment as any).metadata,
    });
    const isTransferRetry = canRetryTransfer({
      status: booking.payment.status,
      transferStatus,
      stripeTransferId: booking.payment.stripeTransferId,
      metadata: (booking.payment as any).metadata,
    });
    // CodeRabbit (round 4): once the payout completed, a reversal of an
    // EARLIER milestone's transfer (recorded on that milestone only) left the
    // retry returning success or INVALID_STATUS and the milestone unpaid.
    // Pay such milestones again (under their new attempt identity).
    if (booking.payment.status === 'completed' && booking.payment.stripeTransferId && transferStatus === 'succeeded') {
      const reversed = (await paidMilestonePayouts(booking))
        .filter((entry) => !entry.isCurrent && !entry.transferred);
      if (reversed.length > 0) {
        const destination = (booking.professional as any)?.stripe?.accountId;
        if (!destination) {
          return { success: false, error: { code: 'PROFESSIONAL_STRIPE_ACCOUNT_MISSING', message: 'Professional Stripe account missing or deauthorized' } };
        }
        const repaid = await payEarlierMilestonePayouts(booking, reversed, await supplierVatForPayout(booking._id), destination);
        return repaid.ok ? { success: true, outcome: 'transferred' } : { success: false, error: repaid.error };
      }
    }

    // A payout recorded as settled without a transfer (nothing left after a
    // refund) whose Payment-row write failed: repair the row from the booking
    // instead of refusing the retry.
    if (transferStatus === 'succeeded' && !booking.payment.stripeTransferId
      && Number(booking.payment.transferAmount) === 0
      && ['partially_refunded', 'completed'].includes(String(booking.payment.status))) {
      await Payment.findOneAndUpdate(
        paymentRowFilter(booking),
        buildPaymentUpsertBase(booking, {
          status: booking.payment.status,
          transferStatus: 'succeeded',
          transferAmount: 0,
          transferFailureReason: undefined,
          transferredAt: booking.payment.transferredAt,
          professionalPayout: booking.payment.professionalPayout,
          professionalPayoutAfterRefund: 0,
        }, booking.professional as any),
        { upsert: true }
      );
      // An earlier milestone payout reversed after this zero settlement is
      // still owed: pay it instead of reporting nothing due on every retry.
      const unpaidEarlier = (await paidMilestonePayouts(booking)).filter((entry) => !entry.isCurrent && !entry.transferred);
      if (unpaidEarlier.length > 0) {
        const destination = (booking.professional as any)?.stripe?.accountId;
        if (!destination) {
          return { success: false, error: { code: 'PROFESSIONAL_STRIPE_ACCOUNT_MISSING', message: 'Professional Stripe account missing or deauthorized' } };
        }
        const repaid = await payEarlierMilestonePayouts(booking, unpaidEarlier, await supplierVatForPayout(booking._id), destination);
        return repaid.ok ? { success: true, outcome: 'transferred' } : { success: false, error: repaid.error };
      }
      return { success: true, outcome: 'no_transfer_due' };
    }

    // A milestone booking that ended (refund request without cash to return)
    // while its current checkout was still unpaid: that checkout is never
    // paid out, but the milestones paid before it are owed to the
    // professional, each from its own charge.
    if (booking.payment.status === 'pending' && ['cancelled', 'refunded'].includes(String(booking.status))
      && Array.isArray(booking.milestonePayments) && booking.milestonePayments.length > 0) {
      const owed = (await paidMilestonePayouts(booking)).filter((entry) => !entry.isCurrent);
      if (!owed.some((entry) => !entry.transferred)) {
        // Recorded transfers only need their Payment rows.
        for (const entry of owed) await recordMilestonePayoutOnPaymentRow(booking, entry.index);
        return { success: true, outcome: owed.length ? 'already_transferred' : 'no_transfer_due' };
      }
      const destination = (booking.professional as any)?.stripe?.accountId;
      if (!destination) {
        return { success: false, error: { code: 'PROFESSIONAL_STRIPE_ACCOUNT_MISSING', message: 'Professional Stripe account missing or deauthorized' } };
      }
      const paid = await payEarlierMilestonePayouts(booking, owed, await supplierVatForPayout(booking._id), destination);
      return paid.ok ? { success: true, outcome: 'transferred' } : { success: false, error: paid.error };
    }

    // Point 5 round 5: after a partial refund the professional is still owed
    // the rest of their share. Such a payment was never transferred.
    const partiallyRefundedPayout = booking.payment.status === 'partially_refunded'
      && !booking.payment.stripeTransferId
      && transferStatus !== 'succeeded';
    if (booking.payment.status !== 'authorized' && !isTransferRetry && !partiallyRefundedPayout) {
      return { success: false, error: { code: 'INVALID_STATUS', message: 'Payment not authorized' } };
    }

    if (booking.payment.stripeTransferId && transferStatus === 'succeeded') {
      return { success: true, outcome: 'already_transferred' };
    }

    const professional = booking.professional as any;

    // Payment already captured (automatic capture) — proceed to transfer
    let latestChargeId = booking.payment.stripeChargeId;
    if (!latestChargeId) {
      try {
        const paymentIntent = await stripe.paymentIntents.retrieve(booking.payment.stripePaymentIntentId, {
          expand: ['latest_charge'],
        });
        const latestCharge = paymentIntent.latest_charge;
        latestChargeId = typeof latestCharge === 'string' ? latestCharge : latestCharge?.id;
        if (latestChargeId) {
          booking.payment.stripeChargeId = latestChargeId;
        }
      } catch (paymentIntentError: any) {
        return {
          success: false,
          error: {
            code: 'CHARGE_RECONCILIATION_FAILED',
            message: 'The captured payment could not be reconciled before transfer. Review the payment in Stripe and retry.',
          },
        };
      }
    }
    if (!latestChargeId) {
      return {
        success: false,
        error: {
          code: 'CHARGE_RECONCILIATION_REQUIRED',
          message: 'The Stripe charge is not available yet; the professional transfer is blocked until settlement is reconciled.',
        },
      };
    }

    console.log(`Transferring payment for booking ${booking._id} (already captured)`);

    // Step 2: Transfer to professional (money goes from Fixtract -> Professional)
    let payoutMajorAmount: number;
    // A partial refund can take the professional's whole share of this
    // checkout (QA1 F3: a paid, not completed milestone refunded in full).
    let currentShareRefunded = false;
    try {
      payoutMajorAmount = requireProfessionalPayout(booking.payment);
      // A partial refund comes out of the professional's share (Fixtract
      // keeps its commission): 375 - 250 = 125, the self-bill total.
      if (booking.payment.status === 'partially_refunded' || Number(booking.payment.refundAmount) > 0) {
        const refundDeduction = await partialRefundSupplierDeduction(booking);
        payoutMajorAmount = roundPayoutMoney(Math.max(0, payoutMajorAmount - refundDeduction));
        currentShareRefunded = !(payoutMajorAmount > 0);
      }
    } catch (payoutError: any) {
      return {
        success: false,
        error: {
          code: 'PAYOUT_AMOUNT_MISSING',
          message: payoutError?.message || 'Professional payout is missing or invalid; transfer is blocked.',
        },
      };
    }
    const bookingCurrency = (booking.payment.currency || 'EUR').toLowerCase();
    // Status a settled payout leaves on the payment: a partial refund stays
    // visible (also when an older failed attempt had set it to "completed").
    const settledStatus = booking.payment.status === 'partially_refunded'
      || leavesBillableRemainder(booking.payment.totalWithVat ?? booking.payment.amount, booking.payment.refundAmount)
      ? 'partially_refunded' as const
      : 'completed' as const;
    const recordFullyRefundedShare = async (earlierGross: number) => {
      const payment = booking.payment!;
      // Nothing of this checkout is left for the professional: record that
      // (no transfer) so the daily retry stops, and the earlier milestones
      // paid out above stay recorded on their own rows.
      payment.status = settledStatus;
      payment.transferStatus = 'succeeded';
      payment.transferAmount = 0;
      payment.professionalPayoutVat = 0;
      payment.payoutTransferredGross = roundPayoutMoney(earlierGross);
      payment.transferFailureReason = undefined;
      payment.transferredAt = new Date();
      // The Payment row first: the booking's "succeeded" marker stops every
      // retry, so it is written only once the row agrees (a failed row write
      // leaves the booking retryable; the retry rewrites both).
      await Payment.findOneAndUpdate(
        paymentRowFilter(booking),
        buildPaymentUpsertBase(booking, {
          status: settledStatus,
          transferStatus: 'succeeded',
          transferAmount: 0,
          transferFailureReason: undefined,
          transferredAt: payment.transferredAt,
          professionalPayout: payment.professionalPayout,
          professionalPayoutAfterRefund: 0,
        }, professional),
        { upsert: true }
      );
      await booking.save();
      return { success: true, outcome: 'no_transfer_due' as const };
    };
    const destinationAccountId = professional?.stripe?.accountId;
    // An earlier attempt whose outcome is unknown is resent as it was (same
    // amount, currency, destination, source and key) until it is resolved:
    // recomputing it after a refund or a funding change would send another
    // request under another key, and both transfers could succeed.
    const pendingAttempt = getTransferStatus({
      transferStatus: booking.payment.transferStatus,
      stripeTransferId: booking.payment.stripeTransferId,
      metadata: (booking.payment as any).metadata,
    }) === 'failed' ? ambiguousTransferAttempt(booking.payment) : null;
    if (currentShareRefunded && !pendingAttempt) {
      const earlier = (await paidMilestonePayouts(booking)).filter((entry) => !entry.isCurrent);
      if (!earlier.some((entry) => !entry.transferred)) {
        // Earlier milestones already paid out keep their gross in the
        // booking total (and get their Payment row if its write failed).
        if (!earlier.length) return recordFullyRefundedShare(0);
        const recorded = await payEarlierMilestonePayouts(booking, earlier, await supplierVatForPayout(booking._id), destinationAccountId || '');
        if (!recorded.ok) return { success: false, error: recorded.error };
        return recordFullyRefundedShare(recorded.earlierGross);
      }
    }
    if (!destinationAccountId) {
      return {
        success: false,
        error: {
          code: 'PROFESSIONAL_STRIPE_ACCOUNT_MISSING',
          message: 'Professional Stripe account missing or deauthorized',
        },
      };
    }

    // 13B / 25a round 3b: the professional is paid what the self-bill states,
    // i.e. their price plus their VAT (0 under reverse charge). The transfer
    // used to carry the price only, so every SUP invoice kept the VAT due.
    const supplierVat = await supplierVatForPayout(booking._id);
    // 19D round 3b: a milestone booking pays out every paid milestone, each
    // from its own charge; booking.payment only describes the last one.
    const milestonePayouts = await paidMilestonePayouts(booking);
    const earlierMilestones = milestonePayouts.filter((entry) => !entry.isCurrent);
    // An extra-cost payout already carrying its VAT is part of the same
    // self-bill: one VAT rounding over the whole self-bill, and the last
    // transfer takes the remainder, so the transfers add up to its total.
    const extraNet = booking.payment.extraCostProfessionalPayoutVat != null && Number(booking.extraCostTotal) > 0
      ? Math.max(0, Number(booking.payment.extraCostProfessionalPayout) || 0)
      : 0;
    const extraVat = extraNet > 0 ? Math.max(0, Number(booking.payment.extraCostProfessionalPayoutVat) || 0) : 0;
    const earlierPayouts = await payEarlierMilestonePayouts(booking, earlierMilestones, supplierVat, destinationAccountId);
    if (!earlierPayouts.ok) return { success: false, error: earlierPayouts.error };
    const earlierGross = earlierPayouts.earlierGross;
    if (currentShareRefunded && !pendingAttempt) return recordFullyRefundedShare(earlierGross);
    const selfBillNet = roundPayoutMoney(
      earlierMilestones.reduce((sum, entry) => sum + entry.net, 0) + payoutMajorAmount + extraNet,
    );
    const selfBillGross = roundPayoutMoney(selfBillNet + supplierVatOn(selfBillNet, supplierVat));
    let payoutVat = supplierVat.reverseCharge
      ? 0
      : Math.max(0, roundPayoutMoney(selfBillGross - earlierGross - extraNet - extraVat - payoutMajorAmount));
    let payoutGrossAmount = roundPayoutMoney(payoutMajorAmount + payoutVat);

    let transferCurrency = bookingCurrency;
    let transferAmount = convertToStripeAmount(payoutGrossAmount, transferCurrency);
    let sourceTransaction: string | undefined = latestChargeId;
    let transferDestination: string = destinationAccountId;
    // Round 6 A: the part of the payout the charge cannot fund (see below),
    // sent from the platform balance as its own transfer.
    let balanceTopUp = 0;

    // If Stripe settled the charge in another currency (e.g., USD), source_transaction transfers
    // must use that settlement currency. We compute payout proportionally in minor units.
    if (pendingAttempt) {
      transferAmount = pendingAttempt.amount;
      transferCurrency = pendingAttempt.currency;
      sourceTransaction = pendingAttempt.sourceTransaction;
      transferDestination = pendingAttempt.destination;
      if (Number.isFinite(pendingAttempt.gross) && pendingAttempt.gross > 0) payoutGrossAmount = pendingAttempt.gross;
      if (Number.isFinite(pendingAttempt.vat) && pendingAttempt.vat >= 0) payoutVat = pendingAttempt.vat;
    } else if (latestChargeId) {
      sourceTransaction = latestChargeId;
      try {
        const charge = await stripe.charges.retrieve(latestChargeId, {
          expand: ['balance_transaction'],
        });

        let balanceTransaction: Stripe.BalanceTransaction | null =
          typeof charge.balance_transaction === 'string'
            ? await stripe.balanceTransactions.retrieve(charge.balance_transaction)
            : (charge.balance_transaction as Stripe.BalanceTransaction);

        if (balanceTransaction?.currency) {
          transferCurrency = balanceTransaction.currency.toLowerCase();
        } else if (charge.currency) {
          transferCurrency = charge.currency.toLowerCase();
        }

        if (typeof balanceTransaction?.amount !== 'number' || balanceTransaction.amount <= 0) {
          throw new Error('Stripe balance transaction amount is unavailable');
        }
        const bookingTotal = Number(booking.payment.totalWithVat);
        if (!Number.isFinite(bookingTotal) || bookingTotal <= 0) {
          throw new Error('Reconciled booking total is missing or invalid');
        }
        const payoutRatio = payoutGrossAmount / bookingTotal;
        // QA1 F1: rounded down; rounding to the nearest cent could ask one
        // cent more than the settled charge holds (BK-2026-000085).
        transferAmount = floorMinorAmount(balanceTransaction.amount * payoutRatio);
        if (transferAmount <= 0) {
          throw new Error('Professional payout does not reconcile to a valid settled Stripe amount');
        }
        // 13B round 5: platform-funded discounts (points, referral, codes)
        // and the supplier VAT can make the payout larger than what the
        // customer paid. A transfer tied to the charge cannot exceed it, so
        // it is funded from the platform balance instead.
        // QA1 F1: compared with what is LEFT of the charge after its refunds
        // (a partial refund lowers it); the original amount let Stripe
        // reject every remainder payout above the refunded charge's rest.
        // Round 6 A (BK-2026-000146, BK-2026-000135): the whole payout used
        // to move to the platform balance as soon as it exceeded the charge
        // by a cent. The platform balance only holds AVAILABLE funds while a
        // charge's own funds are usable at once, so the payout failed
        // ("insufficient funds"), and every retry recomputed the same
        // platform-funded transfer. Now the charge funds what it can and only
        // the difference comes from the platform balance, as a separate
        // top-up transfer recorded on the payment (a recorded top-up is never
        // sent again).
        const chargeLeft = await chargeTransferCapacity(charge, balanceTransaction.amount);
        const recordedTopUp = booking.payment.balanceTopUpTransferId
          && String(booking.payment.balanceTopUpCurrency || '').toLowerCase() === transferCurrency
          ? Math.max(0, Number(booking.payment.balanceTopUpAmount) || 0)
          : 0;
        const split = splitPayoutChargeFirst(transferAmount, chargeLeft, recordedTopUp);
        if (!split) throw new Error('The recorded platform top-up already covers this payout');
        transferAmount = split.fromCharge;
        balanceTopUp = split.topUp;
        if (!split.sourceCharge) sourceTransaction = undefined;
      } catch (chargeInspectError: any) {
        return {
          success: false,
          error: {
            code: 'CHARGE_RECONCILIATION_FAILED',
            message: 'The payment settlement could not be reconciled before transfer. Review the payment in Stripe and retry.',
          },
        };
      }
    }

    if (!validateCurrency(transferCurrency.toUpperCase())) {
      return {
        success: false,
        error: {
          code: 'UNSUPPORTED_TRANSFER_CURRENCY',
          message: `Stripe settlement currency ${transferCurrency.toUpperCase()} is not supported for professional transfers.`,
        },
      };
    }

    const transferIdempotencyKey = pendingAttempt ? pendingAttempt.idempotencyKey : buildTransferIdempotencyKey({
      bookingId: booking._id.toString(),
      amountMinor: transferAmount,
      currency: transferCurrency,
      destination: transferDestination,
      sourceTransaction: sourceTransaction || 'platform-balance',
      attempt: booking.payment.transferAttempt || 0,
    });
    const transferAttemptedAt = booking.payment.transferAttemptedAt || new Date();
    booking.payment.transferAttemptedAt = transferAttemptedAt;
    booking.payment.transferIdempotencyKey = transferIdempotencyKey;
    booking.payment.stripeChargeId = latestChargeId;
    // CodeRabbit round 5: the saved key marks this transfer as in flight, which
    // stops new refunds. It is saved only while no refund holds the lease, so
    // a refund and this transfer never compute from the same old share.
    // The amount above was computed from this refund total: a refund that
    // finished meanwhile (lease already released) must not be paid out over.
    const refundTotalRead = booking.payment.refundAmount;
    (booking as any).$where = {
      ...noLiveRefundLease(),
      'payment.refundAmount': refundTotalRead == null ? { $in: [null] } : refundTotalRead,
    };
    try {
      await booking.save();
    } catch (leaseError: any) {
      if (!['DocumentNotFoundError', 'VersionError'].includes(leaseError?.name)) throw leaseError;
      return {
        success: false,
        error: { code: 'REFUND_IN_PROGRESS', message: 'A refund of this booking is being processed. Retry the payout once it is done.' },
      };
    }

    if (balanceTopUp > 0) {
      const topUpAttempt = Math.max(0, Math.floor(Number(booking.payment.balanceTopUpAttempt) || 0));
      try {
        // Same key for the same top-up until it is definitively rejected:
        // a replay after a network error returns the transfer Stripe made.
        const topUp = await stripe.transfers.create({
          amount: balanceTopUp,
          currency: transferCurrency,
          destination: transferDestination,
          metadata: {
            ...buildTransferMetadata(
              booking._id.toString(),
              booking.bookingNumber || '',
              '',
              STRIPE_CONFIG.environment as 'production' | 'test'
            ),
            type: 'payout_balance_top_up',
          },
          description: `Payout for Booking #${booking.bookingNumber} (platform-funded part)`,
        }, {
          idempotencyKey: `payout-top-up:${booking._id}:${transferCurrency}:${balanceTopUp}:${transferDestination}:attempt-${topUpAttempt}`,
        });
        booking.payment.balanceTopUpTransferId = topUp.id;
        booking.payment.balanceTopUpAmount = (Number(booking.payment.balanceTopUpAmount) || 0) + balanceTopUp;
        booking.payment.balanceTopUpCurrency = transferCurrency.toUpperCase();
        await booking.save();
      } catch (topUpError: any) {
        console.error(`Platform-funded payout part FAILED for booking ${booking._id}:`, topUpError?.message);
        // Nothing of the payout was sent: the main transfer is not in flight.
        if (!isAmbiguousTransferError(topUpError)) booking.payment.balanceTopUpAttempt = topUpAttempt + 1;
        const reason = `The platform-funded part of the payout (${(balanceTopUp / 100).toFixed(2)} ${transferCurrency.toUpperCase()}) failed`
          + `${topUpError?.message ? `: ${String(topUpError.message).slice(0, 300)}` : ''}. Add funds to the platform balance and retry the transfer.`;
        booking.payment.status = settledStatus;
        booking.payment.transferStatus = 'failed';
        booking.payment.transferIdempotencyKey = undefined;
        booking.payment.transferFailureReason = reason;
        booking.payment.transferAttemptedAt = new Date();
        await booking.save();
        await Payment.findOneAndUpdate(
          paymentRowFilter(booking),
          buildPaymentUpsertBase(booking, {
            status: settledStatus,
            transferStatus: 'failed',
            transferIdempotencyKey: undefined,
            transferFailureReason: reason,
            transferAttemptedAt: booking.payment.transferAttemptedAt,
            capturedAt: booking.payment.capturedAt,
            stripeChargeId: booking.payment.stripeChargeId,
            metadata: { transferFailed: true, attemptedTransferCurrency: transferCurrency, attemptedTopUpAmount: balanceTopUp, bookingCurrency },
          }, professional),
          { upsert: true }
        );
        return { success: false, error: { code: 'TRANSFER_FAILED', message: reason } };
      }
    }

    let transfer;
    try {
      transfer = await stripe.transfers.create({
        amount: transferAmount,
        currency: transferCurrency,
        destination: transferDestination,
        ...(sourceTransaction ? { source_transaction: sourceTransaction } : {}),
        metadata: {
          ...buildTransferMetadata(
            booking._id.toString(),
            booking.bookingNumber || '',
            '',
            STRIPE_CONFIG.environment as 'production' | 'test'
          ),
          bookingCurrency,
          transferCurrency,
        },
        description: `Payout for Booking #${booking.bookingNumber}`,
      }, {
        idempotencyKey: transferIdempotencyKey
      });
    } catch (transferError: any) {
      // Capture succeeded but transfer failed — record the state for manual recovery
      console.error(`Transfer FAILED after capture for booking ${booking._id}:`, transferError.message);

      // A network error or HTTP 5xx can happen after Stripe actually created the
      // transfer. For those ambiguous outcomes keep the same attempt number and
      // idempotency key so a retry replays the original request instead of
      // creating a duplicate transfer. Only definitive rejections rotate the key.
      const ambiguousTransferFailure = isAmbiguousTransferError(transferError);
      const failedTransferAttempt = ambiguousTransferFailure
        ? (booking.payment.transferAttempt || 0)
        : (booking.payment.transferAttempt || 0) + 1;
      // Money is captured; transfer remains recoverable. QA1 F2: a partial
      // refund stays "partially refunded" (the daily retry selects it).
      booking.payment.status = settledStatus;
      booking.payment.transferStatus = 'failed';
      booking.payment.transferAttempt = failedTransferAttempt;
      if (!ambiguousTransferFailure) {
        booking.payment.transferIdempotencyKey = undefined;
        clearAmbiguousTransferAttempt(booking.payment);
      } else {
        // Keep the exact request for the retry (see pendingAttempt above).
        booking.payment.transferPendingAmount = transferAmount;
        booking.payment.transferPendingCurrency = transferCurrency;
        booking.payment.transferPendingDestination = transferDestination;
        booking.payment.transferPendingSource = sourceTransaction || 'platform-balance';
        booking.payment.transferPendingGross = payoutGrossAmount;
        booking.payment.transferPendingVat = payoutVat;
      }
      // Round 6 A: keep the provider's reason; the generic text hid why
      // every retry failed (e.g. "insufficient funds" on the platform balance).
      const providerReason = typeof transferError?.message === 'string' && transferError.message
        ? ` Stripe: ${transferError.message.slice(0, 300)}`
        : '';
      booking.payment.transferFailureReason = `Professional transfer failed.${providerReason} Review the payment in the payment provider and retry the transfer.`;
      booking.payment.transferAttemptedAt = new Date();
      if (settledStatus === 'completed') {
        booking.payment.refundNotes = 'Transfer failed after capture. Funds are held in the platform account.';
      }
      await booking.save();

      await Payment.findOneAndUpdate(
        paymentRowFilter(booking),
        buildPaymentUpsertBase(booking, {
          status: settledStatus,
          transferStatus: 'failed',
          transferAttempt: failedTransferAttempt,
          transferIdempotencyKey: ambiguousTransferFailure
            ? booking.payment.transferIdempotencyKey
            : undefined,
          transferFailureReason: booking.payment.transferFailureReason,
          transferAttemptedAt: booking.payment.transferAttemptedAt,
          capturedAt: booking.payment.capturedAt,
          stripeChargeId: booking.payment.stripeChargeId,
          metadata: {
            transferFailed: true,
            attemptedTransferCurrency: transferCurrency,
            attemptedTransferAmount: transferAmount,
            bookingCurrency,
          },
        }, professional),
        { upsert: true }
      );

      return {
        success: false,
        error: {
          code: 'TRANSFER_FAILED',
          message: 'Payment captured but transfer to professional failed. Retry the transfer after correcting the issue.'
        }
      };
    }

    console.log(`Transfer created for booking ${booking._id}: ${transfer.id}`);

    // Update booking with full completion (a partially refunded payment keeps
    // its refund status: the refund stays visible on the payment record).
    booking.payment.status = settledStatus;
    booking.payment.stripeTransferId = transfer.id;
    booking.payment.stripeDestinationPayment = transfer.destination_payment as string;
    booking.payment.transferCurrency = transferCurrency.toUpperCase();
    booking.payment.transferAmount = transferAmount;
    booking.payment.professionalPayoutVat = payoutVat;
    booking.payment.payoutTransferredGross = roundPayoutMoney(earlierGross + payoutGrossAmount);
    booking.payment.payoutTransferredVat = roundPayoutMoney(
      payoutVat + milestonePayouts.filter((entry) => !entry.isCurrent)
        .reduce((sum, entry) => sum + (Number((booking.milestonePayments as any)?.[entry.index]?.payoutVat) || 0), 0),
    );
    booking.payment.transferStatus = 'succeeded';
    booking.payment.transferFailureReason = undefined;
    booking.payment.transferAttemptedAt = new Date();
    booking.payment.transferredAt = new Date();
    clearAmbiguousTransferAttempt(booking.payment);
    await booking.save();

    await Payment.findOneAndUpdate(
      paymentRowFilter(booking),
      buildPaymentUpsertBase(booking, {
        status: settledStatus,
        stripePaymentIntentId: booking.payment.stripePaymentIntentId,
        stripeChargeId: booking.payment.stripeChargeId,
        stripeTransferId: transfer.id,
        stripeDestinationPayment: transfer.destination_payment as string,
        transferStatus: 'succeeded',
        transferAmount,
        transferCurrency: transferCurrency.toUpperCase(),
        transferIdempotencyKey,
        transferFailureReason: undefined,
        transferAttemptedAt: booking.payment.transferAttemptedAt,
        capturedAt: booking.payment.capturedAt,
        transferredAt: booking.payment.transferredAt,
        professionalPayout: booking.payment.professionalPayout,
        ...(booking.payment.balanceTopUpTransferId ? {
          balanceTopUpTransferId: booking.payment.balanceTopUpTransferId,
          balanceTopUpAmount: booking.payment.balanceTopUpAmount,
        } : {}),
        // QA1 N4: the record showed the original payout next to a smaller
        // transfer after a partial refund.
        ...(settledStatus === 'partially_refunded' ? { professionalPayoutAfterRefund: payoutMajorAmount } : {}),
      }, professional),
      { upsert: true }
    );

    return { success: true, outcome: 'transferred' };

  } catch (error: any) {
    console.error('Error capturing and transferring payment:', error);
    return {
      success: false,
      error: {
        code: 'STRIPE_ERROR',
        message: "We couldn't complete the payment. Check the payment status before retrying."
      }
    };
  }
};

/**
 * Reusable refund core. Throws RefundError on validation/state failures so callers
 * can map to HTTP responses or other flows (e.g., admin-approved cancellation).
 */
export class RefundError extends Error {
  constructor(public code: string, message: string, public httpStatus: number = 400) {
    super(message);
  }
}

/** Longest refund reason the booking and ledger schemas accept. */
export const REFUND_REASON_MAX_LENGTH = 500;

/**
 * Refund reasons are often built from a requester's description (up to 1000
 * characters). Persisting one longer than the schema allows used to fail the
 * booking save AFTER the provider refund had already been issued, which
 * surfaced as a generic 500 while the money had moved (FT3 #5, round 3).
 */
export const clampRefundReason = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= REFUND_REASON_MAX_LENGTH) return trimmed;
  // Cut on a code-point boundary: a lone surrogate (half an emoji) would
  // render as a replacement character. Stays within the limit in UTF-16 units.
  let cut = REFUND_REASON_MAX_LENGTH - 1;
  const last = trimmed.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return `${trimmed.slice(0, cut).trimEnd()}…`;
};

/**
 * A provider rejection (amount above the charge's unrefunded balance,
 * insufficient platform balance, …) means no money moved. Surface it as a
 * RefundError so callers restore their claimed state and show the provider's
 * reason instead of a generic server error.
 */
const createProviderRefund = async (
  params: Stripe.RefundCreateParams,
  options?: Stripe.RequestOptions,
): Promise<Stripe.Refund> => {
  try {
    return await stripe.refunds.create(params, options);
  } catch (error: any) {
    const isProviderRejection = typeof error?.type === 'string'
      && /^Stripe(InvalidRequest|Card|Permission)Error$/.test(error.type);
    if (!isProviderRejection) throw error;
    console.error('Stripe refused the refund:', error?.code || error?.type, error?.message);
    const providerReason = String(error?.message || error?.code || error.type);
    throw new RefundError(
      'PROVIDER_REFUND_FAILED',
      `The payment provider refused the refund: ${providerReason}`,
      502,
    );
  }
};

export interface RefundResult {
  refundId: string;
  amount: number;
  status?: string;
  refundSource: 'platform' | 'professional' | 'mixed';
}

type ExecuteRefundOptions = Parameters<typeof executeRefundLocked>[1] & {
  /** A lease the caller already holds (see utils/refundLease); else one is taken here. */
  leaseHolder?: string;
};

/**
 * Refund under the booking's refund lease (CodeRabbit round 5). The lease is
 * refused while a payout transfer of this charge has no confirmed outcome:
 * the transfer would still carry the share from before this refund, and no
 * reversal can run without its transfer id. The payout retry resolves it first.
 */
export const executeRefund = async (bookingId: string, opts: ExecuteRefundOptions): Promise<RefundResult> => {
  const { leaseHolder, ...refundOpts } = opts;
  if (typeof bookingId !== 'string' || !mongoose.Types.ObjectId.isValid(bookingId)) return executeRefundLocked(bookingId, refundOpts);
  const holder = leaseHolder || `refund:${randomUUID()}`;
  const lease = await acquireRefundLease(bookingId, holder);
  if (lease === 'missing') return executeRefundLocked(bookingId, refundOpts);
  if (lease === 'payout_in_flight') {
    throw new RefundError('REFUND_RECONCILIATION_REQUIRED',
      'A payout transfer of this payment has no confirmed outcome yet. Retry the payout before refunding.', 409);
  }
  if (lease === 'busy') {
    throw new RefundError('REFUND_IN_PROGRESS', 'Another refund of this booking is being processed. Try again in a moment.', 409);
  }
  try {
    return await executeRefundLocked(bookingId, refundOpts);
  } finally {
    if (!leaseHolder) await releaseRefundLease(bookingId, holder);
  }
};

/**
 * Round 6 F: refund part of an earlier (not the current) milestone's own
 * charge for a refund request. The caller holds the booking's refund lease.
 * One provider refund per request and milestone: a fact recorded under the
 * operation key, or a Stripe refund carrying it, is reused, never issued
 * twice. The refund is recorded on the milestone's Payment row (the invoices
 * and the overviews read it there) and on the milestone (the payout deducts
 * its net part).
 */
export const refundEarlierMilestoneCharge = async (
  bookingId: string,
  index: number,
  amount: number,
  opts: { operationKey: string; reason?: string; actorId?: string | mongoose.Types.ObjectId | null },
): Promise<{ refundId: string; amount: number }> => {
  const roundMoneyLocal = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;
  const booking: any = await Booking.findById(bookingId).lean();
  const milestone: any = booking?.milestonePayments?.[index];
  const intentId = String(milestone?.paidStripePaymentIntentId || milestone?.stripePaymentIntentId || '');
  if (!booking || milestone?.status !== 'paid' || !intentId) {
    throw new RefundError('NO_PAYMENT', 'No payment to refund');
  }
  const row: any = await Payment.findOne({ booking: booking._id, milestoneIndex: index, stripePaymentIntentId: intentId }).lean();
  if (!row) throw new RefundError('NO_PAYMENT', 'No payment to refund');
  const key = `${opts.operationKey}-m${index}`;
  const recorded = (row.refunds || []).find((refund: any) => refund.operationKey === key
    && !['failed', 'canceled'].includes(String(refund.status)));
  if (recorded) {
    // A retry finishes a payout reversal the first attempt did not record.
    await reverseEarlierMilestonePayout(String(booking._id), index, key, Number(recorded.netAmount) || 0, opts.reason);
    return { refundId: String(recorded.refundId || ''), amount: Number(recorded.amount) || 0 };
  }

  const currency = String(row.currency || booking.payment?.currency || 'EUR');
  let refund: Stripe.Refund | undefined;
  let after: string | undefined;
  do {
    const page = await stripe.refunds.list({ payment_intent: intentId, limit: 100, ...(after ? { starting_after: after } : {}) }).catch(() => {
      throw new RefundError('REFUND_RECONCILIATION_REQUIRED', 'Refund history is unavailable; retry reconciliation before issuing the refund', 503);
    });
    refund = page.data.find((candidate) => candidate.metadata?.operationKey === key
      && !['failed', 'canceled'].includes(String(candidate.status)));
    if (refund || !page.has_more) break;
    after = page.data[page.data.length - 1]?.id;
  } while (after);
  if (!refund) {
    const cents = convertToStripeAmount(amount, currency);
    refund = await createProviderRefund({
      payment_intent: intentId,
      amount: cents,
      metadata: { bookingId: String(booking._id), refundKind: 'booking', milestoneIndex: String(index), operationKey: key },
    }, {
      idempotencyKey: generateIdempotencyKey({ bookingId: String(booking._id), operation: 'refund', version: `${key}-${cents}` }),
    });
  }
  const refunded = convertFromStripeAmount(refund.amount, currency);
  // The charge's own net/VAT split (the share refunded is VAT-inclusive).
  const net = Number(row.netAmount);
  const vat = Number(row.vatAmount);
  const netAmount = Number.isFinite(net) && Number.isFinite(vat) && net + vat > 0
    ? roundMoneyLocal(refunded * net / (net + vat)) : refunded;
  const vatAmount = roundMoneyLocal(refunded - netAmount);
  const refundedAt = typeof refund.created === 'number' ? new Date(refund.created * 1000) : new Date();
  const actor = opts.actorId && mongoose.Types.ObjectId.isValid(String(opts.actorId))
    ? new mongoose.Types.ObjectId(String(opts.actorId)) : undefined;
  const priorCash = (row.refunds || [])
    .filter((fact: any) => fact.kind !== 'extra_cost' && !['failed', 'canceled'].includes(String(fact.status)))
    .reduce((sum: number, fact: any) => sum + (Number(fact.amount) || 0), 0);
  const fullyRefunded = roundMoneyLocal(priorCash + refunded) >= roundMoneyLocal(Number(row.totalWithVat) || 0) - 0.005;
  // The milestone's current payout (booking details read it), on the same
  // basis as professionalPayout: the share minus every refund's net part.
  const priorNet = (row.refunds || [])
    .filter((fact: any) => fact.kind !== 'extra_cost' && !['failed', 'canceled'].includes(String(fact.status)))
    .reduce((sum: number, fact: any) => sum + (Number(fact.netAmount) || 0), 0);
  const share = Number(row.professionalPayout);
  const payoutAfterRefund = fullyRefunded ? 0
    : Number.isFinite(share) ? roundMoneyLocal(Math.max(0, share - priorNet - netAmount)) : undefined;
  await Payment.updateOne(
    { _id: row._id, 'refunds.operationKey': { $ne: key } },
    {
      $push: { refunds: {
        amount: refunded, reason: clampRefundReason(opts.reason), refundId: refund.id, operationKey: key, refundedAt,
        source: 'platform', netAmount, vatAmount, ...(Number.isFinite(Number(row.vatRate)) ? { vatRate: Number(row.vatRate) } : {}),
        kind: 'booking', status: refund.status || 'succeeded', ...(actor ? { refundedBy: actor } : {}),
      } },
      $set: { status: fullyRefunded ? 'refunded' : 'partially_refunded', refundedAt,
        ...(payoutAfterRefund !== undefined ? { professionalPayoutAfterRefund: payoutAfterRefund } : {}) },
    },
  );
  await Booking.updateOne(
    { _id: booking._id, [`milestonePayments.${index}.refundOperationKeys`]: { $ne: key } },
    {
      $inc: { [`milestonePayments.${index}.refundedAmount`]: refunded, [`milestonePayments.${index}.refundedNetAmount`]: netAmount },
      $push: { [`milestonePayments.${index}.refundOperationKeys`]: key },
    },
  );
  await reverseEarlierMilestonePayout(String(booking._id), index, key, netAmount, opts.reason);
  return { refundId: refund.id, amount: refunded };
};

/**
 * Round 7 A: an earlier milestone already paid out (a payout sent before the
 * booking was completed) is refunded like any paid milestone; the same part
 * of its payout comes back from the professional. The refunded net share is
 * a fraction of the milestone's share, and that fraction of its transfer (and
 * of its platform-funded top-up) is reversed, once per refund operation. The
 * recorded payout gross and VAT are lowered by what was reversed, so a later
 * payout of the booking does not deduct it again; a part that could not be
 * reversed stays recorded (the later payout then deducts what the
 * professional kept).
 */
const reverseEarlierMilestonePayout = async (
  bookingId: string,
  index: number,
  key: string,
  refundedNet: number,
  reason?: string,
): Promise<void> => {
  const roundMoneyLocal = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;
  const booking: any = await Booking.findById(bookingId).lean();
  const milestone: any = booking?.milestonePayments?.[index];
  if (!milestone?.payoutTransferId || milestone.payoutReversedAt || !(refundedNet > 0)) return;
  if ((milestone.payoutReversalKeys || []).includes(key)) return;
  const row: any = await Payment.findOne({ booking: booking._id, milestoneIndex: index }).select('professionalPayout').lean();
  const share = Number(row?.professionalPayout);
  if (!(share > 0)) return;
  const fraction = Math.min(1, refundedNet / share);
  const planned = (total: number, reversedSoFar: number): number => {
    const left = Math.max(0, total - reversedSoFar);
    return Math.min(left, Math.max(1, Math.round(total * fraction)));
  };
  const failures: string[] = [];
  let notReversed = 0;
  const reverse = async (transferId: string, total: number, reversedSoFar: number, suffix: string): Promise<number> => {
    const amount = planned(total, reversedSoFar);
    if (!transferId || !(amount > 0)) return 0;
    try {
      await stripe.transfers.createReversal(transferId, {
        amount,
        metadata: { reason: clampRefundReason(reason) || '', bookingId, milestoneIndex: String(index), operationKey: key },
      }, { idempotencyKey: `milestone-payout-reversal:${bookingId}:${index}:${key}${suffix}` });
      return amount;
    } catch (error: any) {
      // Usually the professional's Stripe balance no longer holds the money.
      console.error(`[REFUND] Booking ${bookingId} milestone ${index}: payout reversal of ${transferId} failed; the professional keeps that part:`, error?.message || error);
      failures.push(typeof error?.message === 'string' && error.message ? error.message.slice(0, 300) : 'Stripe refused the transfer reversal');
      notReversed += amount;
      return 0;
    }
  };
  // Each part (payout, platform top-up) is recorded once it is reversed, so
  // a retry of the refund only tries the part that failed.
  const doneKeys: string[] = milestone.payoutReversalKeys || [];
  const mainKey = `${key}:main`;
  const topUpKey = `${key}:top-up`;
  const mainReversed = doneKeys.includes(mainKey) ? 0
    : await reverse(String(milestone.payoutTransferId), Number(milestone.payoutTransferAmount) || 0,
      Number(milestone.payoutTransferReversedAmount) || 0, '');
  const topUpReversed = !milestone.payoutTopUpTransferId || doneKeys.includes(topUpKey) ? 0
    : await reverse(String(milestone.payoutTopUpTransferId), Number(milestone.payoutTopUpAmount) || 0,
      Number(milestone.payoutTopUpReversedAmount) || 0, ':top-up');
  const newlyDone = [
    ...(mainReversed > 0 ? [mainKey] : []),
    ...(topUpReversed > 0 ? [topUpKey] : []),
  ];

  if (notReversed > 0) await recordPayoutReversalFailure(booking, index, key, notReversed, failures.join(' / '));

  if (!mainReversed && !topUpReversed) return;
  // The recorded gross and VAT describe what is still transferred: lower
  // them by the part reversed now.
  const transferredBefore = (Number(milestone.payoutTransferAmount) || 0) - (Number(milestone.payoutTransferReversedAmount) || 0)
    + (Number(milestone.payoutTopUpAmount) || 0) - (Number(milestone.payoutTopUpReversedAmount) || 0);
  const kept = transferredBefore > 0 ? Math.max(0, 1 - (mainReversed + topUpReversed) / transferredBefore) : 0;
  const gross = Number(milestone.payoutGross);
  const vat = Number(milestone.payoutVat);
  const set: Record<string, any> = {};
  if (Number.isFinite(gross)) set[`milestonePayments.${index}.payoutGross`] = roundMoneyLocal(gross * kept);
  if (Number.isFinite(vat)) set[`milestonePayments.${index}.payoutVat`] = roundMoneyLocal(vat * kept);
  const fullyReversed = notReversed === 0;
  // A part still failing keeps the operation open (no `key`), so a retry of
  // the refund tries only that part again.
  await Booking.updateOne(
    { _id: booking._id, [`milestonePayments.${index}.payoutReversalKeys`]: { $nin: [key, ...newlyDone] } },
    {
      ...(Object.keys(set).length ? { $set: set } : {}),
      $inc: {
        [`milestonePayments.${index}.payoutTransferReversedAmount`]: mainReversed,
        [`milestonePayments.${index}.payoutTopUpReversedAmount`]: topUpReversed,
      },
      $push: { [`milestonePayments.${index}.payoutReversalKeys`]: { $each: [...newlyDone, ...(fullyReversed ? [key] : [])] } },
    },
  );
  if (fullyReversed) {
    await Booking.updateOne(
      { _id: booking._id },
      { $pull: { [`milestonePayments.${index}.payoutReversalFailures`]: { operationKey: key } } },
    ).catch(() => undefined);
  }
};

/**
 * Round 7: a payout reversal Stripe refused is recorded on the milestone (the
 * admin payment oversight shows it) and emailed to the admin once per refund
 * operation, so the money the professional kept is never lost silently.
 */
const recordPayoutReversalFailure = async (
  booking: any,
  index: number,
  key: string,
  amountMinor: number,
  reason: string,
): Promise<void> => {
  const currency = String(booking?.payment?.currency || 'EUR').toUpperCase();
  try {
    const recorded = await Booking.updateOne(
      { _id: booking._id, [`milestonePayments.${index}.payoutReversalFailures.operationKey`]: { $ne: key } },
      { $push: { [`milestonePayments.${index}.payoutReversalFailures`]: {
        operationKey: key, amount: amountMinor, currency, reason: reason.slice(0, 500), failedAt: new Date(),
      } } },
    );
    if (!recorded.modifiedCount) return;
    const { sendPayoutReversalFailedAdminEmail } = await import('../../utils/emailService');
    await sendPayoutReversalFailedAdminEmail({
      bookingId: String(booking._id),
      bookingNumber: booking.bookingNumber ? String(booking.bookingNumber) : undefined,
      milestoneIndex: index,
      milestoneTitle: booking.milestonePayments?.[index]?.title ? String(booking.milestonePayments[index].title) : undefined,
      amount: amountMinor / 100,
      currency,
      reason,
    });
  } catch (error: any) {
    console.error(`[REFUND] Booking ${booking?._id} milestone ${index}: could not record the failed payout reversal:`, error?.message || error);
  }
};

const executeRefundLocked = async (
  bookingId: string,
  opts: {
    amount?: number;
    reason?: string;
    actorId?: string | mongoose.Types.ObjectId | null;
    operationKey?: string;
    /**
     * QA1 F3: the refund returns this whole checkout, but the booking keeps
     * other paid (completed) milestones: it stays a partial refund of the
     * booking, so those milestones are still invoiced and paid out.
     */
    keepPartial?: boolean;
  }
): Promise<RefundResult> => {
  const { amount } = opts;
  const reason = clampRefundReason(opts.reason);
  const refundActorId = opts.actorId && mongoose.Types.ObjectId.isValid(String(opts.actorId))
    ? new mongoose.Types.ObjectId(String(opts.actorId))
    : undefined;

  if (typeof bookingId !== 'string' || !bookingId.trim() || !mongoose.Types.ObjectId.isValid(bookingId)) {
    throw new RefundError('INVALID_BOOKING_ID', 'bookingId must be a valid non-empty ID');
  }

  let normalizedAmount: number | undefined;
  if (amount !== undefined && amount !== null) {
    const parsedAmount = typeof amount === 'string' ? Number.parseFloat(amount as any) : Number(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      throw new RefundError('INVALID_AMOUNT', 'amount must be a number greater than 0');
    }
    normalizedAmount = parsedAmount;
  }

  const booking = await Booking.findById(bookingId).populate('professional');
  if (!booking) {
    throw new RefundError('BOOKING_NOT_FOUND', 'Booking not found', 404);
  }

  if (!booking.payment?.stripePaymentIntentId) {
    throw new RefundError('NO_PAYMENT', 'No payment to refund');
  }
  const wasStarted = isBookingStarted(booking);

  // Legacy bookings predate totalWithVat; fall back to the captured amount so
  // they keep a refundable capacity instead of throwing REFUND_EXCEEDS_TOTAL.
  const totalWithVat = booking.payment?.totalWithVat ?? booking.payment?.amount ?? 0;
  const roundMoneyLocal = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

  // Cash already returned by every actual refund on this base PaymentIntent:
  // booking-price refunds AND negative extra-cost refunds share the same
  // charge. The booking aggregate is only a booking-price fact, so it is
  // reduced by booking-kind rows (never by extra rows) to avoid double count.
  // Milestone/other Payment rows are excluded by loadBasePaymentRows.
  const basePaymentRows = await loadBasePaymentRows(
    booking,
    booking.payment.stripePaymentIntentId,
  );
  // A dispute is one refund obligation across retries. Reconcile its recorded
  // fact before calculating capacity (which changes after a partial refund).
  const disputeStartedAt = opts.operationKey?.match(/^dispute-[a-f0-9]{24}-(\d+)$/)?.[1];
  const legacyDisputeRefund = (refund: any) => disputeStartedAt && !refund.operationKey
    && typeof refund.reason === 'string' && refund.reason.startsWith('Dispute resolution (')
    && new Date(refund.refundedAt).getTime() >= Math.floor(Number(disputeStartedAt) / 1000) * 1000;
  const recorded = opts.operationKey && basePaymentRows.flatMap(row => row.refunds || [])
    .find(refund => (refund.operationKey === opts.operationKey || legacyDisputeRefund(refund))
      && !['failed', 'canceled'].includes(refund.status));
  if (recorded) return { refundId: recorded.refundId, amount: recorded.amount,
    status: recorded.status, refundSource: recorded.source || 'platform' };
  if (opts.operationKey && legacyDisputeRefund({ reason: booking.payment.refundReason,
    refundedAt: booking.payment.refundedAt }) && Number(booking.payment.refundAmount) > 0
    && booking.payment.refundOperationKey !== opts.operationKey) {
    throw new RefundError('REFUND_RECONCILIATION_REQUIRED', 'The prior dispute refund lacks a matching ledger fact; reconcile it before issuing another refund', 409);
  }
  let priorProviderRefund: Stripe.Refund | undefined;
  // Every refund Stripe holds on this intent, to detect refunds the local
  // ledger never recorded (e.g. one issued under an older idempotency key).
  const providerRefunds: Stripe.Refund[] = [];
  if (opts.operationKey) {
    let after: string | undefined;
    do {
      const page = await stripe.refunds.list({ payment_intent: booking.payment.stripePaymentIntentId,
        limit: 100, ...(after ? { starting_after: after } : {}) }).catch(() => {
        throw new RefundError('REFUND_RECONCILIATION_REQUIRED', 'Refund history is unavailable; retry reconciliation before issuing the refund', 503);
      });
      providerRefunds.push(...page.data);
      priorProviderRefund = priorProviderRefund
        || page.data.find(refund => refund.metadata?.operationKey === opts.operationKey);
      if (!page.has_more) break;
      const next = page.data[page.data.length - 1]?.id;
      if (!next || next === after) throw new RefundError('REFUND_RECONCILIATION_REQUIRED', 'Refund reconciliation could not complete', 503);
      after = next;
    } while (true);
    if (priorProviderRefund && ['failed', 'canceled'].includes(String(priorProviderRefund.status))) {
      throw new RefundError('REFUND_RECONCILIATION_REQUIRED', 'The recorded dispute refund needs reconciliation before another refund can be issued', 409);
    }
  }
  const baseRefunds = summarizeBaseRefunds(basePaymentRows);
  const existingBookingRefunds = baseRefunds.refunds.filter(
    (refund: any) => refund?.kind !== 'extra_cost',
  );
  // A prior attempt may have saved the booking but failed to write the ledger.
  // Remove only that identified operation from the baseline before replaying it.
  const alreadySaved = priorProviderRefund && booking.payment.refundOperationKey === opts.operationKey
    ? convertFromStripeAmount(priorProviderRefund.amount, booking.payment.currency || 'EUR') : 0;
  const aggregateRefundTotal = Number(booking.payment?.refundAmount || 0) - alreadySaved;
  if (priorProviderRefund) normalizedAmount = convertFromStripeAmount(priorProviderRefund.amount, booking.payment.currency || 'EUR');
  const aggregateBookingRefund = Number.isFinite(aggregateRefundTotal) && aggregateRefundTotal > 0
    ? roundMoneyLocal(aggregateRefundTotal)
    : 0;
  const aggregateResidual = Math.max(
    0,
    roundMoneyLocal(aggregateBookingRefund - baseRefunds.bookingTotal),
  );
  const previousBookingRefundTotal = roundMoneyLocal(baseRefunds.bookingTotal + aggregateResidual);
  // Refundable capacity must include extra-cost refunds because Stripe will
  // reject a later refund that would take the charge above its original
  // amount. Booking totals/status below still use only booking-price facts.
  const previousRefundTotal = roundMoneyLocal(baseRefunds.allTotal + aggregateResidual);
  if (opts.operationKey) {
    // Stripe holds more refunded cash on this intent than the ledger knows
    // about (besides the replayed operation): an unrecorded refund that
    // cannot be linked to this operation by key. Issuing another one could
    // refund the same money twice, so an operator must reconcile it first.
    const liveProviderRefunds = providerRefunds.filter(refund => refund.id !== priorProviderRefund?.id
      && !['failed', 'canceled'].includes(String(refund.status)));
    const providerAmount = (refund: Stripe.Refund) => convertFromStripeAmount(refund.amount, booking.payment!.currency || 'EUR');
    const providerRefundedTotal = roundMoneyLocal(liveProviderRefunds.reduce((sum, refund) => sum + providerAmount(refund), 0));
    if (providerRefundedTotal > previousRefundTotal + 0.005) {
      throw new RefundError('REFUND_RECONCILIATION_REQUIRED',
        `Stripe shows ${providerRefundedTotal} refunded on this payment but only ${previousRefundTotal} is recorded; reconcile the unrecorded refund before issuing another one`, 409);
    }
    // Totals alone can match by accident: a recorded refund Stripe later
    // cancelled plus an unrecorded replacement of the same amount. Match live
    // Stripe refunds to recorded ones by refund id; only ledger facts without
    // an id (legacy rows, the booking aggregate beyond the ledger) may cover
    // the unmatched rest.
    const recordedRefundIds = new Set(baseRefunds.refunds
      .map((refund: any) => refund?.refundId).filter(Boolean).map(String));
    const unmatchedProviderTotal = roundMoneyLocal(liveProviderRefunds
      .filter(refund => !recordedRefundIds.has(refund.id))
      .reduce((sum, refund) => sum + providerAmount(refund), 0));
    const unattributedRecordedTotal = roundMoneyLocal(baseRefunds.refunds
      .filter((refund: any) => !refund?.refundId)
      .reduce((sum: number, refund: any) => sum + (Number(refund.amount) || 0), 0) + aggregateResidual);
    if (unmatchedProviderTotal > unattributedRecordedTotal + 0.005) {
      throw new RefundError('REFUND_RECONCILIATION_REQUIRED',
        `Stripe shows ${unmatchedProviderTotal} refunded on this payment that no recorded refund accounts for; reconcile it before issuing another one`, 409);
    }
  }
  const remainingRefundable = Math.max(0, roundMoneyLocal(totalWithVat - previousRefundTotal));
  if (remainingRefundable <= 0) {
    throw new RefundError(
      'REFUND_EXCEEDS_TOTAL',
      `No refundable amount remaining. Already refunded: ${previousRefundTotal}, original: ${totalWithVat}`
    );
  }
  if (normalizedAmount && normalizedAmount > remainingRefundable) {
    throw new RefundError(
      'REFUND_EXCEEDS_TOTAL',
      `Refund of ${normalizedAmount} would exceed remaining refundable. Already refunded: ${previousRefundTotal}, original: ${totalWithVat}`
    );
  }
  const refundAmount = normalizedAmount ?? remainingRefundable;
  // The amount is part of an operation's key: a retry with a corrected amount
  // after Stripe refused the first one must not reuse that stored refusal.
  // A refund Stripe already issued is matched by operationKey above instead.
  const refundIntentVersion = opts.operationKey
    ? `${opts.operationKey}-${convertToStripeAmount(refundAmount, booking.payment.currency || 'EUR')}`
    : (normalizedAmount
    ? `partial-${booking.payment.stripePaymentIntentId}-${previousRefundTotal}-${normalizedAmount}`
    : `full-${booking.payment.stripePaymentIntentId}-${previousRefundTotal}`);
  // An earlier attempt of this operation ended without a definitive answer
  // (e.g. a Stripe 500) and is not visible in Stripe's refund list (yet). A
  // retry with another amount would use another idempotency key and could
  // refund a second time: only the same attempt may be retried until it is
  // reconciled. A definitive refusal clears this, so a corrected amount works.
  const unresolvedAttempt = opts.operationKey && !priorProviderRefund
    && booking.payment.unresolvedRefundOperationKey === opts.operationKey
    ? booking.payment.unresolvedRefundVersion
    : undefined;
  if (unresolvedAttempt && unresolvedAttempt !== refundIntentVersion) {
    const unresolvedAmount = booking.payment.unresolvedRefundAmount ?? '';
    throw new RefundError('REFUND_RECONCILIATION_REQUIRED',
      `An earlier refund attempt of ${unresolvedAmount} for this request has no confirmed outcome yet; retry with that amount or reconcile it in Stripe before refunding a different amount`, 409);
  }
  const issueProviderRefund = async (params: Stripe.RefundCreateParams): Promise<Stripe.Refund> => {
    try {
      return await createProviderRefund(params, {
        idempotencyKey: generateIdempotencyKey({
          bookingId: booking._id.toString(),
          operation: 'refund',
          version: refundIntentVersion,
        }),
      });
    } catch (error) {
      if (opts.operationKey) {
        const definitive = error instanceof RefundError;
        await Booking.updateOne({ _id: booking._id }, definitive
          ? { $unset: { 'payment.unresolvedRefundOperationKey': '', 'payment.unresolvedRefundVersion': '', 'payment.unresolvedRefundAmount': '' } }
          : { $set: {
            'payment.unresolvedRefundOperationKey': opts.operationKey,
            'payment.unresolvedRefundVersion': refundIntentVersion,
            'payment.unresolvedRefundAmount': refundAmount,
          } }).catch((markError: any) => console.error('Could not record the refund attempt state:', markError?.message || markError));
      }
      throw error;
    }
  };
  const clearUnresolvedAttempt = () => {
    const payment = booking.payment;
    if (!payment || !opts.operationKey || payment.unresolvedRefundOperationKey !== opts.operationKey) return;
    payment.unresolvedRefundOperationKey = undefined;
    payment.unresolvedRefundVersion = undefined;
    payment.unresolvedRefundAmount = undefined;
  };
  // The only stored authoritative split is the payment-level net/VAT. When
  // earlier partial refunds each recorded their split, the remaining split is
  // arithmetic over those recorded facts. Never proportionally invent a split
  // for a legacy/partial row: an unknown earlier split suppresses the copy.
  // Extra-cost refunds are excluded from this booking VAT arithmetic.
  const refundVatSplit: { netAmount?: number; vatAmount?: number; vatRate?: number } = (() => {
    if (Math.abs(refundAmount - remainingRefundable) >= 0.01) return {};
    if (typeof booking.payment.netAmount !== 'number' || typeof booking.payment.vatAmount !== 'number') {
      return {};
    }
    if (previousRefundTotal <= 0.005) {
      return {
        netAmount: booking.payment.netAmount,
        vatAmount: booking.payment.vatAmount,
        ...(typeof booking.payment.vatRate === 'number' ? { vatRate: booking.payment.vatRate } : {}),
      };
    }
    const priorSplitsRecorded = existingBookingRefunds.every(
      (refund: any) => typeof refund.netAmount === 'number' && typeof refund.vatAmount === 'number',
    );
    if (!priorSplitsRecorded) return {};
    const priorNet = existingBookingRefunds.reduce(
      (sum: number, refund: any) => sum + Number(refund.netAmount),
      0,
    );
    const priorVat = existingBookingRefunds.reduce(
      (sum: number, refund: any) => sum + Number(refund.vatAmount),
      0,
    );
    const remainingNet = roundMoneyLocal(booking.payment.netAmount - priorNet);
    const remainingVat = roundMoneyLocal(booking.payment.vatAmount - priorVat);
    if (remainingNet < -0.005 || remainingVat < -0.005) return {};
    if (Math.abs(remainingNet + remainingVat - refundAmount) > 0.02) return {};
    return {
      netAmount: Math.max(0, remainingNet),
      vatAmount: Math.max(0, remainingVat),
      ...(typeof booking.payment.vatRate === 'number' ? { vatRate: booking.payment.vatRate } : {}),
    };
  })();

  if (booking.payment.status === 'authorized') {
    const refund = priorProviderRefund || await issueProviderRefund({
      payment_intent: booking.payment.stripePaymentIntentId,
      amount: convertToStripeAmount(refundAmount, booking.payment.currency || 'EUR'),
      metadata: {
        bookingId: booking._id.toString(),
        refundKind: 'booking',
        ...(opts.operationKey ? { operationKey: opts.operationKey } : {}),
      },
    });
    clearUnresolvedAttempt();

    const isPartial = (!!normalizedAmount && normalizedAmount < remainingRefundable) || !!opts.keepPartial;
    const refundCreatedAt = typeof (refund as any).created === 'number'
      ? new Date((refund as any).created * 1000)
      : new Date();
    booking.payment.status = isPartial ? 'partially_refunded' : 'refunded';
    booking.payment.refundedAt = refundCreatedAt;
    // The booking aggregate is a booking-price fact; extra-cost refunds stay
    // out of it even though they reduced the cash refundable capacity above.
    booking.payment.refundAmount = roundMoneyLocal(previousBookingRefundTotal + refundAmount);
    booking.payment.refundReason = reason;
    booking.payment.refundSource = 'platform';
    if (!isPartial) {
      booking.status = 'cancelled';
    } else {
      preparePartialRefundCancellation(booking, wasStarted);
    }
    if (opts.operationKey) booking.payment.refundOperationKey = opts.operationKey;
    try {
      await booking.save();
      await recordBasePaymentRefund({
        booking,
        set: {
          status: booking.payment.status,
          refundedAt: booking.payment.refundedAt,
        },
        refund: {
          amount: refundAmount,
          reason,
          refundId: refund.id,
          refundedAt: refundCreatedAt,
          source: 'platform',
          notes: 'Refund issued before transfer to professional',
          kind: 'booking',
          ...(opts.operationKey ? { operationKey: opts.operationKey } : {}),
          status: refund.status || undefined,
          ...(refundActorId ? { refundedBy: refundActorId } : {}),
          ...refundVatSplit,
        },
      });
    } catch (error) {
      if (!opts.operationKey) throw error;
      // Stripe accepted the refund; callers must keep the dispute closed and
      // retry reconciliation with this operation, never treat this as a denial.
      throw new RefundError('REFUND_RECONCILIATION_REQUIRED', 'Refund accepted; recording is pending. Retry to reconcile the same refund.', 503);
    }

    console.log(`✅ Payment refunded for booking ${booking._id}: ${refund.id}`);

    return { refundId: refund.id, amount: refundAmount, status: refund.status || undefined, refundSource: 'platform' };
  }

  if (priorProviderRefund || ['completed', 'partially_refunded', 'captured'].includes(String(booking.payment.status))) {
    const refund = priorProviderRefund || await issueProviderRefund({
      payment_intent: booking.payment.stripePaymentIntentId,
      amount: convertToStripeAmount(refundAmount, booking.payment.currency || 'EUR'),
      metadata: {
        bookingId: booking._id.toString(),
        refundKind: 'booking',
        ...(opts.operationKey ? { operationKey: opts.operationKey } : {}),
      },
    });
    clearUnresolvedAttempt();

    if (booking.payment.stripeTransferId && !priorProviderRefund) {
      try {
        const reversalCurrency =
          booking.payment.transferCurrency || booking.payment.currency || 'EUR';
        const storedTransferAmount = booking.payment.transferAmount;
        let reversalMinorAmount: number | undefined;
        if (typeof storedTransferAmount === 'number' && storedTransferAmount > 0 && totalWithVat > 0) {
          if (normalizedAmount && normalizedAmount < totalWithVat) {
            reversalMinorAmount = Math.min(
              storedTransferAmount,
              Math.max(1, Math.round(storedTransferAmount * (normalizedAmount / totalWithVat)))
            );
          } else {
            reversalMinorAmount = storedTransferAmount;
          }
        } else if (normalizedAmount) {
          reversalMinorAmount = convertToStripeAmount(normalizedAmount, reversalCurrency);
        }
        await stripe.transfers.createReversal(booking.payment.stripeTransferId, {
          amount: reversalMinorAmount,
          metadata: { reason: reason || '', bookingId: booking._id.toString() },
        });
        booking.payment.refundSource = 'professional';
      } catch (error) {
        console.error('Transfer reversal failed:', error);
        booking.payment.refundSource = 'platform';
        booking.payment.refundNotes = 'Platform-funded refund (transfer reversal failed)';
      }
    } else if (!priorProviderRefund) {
      booking.payment.refundSource = 'platform';
    }
    // Round 6 A follow-up: part of the payout may have come from the
    // platform balance (a separate top-up transfer). The refund reverses it
    // in the same proportion as the main transfer, so the professional never
    // keeps more than the share left after the refund.
    const topUpId = booking.payment.balanceTopUpTransferId;
    const topUpAmount = Math.max(0, Number(booking.payment.balanceTopUpAmount) || 0);
    const topUpLeft = topUpAmount - Math.max(0, Number(booking.payment.balanceTopUpReversedAmount) || 0);
    if (topUpId && topUpLeft > 0 && !priorProviderRefund && totalWithVat > 0) {
      const share = normalizedAmount && normalizedAmount < totalWithVat ? normalizedAmount / totalWithVat : 1;
      const reverse = Math.min(topUpLeft, Math.max(1, Math.round(topUpAmount * share)));
      try {
        await stripe.transfers.createReversal(topUpId, {
          amount: reverse,
          metadata: { reason: reason || '', bookingId: booking._id.toString(), refundId: refund.id },
        }, { idempotencyKey: `top-up-reversal:${booking._id}:${refund.id}` });
        booking.payment.balanceTopUpReversedAmount = (Number(booking.payment.balanceTopUpReversedAmount) || 0) + reverse;
      } catch (error: any) {
        console.error('Payout top-up reversal failed:', error?.message || error);
        booking.payment.refundNotes = [booking.payment.refundNotes, 'Platform-funded payout part not reversed; reverse it in Stripe']
          .filter(Boolean).join('. ');
      }
    }

    booking.payment.status =
      (normalizedAmount && normalizedAmount < remainingRefundable) || opts.keepPartial ? 'partially_refunded' : 'refunded';
    const refundCreatedAt = typeof (refund as any).created === 'number'
      ? new Date((refund as any).created * 1000)
      : new Date();
    booking.payment.refundedAt = refundCreatedAt;
    // Keep the historical aggregate limited to booking-price refunds.
    booking.payment.refundAmount = roundMoneyLocal(previousBookingRefundTotal + refundAmount);
    booking.payment.refundReason = reason;
    if (booking.payment.status === 'refunded') {
      booking.status = 'refunded';
    } else {
      preparePartialRefundCancellation(booking, wasStarted);
    }
    if (opts.operationKey) booking.payment.refundOperationKey = opts.operationKey;
    try {
      await booking.save();
      await recordBasePaymentRefund({
        booking,
        set: {
          status: booking.payment.status,
          refundedAt: booking.payment.refundedAt,
        },
        refund: {
          amount: refundAmount,
          reason,
          refundId: refund.id,
          refundedAt: refundCreatedAt,
          source: booking.payment.refundSource || 'platform',
          notes: booking.payment.refundNotes,
          kind: 'booking',
          ...(opts.operationKey ? { operationKey: opts.operationKey } : {}),
          status: refund.status || undefined,
          ...(refundActorId ? { refundedBy: refundActorId } : {}),
          ...refundVatSplit,
        },
      });
    } catch (error) {
      if (!opts.operationKey) throw error;
      // Stripe accepted the refund; callers must keep the dispute closed and
      // retry reconciliation with this operation, never treat this as a denial.
      throw new RefundError('REFUND_RECONCILIATION_REQUIRED', 'Refund accepted; recording is pending. Retry to reconcile the same refund.', 503);
    }

    console.log(`✅ Refund processed for booking ${booking._id}: ${refund.id}`);

    return {
      refundId: refund.id,
      amount: refundAmount,
      status: refund.status || undefined,
      refundSource: booking.payment.refundSource || 'platform',
    };
  }

  throw new RefundError('INVALID_STATUS', 'Payment cannot be refunded in current status');
};

export interface ExtraCostRefundFact {
  refundId: string;
  amount: number;
  status?: string;
  refundedAt?: Date;
  obligationId?: string;
  reason?: string;
  notes?: string;
}

/**
 * Persist one actual extra-cost refund fact (created here or reconciled from
 * the provider). The ledger write dedupes by provider refund id.
 */
export const recordExtraCostRefundFact = async (params: {
  booking: any;
  fact: ExtraCostRefundFact;
  actorId?: string | mongoose.Types.ObjectId | null;
}): Promise<void> => {
  const { booking, fact } = params;
  if (!fact?.refundId) return;
  const refundActorId = params.actorId && mongoose.Types.ObjectId.isValid(String(params.actorId))
    ? new mongoose.Types.ObjectId(String(params.actorId))
    : undefined;
  await recordBasePaymentRefund({
    booking,
    refund: {
      amount: fact.amount,
      ...(fact.reason ? { reason: fact.reason } : {}),
      refundId: fact.refundId,
      refundedAt: fact.refundedAt || new Date(),
      source: 'platform',
      notes: fact.notes || 'Refund of unused negative extra-cost work; recorded separately from booking-price refunds.',
      kind: 'extra_cost',
      ...(fact.status ? { status: fact.status as any } : {}),
      ...(fact.obligationId ? { obligationId: fact.obligationId } : {}),
      ...(refundActorId ? { refundedBy: refundActorId } : {}),
    },
  });
};

/**
 * Refund a negative extra-cost adjustment against the base PaymentIntent.
 *
 * This is deliberately not a booking-price refund: it must carry the
 * `refundKind:"extra_cost"` provider metadata (so webhooks classify it
 * correctly) and write a `kind:"extra_cost"` ledger row, but it must never
 * change booking.payment.status/refundAmount or the booking VAT split. Both
 * the customer-confirmation and automatic-acceptance completion paths use
 * this one operation.
 *
 * `obligationId` is the logical completion-refund identity carried in provider
 * metadata so a later reconciliation can recognise this obligation without
 * relying on the provider's finite idempotency-key window.
 */
export const refundExtraCostAdjustment = async (params: {
  booking: any;
  amount: number;
  reason: string;
  actorId?: string | mongoose.Types.ObjectId | null;
  obligationId?: string;
  attempt?: number;
  claimId?: string;
}): Promise<{ refundId: string; amount: number; status?: string }> => {
  const { booking, reason } = params;
  const paymentIntentId = booking?.payment?.stripePaymentIntentId;
  if (!paymentIntentId) {
    throw new RefundError('NO_PAYMENT', 'No payment to refund');
  }
  const amount = Number(params.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new RefundError('INVALID_AMOUNT', 'extra-cost refund amount must be greater than 0');
  }
  const currency = (booking.payment.currency || 'EUR').toLowerCase();
  const amountMinor = convertToStripeAmount(amount, currency);
  const obligationId = typeof params.obligationId === 'string' && params.obligationId.trim()
    ? params.obligationId.trim()
    : undefined;
  const attempt = Number(params.attempt) > 0 ? Math.floor(Number(params.attempt)) : 0;
  // A legacy marker without an obligation id keeps the historical key; new
  // obligations include their logical id. A retry after a recorded
  // failed/canceled refund needs a distinct key because the provider would
  // otherwise replay the failed refund forever; reconciliation must have
  // proven no successful/pending refund exists before this version is used.
  const baseVersion = obligationId
    ? `${paymentIntentId}:${amountMinor}:${obligationId}`
    : `${paymentIntentId}:${amountMinor}`;
  const keyVersion = attempt > 0 ? `${baseVersion}:retry-${attempt}` : baseVersion;

  const refund = await stripe.refunds.create(
    {
      payment_intent: paymentIntentId,
      amount: amountMinor,
      metadata: {
        bookingId: booking._id.toString(),
        refundKind: 'extra_cost',
        ...(obligationId ? { obligationId } : {}),
      },
    },
    {
      idempotencyKey: generateIdempotencyKey({
        bookingId: booking._id.toString(),
        operation: 'unit-underuse-refund',
        version: keyVersion,
      }),
    },
  );

  const refundCreatedAt = typeof (refund as any).created === 'number'
    ? new Date((refund as any).created * 1000)
    : new Date();

  // Persist the accepted provider id on the fenced marker before the ledger
  // write. If the write fails, the retry can retrieve this exact refund instead
  // of guessing or creating another one.
  if (params.claimId) {
    await Booking.updateOne(
      {
        _id: booking._id,
        'payment.extraCostRefundPending.amount': { $gt: 0 },
        'payment.extraCostRefundPending.claimId': params.claimId,
      },
      {
        $set: {
          'payment.extraCostRefundPending.providerRefundId': refund.id,
          ...(obligationId ? { 'payment.extraCostRefundPending.obligationId': obligationId } : {}),
        },
      },
    ).catch(() => undefined);
  }

  await recordExtraCostRefundFact({
    booking,
    fact: {
      refundId: refund.id,
      amount,
      status: refund.status || undefined,
      refundedAt: refundCreatedAt,
      obligationId,
      reason,
    },
    actorId: params.actorId,
  });

  console.log(`✅ Extra-cost adjustment refunded for booking ${booking._id}: ${refund.id}`);
  return { refundId: refund.id, amount, status: refund.status || undefined };
};

/**
 * Refund payment
 * POST /api/stripe/payment/refund
 */
export const refundPayment = async (req: Request, res: Response) => {
  try {
    const { bookingId, reason, amount } = req.body;
    const userId = (req as any).user?._id?.toString();

    if (!userId) {
      return res.status(401).json({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Authentication required' }
      });
    }

    if (typeof bookingId !== 'string' || !bookingId.trim() || !mongoose.Types.ObjectId.isValid(bookingId)) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_BOOKING_ID', message: 'bookingId must be a valid non-empty ID' }
      });
    }

    const booking = await Booking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({
        success: false,
        error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found' }
      });
    }

    const user = await User.findById(userId);
    const isAuthorized = user?.role === 'admin' || booking.customer.toString() === userId;
    if (!isAuthorized) {
      return res.status(403).json({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Not authorized to refund' }
      });
    }

    const result = await executeRefund(bookingId, { amount, reason, actorId: userId });

    // A partial refund on a live booking closes it with a billable remainder:
    // generate the FIX/SUP invoices from the remaining amount when missing.
    try {
      const refreshed = await Booking.findById(bookingId).select('payment.status payment.totalWithVat');
      if (refreshed?.payment?.status === 'partially_refunded') {
        const { ensureRefundInvoices } = await import('../../utils/refundFinalization');
        // Registered with waitUntil so a serverless runtime finishes it after
        // the response, as the completion invoices do.
        waitUntil(ensureRefundInvoices(bookingId));
      }
    } catch (invoiceTriggerError: any) {
      console.error(`Refund invoice trigger failed for booking ${bookingId}:`, invoiceTriggerError?.message || invoiceTriggerError);
    }

    if (user?.role === 'admin') {
      await auditLog({
        req,
        action: 'admin.payment.refund',
        targetType: 'Booking',
        targetId: bookingId,
        details: {
          refundId: result.refundId,
          amount: result.amount,
          status: result.status,
          refundSource: result.refundSource,
          reason,
          requestedAmount: typeof amount === 'number' ? amount : undefined,
        },
        status: 'success',
        statusCode: 200,
      });
    }

    return res.json({
      success: true,
      data: {
        refundId: result.refundId,
        amount: result.amount,
        status: result.status,
        refundSource: result.refundSource,
      },
    });
  } catch (error: any) {
    if (error instanceof RefundError) {
      const userRole = (req as any).user?.role;
      if (userRole === 'admin') {
        await auditLog({
          req,
          action: 'admin.payment.refund',
          targetType: 'Booking',
          targetId: req.body?.bookingId,
          status: 'failure',
          statusCode: error.httpStatus,
          errorMessage: `${error.code}: ${error.message}`,
        });
      }
      return res.status(error.httpStatus).json({
        success: false,
        error: { code: error.code, message: error.message },
      });
    }
    console.error('Error processing refund:', error);
    const userRole = (req as any).user?.role;
    if (userRole === 'admin') {
      await auditLog({
        req,
        action: 'admin.payment.refund',
        targetType: 'Booking',
        targetId: req.body?.bookingId,
        status: 'failure',
        statusCode: 500,
        errorMessage: error?.message || 'unknown',
      });
    }
    res.status(500).json({
      success: false,
      error: { code: 'STRIPE_ERROR', message: "We couldn't process the refund. Check the payment status before retrying." }
    });
  }
};
