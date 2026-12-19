import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { waitUntil } from '@vercel/functions';
import Booking, { BookingStatus, ExtraCostType } from '../../models/booking';
import User from '../../models/user';
import {
  uploadToS3,
  generateFileName,
  deleteFromS3,
  isAllowedS3Url,
  validateFile,
  validateImageFileBuffer,
  validateVideoFile,
} from '../../utils/s3Upload';
import { getProfessionalDisplayName } from '../../utils/displayName';
import { captureAndTransferPayment } from '../Stripe/payment';
import { reconcileMilestonePayments } from '../../utils/milestonePaymentReconcile';
import { stripe, STRIPE_CONFIG } from '../../services/stripe';
import {
  generateIdempotencyKey,
  convertToStripeAmount,
  buildPaymentMetadata,
} from '../../utils/payment';
import { processReferralCompletion } from '../../utils/referralSystem';
import { updateProfessionalLevel } from '../../utils/professionalLevelSystem';
import { updateUserLoyalty } from '../../utils/loyaltySystem';
import Payment from '../../models/payment';
import { paymentRowFilter } from '../../utils/paymentRowFilter';
import { resolveSupplierPayoutVatRate, supplierVatOn } from '../../utils/supplierPayoutVat';
import {
  awardBookingCompletionPoints,
  ensureWarrantyCoverageSnapshot,
  getProfessionalId,
  getUnpaidMilestoneCount,
  markMilestonesCompleted,
} from '../../utils/bookingHelpers';
import { sendDisputeRaisedAdminEmail } from '../../utils/emailService';
import { notify } from '../../utils/notifications/notify';
import { finalizeBookingCompletion } from '../../utils/notifications/runCompletionAutoAccept';
import {
  buildPendingExtraCostRefund,
  clearPersistedPendingExtraCostRefund,
  releasePendingExtraCostRefundClaim,
  getPendingExtraCostRefund,
  settlePendingExtraCostRefund,
} from '../../utils/completionRefund';
import { DISPUTE_SLA_HOURS } from '../../constants/dispute';
import { ensureBookingInvoiceArtifacts } from '../../services/invoiceArtifacts';
import {
  computeExtraCostCustomerCharge,
  getPlatformCommissionPercent,
} from '../../utils/extraCostCustomerCharge';
import { getTransferStatus } from '../../utils/paymentSafety';
import { reconcileExtraCostPayment } from '../../services/extraCostPayment';
import { isUserFacingError, UserFacingError } from '../../utils/appErrors';
import { bookingForViewer } from '../../utils/invoiceVisibility';
import { isUploadOwnedByUser } from '../../utils/bookingDetails/attachments';
import { withAnonymizationWriteFence } from '../../utils/support/accountGuard';
import { markCompletionPayoutDue } from '../../utils/refundFinalization';

const ADMIN_NOTIFICATIONS_EMAIL = process.env.ADMIN_NOTIFICATIONS_EMAIL || process.env.FROM_EMAIL || '';

const PROFESSIONAL_COMPLETION_PENDING_STATUS: BookingStatus = 'professional_completed';
const COMPLETED_BOOKING_STATUS: BookingStatus = 'completed';
/** The card is charged at checkout (automatic capture): these hold the money. */
const CAPTURED_PAYMENT_STATUSES = ['authorized', 'completed', 'captured', 'partially_refunded'];

const roundToTwo = (value: number) => Math.round(value * 100) / 100;

