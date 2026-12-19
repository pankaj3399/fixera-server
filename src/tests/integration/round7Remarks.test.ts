import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Round 7, card "Final Touches Part 3 follow-up", on real Mongo. The milestone
 * bookings are paid through the real checkout, confirm and work-status
 * handlers; Stripe and notifications are stand-ins, no provider is called.
 *
 * - A (Dec 16): the refund maximum of a milestone booking is the share of
 *   EVERY paid milestone, also one already paid out (a payout sent before the
 *   booking was completed); refunding it reverses that part of the payout.
 * - B (Dec 17, BK-2026-000164): the customer can confirm completion once all
 *   milestones are paid, also when a payout transfer fails; the payout is
 *   retried in the background.
 */

vi.hoisted(() => {
  process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_round7';
  process.env.STRIPE_PLATFORM_COMMISSION_PERCENT = '0';
});

const stripeMocks = vi.hoisted(() => ({
  intents: new Map<string, any>(),
  transferCreate: vi.fn(),
  transferReversal: vi.fn(),
  refundCreate: vi.fn(),
  constructEvent: vi.fn(),
  supplierVat: { rate: 21, reverseCharge: false } as { rate: number; reverseCharge: boolean },
}));

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));
vi.mock('../../services/stripe', () => ({
  stripe: {
    paymentIntents: {
      create: vi.fn(async (params: any) => {
        const id = `pi_${stripeMocks.intents.size + 1}`;
        const intent = { id, client_secret: `${id}_secret`, status: 'requires_payment_method', amount: params.amount,
          currency: params.currency, metadata: params.metadata, latest_charge: null };
        stripeMocks.intents.set(id, intent);
        return { ...intent };
      }),
      retrieve: vi.fn(async (id: string) => {
        const intent = stripeMocks.intents.get(id);
        if (!intent) throw Object.assign(new Error('No such payment_intent'), { code: 'resource_missing', statusCode: 404 });
        return { ...intent };
      }),
      cancel: vi.fn(async (id: string) => ({ id, status: 'canceled' })),
      update: vi.fn(),
      search: vi.fn(async () => ({ data: [...stripeMocks.intents.values()].filter((intent) => intent.status === 'succeeded') })),
    },
    charges: {
      retrieve: vi.fn(async (id: string) => {
        const intent = [...stripeMocks.intents.values()].find((candidate) => candidate.latest_charge === id);
        return { id, amount: intent?.amount, amount_refunded: 0, currency: 'eur',
          balance_transaction: { id: `txn_${id}`, amount: intent?.amount, currency: 'eur' } };
      }),
    },
    balanceTransactions: { retrieve: vi.fn() },
    transfers: { create: stripeMocks.transferCreate, createReversal: stripeMocks.transferReversal },
    refunds: { create: stripeMocks.refundCreate, list: vi.fn(async () => ({ data: [], has_more: false })) },
    webhooks: { constructEvent: stripeMocks.constructEvent },
  },
  STRIPE_CONFIG: {
    environment: 'test', defaultCurrency: 'EUR', supportedCurrencies: ['EUR'], commissionPercent: 0,
    webhookSecret: 'whsec_test', frontendUrl: 'http://localhost:3000',
  },
}));
vi.mock('../../utils/notifications/notify', () => ({ notify: vi.fn(async () => ({})), notifyAsync: vi.fn() }));
vi.mock('../../utils/notifications/bookingPaymentNotify', () => ({ notifyBookingPaymentConfirmed: vi.fn(async () => undefined) }));
vi.mock('../../utils/notifications/milestonePaymentDue', () => ({ notifyMilestonePaymentDue: vi.fn(async () => ({ notified: true })) }));
vi.mock('../../utils/notifications/notifyBookingCancelledAndRefunded', () => ({ notifyBookingCancelledAndRefunded: vi.fn() }));
vi.mock('../../services/invoiceArtifacts', () => ({
  CREDIT_GENERATION_CLAIM_TTL_MS: 900000,
  ensurePartialRefundCreditArtifacts: vi.fn(async () => 'generate'),
  ensureBookingInvoiceArtifacts: vi.fn(async () => undefined),
}));
const emailMocks = vi.hoisted(() => ({ reversalFailed: vi.fn(async () => true) }));
vi.mock('../../utils/emailService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/emailService')>();
  return { ...actual, sendPayoutReversalFailedAdminEmail: emailMocks.reversalFailed };
});
vi.mock('../../utils/supplierPayoutVat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/supplierPayoutVat')>();
  return { ...actual, resolveSupplierPayoutVatRate: async () => ({ ...stripeMocks.supplierVat }) };
});

