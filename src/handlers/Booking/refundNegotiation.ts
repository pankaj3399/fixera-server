import { Request, Response } from 'express';
import { waitUntil } from '@vercel/functions';
import mongoose from 'mongoose';
import Booking from '../../models/booking';
import User from '../../models/user';
import CancellationRequest from '../../models/cancellationRequest';
import { clampRefundReason, executeRefund, refundEarlierMilestoneCharge, RefundError } from '../Stripe/payment';
import {
  loadMilestoneRefundCharges,
  milestoneRefundCharges,
  planMilestoneRefund,
  totalRefundable,
  type MilestoneRefundCharge,
} from '../../utils/milestoneRefunds';
import { acquireRefundLease, releaseRefundLease } from '../../utils/refundLease';
import { loadBasePaymentRows } from '../../utils/paymentRefundLedger';
import { summarizeBaseRefunds } from '../../utils/paymentRefunds';
import { isPreCompletionStatus } from '../../utils/refundFinalization';
import { getProfessionalDisplayName } from '../../utils/displayName';
import { params } from '../../utils/requestParams';
import { notifyBookingCancelledAndRefunded } from '../../utils/notifications/notifyBookingCancelledAndRefunded';
import { notify } from '../../utils/notifications/notify';
import { bookingForViewer } from '../../utils/invoiceVisibility';
import { withAnonymizationWriteFence } from '../../utils/support/accountGuard';
import {
  ensureRefundInvoices,
  isBookingStarted,
  leavesBillableRemainder,
  payOutEndedMilestoneBooking,
  payOutPartialRefundRemainder,
  retainPastBookingCalendar,
} from '../../utils/refundFinalization';

const REFUND_FINALIZED_BOOKING_STATUS = 'cancelled';


const roundOfferMoney = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;
const hasMilestones = (booking: any): boolean =>
  Array.isArray(booking?.milestonePayments) && booking.milestonePayments.length > 0;

/** Customer VAT rate (percent) of the current checkout; 0 under reverse charge. */
const customerVatRate = (payment: any): number => {
  if (!payment || payment.reverseCharge) return 0;
  const rate = Number(payment.vatRate);
  if (Number.isFinite(rate) && rate >= 0) return rate;
  const net = Number(payment.netAmount);
  const vat = Number(payment.vatAmount);
  return net > 0 && Number.isFinite(vat) && vat >= 0 ? (vat / net) * 100 : 0;
};

/** A net professional amount with the customer's VAT on it. */
const withCustomerVat = (net: number, rate: number): number => roundOfferMoney(Math.max(0, net) * (1 + rate / 100));

/**
 * Cash already refunded on the current checkout's charge, counted as
 * executeRefund counts it: every booking AND extra-cost refund on the base
 * intent, plus the booking aggregate beyond the recorded facts. Extra-cost
 * refunds reduce what the charge can still return, never the professional
 * share (that deduction stays payment.refundAmount).
 */
export const chargeRefundedTotal = async (booking: any): Promise<number> => {
  const payment = booking?.payment;
  const aggregate = Number(payment?.refundAmount) || 0;
  if (!booking?._id || !payment?.stripePaymentIntentId) return roundOfferMoney(aggregate);
  const summary = summarizeBaseRefunds(await loadBasePaymentRows(booking, payment.stripePaymentIntentId));
  const residual = Math.max(0, roundOfferMoney(aggregate - summary.bookingTotal));
  return roundOfferMoney(summary.allTotal + residual);
};

/** Cash still refundable on the current checkout's charge. */
const refundableOnCurrentCharge = (payment: any, chargeRefunded?: number): number => {
  const total = Number(payment?.totalWithVat ?? payment?.amount) || 0;
  const refunded = chargeRefunded ?? (Number(payment?.refundAmount) || 0);
  return roundOfferMoney(Math.max(0, total - refunded));
};