export const professionalCompleteBooking = async (req: Request, res: Response) => {
  let attachmentUrls: string[] = [];
  let attachmentKeys: string[] = [];
  let completionSaved = false;
  try {
    const { bookingId } = req.params;
    const authUser = (req as any).user;
    const userId = authUser?._id?.toString();

    if (!userId) {
      return res.status(401).json({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Authentication required' }
      });
    }

    const booking = await Booking.findById(bookingId).populate('project');
    if (!booking) {
      return res.status(404).json({
        success: false,
        error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found' }
      });
    }

    const professionalId = booking.professional?.toString()
      || (booking.project as any)?.professionalId?.toString();

    if (professionalId !== userId) {
      return res.status(403).json({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Only the assigned professional can confirm completion' }
      });
    }

    const unpaidMilestoneCount = getUnpaidMilestoneCount(booking.milestonePayments);
    if (unpaidMilestoneCount > 0) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'MILESTONES_UNPAID',
          message: `Cannot confirm completion: ${unpaidMilestoneCount} milestone payment(s) are still unpaid.`
        }
      });
    }

    const { notes, extraCosts: extraCostsRaw } = req.body;
    let extraCostsInput = extraCostsRaw;
    if (typeof extraCostsRaw === 'string') {
      const rawValue = extraCostsRaw.trim();
      if (!rawValue) {
        extraCostsInput = undefined;
      } else {
        try {
          extraCostsInput = JSON.parse(rawValue);
        } catch (error: any) {
          console.error('Invalid extra costs JSON during professional completion:', {
            bookingId,
            userId,
            extraCostsRaw,
            error: error?.message || error,
          });
          return res.status(400).json({
            success: false,
            error: { code: 'VALIDATION_ERROR', message: 'Invalid extraCosts payload' }
          });
        }
      }
    }
    const files = (req as any).files as Express.Multer.File[] | undefined;

    let validatedExtraCosts: any[] = [];
    let extraCostTotal = 0;

    if (Array.isArray(extraCostsInput) && extraCostsInput.length > 0) {
      const project = booking.project as any;

      for (const cost of extraCostsInput) {
        if (!cost.type || !cost.justification) {
          return res.status(400).json({
            success: false,
            error: { code: 'VALIDATION_ERROR', message: 'Each extra cost requires a type and justification' }
          });
        }

        const costType = cost.type as ExtraCostType;

        if (costType === 'unit_adjustment') {
          if (cost.actualUnits == null || cost.estimatedUnits == null || cost.unitPrice == null) {
            return res.status(400).json({
              success: false,
              error: { code: 'VALIDATION_ERROR', message: 'Unit adjustment requires actualUnits, estimatedUnits, and unitPrice' }
            });
          }
          const diff = cost.actualUnits - cost.estimatedUnits;
          const amount = diff * cost.unitPrice;
          validatedExtraCosts.push({
            type: 'unit_adjustment',
            name: cost.name || 'Unit-based adjustment',
            justification: cost.justification,
            amount,
            estimatedUnits: cost.estimatedUnits,
            actualUnits: cost.actualUnits,
            unitPrice: cost.unitPrice,
            unit: booking.checkoutSnapshot?.unit,
          });
          extraCostTotal += amount;
        } else if (costType === 'condition') {
          if (cost.referenceIndex == null) {
            return res.status(400).json({
              success: false,
              error: { code: 'VALIDATION_ERROR', message: 'Condition extra cost requires referenceIndex' }
            });
          }
          const condition = project?.termsConditions?.[cost.referenceIndex];
          if (!condition) {
            return res.status(400).json({
              success: false,
              error: { code: 'VALIDATION_ERROR', message: `Invalid condition at index ${cost.referenceIndex}` }
            });
          }
          const rawCost = condition.additionalCost;
          const conditionNet = rawCost == null || rawCost === '' ? 0 : Number(rawCost);
          if (!Number.isFinite(conditionNet) || conditionNet < 0) {
            return res.status(400).json({
              success: false,
              error: { code: 'VALIDATION_ERROR', message: `Condition at index ${cost.referenceIndex} has an invalid additionalCost` }
            });
          }
          validatedExtraCosts.push({
            type: 'condition',
            name: condition.name,
            justification: cost.justification,
            amount: conditionNet,
            referenceIndex: cost.referenceIndex,
          });
          extraCostTotal += conditionNet;
        } else if (costType === 'option') {
          if (cost.referenceIndex == null) {
            return res.status(400).json({
              success: false,
              error: { code: 'VALIDATION_ERROR', message: 'Option extra cost requires referenceIndex' }
            });
          }
          const option = project?.extraOptions?.[cost.referenceIndex];
          if (!option) {
            return res.status(400).json({
              success: false,
              error: { code: 'VALIDATION_ERROR', message: `Invalid option at index ${cost.referenceIndex}` }
            });
          }
          const optionNet = Number(option.price);
          if (!Number.isFinite(optionNet) || optionNet < 0) {
            return res.status(400).json({
              success: false,
              error: { code: 'VALIDATION_ERROR', message: `Option at index ${cost.referenceIndex} has an invalid price` }
            });
          }
          validatedExtraCosts.push({
            type: 'option',
            name: option.name,
            justification: cost.justification,
            amount: optionNet,
            referenceIndex: cost.referenceIndex,
          });
          extraCostTotal += optionNet;
        } else if (costType === 'other') {
          if (cost.amount == null || cost.name == null) {
            return res.status(400).json({
              success: false,
              error: { code: 'VALIDATION_ERROR', message: 'Other extra cost requires name and amount' }
            });
          }
          const otherAmount = Number(cost.amount);
          if (!Number.isFinite(otherAmount) || otherAmount < 0) {
            return res.status(400).json({
              success: false,
              error: { code: 'VALIDATION_ERROR', message: 'Other extra cost amount must be a non-negative number' }
            });
          }
          validatedExtraCosts.push({
            type: 'other',
            name: cost.name,
            justification: cost.justification,
            amount: otherAmount,
          });
          extraCostTotal += otherAmount;
        } else {
          return res.status(400).json({
            success: false,
            error: { code: 'VALIDATION_ERROR', message: `Invalid extra cost type: ${cost.type}` }
          });
        }
      }
    }

    if (files && files.length > 0) {
      try {
        for (const file of files) {
          const fileName = generateFileName(file.originalname, userId, 'completion-attachments');
          const result = await uploadToS3(file, fileName);
          attachmentUrls.push(result.url);
          attachmentKeys.push(result.key);
        }
      } catch (error) {
        await Promise.allSettled(attachmentKeys.map((key) => deleteFromS3(key)));
        attachmentUrls = [];
        attachmentKeys = [];
        throw error;
      }
    }

    const completionConfirmedAt = new Date();
    const statusHistoryNote = validatedExtraCosts.length > 0
      ? `Professional confirmed completion with ${validatedExtraCosts.length} extra cost(s) totaling ${extraCostTotal}`
      : 'Professional confirmed completion';

    const updateDoc: any = {
      $set: {
        status: PROFESSIONAL_COMPLETION_PENDING_STATUS,
        completionAttestation: {
          confirmedAt: completionConfirmedAt,
          confirmedBy: authUser._id,
          attachments: attachmentUrls,
          notes: notes || undefined,
        },
      },
      $push: {
        statusHistory: {
          status: PROFESSIONAL_COMPLETION_PENDING_STATUS,
          timestamp: completionConfirmedAt,
          updatedBy: authUser._id,
          note: statusHistoryNote,
        }
      }
    };

    if (validatedExtraCosts.length > 0) {
      updateDoc.$set.extraCosts = validatedExtraCosts;
      updateDoc.$set.extraCostStatus = 'pending';
      updateDoc.$set.extraCostTotal = extraCostTotal;
    }

    const updatedBooking = await withAnonymizationWriteFence([userId], async (session) => (
      Booking.findOneAndUpdate(
        { _id: booking._id, status: 'in_progress' as BookingStatus },
        updateDoc,
        { new: true, ...(session ? { session } : {}) },
      ).populate('project')
    ));

    if (!updatedBooking) {
      if (attachmentKeys.length > 0) {
        await Promise.allSettled(attachmentKeys.map((key) => deleteFromS3(key)));
        attachmentUrls = [];
        attachmentKeys = [];
      }

      const currentBooking = await Booking.findById(booking._id).select('status');
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_STATUS',
          message: `Cannot confirm completion while booking is "${currentBooking?.status || booking.status}"`
        }
      });
    }

    completionSaved = true;

    try {
      const customerUser = updatedBooking.customer ? await User.findById(updatedBooking.customer).lean() : null;
      const professionalUser = await User.findById(authUser._id).select('email name username businessInfo').lean();
      if (customerUser?._id) {
        const emailExtraCostTotal = extraCostTotal > 0
          ? (await computeExtraCostCustomerCharge(
              customerUser,
              extraCostTotal,
              updatedBooking.payment?.vatRate,
              updatedBooking.payment?.reverseCharge,
              (updatedBooking as any).extraCosts,
            )).customerChargeAmount
          : extraCostTotal;
        await notify({
          userId: customerUser._id.toString(),
          actorId: userId,
          eventKey: 'customer.completion_requested',
          entityType: 'booking',
          entityId: String(updatedBooking._id),
          context: {
            bookingId: String(updatedBooking._id),
            professionalName: getProfessionalDisplayName(professionalUser),
            extraCostTotal: emailExtraCostTotal,
            amountLabel: String(emailExtraCostTotal),
            currency: (updatedBooking as any).payment?.currency || 'EUR',
          },
        });
      }
    } catch (notifyError: any) {
      console.error('Failed to notify customer of completion request:', notifyError?.message || notifyError);
    }

    return res.json({
      success: true,
      data: {
        message: 'Completion confirmed. Awaiting customer confirmation.',
        booking: bookingForViewer(updatedBooking, 'professional'),
        extraCostTotal,
      }
    });
  } catch (error: any) {
    if (!completionSaved && attachmentKeys.length > 0) {
      await Promise.allSettled(attachmentKeys.map((key) => deleteFromS3(key)));
      attachmentUrls = [];
      attachmentKeys = [];
    }
    console.error('Error in professional completion:', error);
    const status = isUserFacingError(error) ? error.status : 500;
    const message = isUserFacingError(error) ? error.message : "We couldn't process completion. Please try again.";
    return res.status(status).json({
      success: false,
      error: {
        code: isUserFacingError(error) ? error.code : 'SERVER_ERROR',
        message,
      }
    });
  }
};

