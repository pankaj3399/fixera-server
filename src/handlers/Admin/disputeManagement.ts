import { releaseUnpaidReferralSafely } from '../../utils/releaseUnpaidReferral';
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { waitUntil } from '@vercel/functions';
import Booking, { BookingStatus } from '../../models/booking';
import User from '../../models/user';
import WarrantyClaim from '../../models/warrantyClaim';
import CancellationRequest, { CANCELLATION_REASON_LABELS } from '../../models/cancellationRequest';
import Conversation from '../../models/conversation';
import { captureAndTransferPayment, executeRefund, RefundError } from '../Stripe/payment';
import { stripe, STRIPE_CONFIG } from '../../services/stripe';
import { ensureBookingInvoiceArtifacts } from '../../services/invoiceArtifacts';
import { resolveDisputeEmailAmount, resolveDisputeBookingFinalCharge } from '../../utils/disputeFinalCharge';
import {
  ensureRefundInvoices,
  isBookingStarted,
  leavesBillableRemainder,
  payOutPartialRefundRemainder,
  pruneFutureResourcePlanDays,
  retainPastBookingCalendar,
} from '../../utils/refundFinalization';
import { generateIdempotencyKey, convertToStripeAmount } from '../../utils/payment';
import { processReferralCompletion } from '../../utils/referralSystem';
import { updateProfessionalLevel } from '../../utils/professionalLevelSystem';
import { updateUserLoyalty } from '../../utils/loyaltySystem';
import {
  awardBookingCompletionPoints,
  ensureWarrantyCoverageSnapshot,
  getProfessionalId,
  markMilestonesCompleted,
} from '../../utils/bookingHelpers';
import { auditLog } from '../../utils/auditLogger';
import { hasOutstandingResolvedExtraCost, prepareExtraCostPaymentIntent, resolveExtraCostSupplierVat } from '../Booking/completion';
import { getProfessionalDisplayName } from '../../utils/displayName';
import { presignS3Url } from '../../utils/s3Upload';
import { buildProjectScheduleWindow, getBookingScheduleOptions } from '../../utils/scheduleEngine';
import { findTeamConflicts } from '../../utils/scheduleConflict';
import {
  findBookingCalendarConflictsForSchedule,
  releaseBookingCalendar,
  replaceBookingCalendar,
} from '../../utils/support/bookingCalendar';
import { withCalendarTransactionIfConnected } from '../../utils/support/calendarReservations';
import { UserFacingError } from '../../utils/appErrors';
import {
  isAnonymizedAccount,
  maskAnonymizedUser,
  maskBookingForAnonymizedParties,
  maskCancellationRequestForAnonymizedParties,
  maskWarrantyClaimForAnonymizedParties,
} from '../../utils/accountAnonymity';
import { param, params } from '../../utils/requestParams';
import { notify } from '../../utils/notifications/notify';
import {
  resolveDashboardBaseline,
  toBaselineInfo,
  withBaselineClause,
} from '../../utils/adminDashboardBaselines';
import {
  countDisputeManagementWork,
  ESCALATED_REFUND_REQUEST_FILTER,
  ESCALATED_WARRANTY_CLAIM_FILTER,
} from '../../utils/adminWorkCounters';
import { escapeRegExp } from '../../utils/escapeRegExp';

const presignAttachments = async (urls?: unknown): Promise<string[]> => {
  if (!Array.isArray(urls) || urls.length === 0) return [];
  return Promise.all(
    urls.map(async (u) => {
      if (typeof u !== 'string') return u as string;
      try {
        const signed = await presignS3Url(u);
        return signed || u;
      } catch {
        return u;
      }
    })
  );
};

const presignBookingAttachments = async (booking: any): Promise<void> => {
  if (!booking) return;
  if (booking.dispute?.attachments) {
    booking.dispute.attachments = await presignAttachments(booking.dispute.attachments);
  }
  if (booking.dispute?.resolutionAttachments) {
    booking.dispute.resolutionAttachments = await presignAttachments(booking.dispute.resolutionAttachments);
  }
  if (booking.completionAttestation?.attachments) {
    booking.completionAttestation.attachments = await presignAttachments(booking.completionAttestation.attachments);
  }
};
import {
  isAllowedS3Url,
  generateFileName,
  uploadToS3,
  deleteFromS3,
  validateFile,
  validateImageFileBuffer,
  validateVideoFile,
} from '../../utils/s3Upload';
import { chargeTransferCapacity, floorMinorAmount } from '../../utils/chargeTransferCapacity';
import { hasRecordedDispute, RECORDED_DISPUTE_FILTER } from '../../utils/bookingActivity';
import { applyReschedulePlanReset } from '../../utils/applyReschedulePlanReset';

const ACTIVE_DISPUTE_STATUS: BookingStatus = 'dispute';
const COMPLETED_BOOKING_STATUS: BookingStatus = 'completed';

class DisputeResolutionConflictError extends Error {}

type ForceBookingStatus = 'completed' | 'cancelled' | 'refunded' | 'in_progress' | 'booked' | 'professional_completed';
const FORCE_STATUS_VALUES: ForceBookingStatus[] = ['completed', 'cancelled', 'refunded', 'in_progress', 'booked', 'professional_completed'];

export const buildDisputeFilter = (status?: string) => {
  if (status === 'resolved') {
    return { ...RECORDED_DISPUTE_FILTER, 'dispute.resolvedAt': { $ne: null } };
  }

  if (status === 'open') {
    return { status: ACTIVE_DISPUTE_STATUS, ...RECORDED_DISPUTE_FILTER, 'dispute.resolvedAt': null };
  }

  // Client bug list #7: the overview must only contain bookings whose status
  // is 'dispute' — never plain extra-cost requests or resolved history.
  // RECORDED_DISPUTE_FILTER additionally excludes legacy phantom dispute
  // sub-documents (schema-default raisedAt without an actor).
  return { status: ACTIVE_DISPUTE_STATUS, ...RECORDED_DISPUTE_FILTER };
};