/**
 * Highest refund a professional may offer (Point 5 round 5, QA1 F3, round 6
 * F). The offer is the CASH the customer gets back, incl. VAT, and covers
 * only the professional's share (the Fixtract fee and its VAT are never
 * refunded):
 * - milestone booking: the professional share incl. VAT of every PAID
 *   milestone, completed or not, each up to what is left of its own charge
 *   (see utils/milestoneRefunds). Unpaid milestones are not refundable.
 *   `charges` is the loaded list; without it an earlier milestone counts at
 *   its plan amount;
 * - otherwise: the professional price plus its VAT, minus earlier refunds,
 *   and never more than is still refundable on the charge.
 * Under reverse charge (VAT 0) this is the professional price (BK-150: 375).
 */
export const maxRefundOffer = (booking: any, chargeRefunded?: number, charges?: MilestoneRefundCharge[]): number => {
  const payment = booking?.payment;
  if (hasMilestones(booking)) return milestoneRefundableCash(booking, chargeRefunded, charges);
  const rate = customerVatRate(payment);
  const share = Number(payment?.professionalPayout);
  const shareWithVat = Number.isFinite(share) && share > 0
    ? withCustomerVat(share, rate)
    : Number(payment?.totalWithVat ?? payment?.amount) || 0;
  const left = Math.max(0, shareWithVat - (Number(payment?.refundAmount) || 0));
  return roundOfferMoney(Math.min(left, refundableOnCurrentCharge(payment, chargeRefunded)));
};

/** Cash a refund request can return on a milestone booking (round 6 F: every paid milestone). */
export const milestoneRefundableCash = (booking: any, chargeRefunded?: number, charges?: MilestoneRefundCharge[]): number =>
  totalRefundable(charges || milestoneRefundCharges(booking, refundableOnCurrentCharge(booking?.payment, chargeRefunded),
    Array.isArray(booking?.paymentDiscountLedger) ? booking.paymentDiscountLedger : undefined));

/** The highest offer with each paid milestone read from its own recorded charge. */
export const loadMaxRefundOffer = async (booking: any): Promise<number> => {
  const chargeRefunded = await chargeRefundedTotal(booking);
  if (!hasMilestones(booking)) return maxRefundOffer(booking, chargeRefunded);
  const charges = await loadMilestoneRefundCharges(booking, refundableOnCurrentCharge(booking.payment, chargeRefunded));
  return maxRefundOffer(booking, chargeRefunded, charges);
};

/** True when another milestone than the current checkout was paid (and not refunded). */
const hasOtherPaidMilestone = (booking: any): boolean =>
  (booking.milestonePayments || []).some((milestone: any, index: number) =>
    index !== booking.payment?.milestoneIndex && milestone?.status === 'paid');

const getUserId = (req: Request): string | undefined =>
  (req as any).user?._id ? String((req as any).user._id) : undefined;

const loadActiveCustomerRequest = async (bookingId: string) =>
  CancellationRequest.findOne({
    booking: bookingId,
    requestedRole: 'customer',
    status: { $in: ['pending', 'negotiating', 'escalated'] },
  });