/**
 * An extra-cost dispute that an admin resolved (accepted or adjusted to a
 * positive amount) completes the booking without the customer ever reaching
 * the extra-cost checkout. That amount is still owed and payable here.
 */
export const hasOutstandingResolvedExtraCost = (booking: any): boolean =>
  booking?.status === COMPLETED_BOOKING_STATUS
  && booking?.dispute?.type === 'extra_costs'
  && Boolean(booking?.dispute?.resolvedAt)
  && booking?.extraCostStatus === 'confirmed'
  && Number(booking?.extraCostTotal || 0) > 0
  && booking?.payment?.extraCostPaymentSucceeded !== true
  && booking?.payment?.extraCostStatus !== 'succeeded';

export class ExtraCostPaymentError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = 'ExtraCostPaymentError';
  }
}

/**
 * Supplier VAT on an extra-cost payout. When the booking payout (with its
 * VAT) was already transferred, the extra cost takes the remainder of one VAT
 * rounding over the whole self-bill, so the transfers add up to its total.
 * Capped at the platform fee: the destination charge cannot pay out more.
 */
export const resolveExtraCostSupplierVat = async (booking: any, extraCostTotal: number, platformFeeAmount: number): Promise<number> => {
  if (!(extraCostTotal > 0)) return 0;
  // A lookup failure propagates: 0 is only a resolved zero-rate or
  // reverse-charge decision, never a stand-in for "unknown".
  const supplierVat = await resolveSupplierPayoutVatRate(booking._id);
  if (supplierVat.reverseCharge || !(supplierVat.rate > 0)) return 0;
  const transferredGross = Number(booking.payment?.payoutTransferredGross);
  const transferredVat = Number(booking.payment?.payoutTransferredVat);
  const vat = Number.isFinite(transferredGross) && Number.isFinite(transferredVat) && transferredGross > 0
    ? roundToTwo(supplierVatOn(roundToTwo(transferredGross - transferredVat + extraCostTotal), supplierVat) - transferredVat)
    : supplierVatOn(extraCostTotal, supplierVat);
  return Math.max(0, Math.min(vat, roundToTwo(Math.max(0, platformFeeAmount))));
};

/**
 * Creates (or reuses) the extra-cost PaymentIntent for a booking and persists
 * the customer charge (net, VAT, loyalty discount) on the booking and payment
 * rows. Expects `customer`, `professional` and `project` populated.
 */