const transferResolvedExtraCostIfNeeded = async (resolvedBooking: any, finalExtraCostAmount: number) => {
  if (!(finalExtraCostAmount > 0)) return;

  const extraCostPaymentIntentId = resolvedBooking.payment?.extraCostStripePaymentIntentId;
  if (!extraCostPaymentIntentId) {
    console.warn(`[DISPUTE] Booking ${resolvedBooking._id} has approved extra costs but no extra-cost PaymentIntent to transfer.`);
    return;
  }

  try {
    const paymentIntent = await stripe.paymentIntents.retrieve(extraCostPaymentIntentId, { expand: ['latest_charge'] });
    if (paymentIntent.status !== 'succeeded') {
      console.warn(`[DISPUTE] Extra-cost PaymentIntent ${extraCostPaymentIntentId} is ${paymentIntent.status}; skipping professional transfer.`);
      return;
    }

    if (paymentIntent.transfer_data?.destination) {
      return;
    }

    const professionalId = await getProfessionalId(resolvedBooking);
    if (!professionalId) {
      console.error(`[DISPUTE] Missing professional on booking ${resolvedBooking._id}; cannot transfer approved extra costs.`);
      return;
    }

    const professional = await User.findById(professionalId).select('stripe.accountId');
    const destinationAccountId = (professional as any)?.stripe?.accountId;
    if (!destinationAccountId) {
      console.error(`[DISPUTE] Professional ${professionalId} has no connected Stripe account; cannot transfer approved extra costs.`);
      return;
    }

    let transferCurrency = String(resolvedBooking.payment?.currency || paymentIntent.currency || 'EUR').toLowerCase();
    let sourceTransaction: string | undefined;
    let availableAmount = paymentIntent.amount_received || paymentIntent.amount || 0;
    // Settlement units per charge unit (USD-settled EUR charge, etc.).
    let settlementRatio = 1;

    if (paymentIntent.latest_charge) {
      // Always re-read with the balance transaction: the expanded charge of
      // the intent only carries its id.
      const latestCharge: any = await stripe.charges.retrieve(
        typeof paymentIntent.latest_charge === 'string' ? paymentIntent.latest_charge : paymentIntent.latest_charge.id,
        { expand: ['balance_transaction'] },
      );

      sourceTransaction = latestCharge.id;
      if (latestCharge.currency) {
        transferCurrency = latestCharge.currency.toLowerCase();
      }

      const balanceTransaction =
        typeof latestCharge.balance_transaction === 'string'
          ? null
          : latestCharge.balance_transaction;

      if (balanceTransaction?.currency) {
        transferCurrency = balanceTransaction.currency.toLowerCase();
      }
      if (typeof balanceTransaction?.amount === 'number' && balanceTransaction.amount > 0) {
        if (Number(latestCharge.amount) > 0) settlementRatio = balanceTransaction.amount / Number(latestCharge.amount);
        // QA1 F1: what is left of the extra-cost charge after its refunds.
        availableAmount = await chargeTransferCapacity(latestCharge, balanceTransaction.amount);
      }
    }

    // 13B round 3b: the professional receives the extra cost with their VAT.
    const supplierExtraVat = await resolveExtraCostSupplierVat(resolvedBooking, finalExtraCostAmount, Number.POSITIVE_INFINITY)
      .catch((error: any) => {
        // Unchanged for this legacy transfer: it has no retry, so pay the extra cost without VAT rather than not at all.
        console.error(`[DISPUTE] Supplier VAT could not be resolved for booking ${resolvedBooking._id}:`, error?.message || error);
        return 0;
      });
    // Booking-currency amount converted to the settlement currency, rounded
    // down (QA1 F1), and never above what is left of the charge.
    const requestedAmount = floorMinorAmount(
      convertToStripeAmount(finalExtraCostAmount + supplierExtraVat, String(resolvedBooking.payment?.currency || paymentIntent.currency || 'EUR')) * settlementRatio,
    );
    const transferAmount = Math.min(requestedAmount, availableAmount);
    if (transferAmount <= 0) {
      console.warn(`[DISPUTE] Extra-cost transfer amount for booking ${resolvedBooking._id} resolved to 0; skipping transfer.`);
      return;
    }

    await stripe.transfers.create({
      amount: transferAmount,
      currency: transferCurrency,
      destination: destinationAccountId,
      ...(sourceTransaction ? { source_transaction: sourceTransaction } : {}),
      metadata: {
        bookingId: resolvedBooking._id.toString(),
        bookingNumber: resolvedBooking.bookingNumber || '',
        environment: STRIPE_CONFIG.environment,
        type: 'extra_cost_dispute_resolution',
        extraCostPaymentIntentId,
      },
      description: `Extra cost payout for Booking #${resolvedBooking.bookingNumber}`,
    }, {
      idempotencyKey: generateIdempotencyKey({
        bookingId: resolvedBooking._id.toString(),
        operation: 'transfer',
        version: `extra-cost:${extraCostPaymentIntentId}:${transferAmount}`,
      })
    });
  } catch (error) {
    console.error('Failed to transfer approved extra costs during dispute resolution:', error);
  }
};

// Escalated customer refund requests and escalated warranty claims are handled
// in dispute management: they are part of the dispute-management counter (nav
// badge) and listed on the dispute page. They stay their own records and are
// actioned through their own endpoints, so the booking-dispute list, its
// pagination and the booking-dispute totals do not include them; their open
// counts are reported in `escalations`.
const WARRANTY_QUEUE_HREF = '/admin/warranty-claims';
const REFUND_QUEUE_HREF = '/admin/cancellation-requests?status=escalated';
/** Search terms longer than this are cut (a search box, not a query language). */
const MAX_DISPUTE_SEARCH_LENGTH = 100;
/** Upper bound on matched parties/bookings a search expands to. */
const MAX_DISPUTE_SEARCH_MATCHES = 500;

export const countDisputeEscalations = async () => {
  const [escalatedWarrantyClaims, escalatedRefundRequests] = await Promise.all([
    WarrantyClaim.countDocuments(ESCALATED_WARRANTY_CLAIM_FILTER),
    CancellationRequest.countDocuments(ESCALATED_REFUND_REQUEST_FILTER),
  ]);
  return {
    escalatedWarrantyClaims,
    escalatedRefundRequests,
    warrantyClaimsHref: WARRANTY_QUEUE_HREF,
    refundRequestsHref: REFUND_QUEUE_HREF,
  };
};

/** Normalised search term, or '' when there is nothing to search for. */
export const parseDisputeSearch = (value: unknown): string =>
  typeof value === 'string' ? value.trim().slice(0, MAX_DISPUTE_SEARCH_LENGTH) : '';

/**
 * Mongo clauses for the dispute-page search. One term matches (case-insensitive,
 * substring) the booking number, the customer's or professional's name or
 * email (for refund requests, also the booking's professional), the dispute
 * reason/description, and, for the escalation rows, the
 * warranty claim number / reason / description and the refund reason. A
 * 24-hex term also matches a booking id exactly.
 */