import Booking from '../../models/booking';
import Payment from '../../models/payment';
import User from '../../models/user';
import PlatformSettings from '../../models/platformSettings';
import StripeEvent from '../../models/stripeEvent';
import CancellationRequest from '../../models/cancellationRequest';
import { confirmPayment, createPaymentIntent } from '../../handlers/Stripe/payment';
import { handleWebhook } from '../../handlers/Stripe/webhooks';
import { updateMilestoneWorkStatus } from '../../handlers/Quotation';
import { customerConfirmCompletion } from '../../handlers/Booking/completion';
import {
  customerRespondToCounterOffer,
  loadMaxRefundOffer,
  professionalRespondToCancellation,
} from '../../handlers/Booking/refundNegotiation';
import { retryPendingRefundInvoices } from '../../utils/refundFinalization';
import { finalizeBookingCompletion } from '../../utils/notifications/runCompletionAutoAccept';
import { getPayments } from '../../handlers/Admin/payments';

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = testUri && /test/i.test(testUri) ? describe : describe.skip;

const response = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; });
  res.json = vi.fn((body: any) => { res.body = body; return res; });
  res.send = vi.fn((body: any) => { res.body = body; return res; });
  return res;
};

const location = { type: 'Point', coordinates: [4.35, 50.85], address: 'Meidoorn 8', city: 'Mortsel', postalCode: '2640', country: 'BE' };
let customerId: Types.ObjectId;
let professionalId: Types.ObjectId;

const transferTypes = () => stripeMocks.transferCreate.mock.calls
  .map(([params]) => [params.metadata?.type, params.metadata?.milestoneIndex ?? null, params.amount]);