export const prepareExtraCostPaymentIntent = async (booking: any) => {
  const extraCostTotal = booking.extraCostTotal || 0;
  const existingExtraCostPiId = booking.payment?.extraCostStripePaymentIntentId;
  const existingExtraCostSecret = booking.payment?.extraCostClientSecret;
  // An admin dispute resolution can change the amount after a PaymentIntent
  // was created; a stale unpaid intent is cancelled and replaced.
  const storedNet = booking.payment?.extraCostNetAmount;
  const intentMatchesAmount = storedNet == null || roundToTwo(Number(storedNet)) === roundToTwo(extraCostTotal);
  // Cancelled only once the replacement's terms (incl. the supplier VAT) are
  // known: cancelling first and then failing the VAT lookup left the booking
  // pointing at a cancelled intent that every retry failed to cancel again.
  const staleIntentToCancel = existingExtraCostPiId && existingExtraCostSecret && !intentMatchesAmount
    && booking.payment?.extraCostPaymentSucceeded !== true
    ? existingExtraCostPiId
    : null;
  if (existingExtraCostPiId && existingExtraCostSecret && intentMatchesAmount) {
    const storedCustomerCharge = booking.payment?.extraCostAmount;
    const storedCustomerNet = booking.payment?.extraCostCustomerNetAmount;
    const storedVat = booking.payment?.extraCostVatAmount;
    const storedDiscount = booking.payment?.extraCostCustomerDiscount;
    // Amounts are stored VAT-inclusive so the checkout UI can show the same
    // breakdown and amount that the PaymentIntent will actually charge.
    return {
        clientSecret: existingExtraCostSecret,
        extraCostTotal,
        customerChargeAmount: storedCustomerCharge,
        customerNetChargeAmount: storedCustomerNet,
        vatAmount: storedVat,
        vatRate: booking.payment?.vatRate ?? 0,
        loyaltyDiscount: {
          level: booking.payment?.extraCostLoyaltyTier || (booking.customer as any)?.loyaltyLevel || 'Bronze',
          percentage: booking.payment?.extraCostLoyaltyPercentage ?? 0,
          amount: storedDiscount ?? 0,
        },
        subtotalInclCommission: roundToTwo(
          (booking.payment?.extraCostNetAmount ?? extraCostTotal)
          + (booking.payment?.extraCostPlatformCommission ?? 0)
          + (storedDiscount ?? 0),
        ),
    };
  }

  let professional = booking.professional as any;
  if (!professional && booking.project && (booking.project as any).professionalId) {
    professional = await User.findById((booking.project as any).professionalId);
  }

  if (!professional?.stripe?.accountId) {
    throw new ExtraCostPaymentError(400, 'PROFESSIONAL_NO_STRIPE', 'Professional Stripe account not available');
  }

  const currency = (booking.payment?.currency || 'EUR').toLowerCase();
  const { commissionPercent, subtotalInclCommission, loyalty, cappedLoyalty, customerNetChargeAmount, customerChargeAmount, vatAmount, platformFeeAmount, platformCommissionAmount } =
    await computeExtraCostCustomerCharge(
      booking.customer as any,
      extraCostTotal,
      booking.payment?.vatRate,
      booking.payment?.reverseCharge,
      (booking as any).extraCosts,
    );
  // 13B round 3b: the professional receives the extra cost with their VAT,
  // like the booking payout (see captureAndTransferPayment); the platform keeps
  // the commission and the customer VAT minus that supplier VAT.
  // The intent's fee split and the saved supplier VAT are reused by later
  // requests, so an unresolved VAT must stop here, before the intent exists.
  const supplierExtraVat = await resolveExtraCostSupplierVat(booking, extraCostTotal, platformFeeAmount)
    .catch((error: any) => {
      console.error(`[EXTRA COST] Supplier VAT could not be resolved for booking ${booking?._id}:`, error?.message || error);
      throw new ExtraCostPaymentError(503, 'SUPPLIER_VAT_UNAVAILABLE', 'The VAT for this payment could not be determined right now. Please try again.');
    });
  const retainedPlatformFee = roundToTwo(Math.max(0, platformFeeAmount - supplierExtraVat));
  const applicationFeeAmount = convertToStripeAmount(retainedPlatformFee, currency);

  if (staleIntentToCancel) {
    try {
      await stripe.paymentIntents.cancel(staleIntentToCancel);
    } catch (cancelError) {
      // A retry after a failure between this cancel and the save below finds
      // the intent already cancelled: that is the state we want.
      const current = await stripe.paymentIntents.retrieve(staleIntentToCancel).catch(() => null);
      if (current?.status !== 'canceled') {
        console.error(`Failed to cancel stale extra-cost PaymentIntent ${staleIntentToCancel}:`, cancelError);
        throw new ExtraCostPaymentError(409, 'EXTRA_COST_PAYMENT_CONFLICT', 'The previous extra-cost payment could not be replaced. Please try again.');
      }
    }
  }

  const paymentIntent = await stripe.paymentIntents.create({
    amount: convertToStripeAmount(customerChargeAmount, currency),
    currency,
    payment_method_types: ['card'],
    capture_method: 'automatic',
    transfer_data: {
      destination: professional.stripe.accountId,
    },
    ...(applicationFeeAmount > 0 ? { application_fee_amount: applicationFeeAmount } : {}),
    metadata: {
      ...buildPaymentMetadata(
        booking._id.toString(),
        booking.bookingNumber || '',
        (booking.customer as any)._id.toString(),
        professional._id.toString(),
        professional.stripe.accountId,
        STRIPE_CONFIG.environment as 'production' | 'test'
      ),
      type: 'extra_cost',
    },
    description: `Extra costs for Booking #${booking.bookingNumber}`,
  }, {
    idempotencyKey: generateIdempotencyKey({
      bookingId: booking._id.toString(),
      operation: 'extra-cost-payment-intent',
      version: `${convertToStripeAmount(customerChargeAmount, currency)}:${booking.extraCosts?.length || 0}`,
    })
  });

  booking.set('payment.extraCostStripePaymentIntentId', paymentIntent.id);
  booking.set('payment.extraCostClientSecret', paymentIntent.client_secret);
  booking.set('payment.extraCostAmount', customerChargeAmount);
  booking.set('payment.extraCostCustomerNetAmount', customerNetChargeAmount);
  booking.set('payment.extraCostVatAmount', vatAmount);
  booking.set('payment.extraCostPlatformFee', retainedPlatformFee);
  booking.set('payment.extraCostProfessionalPayoutVat', supplierExtraVat);
  booking.set('payment.extraCostNetAmount', extraCostTotal);
  booking.set('payment.extraCostCustomerDiscount', cappedLoyalty);
  // Persist the terms actually applied so a reused PaymentIntent keeps
  // reporting the same tier and percentage even if the customer levels up.
  booking.set('payment.extraCostLoyaltyTier', loyalty.tier);
  booking.set('payment.extraCostLoyaltyPercentage', loyalty.percentage);
  booking.set('payment.extraCostPlatformCommission', platformCommissionAmount);
  // Snapshot of the commission this charge used, so later commission changes
  // never re-price the per-line amounts shown for it.
  booking.set('payment.extraCostCommissionPercent', commissionPercent);
  booking.set('payment.extraCostProfessionalPayout', extraCostTotal);
  booking.set('payment.extraCostStatus', 'pending');
  booking.set('payment.extraCostPaymentSucceeded', false);
  booking.set('payment.extraCostTransferStatus', 'pending');
  try {
    await withAnonymizationWriteFence([professional._id], async (session) => {
      await Payment.findOneAndUpdate(
      paymentRowFilter(booking),
      {
        $set: {
          extraCostAmount: customerChargeAmount,
          extraCostCustomerNetAmount: customerNetChargeAmount,
          extraCostVatAmount: vatAmount,
          extraCostPlatformFee: retainedPlatformFee,
          extraCostNetAmount: extraCostTotal,
          extraCostCustomerDiscount: cappedLoyalty,
          extraCostLoyaltyTier: loyalty.tier,
          extraCostLoyaltyPercentage: loyalty.percentage,
          extraCostPlatformCommission: platformCommissionAmount,
          extraCostCommissionPercent: commissionPercent,
          extraCostProfessionalPayout: extraCostTotal,
          extraCostStatus: 'pending',
          extraCostPaymentSucceeded: false,
          extraCostStripePaymentIntentId: paymentIntent.id,
          extraCostTransferStatus: 'pending',
        },
        $setOnInsert: {
          booking: booking._id,
          bookingNumber: booking.bookingNumber,
          customer: (booking.customer as any)._id,
          professional: professional._id,
          currency: currency.toUpperCase(),
          amount: booking.payment?.amount || 0,
          status: booking.payment?.status || 'pending',
        },
      },
      { upsert: true, session },
    );
    await booking.save(session ? { session } : undefined);
    });
  } catch (writeError) {
    // The PaymentIntent was created before the database transaction. Cancel it
    // so a failed persistence attempt cannot leave a chargeable orphan.
    try {
      await stripe.paymentIntents.cancel(paymentIntent.id);
    } catch (cancelError) {
      console.error(`Failed to cancel orphaned extra-cost PaymentIntent ${paymentIntent.id}:`, cancelError);
    }
    throw writeError;
  }


  return {
      clientSecret: paymentIntent.client_secret,
      extraCostTotal,
      customerChargeAmount,
      customerNetChargeAmount,
      vatAmount,
      vatRate: booking.payment?.vatRate ?? 0,
      subtotalInclCommission,
      loyaltyDiscount: loyalty,
  };
};

/**
 * A Stripe refusal while starting the extra-cost payment is reported to the
 * customer with a clear message instead of a generic 500 (F1-3). Stripe's own
 * text can name the connected account, so it is not passed through.
 */
export const extraCostProviderError = (error: any): { status: number; error: { code: string; message: string } } | null => {
  const type = typeof error?.type === 'string' ? error.type : '';
  if (!type.startsWith('Stripe')) return null;
  const code = typeof error?.code === 'string' ? error.code : '';
  if (type === 'StripeCardError') {
    return { status: 402, error: { code: 'PAYMENT_DECLINED', message: 'Your card was declined. Please use another payment method.' } };
  }
  if (code === 'insufficient_capabilities_for_transfer' || code === 'account_invalid') {
    return {
      status: 409,
      error: {
        code: 'PROFESSIONAL_PAYMENTS_UNAVAILABLE',
        message: "The professional's payment account cannot receive this payment yet, so the extra costs cannot be paid right now. Please try again later or contact support.",
      },
    };
  }
  return {
    status: 502,
    error: { code: 'PAYMENT_PROVIDER_ERROR', message: 'The payment provider could not start this payment. Please try again later or contact support.' },
  };
};