export const buildDisputeSearch = async (term: string) => {
  const regex = { $regex: escapeRegExp(term), $options: 'i' };
  const objectId = mongoose.Types.ObjectId.isValid(term) && /^[a-f\d]{24}$/i.test(term)
    ? new mongoose.Types.ObjectId(term)
    : null;

  const [users, bookings] = await Promise.all([
    User.find({ $or: [{ name: regex }, { email: regex }, { username: regex }] })
      .select('_id')
      .limit(MAX_DISPUTE_SEARCH_MATCHES)
      .lean(),
    Booking.find({ $or: [{ bookingNumber: regex }, ...(objectId ? [{ _id: objectId }] : [])] })
      .select('_id')
      .limit(MAX_DISPUTE_SEARCH_MATCHES)
      .lean(),
  ]);
  const userIds = users.map((user: any) => user._id);
  const bookingIds = bookings.map((booking: any) => booking._id);
  // A refund request only names its requester (the customer): resolve the
  // matching professionals to the bookings of escalated refund requests.
  const professionalBookingIds = userIds.length
    ? (
        await Booking.find({
          _id: { $in: await CancellationRequest.distinct('booking', ESCALATED_REFUND_REQUEST_FILTER) },
          professional: { $in: userIds },
        })
          .select('_id')
          .lean()
      ).map((booking: any) => booking._id)
    : [];

  return {
    booking: {
      $or: [
        { bookingNumber: regex },
        ...(objectId ? [{ _id: objectId }] : []),
        { 'dispute.reason': regex },
        { 'dispute.description': regex },
        ...(userIds.length ? [{ customer: { $in: userIds } }, { professional: { $in: userIds } }] : []),
      ],
    },
    warrantyClaim: {
      $or: [
        { claimNumber: regex },
        { description: regex },
        { reason: regex },
        { 'escalation.reason': regex },
        { 'escalation.note': regex },
        ...(bookingIds.length ? [{ booking: { $in: bookingIds } }] : []),
        ...(userIds.length ? [{ customer: { $in: userIds } }, { professional: { $in: userIds } }] : []),
      ],
    },
    refundRequest: {
      $or: [
        { reason: regex },
        { reasonCategory: regex },
        ...(bookingIds.length ? [{ booking: { $in: bookingIds } }] : []),
        ...(professionalBookingIds.length ? [{ booking: { $in: professionalBookingIds } }] : []),
        ...(userIds.length ? [{ requestedBy: { $in: userIds } }] : []),
      ],
    },
  };
};

type DisputeSearch = Awaited<ReturnType<typeof buildDisputeSearch>>;
const andSearch = (base: Record<string, unknown>, clause?: Record<string, unknown>) =>
  (clause ? { $and: [base, clause] } : base);

const buildExternalDisputeRows = async (statusFilter?: string, search?: DisputeSearch): Promise<any[]> => {
  if (statusFilter === 'resolved') return [];

  const [warrantyClaims, refundRequests] = await Promise.all([
    WarrantyClaim.find(andSearch(ESCALATED_WARRANTY_CLAIM_FILTER, search?.warrantyClaim) as any)
      .populate({ path: 'booking', select: '_id bookingNumber status payment project warrantyCoverage actualEndDate', populate: { path: 'project', select: 'title category service' } })
      .populate('customer', 'name email isAnonymized deletedAt')
      .populate('professional', 'name email username isAnonymized deletedAt')
      .sort({ 'escalation.escalatedAt': -1, openedAt: -1 })
      .limit(50)
      .lean(),
    CancellationRequest.find(andSearch(ESCALATED_REFUND_REQUEST_FILTER, search?.refundRequest) as any)
      .populate({ path: 'booking', select: '_id bookingNumber status payment project professional actualStartDate scheduledStartDate cancellation', populate: { path: 'project', select: 'title category service' } })
      .populate('requestedBy', 'name email isAnonymized deletedAt')
      .sort({ escalatedAt: -1 })
      .limit(50)
      .lean(),
  ]);

  const warrantyRows = warrantyClaims.map((rawClaim: any) => {
    const claim = maskWarrantyClaimForAnonymizedParties(rawClaim);
    const booking = claim.booking || {};
    const hasProposal = !!claim.proposal?.proposedAt;
    return {
      _id: `warranty:${claim._id}`,
      source: 'warranty',
      readOnly: true,
      resolveHref: WARRANTY_QUEUE_HREF,
      bookingId: booking._id ? String(booking._id) : undefined,
      claimStatus: claim.status,
      claimNumber: claim.claimNumber,
      bookingNumber: booking.bookingNumber || claim.claimNumber || '(warranty claim)',
      status: booking.status || 'completed',
      customer: claim.customer,
      professional: claim.professional,
      project: booking.project,
      payment: booking.payment,
      warrantyCoverage: booking.warrantyCoverage,
      actualEndDate: booking.actualEndDate,
      dispute: {
        raisedBy: claim.customer?._id || claim.customer,
        reason: `Warranty claim: ${claim.reason}`,
        description: claim.description,
        raisedAt: claim.openedAt,
        type: hasProposal ? 'warranty_resolve' : 'warranty_claim',
        attachments: claim.evidence || [],
        proposedResolveDate: claim.proposal?.resolveByDate,
        resolution: claim.proposal?.message,
      },
      createdAt: claim.createdAt,
    };
  });

  const refundRows = refundRequests.map((rawRequest: any) => {
    const request = maskCancellationRequestForAnonymizedParties(rawRequest);
    const booking = request.booking || {};
    const reasonCategoryLabel = request.reasonCategory
      ? CANCELLATION_REASON_LABELS[request.reasonCategory as keyof typeof CANCELLATION_REASON_LABELS]
      : undefined;
    return {
      _id: `refund:${request._id}`,
      source: 'refund',
      readOnly: true,
      resolveHref: REFUND_QUEUE_HREF,
      bookingId: booking._id ? String(booking._id) : undefined,
      bookingNumber: booking.bookingNumber || '(refund request)',
      status: booking.status || '',
      customer: request.requestedBy,
      professional: booking.professional ? { _id: String(booking.professional) } : undefined,
      project: booking.project,
      payment: booking.payment,
      actualStartDate: booking.actualStartDate,
      scheduledStartDate: booking.scheduledStartDate,
      cancellation: {
        ...(booking.cancellation || {}),
        reason: reasonCategoryLabel
          ?? (isAnonymizedAccount(request.requestedBy)
            ? '[deleted]'
            : booking.cancellation?.reason),
      },
      dispute: {
        raisedBy: request.requestedBy?._id || request.requestedBy,
        reason: 'Refund request (escalated)',
        description: request.reason,
        raisedAt: request.createdAt,
        type: 'refund_request',
        attachments: request.evidence || [],
        negotiationDate: request.professionalRespondedAt,
        negotiationAmount: request.counterOfferAmount,
      },
      createdAt: request.escalatedAt || request.createdAt,
    };
  });

  return [...warrantyRows, ...refundRows];
};