const finalizeRefund = async (
  booking: any,
  request: any,
  amount: number | undefined,
  reason: string,
  actorId?: string
): Promise<{ ok: true; refundAmount: number } | { ok: false; status: number; message: string; code?: string }> => {
  if (request.status === 'approved' || request.refundedAt) {
    return { ok: true, refundAmount: request.refundAmount || 0 };
  }

  // Refund reasons embed the requester's description (up to 1000 chars);
  // the booking stores at most 500 (see clampRefundReason).
  reason = clampRefundReason(reason) || 'Refund request approved';
  const operationKey = `refund-request-${String(request._id)}`;
  // Point 5 round 5 / QA1 F3 / round 6 F: the offer is cash incl. VAT. On a
  // milestone booking it covers every PAID milestone, completed or not (its
  // professional share incl. VAT, so Fixtract keeps its fee), each refunded
  // on its own charge; unpaid milestones are not refundable and are simply
  // not charged anymore once the booking ends. An Approve (no amount)
  // refunds the full maximum.
  const milestoneBooking = hasMilestones(booking);

  const claimed = await CancellationRequest.findOneAndUpdate(
    { _id: request._id, status: { $in: ['pending', 'negotiating'] } },
    { $set: { status: 'processing' } }
  );
  if (!claimed) {
    return { ok: false, status: 409, message: 'This refund request is already being processed' };
  }
  const releaseClaim = () => CancellationRequest.updateOne(
    { _id: request._id, status: 'processing' },
    { $set: { status: claimed.status } }
  ).catch(() => null);
  const leaseHolder = `request:${String(request._id)}`;
  // Always release the lease before the claim: a retry that claims the
  // request again uses the same holder, and must keep its own lease.
  const releaseLease = () => releaseRefundLease(booking._id, leaseHolder);
  let cashAmount: number | undefined = amount;
  let refundPlan: Array<{ index: number; amount: number; current: boolean }> = [];
  if (milestoneBooking) {
    // CodeRabbit round 5: a milestone completed while this refund runs must
    // not be refunded. The lease is taken on the booking before the amount is
    // read, and milestone completion saves only while no lease is live, so
    // the amount below always sees every completion (see utils/refundLease).
    try {
      const lease = await acquireRefundLease(booking._id, leaseHolder);
      const fresh = lease === 'held' ? await Booking.findById(booking._id) : null;
      if (!fresh) {
        if (lease === 'held') await releaseLease();
        await releaseClaim();
        return lease === 'payout_in_flight'
          ? { ok: false, status: 409, code: 'REFUND_RECONCILIATION_REQUIRED', message: 'A payout transfer of this payment has no confirmed outcome yet. Retry the payout before refunding.' }
          : { ok: false, status: 409, message: 'Another refund of this booking is being processed. Try again in a moment.' };
      }
      booking = fresh;
      const chargeRefunded = await chargeRefundedTotal(booking);
      const charges = await loadMilestoneRefundCharges(booking, refundableOnCurrentCharge(booking.payment, chargeRefunded));
      const maximum = totalRefundable(charges);
      cashAmount = amount !== undefined ? roundOfferMoney(Math.min(Number(amount) || 0, maximum)) : maximum;
      refundPlan = planMilestoneRefund(charges, Number(cashAmount) || 0)
        .map((part) => ({ index: part.index, amount: part.amount, current: part.isCurrent }));
      // A previous attempt of this request refunded on the provider and saved
      // the booking, then failed later: the caps above are already reduced by
      // that refund (possibly to 0). Replay the attempt's own split so every
      // charge reconciles its provider refund instead of being skipped.
      const priorAttempt = Number((claimed as any).refundCashAttempt);
      const priorPlan: any[] = Array.isArray((claimed as any).refundCashPlan) ? (claimed as any).refundCashPlan : [];
      const started = booking.payment?.refundOperationKey === operationKey
        || (booking.milestonePayments || []).some((milestone: any, index: number) =>
          (milestone?.refundOperationKeys || []).includes(`${operationKey}-m${index}`));
      if (started && priorAttempt > 0) {
        cashAmount = priorAttempt;
        if (priorPlan.length) {
          refundPlan = priorPlan.map((part: any) => ({ index: Number(part.index), amount: Number(part.amount), current: Boolean(part.current) }));
        } else {
          // Before round 6 the whole attempt went to the current checkout.
          refundPlan = [{ index: Number(booking.payment?.milestoneIndex), amount: priorAttempt, current: true }];
        }
      } else if (Number(cashAmount) > 0) {
        await CancellationRequest.updateOne({ _id: request._id }, { $set: { refundCashAttempt: cashAmount, refundCashPlan: refundPlan } });
      }
    } catch (error) {
      await releaseLease();
      await releaseClaim();
      throw error;
    }
  }
  // Refunding the whole current checkout while completed milestones stay
  // paid is still a partial refund of the booking (they are invoiced and
  // paid out).
  const keepPartial = milestoneBooking && hasOtherPaidMilestone(booking);
  // No cash goes back: nothing moves at the provider, so the request and the
  // booking are committed together below (or not at all).
  const zeroCash = milestoneBooking && !(Number(cashAmount) > 0);
  let result: { amount: number; refundId: string; refundSource: string };
  // Cash refunded on the current checkout's charge.
  let currentRefunded = 0;
  try {
    // One provider operation per request and charge: a retry after a failure
    // that happened once Stripe had already refunded reconciles that refund
    // instead of issuing a second one.
    if (zeroCash) {
      result = { amount: 0, refundId: '', refundSource: 'platform' };
    } else if (!milestoneBooking) {
      result = await executeRefund(String(booking._id), { amount: cashAmount, reason, actorId, operationKey });
      currentRefunded = result.amount;
    } else {
      // Round 6 F: the current checkout first, then each earlier milestone
      // on its own charge.
      let refunded = 0;
      let refundId = '';
      const currentPart = refundPlan.find((part) => part.current);
      if (currentPart && currentPart.amount > 0) {
        const current = await executeRefund(String(booking._id), {
          amount: currentPart.amount, reason, actorId, operationKey, leaseHolder,
          ...(keepPartial || refundPlan.length > 1 ? { keepPartial: true } : {}),
        });
        currentRefunded = current.amount;
        refunded += current.amount;
        refundId = current.refundId;
      }
      for (const part of refundPlan.filter((candidate) => !candidate.current && candidate.amount > 0)) {
        const earlier = await refundEarlierMilestoneCharge(String(booking._id), part.index, part.amount, { operationKey, reason, actorId });
        refunded += earlier.amount;
        refundId = refundId || earlier.refundId;
      }
      result = { amount: roundOfferMoney(refunded), refundId, refundSource: 'platform' };
    }
  } catch (error: any) {
    await releaseLease();
    await releaseClaim();
    if (error instanceof RefundError) {
      return { ok: false, status: error.httpStatus, message: error.message, code: error.code };
    }
    throw error;
  }

  const resolvedBy = actorId && mongoose.Types.ObjectId.isValid(String(actorId))
    ? new mongoose.Types.ObjectId(String(actorId))
    : undefined;
  // executeRefund may have pruned the plan and closed the booking. Do not
  // save the pre-refund instance over those recorded lifecycle facts.
  const refundedBooking = await Booking.findById(booking._id);
  if (refundedBooking) booking = refundedBooking;
  request.status = 'approved';
  request.resolvedAt = new Date();
  if (resolvedBy) request.resolvedBy = resolvedBy;
  request.refundAmount = result.amount;
  request.refundedAt = new Date();
  // The provider refund has already settled. Recording it must not depend on
  // either party's account state: a fence rejection here would leave a real
  // refund unrecorded and unretryable (the claim filter rejects a re-run).
  if (!zeroCash) await request.save();

  booking.status = isPreCompletionStatus(booking.status)
    ? REFUND_FINALIZED_BOOKING_STATUS
    : booking.status;
  // The invoice refund block shows the negotiated note (else the requester's
  // description) under the refund reason; see resolveInvoiceRefundDescription.
  const refundNote = [request.professionalNote, request.reason]
    .find((note): note is string => typeof note === 'string' && note.trim().length > 0);
  booking.cancellation = {
    cancelledBy: request.requestedBy,
    reason,
    cancelledAt: new Date(),
    refundAmount: result.amount,
    ...(refundNote ? { refundNote: refundNote.trim().slice(0, 1000) } : {}),
  } as any;
  booking.statusHistory = booking.statusHistory || [];
  booking.statusHistory.push({
    status: booking.status,
    timestamp: new Date(),
    updatedBy: resolvedBy || request.requestedBy,
    note: `Refund issued (${result.amount}) — ${reason}`.slice(0, 500),
  });
  const partialRemainder = booking.payment?.status === 'partially_refunded'
    && (leavesBillableRemainder(booking.payment.totalWithVat ?? booking.payment.amount, booking.payment.refundAmount)
      || (milestoneBooking && keepPartial));
  // Nothing went back on the current checkout: the paid milestones that are
  // left are paid out (each net of its own refund).
  const endedMilestonePayout = !partialRemainder && milestoneBooking && !(currentRefunded > 0);
  // Durable marker: the paid milestones stay owed until they are paid out
  // (retried by the daily job), also when the current checkout is unpaid.
  if (endedMilestonePayout && booking.payment) booking.payment.milestonePayoutDue = true;
  if (milestoneBooking) booking.refundLease = undefined;
  if (zeroCash) {
    // CodeRabbit round 5: approval, cancellation and payout marker in one
    // transaction. A failure leaves the request retryable (claim released)
    // instead of approved with the booking still open and no payout marker.
    // connection.transaction retries transient errors and resets both
    // documents between attempts, so a retry saves them again in full.
    try {
      await mongoose.connection.transaction(async (session) => {
        await request.save({ session });
        await booking.save({ session });
      });
    } catch (error) {
      await releaseLease();
      await releaseClaim();
      throw error;
    }
  } else {
    // Same reason as the request save above: the money has moved already.
    await booking.save();
  }

  // A partial refund keeps the remainder billable. When no invoice exists
  // yet it is generated net of the refund; when the booking was already
  // invoiced a partial credit note is issued instead (never a second one).
  // On a started booking only future days are unplanned while past days stay
  // blocked. Best-effort: the refund above already succeeded, so these steps
  // must not fail the response.
  if (partialRemainder) {
    // Money has settled: invoice routing must survive calendar failures and
    // account removal fences. executeRefund already pruned and saved the plan.
    // Registered with waitUntil so a serverless runtime finishes it after
    // the response, as the completion invoices do.
    waitUntil(ensureRefundInvoices(String(booking._id)));
    // Point 5 round 5: the professional is paid the rest of their share.
    waitUntil(payOutPartialRefundRemainder(String(booking._id)));
    try {
      if (isBookingStarted(booking)) await retainPastBookingCalendar(booking);
    } catch (sideEffectError) {
      console.error('Partial-refund calendar retention failed:', sideEffectError);
    }
  } else if (endedMilestonePayout) {
    // Nothing paid was refundable (only completed or unpaid milestones):
    // the booking ends and the professional is paid for the paid milestones.
    // Round 6 F: refunds of earlier milestones on an invoiced booking get
    // their credit notes, like any partial refund.
    if (Number(result.amount) > 0) waitUntil(ensureRefundInvoices(String(booking._id)));
    waitUntil(payOutEndedMilestoneBooking(String(booking._id)));
    try {
      if (isBookingStarted(booking)) await retainPastBookingCalendar(booking);
    } catch (sideEffectError) {
      console.error('Milestone refund calendar retention failed:', sideEffectError);
    }
  }

  return { ok: true, refundAmount: result.amount };
};