export const createExtraCostPaymentIntent = async (req: Request, res: Response) => {
  try {
    const { bookingId } = req.params;
    const authUser = (req as any).user;
    const userId = authUser?._id?.toString();

    if (!userId) {
      return res.status(401).json({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Authentication required' }
      });
    }

    const booking = await Booking.findById(bookingId)
      .populate('customer')
      .populate('professional')
      .populate('project', 'professionalId title');
    if (!booking) {
      return res.status(404).json({
        success: false,
        error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found' }
      });
    }

    if (booking.customer._id.toString() !== userId) {
      return res.status(403).json({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Only the customer can pay extra costs' }
      });
    }

    if (booking.status !== 'professional_completed' && !hasOutstandingResolvedExtraCost(booking)) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_STATUS', message: `Cannot pay extra costs while booking is "${booking.status}"` }
      });
    }

    if ((booking.extraCostTotal || 0) <= 0) {
      return res.status(400).json({
        success: false,
        error: { code: 'NO_EXTRA_COSTS', message: 'No positive extra costs to pay' }
      });
    }

    const data = await prepareExtraCostPaymentIntent(booking);
    return res.json({ success: true, data });
  } catch (error: any) {
    if (error instanceof ExtraCostPaymentError) {
      return res.status(error.status).json({ success: false, error: { code: error.code, message: error.message } });
    }
    const providerError = extraCostProviderError(error);
    if (providerError) {
      console.error('Stripe refused the extra cost payment intent:', error?.code || error?.type, error?.message);
      return res.status(providerError.status).json({ success: false, error: providerError.error });
    }
    console.error('Error creating extra cost payment intent:', error);
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: 'Failed to create extra cost payment' }
    });
  }
};

/**
 * Confirms a customer's completed booking after verifying milestone and extra
 * payments, then finalizes the payout and schedules invoice generation.
 */