export const getDisputes = async (req: Request, res: Response) => {
  try {
    const { status, page = '1', limit = '20' } = req.query;
    const pageNum = Math.max(1, parseInt(page as string) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit as string) || 20));
    const searchTerm = parseDisputeSearch(req.query.search);
    const search = searchTerm ? await buildDisputeSearch(searchTerm) : undefined;

    // Counting-since baseline: the list and its pagination total share one filter
    // (the search narrows both).
    const baseline = await resolveDashboardBaseline(req, 'disputes');
    const filter = andSearch(
      withBaselineClause(buildDisputeFilter(typeof status === 'string' ? status : undefined), baseline.clause),
      search?.booking,
    ) as any;

    const [disputes, total] = await Promise.all([
      Booking.find(filter)
        .populate('customer', 'name email phone isAnonymized deletedAt')
        .populate('professional', 'name email username isAnonymized deletedAt')
        .populate('project', 'title category service')
        .select(
          'bookingNumber status customer professional project payment extraCosts extraCostTotal extraCostStatus completionAttestation dispute createdAt actualEndDate actualStartDate scheduledStartDate scheduledEndTime scheduledStartTime scheduledExecutionEndDate rescheduleRequest warrantyCoverage cancellation'
        )
        .sort({ 'dispute.raisedAt': -1 })
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .lean(),
      Booking.countDocuments(filter),
    ]);

    // Escalated warranty claims and refund requests, page 1 only. They are not
    // part of `disputes` or `pagination` (booking disputes only).
    const externalRows = pageNum === 1
      ? await buildExternalDisputeRows(typeof status === 'string' ? status : undefined, search)
      : [];

    await Promise.all(disputes.map((d: any) => presignBookingAttachments(d)));
    await Promise.all(
      externalRows.map(async (row: any) => {
        if (row?.dispute?.attachments) {
          row.dispute.attachments = await presignAttachments(row.dispute.attachments);
        }
      })
    );

    return res.json({
      success: true,
      data: {
        disputes: disputes.map((dispute) => maskBookingForAnonymizedParties(dispute)),
        externalDisputes: externalRows.map((row) => ({
          ...row,
          customer: maskAnonymizedUser(row.customer),
          professional: maskAnonymizedUser(row.professional),
        })),
        pagination: {
          page: pageNum,
          limit: limitNum,
          total,
          pages: Math.ceil(total / limitNum),
        },
        search: searchTerm,
        baseline: toBaselineInfo(baseline),
      }
    });
  } catch (error: any) {
    console.error('Error fetching disputes:', error);
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: 'Failed to fetch disputes' }
    });
  }
};

export const getDisputeDetails = async (req: Request, res: Response) => {
  try {
    const { bookingId } = params(req.params);

    const booking = await Booking.findById(bookingId)
      .populate('customer', 'name email phone customerType isAnonymized deletedAt')
      .populate('professional', 'name email username businessInfo isAnonymized deletedAt')
      .populate('project', 'title category service extraOptions termsConditions subprojects');

    if (!booking) {
      return res.status(404).json({
        success: false,
        error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found' }
      });
    }

    if (!hasRecordedDispute(booking)) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'BOOKING_NOT_IN_DISPUTE',
          message: `Booking ${bookingId} has no dispute record`
        }
      });
    }

    const bookingObj = booking.toObject();
    await presignBookingAttachments(bookingObj);

    return res.json({
      success: true,
      data: { booking: maskBookingForAnonymizedParties(bookingObj) }
    });
  } catch (error: any) {
    console.error('Error fetching dispute details:', error);
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: 'Failed to fetch dispute details' }
    });
  }
};