const escalateRequest = async (
  request: any,
  reason: 'rejected' | 'refused' | 'no_response'
) => {
  request.status = 'escalated';
  request.escalatedAt = new Date();
  request.escalationReason = reason;
  await withAnonymizationWriteFence([request.requestedBy], async (session) => {
    await request.save(session ? { session } : undefined);
  });

  try {
    const booking = await Booking.findById(request.booking);
    if (booking && (booking.status === 'booked' || booking.status === 'in_progress')) {
      booking.statusBeforeDispute = booking.status;
      booking.status = 'dispute';
      booking.statusHistory = booking.statusHistory || [];
      booking.statusHistory.push({
        status: 'dispute',
        timestamp: new Date(),
        updatedBy: request.requestedBy,
        note: `Refund dispute escalated (${reason})`,
      } as any);
      await withAnonymizationWriteFence([request.requestedBy], async (session) => {
        await booking.save(session ? { session } : undefined);
      });
    }
  } catch (err) {
    console.error('Failed to set booking status to dispute on refund escalation:', err);
  }
};

export const listProfessionalRefundRequests = async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, msg: 'Authentication required' });
    }

    const bookingIds = await Booking.find({ professional: userId }).distinct('_id');
    if (bookingIds.length === 0) {
      return res.json({ success: true, data: { requests: [] } });
    }

    const requests = await CancellationRequest.find({
      booking: { $in: bookingIds },
      requestedRole: 'customer',
      status: { $in: ['pending', 'negotiating'] },
    })
      .populate({ path: 'booking', select: 'bookingNumber status payment project milestonePayments', populate: { path: 'project', select: 'title' } })
      .populate('requestedBy', 'name email')
      .sort({ createdAt: -1 })
      .lean();

    const visibleRequests = await Promise.all(requests.map(async (request: any) =>
      request?.booking && typeof request.booking === 'object'
        // QA1 F3: the highest offer (cash incl. VAT) the backend accepts,
        // so the dashboard form validates the same maximum as the booking page.
        ? {
          ...request,
          maxCounterOffer: await loadMaxRefundOffer(request.booking),
          booking: bookingForViewer(request.booking, 'professional'),
        }
        : request
    ));

    return res.json({ success: true, data: { requests: visibleRequests } });
  } catch (error: any) {
    console.error('listProfessionalRefundRequests error:', error);
    return res.status(500).json({ success: false, msg: 'Failed to load refund requests' });
  }
};