export const customerConfirmCompletion = async (req: Request, res: Response) => {
  try {
    const { bookingId } = req.params;
    const authUser = (req as any).user;
    const userId = authUser?._id?.toString();

    if (!userId) {
      return res.status(401).json({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Authentication required' }
      });
    }

    let booking = await Booking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({
        success: false,
        error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found' }
      });
    }

    if (booking.customer.toString() !== userId) {
      return res.status(403).json({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Only the customer can confirm completion' }
      });
    }

    // 19E round 5: every paid milestone must have its recorded charge before
    // the payout; a charge Stripe holds but the booking missed is recorded
    // now, and a milestone marked paid without any charge is reopened.
    if (booking.status === 'professional_completed' && Array.isArray(booking.milestonePayments) && booking.milestonePayments.length > 0) {
      const reconciled = await reconcileMilestonePayments(String(booking._id));
      // Always reload: another reconciliation may have changed a milestone
      // after this request loaded the booking, even when this run changed
      // nothing.
      booking = (await Booking.findById(bookingId)) || booking;
      if (reconciled.unresolved.length > 0) {
        return res.status(409).json({
          success: false,
          error: {
            code: 'MILESTONE_PAYMENT_UNRECORDED',
            message: 'A milestone payment could not be verified yet. Please try again later or contact support.',
          },
          data: { milestones: reconciled.unresolved },
        });
      }
    }

    if (booking.status === COMPLETED_BOOKING_STATUS && getPendingExtraCostRefund(booking)) {
      const recovery = await finalizeBookingCompletion({
        bookingId: booking._id.toString(),
        actorId: userId,
      });
      if (recovery.ok) {
        const recoveredBooking = await Booking.findById(booking._id);
        return res.json({
          success: true,
          data: {
            message: 'Booking completed successfully',
            booking: recoveredBooking
              ? bookingForViewer(recoveredBooking, 'customer')
              : bookingForViewer(booking, 'customer'),
          }
        });
      }
      if (recovery.reason === 'refund_in_progress' || recovery.reason === 'completion_claim_lost') {
        return res.status(409).json({
          success: false,
          error: {
            code: 'COMPLETION_REFUND_IN_PROGRESS',
            message: 'The completion refund is already being settled. Retry after it finishes.',
          },
        });
      }
      if (recovery.reason === 'payout_recovery_required') {
        return res.status(502).json({
          success: false,
          error: {
            code: 'PAYOUT_RECOVERY_REQUIRED',
            message: 'The booking is completed, but the professional payout still needs recovery before the extra-cost refund can be settled.',
          },
        });
      }
      // Recovery may have reverted the booking (payout/payment failure) and
      // released the obligation lease. Report the actual state instead of
      // claiming a refund is still queued for a booking that is no longer
      // completed.
      const afterRecovery = await Booking.findById(booking._id).select('status');
      if (!afterRecovery || afterRecovery.status !== COMPLETED_BOOKING_STATUS) {
        return res.status(409).json({
          success: false,
          error: {
            code: 'COMPLETION_REVERTED',
            message: 'Completion could not be finalized because the payment or payout failed. The booking is back to awaiting completion; resolve the payout and confirm again.',
          },
          data: {
            bookingId: booking._id.toString(),
            status: afterRecovery?.status ?? null,
            refundStatus: 'not_settled',
          },
        });
      }
      return res.status(502).json({
        success: false,
        error: {
          code: 'REFUND_RECOVERY_REQUIRED',
          message: 'The booking is completed, but the required extra-cost refund could not be confirmed yet. It remains queued for automatic retry.',
        },
        data: { bookingId: booking._id.toString(), status: afterRecovery.status, refundStatus: 'pending' },
      });
    }

    if (booking.status !== 'professional_completed') {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_STATUS', message: `Cannot confirm completion while booking is "${booking.status}"` }
      });
    }

    const unpaidMilestoneCount = getUnpaidMilestoneCount(booking.milestonePayments);
    if (unpaidMilestoneCount > 0) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'MILESTONES_UNPAID',
          message: `Cannot confirm completion: ${unpaidMilestoneCount} milestone payment(s) are still unpaid.`
        }
      });
    }

    const extraCostTotal = booking.extraCostTotal || 0;

    if (extraCostTotal > 0) {
      const extraCostPiId = booking.payment?.extraCostStripePaymentIntentId;
      if (!extraCostPiId) {
        return res.status(400).json({
          success: false,
          error: { code: 'EXTRA_COST_NOT_PAID', message: 'Extra costs must be paid before confirming completion. Call the extra-cost-payment-intent endpoint first.' }
        });
      }
      const pi = await stripe.paymentIntents.retrieve(extraCostPiId);
      if (pi.status !== 'succeeded') {
        return res.status(400).json({
          success: false,
          error: { code: 'EXTRA_COST_NOT_PAID', message: `Extra cost payment has not succeeded yet (status: ${pi.status})` }
        });
      }
      if (!await reconcileExtraCostPayment(booking._id.toString(), pi)) {
        return res.status(409).json({
          success: false,
          error: { code: 'EXTRA_COST_PAYMENT_CONFLICT', message: 'Extra cost payment changed before completion could be finalized. Please retry.' },
        });
      }
    }

    const completionDate = new Date();
    const pendingRefund = buildPendingExtraCostRefund({
      booking,
      commissionPercent: extraCostTotal < 0 ? await getPlatformCommissionPercent() : 0,
      actorId: authUser._id,
      notifyAutoAccept: false,
      requestedAt: completionDate,
    });

    const completedBooking = await withAnonymizationWriteFence([userId], async (session) => Booking.findOneAndUpdate(
      {
        _id: booking._id,
        status: PROFESSIONAL_COMPLETION_PENDING_STATUS,
        // A milestone reopened after the check above must block completion.
        ...(Array.isArray(booking.milestonePayments) && booking.milestonePayments.length > 0
          ? { milestonePayments: { $not: { $elemMatch: { status: { $ne: 'paid' }, amount: { $gt: 0 } } } } }
          : {}),
      },
      {
        $set: {
          status: COMPLETED_BOOKING_STATUS,
          actualStartDate: booking.actualStartDate || completionDate,
          actualEndDate: completionDate,
          ...(booking.extraCosts && booking.extraCosts.length > 0 ? { extraCostStatus: 'confirmed' } : {}),
          ...(pendingRefund ? { 'payment.extraCostRefundPending': pendingRefund } : {}),
        },
        $push: {
          statusHistory: {
            status: COMPLETED_BOOKING_STATUS,
            timestamp: completionDate,
            updatedBy: authUser._id,
            note: extraCostTotal !== 0
              ? `Customer confirmed completion with extra costs of ${extraCostTotal}`
              : 'Customer confirmed completion'
          }
        }
      },
      { new: true, ...(session ? { session } : {}) },
    ));

    if (!completedBooking) {
      const currentBooking = await Booking.findById(booking._id).select('status payment.extraCostRefundPending milestonePayments');
      const unpaidNow = getUnpaidMilestoneCount(currentBooking?.milestonePayments as any);
      if (currentBooking?.status === PROFESSIONAL_COMPLETION_PENDING_STATUS && unpaidNow > 0) {
        return res.status(400).json({
          success: false,
          error: {
            code: 'MILESTONES_UNPAID',
            message: `Cannot confirm completion: ${unpaidNow} milestone payment(s) are still unpaid.`,
          },
        });
      }
      if (currentBooking?.status === COMPLETED_BOOKING_STATUS) {
        if (getPendingExtraCostRefund(currentBooking)) {
          return res.status(409).json({
            success: false,
            error: {
              code: 'COMPLETION_REFUND_IN_PROGRESS',
              message: 'The booking completion is being finalized and its refund is already in progress. Retry after it finishes.',
            },
          });
        }
        return res.json({
          success: true,
          data: {
            message: 'Booking is already completed',
            booking: currentBooking,
          }
        });
      }

      return res.status(409).json({
        success: false,
        error: {
          code: 'BOOKING_STATUS_CONFLICT',
          message: `Booking status changed to "${currentBooking?.status || booking.status}" before completion could be finalized`
        }
      });
    }

    const transferResult = await captureAndTransferPayment(completedBooking._id.toString());
    const refreshedBooking = await Booking.findById(completedBooking._id);
    const paymentStatus = refreshedBooking?.payment?.status ? String(refreshedBooking.payment.status) : '';

    // Round 7 B (BK-2026-000164): the customer's money is captured and only
    // the payout to the professional failed (e.g. an earlier milestone or the
    // platform-funded part). The completion stands and the payout is retried
    // in the background. Reverting it left the customer unable to confirm
    // while every attempt failed the same way, and payouts already sent stayed
    // with the professional on a booking that was not completed.
    // A pending extra-cost refund keeps the recovery flow below.
    const payoutOnlyFailure = !transferResult.success && !pendingRefund
      && CAPTURED_PAYMENT_STATUSES.includes(paymentStatus);
    if (payoutOnlyFailure) {
      console.error(`Payout failed after the customer confirmed completion of booking ${completedBooking._id}; retried in the background:`, transferResult.error);
      await markCompletionPayoutDue(completedBooking._id.toString());
    }

    if (!transferResult.success && !payoutOnlyFailure) {
      const transferFailed = getTransferStatus({
        transferStatus: refreshedBooking?.payment?.transferStatus,
        stripeTransferId: refreshedBooking?.payment?.stripeTransferId,
        metadata: undefined,
      }) === 'failed';
      if (transferFailed) {
        await Booking.findOneAndUpdate(
          {
            _id: completedBooking._id,
            status: COMPLETED_BOOKING_STATUS,
            ...(pendingRefund?.claimId
              ? { 'payment.extraCostRefundPending.claimId': pendingRefund.claimId }
              : {}),
          },
          {
            $set: { status: PROFESSIONAL_COMPLETION_PENDING_STATUS },
            $unset: { actualEndDate: 1, 'payment.extraCostRefundPending': 1 },
            $push: {
              statusHistory: {
                status: PROFESSIONAL_COMPLETION_PENDING_STATUS,
                timestamp: new Date(),
                updatedBy: authUser._id,
                note: 'Completion is awaiting professional payout recovery.',
              },
            },
          },
        );
        return res.status(502).json({
          success: false,
          error: {
            code: 'PAYOUT_RECOVERY_REQUIRED',
            message: 'Payment was captured, but the professional transfer failed. Completion can be retried after the transfer is recovered.',
            cause: transferResult.error?.code ? { code: transferResult.error.code } : undefined,
          },
          data: { transferStatus: 'failed', paymentStatus },
        });
      }
      if (paymentStatus !== 'completed' && paymentStatus !== 'captured') {
        await Booking.findOneAndUpdate(
          {
            _id: completedBooking._id,
            status: COMPLETED_BOOKING_STATUS,
            ...(pendingRefund?.claimId
              ? { 'payment.extraCostRefundPending.claimId': pendingRefund.claimId }
              : {}),
          },
          {
            $set: {
              status: PROFESSIONAL_COMPLETION_PENDING_STATUS,
            },
            $unset: {
              actualEndDate: 1,
              'payment.extraCostRefundPending': 1,
            },
            $push: {
              statusHistory: {
                status: PROFESSIONAL_COMPLETION_PENDING_STATUS,
                timestamp: new Date(),
                updatedBy: authUser._id,
                note: 'Reverted completion after payment failure.'
              }
            }
          }
        );

        return res.status(400).json({
          success: false,
          error: transferResult.error
        });
      }
    }

    const finalizedBooking = refreshedBooking || completedBooking;
    let settledClaimId: string | undefined = pendingRefund?.claimId;

    if (pendingRefund) {
      const settlement = await settlePendingExtraCostRefund(finalizedBooking, {
        alreadyClaimed: true,
        claimId: pendingRefund.claimId,
      });
      if (!settlement.ok) {
        console.error(
          `Extra-cost refund ${settlement.reason === 'refund_pending' ? 'is pending' : 'failed'} for completed booking ${finalizedBooking._id}; retry remains pending:`,
          settlement.error instanceof Error ? settlement.error.message : settlement.error,
        );
        return res.status(502).json({
          success: false,
          error: {
            code: 'REFUND_RECOVERY_REQUIRED',
            message: 'The booking completion is recorded, but the required extra-cost refund could not be confirmed. The refund remains queued for automatic retry.',
          },
          data: { bookingId: String(finalizedBooking._id), status: finalizedBooking.status, refundStatus: 'pending' },
        });
      }
      settledClaimId = settlement.claimId;
    }

    markMilestonesCompleted(finalizedBooking, completionDate);
    await ensureWarrantyCoverageSnapshot(finalizedBooking);

    try {
      await finalizedBooking.save();
    } catch (saveError) {
      // The refund is already recorded with the provider but the completion
      // write failed: release this attempt's lease so a retry can finish
      // instead of waiting out the 15-minute claim.
      await releasePendingExtraCostRefundClaim(
        finalizedBooking._id,
        settledClaimId,
      ).catch(() => undefined);
      throw saveError;
    }
    if (getPendingExtraCostRefund(finalizedBooking)) {
      const cleared = await clearPersistedPendingExtraCostRefund(
        finalizedBooking._id,
        settledClaimId,
      );
      if (!cleared) {
        return res.status(409).json({
          success: false,
          error: {
            code: 'COMPLETION_REFUND_IN_PROGRESS',
            message: 'Another completion attempt settled this refund. Retry to read the completed booking.',
          },
        });
      }
    }

    try {
      const bookingAmount = (finalizedBooking.payment?.amount || 0) + Math.max(0, extraCostTotal);
      await processReferralCompletion(finalizedBooking.customer, finalizedBooking._id, bookingAmount);
    } catch (e) {
      console.error('Error processing referral completion:', e);
    }

    try {
      const bookingAmount = (finalizedBooking.payment?.amount || 0) + Math.max(0, extraCostTotal);
      await updateUserLoyalty(String(finalizedBooking.customer), bookingAmount);
    } catch (e) {
      console.error('Error updating customer loyalty:', e);
    }

    const proId = await getProfessionalId(finalizedBooking);
    try {
      if (proId) await updateProfessionalLevel(proId);
    } catch (e) {
      console.error('Error updating professional level:', e);
    }

    try {
      await awardBookingCompletionPoints(proId, finalizedBooking.customer, finalizedBooking._id);
    } catch (e) {
      console.error('Error awarding booking completion points:', e);
    }

    // The Odoo Peppol send takes well over the time Vercel keeps running
    // work it was not told about once the response is out; unfinished, it
    // left drafts in Odoo that were never posted or sent.
    waitUntil(ensureBookingInvoiceArtifacts(finalizedBooking._id.toString()).catch((invoiceError: unknown) => {
      console.error(
        'Failed to generate booking invoice artifacts:',
        invoiceError instanceof Error ? invoiceError.message : invoiceError
      );
    }));

    try {
      const [customerUser, professionalUser] = await Promise.all([
        User.findById(finalizedBooking.customer).select('email name').lean(),
        proId ? User.findById(proId).select('email name businessInfo').lean() : null,
      ]);
      try {
        if (professionalUser?._id) {
          await notify({
            userId: professionalUser._id.toString(),
            actorId: userId,
            eventKey: 'professional.completion_confirmed_by_customer',
            entityType: 'booking',
            entityId: String(finalizedBooking._id),
            context: {
              bookingId: String(finalizedBooking._id),
              customerName: customerUser?.name,
            },
          });
        }
      } catch (emailError: any) {
        console.error('Failed to notify customer-confirmed-completion:', emailError?.message || emailError);
      }

      // Ask both parties for reviews (independent of email delivery)
      if (customerUser?._id) {
        await notify({
          userId: customerUser._id.toString(),
          eventKey: 'customer.review_request',
          entityType: 'booking',
          entityId: String(finalizedBooking._id),
          context: { bookingId: String(finalizedBooking._id) },
        });
      }
      if (proId) {
        await notify({
          userId: proId,
          eventKey: 'professional.review_request',
          entityType: 'booking',
          entityId: String(finalizedBooking._id),
          context: { bookingId: String(finalizedBooking._id) },
        });
      }
    } catch (notifyError: any) {
      console.error('Failed to send review-request notifications:', notifyError?.message || notifyError);
    }

    return res.json({
      success: true,
      data: {
        message: 'Booking completed successfully',
        booking: bookingForViewer(finalizedBooking, 'customer'),
        ...(payoutOnlyFailure ? { payoutPending: true } : {}),
      }
    });
  } catch (error: any) {
    console.error('Error in customer confirm completion:', error);
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: 'Failed to process completion confirmation' }
    });
  }
};