export const resolveDispute = async (req: Request, res: Response) => {
  const { bookingId } = params(req.params);
  const adminUser = (req as any).user || (req as any).admin;
  const { action, adjustedAmount, resolution, forceStatus, resolutionAttachments, forcedStartDate, forcedStartTime } = req.body || {};

  let resolvedBooking: any = null;
  let finalExtraCostAmount = 0;
  // Original extra-cost total captured before the resolution write, so the
  // post-resolution email can scale the persisted charge to the final amount.
  let originalExtraCostTotalForEmail: number | undefined;
  let targetStatus: BookingStatus = COMPLETED_BOOKING_STATUS;
  let disputeType: string = 'extra_costs';
  let isExtraCostsDispute = true;
  let sanitizedAttachments: string[] = [];
  let originalDisputeStatus: BookingStatus = ACTIVE_DISPUTE_STATUS;

  try {
    if (!action || !['accept_professional', 'reject_extra_costs', 'adjust'].includes(action)) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Action must be accept_professional, reject_extra_costs, or adjust' }
      });
    }

    if (!resolution) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Resolution notes are required' }
      });
    }

    if (action === 'adjust' && (!Number.isFinite(adjustedAmount) || adjustedAmount < 0)) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Adjusted amount is required for adjust action and must be >= 0' }
      });
    }

    if (forceStatus !== undefined && !FORCE_STATUS_VALUES.includes(forceStatus)) {
      return res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: `forceStatus must be one of ${FORCE_STATUS_VALUES.join(', ')}` }
      });
    }

    if (resolutionAttachments !== undefined) {
      if (!Array.isArray(resolutionAttachments)) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'resolutionAttachments must be an array of S3 URLs' }
        });
      }
      sanitizedAttachments = resolutionAttachments
        .filter((value: unknown): value is string => typeof value === 'string')
        .filter((url) => isAllowedS3Url(url));
    }

    const booking = await Booking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({
        success: false,
        error: { code: 'BOOKING_NOT_FOUND', message: 'Booking not found' }
      });
    }

    const hasOpenDispute = hasRecordedDispute(booking) && !(booking.dispute as any)?.resolvedAt;
    if (booking.status !== ACTIVE_DISPUTE_STATUS && !hasOpenDispute && !booking.dispute?.refundPending) {
      return res.status(400).json({
        success: false,
        error: { code: 'INVALID_STATUS', message: `Booking has no open dispute to resolve (current: ${booking.status})` }
      });
    }
    originalDisputeStatus = booking.status as BookingStatus;

    disputeType = String((booking.dispute as any)?.type || 'extra_costs');
    isExtraCostsDispute = disputeType === 'extra_costs';
    const resolvedDefault: BookingStatus =
      (booking.statusBeforeDispute as BookingStatus | undefined) ||
      (originalDisputeStatus !== ACTIVE_DISPUTE_STATUS ? originalDisputeStatus : COMPLETED_BOOKING_STATUS);
    targetStatus = booking.dispute?.refundPending ? 'refunded' : (forceStatus as BookingStatus) || resolvedDefault;

    let rescheduleScheduleFields: Record<string, any> | null = null;
    if (disputeType === 'reschedule' && typeof forcedStartDate === 'string' && forcedStartDate.trim()) {
      const projectId = (booking.project as any)?.toString?.();
      if (!projectId) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'Cannot force a start date on a booking without a linked project' }
        });
      }
      const window = await buildProjectScheduleWindow({
        ...getBookingScheduleOptions(booking),
        customerBlocks: booking.customerBlocks,
        projectId,
        subprojectIndex: typeof booking.selectedSubprojectIndex === 'number' ? booking.selectedSubprojectIndex : undefined,
        startDate: forcedStartDate.trim(),
        startTime: typeof forcedStartTime === 'string' ? forcedStartTime : undefined,
        excludeBookingId: booking._id.toString(),
      });
      if (!window) {
        return res.status(400).json({
          success: false,
          error: { code: 'INVALID_DATE', message: 'The forced start date is not available for this project' }
        });
      }
      rescheduleScheduleFields = {
        scheduledStartDate: window.scheduledStartDate,
        scheduledExecutionEndDate: window.scheduledExecutionEndDate,
        scheduledBufferStartDate: window.scheduledBufferStartDate,
        scheduledBufferEndDate: window.scheduledBufferEndDate,
        scheduledBufferUnit: window.scheduledBufferUnit,
        scheduledStartTime: window.scheduledStartTime,
        scheduledEndTime: window.scheduledEndTime,
        ...(window.assignedTeamMembers?.length ? { assignedTeamMembers: window.assignedTeamMembers } : {}),
        ...(window.resourcePlan ? { resourcePlan: window.resourcePlan } : {}),
      };
      if (forceStatus === undefined) {
        targetStatus = 'booked' as BookingStatus;
      }
    }

    const originalScheduleFields: Record<string, any> | null = rescheduleScheduleFields
      ? {
          scheduledStartDate: booking.scheduledStartDate,
          scheduledExecutionEndDate: booking.scheduledExecutionEndDate,
          scheduledBufferStartDate: booking.scheduledBufferStartDate,
          scheduledBufferEndDate: booking.scheduledBufferEndDate,
          scheduledBufferUnit: booking.scheduledBufferUnit,
          scheduledStartTime: booking.scheduledStartTime,
          scheduledEndTime: booking.scheduledEndTime,
          assignedTeamMembers: booking.assignedTeamMembers,
          resourcePlan: booking.resourcePlan,
        }
      : null;

    if (rescheduleScheduleFields) {
      const replanned = { ...booking.toObject(), ...rescheduleScheduleFields };
      await applyReschedulePlanReset(replanned, adminUser._id, rescheduleScheduleFields.resourcePlan, booking.resourcePlan, {
        engineScheduled: true,
      });
      for (const field of ['resourcePlan', 'scheduledExecutionEndDate', 'scheduledBufferStartDate',
        'scheduledBufferEndDate', 'scheduledBufferUnit']) {
        rescheduleScheduleFields[field] = (replanned as any)[field];
      }
    }

    // The same per-person reservation boundary normal booking/support writers
    // use. If a forced reschedule is requested, the keys must move with the
    // booking in one transaction; cancelling/completing releases them.
    const calendarCandidate = rescheduleScheduleFields
      ? {
          _id: booking._id,
          professional: (booking.professional as any)?._id || booking.professional,
          assignedTeamMembers:
            rescheduleScheduleFields.assignedTeamMembers || booking.assignedTeamMembers || [],
          resourcePlan: rescheduleScheduleFields.resourcePlan || [],
          scheduledStartDate: rescheduleScheduleFields.scheduledStartDate,
          scheduledExecutionEndDate: rescheduleScheduleFields.scheduledExecutionEndDate,
          scheduledBufferStartDate: rescheduleScheduleFields.scheduledBufferStartDate,
          scheduledBufferEndDate: rescheduleScheduleFields.scheduledBufferEndDate,
        }
      : null;
    if (calendarCandidate) {
      const calendarConflicts = await findBookingCalendarConflictsForSchedule({
        bookingId: booking._id,
        booking: calendarCandidate as any,
      });
      const bookingConflicts = await findTeamConflicts(
        String(booking._id),
        [
          ...((booking.professional as any)?._id ? [(booking.professional as any)._id] : []),
          ...((calendarCandidate.assignedTeamMembers as any[]) || []),
        ] as any[],
        new Date(calendarCandidate.scheduledStartDate),
        new Date(
          calendarCandidate.scheduledBufferEndDate
          || calendarCandidate.scheduledExecutionEndDate,
        ),
      );
      const conflicts = [...calendarConflicts, ...bookingConflicts];
      if (conflicts.length > 0) {
        return res.status(409).json({
          success: false,
          error: {
            code: 'TEAM_CONFLICT',
            message: 'The forced schedule conflicts with another booking, meeting, or support reservation.',
            conflicts,
          },
        });
      }
    }

    const terminalStatus = ['cancelled', 'refunded', COMPLETED_BOOKING_STATUS].includes(targetStatus);
    const releaseInTransaction = targetStatus === 'cancelled' || targetStatus === COMPLETED_BOOKING_STATUS;
    const replaceInTransaction = Boolean(calendarCandidate) && !terminalStatus;

    const completionDate = new Date();
    const setFields: Record<string, any> = {
      status: targetStatus,
      ...(targetStatus === 'refunded' ? {
        'dispute.refundPending': true,
        'dispute.refundRequestedAmount': booking.dispute?.refundPending ? booking.dispute.refundRequestedAmount
          : (!isExtraCostsDispute && action === 'adjust' && adjustedAmount > 0 ? Number(adjustedAmount) : undefined),
      } : {}),
      'dispute.resolvedAt': completionDate,
      'dispute.resolution': booking.dispute?.refundPending ? booking.dispute.resolution : resolution,
      'dispute.resolvedBy': adminUser._id,
      ...(rescheduleScheduleFields || {}),
    };
    if (targetStatus === COMPLETED_BOOKING_STATUS) {
      setFields.actualEndDate = completionDate;
    }
    const originalResolutionAttachments = (booking.dispute as any)?.resolutionAttachments;
    if (sanitizedAttachments.length > 0) {
      setFields['dispute.resolutionAttachments'] = sanitizedAttachments;
    }

    let originalExtraCostStatus: string | undefined;
    let originalExtraCostTotal: number | undefined;
    let originalAdminAdjustedAmount: number | undefined;
    if (isExtraCostsDispute) {
      originalExtraCostStatus = (booking as any).extraCostStatus;
      originalExtraCostTotal = booking.extraCostTotal;
      originalExtraCostTotalForEmail = Number(booking.extraCostTotal);
      originalAdminAdjustedAmount = (booking.dispute as any)?.adminAdjustedAmount;
      const originalExtraCostAmount = Number(booking.extraCostTotal || 0);
      setFields.extraCostStatus = 'confirmed';
      if (action === 'accept_professional') {
        finalExtraCostAmount = originalExtraCostAmount;
      } else if (action === 'reject_extra_costs') {
        finalExtraCostAmount = 0;
        setFields.extraCostTotal = 0;
      } else {
        finalExtraCostAmount = Number(adjustedAmount);
        setFields.extraCostTotal = finalExtraCostAmount;
        setFields['dispute.adminAdjustedAmount'] = finalExtraCostAmount;
      }
    }

    let resolutionConflict = false;
    resolvedBooking = await withCalendarTransactionIfConnected(async (session) => {
      resolutionConflict = false;
      if (releaseInTransaction) {
        await releaseBookingCalendar(booking._id, session);
      } else if (replaceInTransaction && calendarCandidate) {
        await replaceBookingCalendar(calendarCandidate as any, session);
      }
      const updated = await Booking.findOneAndUpdate(
        { _id: booking._id, ...RECORDED_DISPUTE_FILTER, ...(booking.dispute?.refundPending
          ? { 'dispute.refundPending': true } : { 'dispute.resolvedAt': null }) },
        {
          $set: Object.fromEntries(Object.entries(setFields).filter(([, value]) => value !== undefined)),
          ...(rescheduleScheduleFields ? { $unset: Object.fromEntries(
            Object.entries(rescheduleScheduleFields).filter(([, value]) => value === undefined)
              .map(([field]) => [field, '']),
          ) } : {}),
          $push: {
            statusHistory: {
              status: targetStatus,
              timestamp: completionDate,
              updatedBy: adminUser._id,
              note: `Admin resolved dispute (${action}): ${resolution}`
            }
          }
        },
        { new: true, ...(session ? { session } : {}) }
      );
      if (!updated) {
        resolutionConflict = true;
        throw new DisputeResolutionConflictError('Dispute already resolved');
      }
      return updated;
    }).catch((error) => {
      if (error instanceof DisputeResolutionConflictError) return null;
      throw error;
    });

    if (!resolvedBooking || resolutionConflict) {
      const currentBooking = await Booking.findById(booking._id).select('status');
      return res.status(409).json({
        success: false,
        error: {
          code: 'BOOKING_STATUS_CONFLICT',
          message: `This dispute was already resolved or modified before the action completed (current status: "${currentBooking?.status || booking.status}")`
        }
      });
    }

    if (targetStatus === 'cancelled') await releaseUnpaidReferralSafely(resolvedBooking, 'dispute resolution');

    if (targetStatus === COMPLETED_BOOKING_STATUS) {
      try {
        markMilestonesCompleted(resolvedBooking, completionDate);
        await ensureWarrantyCoverageSnapshot(resolvedBooking);
        await resolvedBooking.save();
      } catch (sideEffectError) {
        console.error(
          `Dispute ${resolvedBooking._id} resolved, but the post-resolution snapshot/save failed (resolution already persisted):`,
          sideEffectError
        );
      }
    }

    if (targetStatus === 'refunded') {
      const customRefundAmount =
        booking.dispute?.refundPending ? booking.dispute.refundRequestedAmount :
        !isExtraCostsDispute && action === 'adjust' && Number.isFinite(adjustedAmount) && adjustedAmount > 0
          ? Number(adjustedAmount)
          : undefined;
      const refundReason = `Dispute resolution (${disputeType}): ${booking.dispute?.refundPending ? booking.dispute.resolution : resolution}`;
      const disputeRefundNote = [booking.dispute?.description, booking.dispute?.reason]
        .find((note): note is string => typeof note === 'string' && note.trim().length > 0)
        ?.trim().slice(0, 1000);
      let refundResult;
      try {
        refundResult = await executeRefund(resolvedBooking._id.toString(), {
          amount: customRefundAmount,
          reason: refundReason,
          actorId: adminUser._id,
          operationKey: `dispute-${booking._id}-${new Date(booking.dispute!.raisedAt!).getTime()}`,
        });
      } catch (refundError: any) {
        if (refundError instanceof RefundError && refundError.code === 'REFUND_RECONCILIATION_REQUIRED') {
          return res.status(refundError.httpStatus).json({ success: false, error: {
            code: refundError.code, message: refundError.message,
          } });
        }
        const rollbackSet: Record<string, any> = { status: originalDisputeStatus };
        const rollbackUnset: Record<string, any> = {
          'dispute.refundPending': '',
          'dispute.refundRequestedAmount': '',
          'dispute.resolvedAt': '',
          'dispute.resolution': '',
          'dispute.resolvedBy': '',
        };
        if (isExtraCostsDispute) {
          if (originalExtraCostStatus !== undefined) rollbackSet.extraCostStatus = originalExtraCostStatus;
          else rollbackUnset.extraCostStatus = '';
          if (originalExtraCostTotal !== undefined) rollbackSet.extraCostTotal = originalExtraCostTotal;
          else rollbackUnset.extraCostTotal = '';
          if (originalAdminAdjustedAmount !== undefined) rollbackSet['dispute.adminAdjustedAmount'] = originalAdminAdjustedAmount;
          else rollbackUnset['dispute.adminAdjustedAmount'] = '';
        }
        if (sanitizedAttachments.length > 0) {
          if (originalResolutionAttachments !== undefined) rollbackSet['dispute.resolutionAttachments'] = originalResolutionAttachments;
          else rollbackUnset['dispute.resolutionAttachments'] = '';
        }
        if (originalScheduleFields) {
          for (const [field, value] of Object.entries(originalScheduleFields)) {
            if (value !== undefined && value !== null) rollbackSet[field] = value;
            else rollbackUnset[field] = '';
          }
        }
        await Booking.updateOne(
          { _id: resolvedBooking._id },
          {
            $set: rollbackSet,
            $unset: rollbackUnset,
            $push: {
              statusHistory: {
                status: originalDisputeStatus,
                timestamp: new Date(),
                updatedBy: adminUser._id,
                note: 'Refund failed during dispute resolution; dispute reopened',
              },
            },
          }
        ).catch((revertError) => console.error('Failed to revert dispute after refund failure:', revertError));
        const httpStatus = refundError instanceof RefundError ? refundError.httpStatus : 500;
        const message = refundError instanceof RefundError ? refundError.message : 'Refund failed during dispute resolution';
        return res.status(httpStatus).json({ success: false, error: { code: 'REFUND_FAILED', message } });
      }
      // These are reconciliation/side-effect failures after Stripe accepted the
      // refund. Keep the resolution and pending marker so a retry resumes it.
      try {
        // A partial cancellation is persisted as cancelled by the refund core.
        // Use that fresh status, payment and retained plan in the response and
        // subsequent invoice/calendar work, rather than the pre-refund copy.
        // This flow owns its resolved 'refunded' state. Only its partial
        // cancellation becomes cancelled; the generic refund core preserves
        // dispute-managed and completed lifecycle states.
        // C11-1: record the final status too, so the activity does not end
        // on the transient "Refunded" of a partial dispute refund.
        resolvedBooking = await Booking.findOneAndUpdate({
          _id: resolvedBooking._id, status: 'refunded', 'payment.status': 'partially_refunded',
        }, {
          $set: { status: 'cancelled' },
          $push: { statusHistory: {
            status: 'cancelled',
            timestamp: new Date(),
            updatedBy: adminUser._id,
            note: 'Partial dispute refund: booking cancelled with the remainder billable',
          } },
        }, { new: true })
          || await Booking.findById(resolvedBooking._id) || resolvedBooking;
        await Booking.updateOne(
          { _id: resolvedBooking._id },
          {
            $set: {
              'cancellation.cancelledBy': adminUser._id,
              'cancellation.cancelledAt': new Date(),
              'cancellation.reason': refundReason,
              'cancellation.refundAmount': refundResult.amount,
              // The admin resolution is already in the refund reason; the
              // invoice refund block adds the requester's description.
              ...(disputeRefundNote ? { 'cancellation.refundNote': disputeRefundNote } : {}),
            },
          }
        );
        try {
          // Partial dispute refunds keep the remainder billable: invoices are
          // generated from the remaining amount, and on a started booking only
          // future days are unplanned while past days stay blocked.
          if (resolvedBooking.payment?.status === 'partially_refunded'
            && leavesBillableRemainder(resolvedBooking.payment.totalWithVat ?? resolvedBooking.payment.amount, resolvedBooking.payment.refundAmount)) {
            if (isBookingStarted(resolvedBooking)) {
              pruneFutureResourcePlanDays(resolvedBooking);
              await Booking.updateOne(
                { _id: resolvedBooking._id },
                { $set: { resourcePlan: resolvedBooking.resourcePlan } },
              ).catch((pruneWriteError) => console.error('Failed to prune future planned days after dispute refund:', pruneWriteError));
              await retainPastBookingCalendar(resolvedBooking);
            }
            waitUntil(ensureRefundInvoices(String(resolvedBooking._id)));
            // Point 5 round 5: the rest of the professional's share is paid out.
            waitUntil(payOutPartialRefundRemainder(String(resolvedBooking._id)));
          } else {
            await releaseBookingCalendar(booking._id);
          }
        } catch (releaseError) {
          console.error('Dispute refunded but calendar reservation release failed:', releaseError);
        }

        await Booking.updateOne({ _id: resolvedBooking._id }, { $unset: {
          'dispute.refundPending': '', 'dispute.refundRequestedAmount': '',
        } });
      } catch (recordingError) {
        console.error('Dispute refund accepted; post-refund booking reconciliation is pending:', recordingError);
        waitUntil(ensureRefundInvoices(String(resolvedBooking._id)));
      }
    }
  } catch (error: any) {
    console.error('Error resolving dispute:', error);
    // A shared-calendar duplicate can appear between the pre-check and the
    // transaction (another writer takes the slot first). The transaction rolled
    // back, so this is a real, actionable conflict rather than a server error.
    const calendarConflict = error instanceof UserFacingError && error.status === 409;
    try {
      await auditLog({
        req,
        action: 'admin.disputes.resolve',
        targetType: 'Booking',
        targetId: param(req.params.bookingId),
        status: 'failure',
        statusCode: calendarConflict ? 409 : 500,
        errorMessage: error?.message || 'unknown',
      });
    } catch (auditError) {
      console.error('Audit log failed during dispute resolve failure:', auditError);
    }
    if (calendarConflict) {
      return res.status(409).json({
        success: false,
        error: {
          code: error.code || 'TEAM_CONFLICT',
          message: error.message,
        }
      });
    }
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: 'Failed to resolve dispute' }
    });
  }

  try {
    await auditLog({
      req,
      action: 'admin.disputes.resolve',
      targetType: 'Booking',
      targetId: resolvedBooking._id,
      details: {
        action,
        resolution,
        adjustedAmount: typeof adjustedAmount === 'number' ? adjustedAmount : undefined,
        finalExtraCostAmount,
        forceStatus: forceStatus || null,
        disputeType,
        resolutionAttachmentsCount: sanitizedAttachments.length,
        before: { status: originalDisputeStatus },
        after: { status: targetStatus },
      },
      status: 'success',
      statusCode: 200,
    });
  } catch (auditError) {
    console.error('Audit log failed after dispute resolve:', auditError);
  }

  // Post-resolution work runs after the response. Like the normal completion
  // path, it is registered with waitUntil: on Vercel, unregistered work is cut
  // off once the response is out, which left completions without invoices.
  // The setImmediate keeps it after the response, as before.
  waitUntil(new Promise<void>((resolveBackground) => setImmediate(() => {
    runPostResolutionWork().catch((backgroundError) => {
      console.error('Post-resolve background work failed:', backgroundError);
    }).finally(resolveBackground);
  })));

  return res.json({
    success: true,
    data: {
      message: `Dispute resolved: ${action}`,
      booking: resolvedBooking,
    }
  });

  async function runPostResolutionWork(): Promise<void> {
    if (targetStatus === COMPLETED_BOOKING_STATUS) {
      try {
        const transferResult = await captureAndTransferPayment(resolvedBooking._id.toString());
        if (!transferResult.success) {
          const paymentStatus = resolvedBooking.payment?.status ? String(resolvedBooking.payment.status) : '';
          if (paymentStatus !== 'completed' && paymentStatus !== 'captured') {
            console.error('Transfer failed during dispute resolution:', transferResult.error);
          }
        } else if (isExtraCostsDispute) {
          await transferResolvedExtraCostIfNeeded(resolvedBooking, finalExtraCostAmount);
        }
      } catch (e) {
        console.error('Post-resolve Stripe step failed:', e);
      }
      // An accepted or adjusted extra-cost dispute completes the booking
      // before the customer ever reached the extra-cost checkout. Prepare that
      // charge now (same amounts as the regular checkout, loyalty included),
      // so the invoices state it as due and the customer can pay it from the
      // booking page.
      if (isExtraCostsDispute && finalExtraCostAmount > 0) {
        try {
          const chargeable = await Booking.findById(resolvedBooking._id)
            .populate('customer')
            .populate('professional')
            .populate('project', 'professionalId title');
          if (chargeable && hasOutstandingResolvedExtraCost(chargeable)) {
            await prepareExtraCostPaymentIntent(chargeable);
            await notify({
              userId: String((chargeable.customer as any)?._id || chargeable.customer),
              eventKey: 'customer.completion_extra_payment_due',
              entityType: 'booking',
              entityId: String(chargeable._id),
              context: { bookingId: String(chargeable._id) },
            });
          }
        } catch (chargeError) {
          console.error('Failed to prepare the resolved extra-cost payment:', chargeError);
        }
      }
      // An admin-forced completion must leave the same FIX/SUP artifacts as
      // a customer-confirmed one, also when the capture/transfer above threw:
      // the invoices are built from the resolved booking, not the transfer.
      // Idempotent: existing invoices are kept.
      try {
        await ensureBookingInvoiceArtifacts(resolvedBooking._id.toString());
      } catch (invoiceError) {
        console.error(
          'Failed to generate booking invoice artifacts after dispute resolution:',
          invoiceError instanceof Error ? invoiceError.message : invoiceError,
        );
      }
    }

    const proId = await getProfessionalId(resolvedBooking).catch(() => null);

    if (targetStatus === COMPLETED_BOOKING_STATUS) {
      try {
        const bookingAmount = (resolvedBooking.payment?.amount || 0) + Math.max(0, finalExtraCostAmount);
        await processReferralCompletion(resolvedBooking.customer, resolvedBooking._id, bookingAmount);
      } catch (e) {
        console.error('Error processing referral completion:', e);
      }

      try {
        const bookingAmount = (resolvedBooking.payment?.amount || 0) + Math.max(0, finalExtraCostAmount);
        await updateUserLoyalty(String(resolvedBooking.customer), bookingAmount);
      } catch (e) {
        console.error('Error updating customer loyalty:', e);
      }

      try {
        if (proId) await updateProfessionalLevel(proId);
      } catch (e) {
        console.error('Error updating professional level:', e);
      }

      try {
        await awardBookingCompletionPoints(proId, resolvedBooking.customer, resolvedBooking._id);
      } catch (e) {
        console.error('Error awarding booking completion points:', e);
      }

      try {
        if (resolvedBooking.customer) {
          await notify({
            userId: String(resolvedBooking.customer),
            eventKey: 'customer.review_request',
            entityType: 'booking',
            entityId: String(resolvedBooking._id),
            context: { bookingId: String(resolvedBooking._id) },
          });
        }
        if (proId) {
          await notify({
            userId: proId,
            eventKey: 'professional.review_request',
            entityType: 'booking',
            entityId: String(resolvedBooking._id),
            context: { bookingId: String(resolvedBooking._id) },
          });
        }
      } catch (e) {
        console.error('Error sending review request notifications:', e);
      }
    }

    try {
      const [customerUser, professionalUser] = await Promise.all([
        User.findById(resolvedBooking.customer).select('_id email name').lean(),
        proId ? User.findById(proId).select('_id email name username businessInfo').lean() : null,
      ]);
      // The email shows the final amount to be paid (VAT, commission and
      // discount included), never the bare net delta or a platform percentage.
      // An uncomputable amount is omitted, never replaced by the bare net.
      let disputeFinalAmount: number | undefined;
      if (isExtraCostsDispute && typeof finalExtraCostAmount === 'number') {
        disputeFinalAmount = await resolveDisputeEmailAmount(
          resolvedBooking,
          Number(originalExtraCostTotalForEmail) || 0,
          finalExtraCostAmount,
        );
      } else {
        disputeFinalAmount = await resolveDisputeBookingFinalCharge(resolvedBooking);
      }
      const disputeContext = {
        bookingId: String(resolvedBooking._id),
        resolution,
        adjustedAmount: disputeFinalAmount,
        currency: (resolvedBooking as any).payment?.currency || 'EUR',
      };
      if (customerUser?._id) {
        await notify({
          userId: customerUser._id.toString(),
          eventKey: 'customer.dispute_resolved',
          entityType: 'booking',
          entityId: String(resolvedBooking._id),
          context: disputeContext,
        });
      }
      if (professionalUser?._id) {
        await notify({
          userId: professionalUser._id.toString(),
          eventKey: 'professional.dispute_resolved',
          entityType: 'booking',
          entityId: String(resolvedBooking._id),
          context: disputeContext,
        });
      }
    } catch (emailError: any) {
      console.error('Failed to notify dispute-resolved:', emailError?.message || emailError);
    }

    try {
      const participantIds = [resolvedBooking.customer, proId].filter(Boolean);
      if (participantIds.length > 0) {
        await Conversation.updateMany(
          {
            type: 'support',
            status: 'active',
            supportTargetUserId: { $in: participantIds },
          },
          { $set: { status: 'archived' } }
        );
      }
    } catch (e) {
      console.error('Failed to archive related support conversations:', e);
    }
  }
};