export const getBookingCancellationRequest = async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    const { bookingId } = params(req.params);
    if (!userId) return res.status(401).json({ success: false, msg: 'Authentication required' });
    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
      return res.status(400).json({ success: false, msg: 'Invalid booking id' });
    }

    const booking = await Booking.findById(bookingId).select('customer professional milestonePayments payment.professionalPayout payment.amount payment.refundAmount payment.totalWithVat payment.netAmount payment.vatAmount payment.vatRate payment.reverseCharge payment.milestoneIndex payment.status payment.stripePaymentIntentId');
    if (!booking) return res.status(404).json({ success: false, msg: 'Booking not found' });
    const isParty =
      booking.customer?.toString() === userId || booking.professional?.toString() === userId;
    if (!isParty) return res.status(403).json({ success: false, msg: 'Not authorized' });

    const request = await CancellationRequest.findOne({ booking: bookingId })
      .sort({ createdAt: -1 })
      .lean();
    const isProfessional = booking.professional?.toString() === userId;
    return res.json({
      success: true,
      data: {
        request: request || null,
        // Only the professional makes the offer; the customer never sees the
        // professional's share.
        ...(isProfessional ? { maxCounterOffer: await loadMaxRefundOffer(booking) } : {}),
      },
    });
  } catch (error: any) {
    console.error('getBookingCancellationRequest error:', error);
    return res.status(500).json({ success: false, msg: 'Failed to load cancellation request' });
  }
};