const ALLOWED_DISPUTE_TYPES = ['extra_costs', 'reschedule', 'completion_request', 'warranty_claim', 'warranty_resolve', 'refund_request', 'in_progress'] as const;
type DisputeType = typeof ALLOWED_DISPUTE_TYPES[number];

const DISPUTE_ALLOWED_STATUSES_BY_TYPE: Record<DisputeType, BookingStatus[]> = {
  extra_costs: ['professional_completed'],
  reschedule: ['rescheduling_requested'],
  completion_request: ['professional_completed'],
  warranty_claim: ['completed'],
  warranty_resolve: ['completed'],
  refund_request: ['booked', 'in_progress', 'professional_completed', 'completed'],
  in_progress: ['in_progress'],
};

export const customerDisputeExtraCosts = async (req: Request, res: Response) => {
  try {
    const { bookingId } = req.params;
    const authUser = (req as any).user;
    const userId = authUser?._id?.toString();

    if (!userId) {
      return res.status(401).json({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Authentication required' }
      });
    }

    const booking = await Booking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({
        success: false,
        error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found' }
      });
    }

    if (booking.customer.toString() !== userId) {
      return res.status(403).json({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Only the customer can dispute' }
      });
    }

    const { reason, description, type: rawType, attachments: rawAttachments } = req.body;
    const requestedType: DisputeType = ALLOWED_DISPUTE_TYPES.includes(rawType) ? rawType : 'extra_costs';
    const attachments: string[] = Array.isArray(rawAttachments)
      ? rawAttachments
          .filter((u: unknown): u is string => typeof u === 'string' && u.trim().length > 0)
          .filter((u) => isAllowedS3Url(u))
          .filter((u) => isUploadOwnedByUser(u, userId, ['dispute-attachments', 'rfq-attachments']))
          .slice(0, 10)
      : [];

    const allowedStatuses = DISPUTE_ALLOWED_STATUSES_BY_TYPE[requestedType] || ['professional_completed'];
    if (!allowedStatuses.includes(booking.status as BookingStatus)) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_STATUS', message: `Cannot raise this dispute while booking is "${booking.status}"` }
      });
    }

    const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
    const trimmedDescription = typeof description === 'string' ? description.trim() : '';
    if (!trimmedReason) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Dispute reason is required' }
      });
    }

    const disputeProfessionalId = await getProfessionalId(booking);
    if (disputeProfessionalId) {
      const disputeProfessional = await User.findById(disputeProfessionalId)
        .select('deletedAt isAnonymized')
        .lean();
      if (
        !disputeProfessional
        || disputeProfessional.deletedAt
        || disputeProfessional.isAnonymized
      ) {
        return res.status(409).json({
          success: false,
          error: {
            code: 'COUNTERPARTY_UNAVAILABLE',
            message: 'The counterparty account is no longer active.',
          },
        });
      }
    }

    const disputedAt = new Date();
    const slaDeadline = new Date(disputedAt.getTime() + DISPUTE_SLA_HOURS * 60 * 60 * 1000);
    let disputedBooking: any;
    try {
      disputedBooking = await withAnonymizationWriteFence(
        [authUser._id, disputeProfessionalId],
        async (session) => Booking.findOneAndUpdate(
          { _id: booking._id, status: booking.status },
          {
            $set: {
              status: 'dispute' as BookingStatus,
              ...(booking.extraCosts && booking.extraCosts.length > 0 && requestedType === 'extra_costs' ? { extraCostStatus: 'disputed' } : {}),
              dispute: {
                raisedBy: authUser._id,
                reason: trimmedReason,
                description: trimmedDescription,
                raisedAt: disputedAt,
                slaDeadline,
                type: requestedType,
                attachments,
              }
            },
            $push: {
              statusHistory: {
                status: 'dispute' as BookingStatus,
                timestamp: disputedAt,
                updatedBy: authUser._id,
                note: `Customer disputed (${requestedType}): ${trimmedReason}`
              }
            }
          },
          { new: true, session },
        ),
      );
    } catch (error) {
      if (error instanceof UserFacingError) {
        return res.status(error.status).json({
          success: false,
          error: { code: error.code, message: error.message },
        });
      }
      throw error;
    }

    if (!disputedBooking) {
      const currentBooking = await Booking.findById(booking._id).select('status');
      return res.status(409).json({
        success: false,
        error: {
          code: 'BOOKING_STATUS_CONFLICT',
          message: `Booking status changed to "${currentBooking?.status || booking.status}" before the dispute could be recorded`
        }
      });
    }

    const proId = await getProfessionalId(disputedBooking);
    const [customerUser, professionalUser] = await Promise.all([
      User.findById(disputedBooking.customer).select('email name').lean(),
      proId ? User.findById(proId).select('email name businessInfo').lean() : null,
    ]);

    try {
      if (ADMIN_NOTIFICATIONS_EMAIL && professionalUser) {
        await sendDisputeRaisedAdminEmail(
          ADMIN_NOTIFICATIONS_EMAIL,
          getProfessionalDisplayName(professionalUser),
          customerUser?.name || 'Customer',
          trimmedReason,
          String(disputedBooking._id)
        );
      }
    } catch (emailError: any) {
      console.error('Failed to send dispute-raised admin email:', emailError?.message || emailError);
    }

    try {
      if (proId) {
        await notify({
          userId: proId,
          actorId: userId,
          eventKey: 'professional.dispute_started',
          entityType: 'booking',
          entityId: String(disputedBooking._id),
          context: { bookingId: String(disputedBooking._id), reason: trimmedReason, customerName: customerUser?.name },
        });
      }
      if (customerUser?._id) {
        await notify({
          userId: customerUser._id.toString(),
          actorId: userId,
          eventKey: 'customer.dispute_started',
          entityType: 'booking',
          entityId: String(disputedBooking._id),
          context: { bookingId: String(disputedBooking._id), reason: trimmedReason, customerName: customerUser?.name },
        });
      }
    } catch (notifyError: any) {
      console.error('Failed to notify dispute_started:', notifyError?.message || notifyError);
    }

    return res.json({
      success: true,
      data: {
        message: 'Dispute has been raised. An admin will review your case.',
        booking: bookingForViewer(disputedBooking, 'customer'),
      }
    });
  } catch (error: any) {
    console.error('Error in customer dispute:', error);
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: 'Failed to process dispute' }
    });
  }
};