export const getDisputeAnalytics = async (req: Request, res: Response) => {
  try {
    // totalOpen / totalResolved / totalDisputes count booking disputes only,
    // with exactly the filters of the Open / Resolved / All list views, plus the
    // same counting-since baseline (open work is never excluded by it).
    // `counter` is the dispute-management counter (the nav badge): open booking
    // disputes + escalated refund requests + escalated warranty claims that came
    // in since the last reset. `escalations` are the open escalations (any age).
    const baseline = await resolveDashboardBaseline(req, 'disputes');
    const [
      totalOpen,
      totalResolved,
      totalDisputes,
      escalations,
      counter,
    ] = await Promise.all([
      Booking.countDocuments(withBaselineClause(buildDisputeFilter('open'), baseline.clause) as any),
      Booking.countDocuments(withBaselineClause(buildDisputeFilter('resolved'), baseline.clause) as any),
      Booking.countDocuments(withBaselineClause(buildDisputeFilter(), baseline.clause) as any),
      countDisputeEscalations(),
      countDisputeManagementWork(baseline.resetAtDate),
    ]);

    return res.json({
      success: true,
      data: {
        totalOpen,
        totalResolved,
        totalDisputes,
        escalations,
        counter: { ...counter, resetAt: baseline.resetAt },
        baseline: toBaselineInfo(baseline),
      }
    });
  } catch (error: any) {
    console.error('Error fetching dispute analytics:', error);
    return res.status(500).json({
      success: false,
      error: { code: 'SERVER_ERROR', message: 'Failed to fetch dispute analytics' }
    });
  }
};