export const professionalRespondToCancellation = async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    const { bookingId } = params(req.params);
    const { decision, amount, note } = req.body || {};
    if (!userId) return res.status(401).json({ success: false, msg: 'Authentication required' });
    if (!['approve', 'counter', 'reject'].includes(decision)) {
      return res.status(400).json({ success: false, msg: 'decision must be approve, counter, or reject' });
    }
    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
      return res.status(400).json({ success: false, msg: 'Invalid booking id' });
    }

    const booking = await Booking.findById(bookingId);
    if (!booking) return res.status(404).json({ success: false, msg: 'Booking not found' });
    if (booking.professional?.toString() !== userId) {
      return res.status(403).json({ success: false, msg: 'Only the assigned professional can respond' });
    }

    const request = await loadActiveCustomerRequest(bookingId);
    if (!request || request.status !== 'pending') {
      return res.status(400).json({ success: false, msg: 'No pending refund request awaiting your response' });
    }

    const maxOffer = await loadMaxRefundOffer(booking);
    request.professionalRespondedAt = new Date();
    request.professionalRespondedBy = new mongoose.Types.ObjectId(userId);
    request.professionalNote = typeof note === 'string' ? note.trim().slice(0, 1000) : undefined;

    const [customerUser, professionalUser] = await Promise.all([
      User.findById(booking.customer).select('_id name').lean(),
      User.findById(booking.professional).select('_id name businessInfo username').lean(),
    ]);

    if (decision === 'approve') {
      request.professionalDecision = 'approved';
      const result = await finalizeRefund(booking, request, undefined, `Professional approved full refund: ${request.reason}`, getUserId(req));
      if (!result.ok) {
        return res.status(result.status).json({ success: false, msg: result.message, code: result.code });
      }
      try {
        notifyBookingCancelledAndRefunded({
          bookingId: String(booking._id),
          reason: request.reason,
          cancelledBy: 'professional',
          customerUser,
          professionalUser,
          refundAmount: result.refundAmount,
          currency: booking.payment?.currency || 'EUR',
          isPartialRefund: false,
        });
      } catch (e) { console.error('refund notify failed', e); }
      return res.json({ success: true, data: { status: 'approved', refundAmount: result.refundAmount } });
    }

    if (decision === 'counter') {
      const counter = Number(amount);
      if (!Number.isFinite(counter) || counter < 1 || counter > maxOffer + 0.001) {
        return res.status(400).json({
          success: false,
          code: 'COUNTER_OFFER_OUT_OF_RANGE',
          msg: `Counter-offer must be between 1 and ${maxOffer.toFixed(2)}`,
          data: { maxCounterOffer: maxOffer },
        });
      }
      request.professionalDecision = 'counter';
      request.counterOfferAmount = Math.round(counter * 100) / 100;
      request.status = 'negotiating';
      await withAnonymizationWriteFence([request.requestedBy, userId], async (session) => {
        await request.save(session ? { session } : undefined);
      });
      try {
        if (customerUser?._id) {
          await notify({
            userId: customerUser._id.toString(),
            actorId: userId,
            eventKey: 'customer.refund_counter_offer',
            entityType: 'booking',
            entityId: String(booking._id),
            context: {
              bookingId: String(booking._id),
              professionalName: getProfessionalDisplayName(professionalUser),
              refundAmount: request.counterOfferAmount,
              responseNote: request.professionalNote,
              currency: booking.payment?.currency || 'EUR',
            },
          });
        }
      } catch (e) { console.error('counter-offer notify failed', e); }
      return res.json({ success: true, data: { status: 'negotiating', counterOfferAmount: request.counterOfferAmount } });
    }

    // reject
    request.professionalDecision = 'rejected';
    await escalateRequest(request, 'rejected');
    try {
      if (customerUser?._id) {
        await notify({
          userId: customerUser._id.toString(),
          actorId: userId,
          eventKey: 'customer.refund_escalated',
          entityType: 'booking',
          entityId: String(booking._id),
          context: {
            bookingId: String(booking._id),
            escalationReason: 'rejected',
          },
        });
      }
      if (professionalUser?._id) {
        await notify({
          userId: professionalUser._id.toString(),
          actorId: userId,
          eventKey: 'professional.refund_escalated',
          entityType: 'booking',
          entityId: String(booking._id),
          context: {
            bookingId: String(booking._id),
            escalationReason: 'rejected',
          },
        });
      }
    } catch (e) { console.error('escalation notify failed', e); }
    return res.json({ success: true, data: { status: 'escalated', escalationReason: 'rejected' } });
  } catch (error: any) {
    console.error('professionalRespondToCancellation error:', error);
    return res.status(500).json({ success: false, msg: 'Failed to respond to refund request' });
  }
};