export const uploadDisputeAttachments = async (req: Request, res: Response) => {
  try {
    const authUser = (req as any).user;
    const userId = authUser?._id?.toString();
    if (!userId) {
      return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }

    const files = (req as any).files as Express.Multer.File[] | undefined;
    if (!files || files.length === 0) {
      return res.status(400).json({ success: false, error: { code: 'NO_FILES', message: 'No files provided' } });
    }
    if (files.length > 10) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'You can upload up to 10 files at once' } });
    }

    const uploaded: { url: string; key: string }[] = [];
    try {
      for (const file of files) {
        const validation = file.mimetype.startsWith('image/')
          ? await validateImageFileBuffer(file)
          : file.mimetype.startsWith('video/')
          ? validateVideoFile(file)
          : validateFile(file);
        if (!validation.valid) {
          await Promise.allSettled(uploaded.map((u) => deleteFromS3(u.key)));
          return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: validation.error || 'Invalid file' } });
        }
        const fileName = generateFileName(file.originalname, userId, 'dispute-attachments');
        const result = await uploadToS3(file, fileName);
        uploaded.push(result);
      }
    } catch (error: any) {
      await Promise.allSettled(uploaded.map((u) => deleteFromS3(u.key)));
      console.error('Error uploading dispute attachments:', error?.message || error);
      const status = isUserFacingError(error) ? error.status : 500;
      const message = isUserFacingError(error)
        ? error.message
        : "We couldn't upload the attachments. Please try again.";
      return res.status(status).json({ success: false, error: { code: 'UPLOAD_FAILED', message } });
    }

    return res.json({
      success: true,
      data: {
        files: uploaded,
        urls: uploaded.map((u) => u.url),
      },
    });
  } catch (error: any) {
    console.error('Error uploading dispute attachments:', error);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: "We couldn't upload the attachments. Please try again." } });
  }
};