export const uploadDisputeResolutionAttachment = async (req: Request, res: Response) => {
  try {
    const adminUser = (req as any).user || (req as any).admin;
    const adminId = adminUser?._id?.toString();
    if (!adminId) {
      return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }

    const files = (req.files as Express.Multer.File[]) || [];
    if (files.length === 0) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'No files uploaded' } });
    }
    if (files.length > 10) {
      return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'You can upload up to 10 files at once' } });
    }

    const uploaded: Array<{ url: string; key: string; fileName: string; mimeType: string; fileSize: number }> = [];
    try {
      for (const file of files) {
        const validation = file.mimetype.startsWith('image/')
          ? await validateImageFileBuffer(file)
          : file.mimetype.startsWith('video/')
          ? validateVideoFile(file)
          : validateFile(file);
        if (!validation.valid) {
          await Promise.all(uploaded.map((f) => deleteFromS3(f.key).catch(() => null)));
          return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: validation.error || 'Invalid file' } });
        }

        const fileName = generateFileName(file.originalname, adminId, 'dispute-resolutions');
        const result = await uploadToS3(file, fileName);
        uploaded.push({
          url: result.url,
          key: result.key,
          fileName: file.originalname,
          mimeType: file.mimetype,
          fileSize: file.size,
        });
      }
    } catch (uploadError) {
      await Promise.all(uploaded.map((f) => deleteFromS3(f.key).catch(() => null)));
      throw uploadError;
    }

    return res.json({ success: true, data: { files: uploaded } });
  } catch (error: any) {
    console.error('Failed to upload dispute resolution attachments:', error);
    return res.status(500).json({ success: false, error: { code: 'SERVER_ERROR', message: "We couldn't upload the attachments. Please try again." } });
  }
};