export const customerRespondToCounterOffer = async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    const { bookingId } = params(req.params);
    const { decision } = req.body || {};
    if (!userId) return res.status(401).json({ success: false, msg: 'Authentication required' });
    if (!['accept', 'refuse'].includes(decision)) {
      return res.status(400).json({ success: false, msg: 'decision must be accept or refuse' });
    }
    if (!mongoose.Types.ObjectId.isValid(bookingId)) {
      return res.status(400).json({ success: false, msg: 'Invalid booking id' });
    }

    const booking = await Booking.findById(bookingId);
    if (!booking) return res.status(404).json({ success: false, msg: 'Booking not found' });
    if (booking.customer?.toString() !== userId) {
      return res.status(403).json({ success: false, msg: 'Only the customer can respond to the counter-offer' });
    }

    const request = await loadActiveCustomerRequest(bookingId);
    if (!request || request.status !== 'negotiating' || request.counterOfferAmount == null) {
      return res.status(400).json({ success: false, msg: 'No counter-offer awaiting your response' });
    }

    request.customerRespondedAt = new Date();
    request.customerRespondedBy = new mongoose.Types.ObjectId(userId);

    if (decision === 'accept') {
      request.customerDecision = 'accepted';
      const result = await finalizeRefund(booking, request, request.counterOfferAmount, `Customer accepted negotiated refund: ${request.reason}`, getUserId(req));
      if (!result.ok) {
        return res.status(result.status).json({ success: false, msg: result.message, code: result.code });
      }
      try {
        const customerUser = await User.findById(booking.customer).select('_id name').lean();
        const professionalUser = await User.findById(booking.professional).select('_id name businessInfo username').lean();
        // Prefer totalWithVat when present; never default a missing amount to 0
        // (that would mark positive refunds as full refunds in customer copy).
        const rawBookingTotal = booking.payment?.totalWithVat ?? booking.payment?.amount;
        const bookingPrice =
          typeof rawBookingTotal === 'number' && Number.isFinite(rawBookingTotal) && rawBookingTotal > 0
            ? rawBookingTotal
            : null;
        const isPartialRefund =
          bookingPrice == null
            ? true
            : result.refundAmount < bookingPrice;
        notifyBookingCancelledAndRefunded({
          bookingId: String(booking._id),
          reason: request.reason,
          cancelledBy: 'customer',
          customerUser,
          professionalUser,
          refundAmount: result.refundAmount,
          currency: booking.payment?.currency || 'EUR',
          isPartialRefund,
        });
      } catch (e) { console.error('refund notify failed', e); }
      return res.json({ success: true, data: { status: 'approved', refundAmount: result.refundAmount } });
    }

    // refuse → escalate to admin
    request.customerDecision = 'refused';
    await escalateRequest(request, 'refused');
    try {
      const customerUser = await User.findById(booking.customer).select('_id').lean();
      const professionalUser = await User.findById(booking.professional).select('_id').lean();
      if (customerUser?._id) {
        await notify({
          userId: customerUser._id.toString(),
          actorId: userId,
          eventKey: 'customer.refund_escalated',
          entityType: 'booking',
          entityId: String(booking._id),
          context: {
            bookingId: String(booking._id),
            escalationReason: 'refused',
          },
        });
      }
      if (professionalUser?._id) {
        await notify({
          userId: professionalUser._id.toString(),
          actorId: userId,
          eventKey: 'professional.refund_escalated',
          entityType: 'booking',
          entityId: String(booking._id),
          context: {
            bookingId: String(booking._id),
            escalationReason: 'refused',
          },
        });
      }
    } catch (e) { console.error('escalation notify failed', e); }
    return res.json({ success: true, data: { status: 'escalated', escalationReason: 'refused' } });
  } catch (error: any) {
    console.error('customerRespondToCounterOffer error:', error);
    return res.status(500).json({ success: false, msg: 'Failed to respond to counter-offer' });
  }
};