describeDb('round 7: Final Touches Part 3 follow-up (disposable Mongo)', () => {
  beforeAll(async () => {
    await mongoose.connect(testUri!, { dbName: `r7_remarks_${process.pid}_${Date.now().toString(36)}` });
    await Promise.all([Payment.syncIndexes(), StripeEvent.syncIndexes()]);
    await PlatformSettings.getCurrentConfig();
    await PlatformSettings.updateOne({}, { $set: { commissionPercent: 10 } });
    customerId = new Types.ObjectId();
    professionalId = new Types.ObjectId();
    await User.collection.insertMany([
      { _id: new Types.ObjectId(), role: 'admin', name: 'Admin', email: `a-${customerId}@r7.test` },
      { _id: customerId, role: 'customer', name: 'Farouk', email: `c-${customerId}@r7.test`, location },
      { _id: professionalId, role: 'professional', name: 'Janssen', email: `p-${professionalId}@r7.test`,
        stripe: { accountId: 'acct_r7', chargesEnabled: true, payoutsEnabled: true },
        businessInfo: { companyName: 'Janssen Electrical & Plumbing', country: 'BE', vatNumber: 'BE1001343569' } },
    ] as any[]);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    stripeMocks.intents.clear();
    stripeMocks.supplierVat = { rate: 21, reverseCharge: false };
    await Promise.all([
      Booking.collection.deleteMany({}), Payment.collection.deleteMany({}),
      StripeEvent.collection.deleteMany({}), CancellationRequest.collection.deleteMany({}),
    ]);
    let transfers = 0;
    stripeMocks.transferCreate.mockImplementation(async (params: any) => {
      transfers += 1;
      return { id: `tr_${transfers}`, destination_payment: `py_${transfers}`, amount: params.amount };
    });
    let refunds = 0;
    stripeMocks.refundCreate.mockImplementation(async (params: any) => {
      refunds += 1;
      return { id: `re_${refunds}`, amount: params.amount, status: 'succeeded', created: Math.floor(Date.now() / 1000) };
    });
    stripeMocks.transferReversal.mockImplementation(async (transferId: string, params: any) => ({ id: `trr_${transferId}`, amount: params.amount }));
  });

  // ── The real flow: three milestones of 500 (10 % fee, 21 % VAT: 665.50 charged, 605.00 share) ──
  const pay = async (id: Types.ObjectId, index: number) => {
    const created = await createPaymentIntent(String(id), String(customerId), 0, index);
    expect(created).toMatchObject({ success: true, milestoneIndex: index });
    const intent = stripeMocks.intents.get(created.paymentIntentId!);
    intent.status = 'succeeded';
    intent.latest_charge = `ch_${intent.id}`;
    const res = response();
    await confirmPayment({ user: { _id: customerId }, body: { bookingId: String(id), paymentIntentId: intent.id } } as any, res);
    expect(res.statusCode).toBe(200);
  };
  const work = async (id: Types.ObjectId, index: number, action: 'start' | 'complete') => {
    const res = response();
    await updateMilestoneWorkStatus({ user: { _id: professionalId, role: 'professional' },
      params: { bookingId: String(id), index: String(index) }, body: { action } } as any, res);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
  };
  /** Paid and worked up to `until`: 'in_progress' (Phase 2 started) or 'professional_completed'. */
  const seedPaidMilestones = async (until: 'in_progress' | 'professional_completed') => {
    const id = new Types.ObjectId();
    await Booking.collection.insertOne({
      _id: id, bookingNumber: `BK-R7-${String(id).slice(-6)}`, bookingType: 'professional',
      customer: customerId, professional: professionalId, location, status: 'booked',
      vatDecision: { action: 'standard_rate', country: 'BE', standardRate: 21, appliedRate: 21, reverseCharge: false },
      rfqData: { serviceType: 'Bathroom renovation', description: 'Bathroom' },
      quote: { amount: 1500, currency: 'EUR', description: 'Bathroom' },
      milestonePayments: [
        { title: 'Voorschot', amount: 500, dueCondition: 'on_start', order: 0, status: 'pending', workStatus: 'pending' },
        { title: 'Phase 1', amount: 500, dueCondition: 'on_milestone_start', order: 1, status: 'pending', workStatus: 'pending' },
        { title: 'Phase 2', amount: 500, dueCondition: 'on_milestone_start', order: 2, status: 'pending', workStatus: 'pending' },
      ],
      statusHistory: [], createdAt: new Date(), updatedAt: new Date(),
    } as any);
    await pay(id, 0);
    await work(id, 0, 'start');
    await work(id, 0, 'complete');
    await work(id, 1, 'start');
    await pay(id, 1);
    await work(id, 1, 'complete');
    await work(id, 2, 'start');
    await pay(id, 2);
    if (until === 'professional_completed') await work(id, 2, 'complete');
    const stored: any = await Booking.findById(id).lean();
    expect(stored.status).toBe(until);
    expect(stored.milestonePayments.map((milestone: any) => milestone.status)).toEqual(['paid', 'paid', 'paid']);
    return id;
  };
  const confirmCompletion = async (id: Types.ObjectId) => {
    const res = response();
    await customerConfirmCompletion({ user: { _id: customerId }, params: { bookingId: String(id) } } as any, res);
    return res;
  };

  // ── B ──────────────────────────────────────────────────────────────────────
  it('B: all milestones paid, the customer confirms completion and every milestone is paid out', async () => {
    const id = await seedPaidMilestones('professional_completed');
    const res = await confirmCompletion(id);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    const stored: any = await Booking.findById(id).lean();
    expect(stored.status).toBe('completed');
    expect(stored.payment.completionPayoutDue).toBeUndefined();
    expect(transferTypes()).toEqual([
      ['milestone_payout', '0', 60500], ['milestone_payout', '1', 60500], ['booking_completion_payout', null, 60500],
    ]);
  });

  it('B (BK-2026-000164): a failed milestone payout no longer blocks the confirmation; it is retried in the background', async () => {
    const id = await seedPaidMilestones('professional_completed');
    const insufficient = Object.assign(new Error('Your account has insufficient funds.'), { type: 'StripeInvalidRequestError', statusCode: 400 });
    stripeMocks.transferCreate.mockImplementation(async (params: any) => {
      if (params.metadata?.milestoneIndex === '1') throw insufficient;
      return { id: `tr_${params.metadata?.milestoneIndex ?? 'current'}`, destination_payment: 'py_1', amount: params.amount };
    });
    const res = await confirmCompletion(id);
    // Before: 400 "the transfer of an earlier milestone ... failed", the
    // booking went back to "awaiting confirmation" with the Voorschot already
    // paid out, and only an admin dispute could complete it.
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({ payoutPending: true });
    let stored: any = await Booking.findById(id).lean();
    expect(stored.status).toBe('completed');
    expect(stored.payment.completionPayoutDue).toBe(true);
    expect(stored.payment.payoutRetryAt).toBeTruthy();
    expect(stored.milestonePayments.map((milestone: any) => milestone.workStatus)).toEqual(['completed', 'completed', 'completed']);
    // The payment oversight shows why Phase 1 is not paid out.
    const failedRow: any = await Payment.findOne({ booking: id, milestoneIndex: 1 }).lean();
    expect(failedRow).toMatchObject({ transferStatus: 'failed' });
    expect(failedRow.transferFailureReason).toMatch(/insufficient funds/);

    // The background retry pays the rest once, never the Voorschot again.
    stripeMocks.transferCreate.mockImplementation(async (params: any) => (
      { id: `tr_${params.metadata?.milestoneIndex ?? 'current'}`, destination_payment: 'py_1', amount: params.amount }));
    vi.clearAllMocks();
    await retryPendingRefundInvoices(new Date(Date.now() + 2 * 24 * 60 * 60 * 1000));
    expect(transferTypes()).toEqual([['milestone_payout', '1', 60500], ['booking_completion_payout', null, 60500]]);
    stored = await Booking.findById(id).lean();
    expect(stored.payment.completionPayoutDue).toBeUndefined();
    expect(stored.payment).toMatchObject({ transferStatus: 'succeeded', stripeTransferId: 'tr_current' });
    const paidRow: any = await Payment.findOne({ booking: id, milestoneIndex: 1 }).lean();
    expect(paidRow).toMatchObject({ transferStatus: 'succeeded', stripeTransferId: 'tr_1' });
    expect(paidRow.transferFailureReason).toBeUndefined();
  });

  it('B: a checkout that is not paid still keeps the booking awaiting confirmation', async () => {
    const id = await seedPaidMilestones('professional_completed');
    await Booking.updateOne({ _id: id }, { $set: { 'payment.status': 'failed' } });
    const res = await confirmCompletion(id);
    expect(res.statusCode).toBe(400);
    const stored: any = await Booking.findById(id).lean();
    expect(stored.status).toBe('professional_completed');
    expect(stored.payment.completionPayoutDue).toBeUndefined();
  });

  // ── A ──────────────────────────────────────────────────────────────────────
  /** The Voorschot paid out by an earlier (reverted) completion attempt. */
  const payOutVoorschot = (id: Types.ObjectId) => Booking.updateOne({ _id: id }, { $set: {
    'milestonePayments.0.payoutTransferId': 'tr_m0', 'milestonePayments.0.payoutTransferAmount': 60500,
    'milestonePayments.0.payoutTransferCurrency': 'EUR', 'milestonePayments.0.payoutGross': 605,
    'milestonePayments.0.payoutVat': 105, 'milestonePayments.0.payoutTransferredAt': new Date(),
  } }).then(() => Payment.updateOne({ booking: id, milestoneIndex: 0 },
    { $set: { status: 'completed', stripeTransferId: 'tr_m0', transferStatus: 'succeeded', transferAmount: 60500 } }));

  const counterAndAccept = async (id: Types.ObjectId, amount: number) => {
    await CancellationRequest.create({ booking: id, requestedBy: customerId, requestedRole: 'customer', status: 'pending', reason: 'Change of plans' });
    const counter = response();
    await professionalRespondToCancellation({ user: { _id: professionalId }, params: { bookingId: String(id) },
      body: { decision: 'counter', amount } } as any, counter);
    expect(counter.statusCode, JSON.stringify(counter.body)).toBe(200);
    const accepted = response();
    await customerRespondToCounterOffer({ user: { _id: customerId }, params: { bookingId: String(id) }, body: { decision: 'accept' } } as any, accepted);
    expect(accepted.statusCode, JSON.stringify(accepted.body)).toBe(200);
    return accepted;
  };

  it('A: the refund maximum is the share of all three paid milestones (3 x 605.00)', async () => {
    const id = await seedPaidMilestones('in_progress');
    expect(await loadMaxRefundOffer(await Booking.findById(id))).toBe(1815);
  });

  it('A (Dec 16): a milestone already paid out still counts in the refund maximum', async () => {
    const id = await seedPaidMilestones('in_progress');
    await payOutVoorschot(id);
    // Before: 1210.00, only Phase 1 and Phase 2.
    expect(await loadMaxRefundOffer(await Booking.findById(id))).toBe(1815);
  });

  it('A: refunding into a paid-out milestone takes the same part of its payout back', async () => {
    const id = await seedPaidMilestones('in_progress');
    await payOutVoorschot(id);
    // 605 + 605 from Phase 2 and Phase 1, 290.00 from the Voorschot.
    const accepted = await counterAndAccept(id, 1500);
    expect(accepted.body.data).toMatchObject({ status: 'approved', refundAmount: 1500 });
    const refunds = stripeMocks.refundCreate.mock.calls.map(([params]) => [params.payment_intent, params.amount]);
    expect(refunds).toEqual([['pi_3', 60500], ['pi_2', 60500], ['pi_1', 29000]]);
    // 290.00 refunded is 239.67 of the 500.00 share: 47.93 % of the 605.00 payout.
    expect(stripeMocks.transferReversal.mock.calls.map(([transferId, params]) => [transferId, params.amount])).toEqual([['tr_m0', 29000]]);
    const stored: any = await Booking.findById(id).lean();
    expect(stored.milestonePayments[0]).toMatchObject({
      refundedAmount: 290, payoutTransferReversedAmount: 29000, payoutGross: 315, payoutVat: 54.67,
    });
    // A retry of the same request never reverses twice.
    const { refundEarlierMilestoneCharge } = await import('../../handlers/Stripe/payment');
    const request: any = await CancellationRequest.findOne({ booking: id }).lean();
    await refundEarlierMilestoneCharge(String(id), 0, 290, { operationKey: `refund-request-${request._id}` });
    expect(stripeMocks.transferReversal).toHaveBeenCalledTimes(1);
  });

  it('A: the partial-reversal webhook of that refund does not make the payout due again', async () => {
    const id = await seedPaidMilestones('in_progress');
    await payOutVoorschot(id);
    await counterAndAccept(id, 1500);
    stripeMocks.constructEvent.mockReturnValue({
      id: `evt_${new Types.ObjectId()}`, type: 'transfer.reversed', created: Math.floor(Date.now() / 1000),
      data: { object: { id: 'tr_m0', amount: 60500, amount_reversed: 29000, reversed: false, currency: 'eur',
        metadata: { bookingId: String(id), type: 'milestone_payout', milestoneIndex: '0' } } },
    });
    await handleWebhook({ headers: { 'stripe-signature': 'sig' }, body: Buffer.from('{}') } as any, response());
    const stored: any = await Booking.findById(id).lean();
    // Before: payoutReversedAt was set and the whole Voorschot was paid out again.
    expect(stored.milestonePayments[0].payoutReversedAt).toBeUndefined();
    expect((await Payment.findOne({ booking: id, milestoneIndex: 0 }).lean() as any).transferStatus).toBe('succeeded');
  });
  it('B: the automatic completion (after the waiting period) also keeps the completion when only a payout fails', async () => {
    const id = await seedPaidMilestones('professional_completed');
    stripeMocks.transferCreate.mockImplementation(async (params: any) => {
      if (params.metadata?.milestoneIndex === '1') throw Object.assign(new Error('Your account has insufficient funds.'), { statusCode: 400 });
      return { id: `tr_${params.metadata?.milestoneIndex ?? 'current'}`, destination_payment: 'py_1', amount: params.amount };
    });
    const result = await finalizeBookingCompletion({ bookingId: String(id), notifyAutoAccept: true });
    // Before: the booking went back to "awaiting confirmation" and every
    // daily run failed the same way.
    expect(result).toMatchObject({ ok: true });
    const stored: any = await Booking.findById(id).lean();
    expect(stored.status).toBe('completed');
    expect(stored.payment.completionPayoutDue).toBe(true);
    expect(stored.payment.payoutRetryAt).toBeTruthy();
  });

  it('A: a payout reversal Stripe refuses is recorded, shown in the payment oversight and emailed to the admin', async () => {
    const id = await seedPaidMilestones('in_progress');
    await payOutVoorschot(id);
    stripeMocks.transferReversal.mockRejectedValue(Object.assign(new Error('Insufficient funds in the destination account.'), { statusCode: 400 }));
    const accepted = await counterAndAccept(id, 1500);
    // The customer is refunded either way.
    expect(accepted.body.data).toMatchObject({ status: 'approved', refundAmount: 1500 });
    let stored: any = await Booking.findById(id).lean();
    // Before: only a server log line; nobody knew the professional kept it.
    expect(stored.milestonePayments[0].payoutReversalFailures).toEqual([
      expect.objectContaining({ amount: 29000, currency: 'EUR', reason: expect.stringMatching(/Insufficient funds/) }),
    ]);
    expect(stored.milestonePayments[0].payoutTransferReversedAmount ?? 0).toBe(0);
    expect(stored.milestonePayments[0].payoutGross).toBe(605);
    expect(emailMocks.reversalFailed).toHaveBeenCalledTimes(1);
    expect(emailMocks.reversalFailed).toHaveBeenCalledWith(expect.objectContaining({
      bookingId: String(id), milestoneIndex: 0, milestoneTitle: 'Voorschot', amount: 290, currency: 'EUR',
    }));

    const res = response();
    await getPayments({ query: {} } as any, res);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    const row = res.body.data.payments.find((payment: any) => payment.milestoneIndex === 0);
    expect(row.payoutReversalFailures).toEqual([expect.objectContaining({ amount: 290, currency: 'EUR' })]);

    // A retry of the refund that fails again neither duplicates the record nor re-alerts.
    const { refundEarlierMilestoneCharge } = await import('../../handlers/Stripe/payment');
    const request: any = await CancellationRequest.findOne({ booking: id }).lean();
    const key = `refund-request-${request._id}`;
    await refundEarlierMilestoneCharge(String(id), 0, 290, { operationKey: key });
    stored = await Booking.findById(id).lean();
    expect(stored.milestonePayments[0].payoutReversalFailures).toHaveLength(1);
    expect(emailMocks.reversalFailed).toHaveBeenCalledTimes(1);

    // Once the balance allows it, the retry reverses it and clears the record, once.
    stripeMocks.transferReversal.mockReset();
    stripeMocks.transferReversal.mockImplementation(async (transferId: string, params: any) => ({ id: `trr_${transferId}`, amount: params.amount }));
    await refundEarlierMilestoneCharge(String(id), 0, 290, { operationKey: key });
    await refundEarlierMilestoneCharge(String(id), 0, 290, { operationKey: key });
    expect(stripeMocks.transferReversal.mock.calls.map(([transferId, params]) => [transferId, params.amount])).toEqual([['tr_m0', 29000]]);
    stored = await Booking.findById(id).lean();
    expect(stored.milestonePayments[0]).toMatchObject({ payoutTransferReversedAmount: 29000, payoutGross: 315 });
    expect(stored.milestonePayments[0].payoutReversalFailures ?? []).toEqual([]);
    expect(stripeMocks.refundCreate).toHaveBeenCalledTimes(3);
  });
});
