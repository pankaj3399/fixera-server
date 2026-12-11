import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Round 5, QA1 staging failures of the partial-refund work, on real Mongo.
 * Stripe and notifications are stand-ins; no provider is called.
 *
 * - F1: the remainder payout after a partial refund is checked against what
 *   is LEFT of the charge (its refunds deducted), not its original amount; a
 *   payout above it is funded from the platform balance; converted amounts
 *   are rounded down so a cent can never go over.
 * - F2: a failed remainder payout keeps "partially_refunded", the daily retry
 *   finds it again, and the admin can release it.
 * - F3: the refund offer is cash incl. VAT, capped at the professional's
 *   share incl. VAT (direct booking: 21 % VAT case; milestones: the QA1
 *   example; reverse charge: BK-150 unchanged).
 * - N6: a reopened milestone's never-paid PaymentIntent is cancelled.
 */

vi.hoisted(() => {
  process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_round5_qa1';
  process.env.STRIPE_PLATFORM_COMMISSION_PERCENT = '0';
});

const stripeMocks = vi.hoisted(() => ({
  intentRetrieve: vi.fn(),
  intentCancel: vi.fn(),
  chargeRetrieve: vi.fn(),
  balanceRetrieve: vi.fn(),
  transferCreate: vi.fn(),
  refundCreate: vi.fn(),
  refundList: vi.fn(),
  constructEvent: vi.fn(),
  supplierVat: { rate: 0, reverseCharge: true } as { rate: number; reverseCharge: boolean },
}));

vi.mock('../../services/stripe', () => ({
  stripe: {
    paymentIntents: { create: vi.fn(), retrieve: stripeMocks.intentRetrieve, cancel: stripeMocks.intentCancel, update: vi.fn(),
      // Stripe's search (round 6 E: without it nothing is reopened).
      search: vi.fn(async () => ({ data: [] })) },
    charges: { retrieve: stripeMocks.chargeRetrieve },
    balanceTransactions: { retrieve: stripeMocks.balanceRetrieve },
    transfers: { create: stripeMocks.transferCreate, createReversal: vi.fn() },
    refunds: { create: stripeMocks.refundCreate, list: stripeMocks.refundList },
    webhooks: { constructEvent: stripeMocks.constructEvent },
  },
  STRIPE_CONFIG: {
    environment: 'test',
    defaultCurrency: 'EUR',
    supportedCurrencies: ['EUR', 'USD', 'GBP', 'CAD', 'AUD'],
    commissionPercent: 0,
    webhookSecret: 'whsec_test',
    frontendUrl: 'http://localhost:3000',
  },
}));
vi.mock('../../utils/notifications/notify', () => ({ notify: vi.fn(async () => ({})), notifyAsync: vi.fn() }));
vi.mock('../../utils/notifications/bookingPaymentNotify', () => ({ notifyBookingPaymentConfirmed: vi.fn(async () => undefined) }));
vi.mock('../../utils/notifications/notifyBookingCancelledAndRefunded', () => ({ notifyBookingCancelledAndRefunded: vi.fn() }));
vi.mock('../../services/invoiceArtifacts', () => ({
  CREDIT_GENERATION_CLAIM_TTL_MS: 900000,
  ensurePartialRefundCreditArtifacts: vi.fn(async () => 'generate'),
  // Like the real one once both documents exist.
  ensureBookingInvoiceArtifacts: vi.fn(async () => ({ invoiceNumber: 'FIX-2026-000001', supplierInvoiceNumber: 'SUP-2026-000001' })),
}));
vi.mock('../../utils/supplierPayoutVat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/supplierPayoutVat')>();
  return { ...actual, resolveSupplierPayoutVatRate: async () => ({ ...stripeMocks.supplierVat }) };
});

import Booking from '../../models/booking';
import Payment from '../../models/payment';
import User from '../../models/user';
import PlatformSettings from '../../models/platformSettings';
import CancellationRequest from '../../models/cancellationRequest';
import { captureAndTransferPayment } from '../../handlers/Stripe/payment';
import { chargeRefundedTotal } from '../../handlers/Booking/refundNegotiation';
import { capturePayment } from '../../handlers/Admin/payments';
import { payOutPartialRefundRemainder, retryPendingRefundInvoices } from '../../utils/refundFinalization';
import { reconcileMilestonePayments } from '../../utils/milestonePaymentReconcile';
import { handleWebhook } from '../../handlers/Stripe/webhooks';
import StripeEvent from '../../models/stripeEvent';
import { ensureBookingInvoiceArtifacts, ensurePartialRefundCreditArtifacts } from '../../services/invoiceArtifacts';
import {
  customerRespondToCounterOffer,
  loadMaxRefundOffer,
  maxRefundOffer,
  professionalRespondToCancellation,
} from '../../handlers/Booking/refundNegotiation';

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = testUri && /test/i.test(testUri) ? describe : describe.skip;

const response = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; });
  res.json = vi.fn((body: any) => { res.body = body; return res; });
  return res;
};

const location = { type: 'Point', coordinates: [4.35, 50.85], address: 'Meidoorn 8', city: 'Mortsel', postalCode: '2640', country: 'BE' };

/** A charge as Stripe returns it with its balance transaction expanded. */
const stripeCharge = (id: string, opts: { amount: number; settled?: number; settledCurrency?: string; refunded?: number }) => ({
  id,
  amount: opts.amount,
  amount_refunded: opts.refunded || 0,
  currency: 'eur',
  balance_transaction: { id: `txn_${id}`, amount: opts.settled ?? opts.amount, currency: opts.settledCurrency || 'eur' },
});

let customerId: Types.ObjectId;
let professionalId: Types.ObjectId;
/** Refunds per charge id, as `stripe.refunds.list({ charge })` lists them. */
let chargeRefunds: Record<string, any[]> = {};
let charges: Record<string, any> = {};

const insertBooking = async (doc: Record<string, any>) => {
  const id = new Types.ObjectId();
  await Booking.collection.insertOne({
    _id: id,
    bookingNumber: `BK-QA1-${String(id).slice(-6)}`,
    bookingType: 'professional',
    customer: customerId,
    professional: professionalId,
    location,
    vatDecision: { action: 'standard_rate', country: 'BE', standardRate: 21, appliedRate: 21, reverseCharge: false },
    rfqData: { serviceType: 'Kitchen works', description: 'QA r5 kitchen works' },
    createdAt: new Date(),
    updatedAt: new Date(),
    ...doc,
  } as any);
  return id;
};

const paymentRow = (bookingId: Types.ObjectId, fields: Record<string, any>) => Payment.collection.insertOne({
  booking: bookingId, customer: customerId, professional: professionalId, milestoneIndex: null, currency: 'EUR', method: 'card',
  ...fields,
} as any);

/**
 * BK-2026-000085 on staging: €1,815 charged (1500 + 21 %, 0 % commission),
 * settled as $1,965.30, €500 refunded ($541.41). The professional (21 %
 * VAT) is owed 1500 - 413.22 = 1086.78 + 21 % = €1,315.00.
 */
const seedBk085 = async (overrides: Record<string, any> = {}) => {
  stripeMocks.supplierVat = { rate: 21, reverseCharge: false };
  const id = await insertBooking({
    status: 'cancelled',
    quote: { amount: 1500, currency: 'EUR', description: 'QA r5 kitchen works' },
    payment: {
      status: 'partially_refunded', currency: 'EUR', stripePaymentIntentId: 'pi_85', stripeChargeId: 'ch_85',
      amount: 1500, netAmount: 1500, vatAmount: 315, vatRate: 21, totalWithVat: 1815, reverseCharge: false,
      platformCommission: 0, professionalPayout: 1500, transferStatus: 'pending',
      refundAmount: 500, refundedAt: new Date(Date.now() - 60 * 60 * 1000), refundReason: 'Customer accepted negotiated refund',
      discount: { totalDiscount: 0, originalAmount: 1500 },
      ...overrides,
    },
  });
  await paymentRow(id, {
    status: overrides.status || 'partially_refunded', stripePaymentIntentId: 'pi_85', stripeChargeId: 'ch_85',
    amount: 1500, netAmount: 1500, vatAmount: 315, vatRate: 21, totalWithVat: 1815, reverseCharge: false,
    platformCommission: 0, professionalPayout: 1500, transferStatus: overrides.transferStatus || 'pending',
    refunds: [{ amount: 500, netAmount: 413.22, vatAmount: 86.78, kind: 'booking', refundId: 're_85', status: 'succeeded', refundedAt: new Date() }],
  });
  charges.ch_85 = stripeCharge('ch_85', { amount: 181500, settled: 196530, settledCurrency: 'usd', refunded: 50000 });
  chargeRefunds.ch_85 = [{ id: 're_85', amount: 50000, status: 'succeeded', balance_transaction: { id: 'txn_re_85', amount: -54141, currency: 'usd' } }];
  return id;
};

/**
 * BK-2026-000084 on staging (EUR settlement for readability): €1,724.25
 * charged (1425 after the Gold discount of 75, + 21 %), €500 refunded, so
 * €1,224.25 is left; the professional is owed 1500 - 413.22 + 21 % = €1,315.
 */
const seedBk084 = async () => {
  stripeMocks.supplierVat = { rate: 21, reverseCharge: false };
  const id = await insertBooking({
    status: 'cancelled',
    quote: { amount: 1500, currency: 'EUR', description: 'QA r5 kitchen works' },
    payment: {
      status: 'partially_refunded', currency: 'EUR', stripePaymentIntentId: 'pi_84', stripeChargeId: 'ch_84',
      amount: 1425, netAmount: 1425, vatAmount: 299.25, vatRate: 21, totalWithVat: 1724.25, reverseCharge: false,
      platformCommission: 0, professionalPayout: 1500, transferStatus: 'pending',
      refundAmount: 500, refundedAt: new Date(Date.now() - 60 * 60 * 1000), refundReason: 'Customer accepted negotiated refund',
      discount: { loyaltyAmount: 75, totalDiscount: 75, originalAmount: 1500 },
    },
  });
  await paymentRow(id, {
    status: 'partially_refunded', stripePaymentIntentId: 'pi_84', stripeChargeId: 'ch_84',
    amount: 1425, netAmount: 1425, vatAmount: 299.25, vatRate: 21, totalWithVat: 1724.25, reverseCharge: false,
    platformCommission: 0, professionalPayout: 1500, transferStatus: 'pending',
    refunds: [{ amount: 500, netAmount: 413.22, vatAmount: 86.78, kind: 'booking', refundId: 're_84', status: 'succeeded', refundedAt: new Date() }],
  });
  charges.ch_84 = stripeCharge('ch_84', { amount: 172425, refunded: 50000 });
  chargeRefunds.ch_84 = [{ id: 're_84', amount: 50000, status: 'succeeded', balance_transaction: { amount: -50000, currency: 'eur' } }];
  return id;
};

/** BK-150 of the client: reverse charge, Gold loyalty, 375 for the professional. */
const seedBk150 = async () => {
  const id = await insertBooking({
    status: 'in_progress',
    quote: { amount: 375, currency: 'EUR', description: 'Paint the Interior Walls at a Fixed Price' },
    vatDecision: { action: 'standard_rate', country: 'BE', standardRate: 21, appliedRate: 0, reverseCharge: true },
    payment: {
      status: 'authorized', currency: 'EUR', stripePaymentIntentId: 'pi_bk150', stripeChargeId: 'ch_bk150',
      amount: 410.68, netAmount: 410.68, vatAmount: 0, vatRate: 0, totalWithVat: 410.68, reverseCharge: true,
      platformCommission: 35.68, professionalPayout: 375, transferStatus: 'pending',
      discount: { loyaltyAmount: 8.38, totalDiscount: 8.38, originalAmount: 419.06 },
    },
  });
  await paymentRow(id, {
    status: 'authorized', stripePaymentIntentId: 'pi_bk150', stripeChargeId: 'ch_bk150',
    amount: 410.68, netAmount: 410.68, vatAmount: 0, vatRate: 0, totalWithVat: 410.68, reverseCharge: true,
    platformCommission: 35.68, professionalPayout: 375, transferStatus: 'pending', refunds: [],
  });
  charges.ch_bk150 = stripeCharge('ch_bk150', { amount: 41068 });
  return id;
};

const counterAndAccept = async (id: Types.ObjectId, amount: number) => {
  await CancellationRequest.create({ booking: id, requestedBy: customerId, requestedRole: 'customer', status: 'pending', reason: 'QA r5 change of plans' });
  const counter = response();
  await professionalRespondToCancellation({ user: { _id: professionalId }, params: { bookingId: String(id) }, body: { decision: 'counter', amount } } as any, counter);
  const accepted = response();
  if (counter.statusCode === 200) {
    await customerRespondToCounterOffer({ user: { _id: customerId }, params: { bookingId: String(id) }, body: { decision: 'accept' } } as any, accepted);
  }
  return { counter, accepted };
};

describeDb('round 5 QA1: partial refund payouts and refund offers (disposable Mongo)', () => {
  beforeAll(async () => {
    await mongoose.connect(testUri!, { dbName: `r5_qa1_${process.pid}_${Date.now().toString(36)}` });
    await Promise.all([Payment.syncIndexes(), StripeEvent.syncIndexes()]);
    await PlatformSettings.getCurrentConfig();
    await PlatformSettings.updateOne({}, { $set: { commissionPercent: 0 } });
    customerId = new Types.ObjectId();
    professionalId = new Types.ObjectId();
    await User.collection.insertMany([
      { _id: customerId, role: 'customer', name: 'QA r5 Customer', email: `c-${customerId}@qa1.test`, location },
      { _id: professionalId, role: 'professional', name: 'Sophie', email: `p-${professionalId}@qa1.test`,
        stripe: { accountId: 'acct_qa1', chargesEnabled: true, payoutsEnabled: true },
        businessInfo: { companyName: 'Sophie Renovations', country: 'BE', vatNumber: 'BE1001343569' } },
    ] as any[]);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    stripeMocks.supplierVat = { rate: 0, reverseCharge: true };
    chargeRefunds = {};
    charges = {};
    await Promise.all([Booking.collection.deleteMany({}), Payment.collection.deleteMany({}), CancellationRequest.collection.deleteMany({})]);
    let transfers = 0;
    stripeMocks.transferCreate.mockImplementation(async (params: any) => {
      transfers += 1;
      return { id: `tr_${transfers}`, destination_payment: `py_${transfers}`, amount: params.amount };
    });
    stripeMocks.chargeRetrieve.mockImplementation(async (id: string) => {
      if (!charges[id]) throw new Error(`unknown charge ${id}`);
      return charges[id];
    });
    stripeMocks.refundList.mockImplementation(async (params: any) => ({
      data: params?.charge ? chargeRefunds[params.charge] || [] : [],
      has_more: false,
    }));
    let refunds = 0;
    stripeMocks.refundCreate.mockImplementation(async (params: any) => {
      refunds += 1;
      return { id: `re_${refunds}`, amount: params.amount, status: 'succeeded', created: Math.floor(Date.now() / 1000) };
    });
    stripeMocks.intentCancel.mockImplementation(async (id: string) => ({ id, status: 'canceled' }));
  });

  // ── F1 ─────────────────────────────────────────────────────────────────────
  it('F1: a remainder payout above what is left of the refunded charge takes only the rest from the platform balance', async () => {
    const id = await seedBk084();
    await payOutPartialRefundRemainder(String(id));
    expect(stripeMocks.refundList).toHaveBeenCalledWith(expect.objectContaining({ charge: 'ch_84' }));
    // 1315.00 > 1724.25 - 500 = 1224.25 left (the loyalty discount is
    // platform-funded). Before: compared with the original 1724.25 and sent
    // with source_transaction, which Stripe rejected.
    // Round 6 A: the whole 1315.00 then went to the platform balance, which
    // fails without available funds. The charge now funds its 1224.25 and
    // only 90.75 comes from the platform balance.
    expect(stripeMocks.transferCreate).toHaveBeenCalledTimes(2);
    const [topUp] = stripeMocks.transferCreate.mock.calls[0];
    const [params] = stripeMocks.transferCreate.mock.calls[1];
    expect(topUp).toMatchObject({ amount: 9075, currency: 'eur', destination: 'acct_qa1' });
    expect(topUp.source_transaction).toBeUndefined();
    expect(params).toMatchObject({ amount: 122425, currency: 'eur', destination: 'acct_qa1', source_transaction: 'ch_84' });
    const stored: any = await Booking.findById(id).lean();
    expect(stored.payment).toMatchObject({ status: 'partially_refunded', transferStatus: 'succeeded', transferAmount: 122425,
      balanceTopUpAmount: 9075, payoutTransferredGross: 1315 });
    // N4: the record carries the adjusted payout next to the original one.
    const row: any = await Payment.findOne({ booking: id }).lean();
    expect(row).toMatchObject({ status: 'partially_refunded', professionalPayout: 1500, professionalPayoutAfterRefund: 1086.78,
      transferAmount: 122425, balanceTopUpAmount: 9075 });
  });

  it('F1: BK-085: the converted payout is rounded down and fits exactly in what is left of the charge', async () => {
    const id = await seedBk085();
    await payOutPartialRefundRemainder(String(id));
    // 196530 x 1315 / 1815 = 142389.50. Math.round gave 142390, one cent
    // more than the 196530 - 54141 = 142389 left after the refund.
    expect(stripeMocks.transferCreate.mock.calls[0][0]).toMatchObject({ amount: 142389, currency: 'usd', source_transaction: 'ch_85' });
  });

  it('F1: a payout that still fits in the refunded charge stays tied to it', async () => {
    const id = await seedBk150();
    await Booking.updateOne({ _id: id }, { $set: {
      status: 'cancelled', 'payment.status': 'partially_refunded', 'payment.refundAmount': 250,
      'payment.refundedAt': new Date(Date.now() - 60 * 60 * 1000),
    } });
    await Payment.updateOne({ booking: id }, { $set: { status: 'partially_refunded',
      refunds: [{ amount: 250, kind: 'booking', refundId: 're_bk150', status: 'succeeded', refundedAt: new Date() }] } });
    charges.ch_bk150 = stripeCharge('ch_bk150', { amount: 41068, refunded: 25000 });
    chargeRefunds.ch_bk150 = [{ id: 're_bk150', amount: 25000, status: 'succeeded', balance_transaction: { amount: -25000 } }];
    await payOutPartialRefundRemainder(String(id));
    // 41068 - 25000 = 16068 left; 12500 fits.
    expect(stripeMocks.transferCreate.mock.calls[0][0]).toMatchObject({ amount: 12500, currency: 'eur', source_transaction: 'ch_bk150' });
  });

  it('F1: without a refund balance transaction the refund is converted at the charge rate, rounded up', async () => {
    const id = await seedBk085();
    // The refund has no balance transaction yet: 50000 x 196530 / 181500 =
    // 54140.77 -> 54141 refunded (never under-counted), 142389 left.
    chargeRefunds.ch_85 = [{ id: 're_85', amount: 50000, status: 'pending', balance_transaction: null }];
    await payOutPartialRefundRemainder(String(id));
    expect(stripeMocks.transferCreate.mock.calls[0][0]).toMatchObject({ amount: 142389, source_transaction: 'ch_85' });

    // With one more cent refunded than the payout leaves room for, it moves
    // to the platform balance instead of being rejected.
    await Booking.collection.deleteMany({});
    await Payment.collection.deleteMany({});
    vi.clearAllMocks();
    stripeMocks.transferCreate.mockResolvedValue({ id: 'tr_x', destination_payment: 'py_x' });
    stripeMocks.chargeRetrieve.mockImplementation(async (chargeId: string) => charges[chargeId]);
    stripeMocks.refundList.mockImplementation(async (params: any) => ({ data: chargeRefunds[params.charge] || [], has_more: false }));
    const second = await seedBk085();
    charges.ch_85 = stripeCharge('ch_85', { amount: 181500, settled: 196530, settledCurrency: 'usd', refunded: 50001 });
    chargeRefunds.ch_85 = [{ id: 're_85', amount: 50001, status: 'pending', balance_transaction: null }];
    await payOutPartialRefundRemainder(String(second));
    expect(stripeMocks.transferCreate.mock.calls[0][0].source_transaction).toBeUndefined();
  });

  it('F1: a payout converted to the settlement currency is rounded down, never a cent over', async () => {
    const id = await insertBooking({
      status: 'completed',
      quote: { amount: 100, currency: 'EUR', description: 'QA r5 kitchen works' },
      payment: {
        status: 'authorized', currency: 'EUR', stripePaymentIntentId: 'pi_fx', stripeChargeId: 'ch_fx',
        amount: 100, netAmount: 100, vatAmount: 21, vatRate: 21, totalWithVat: 121, reverseCharge: false,
        platformCommission: 0, professionalPayout: 100, transferStatus: 'pending', discount: { totalDiscount: 0, originalAmount: 100 },
      },
    });
    charges.ch_fx = stripeCharge('ch_fx', { amount: 12100, settled: 13001, settledCurrency: 'usd' });
    expect(await captureAndTransferPayment(String(id))).toMatchObject({ success: true });
    // 13001 x 100 / 121 = 10744.63: 10744, not 10745 (Math.round).
    expect(stripeMocks.transferCreate.mock.calls[0][0]).toMatchObject({ amount: 10744, currency: 'usd', source_transaction: 'ch_fx' });
  });

  // ── F2 ─────────────────────────────────────────────────────────────────────
  it('F2: a failed remainder payout stays partially refunded and the daily retry pays it', async () => {
    const id = await seedBk085();
    stripeMocks.transferCreate.mockRejectedValueOnce(Object.assign(new Error('Your account has insufficient funds'), { type: 'StripeInvalidRequestError' }));
    await payOutPartialRefundRemainder(String(id));
    let stored: any = await Booking.findById(id).lean();
    // Before: status "completed", which the retry never selects.
    expect(stored.payment).toMatchObject({ status: 'partially_refunded', transferStatus: 'failed' });
    let row: any = await Payment.findOne({ booking: id }).lean();
    expect(row).toMatchObject({ status: 'partially_refunded', transferStatus: 'failed' });
    // CodeRabbit round 5: a failed payout waits for its backoff, so failing
    // bookings cannot fill every bounded batch of the daily retry.
    expect(stored.payment.payoutRetryCount).toBe(1);
    expect(new Date(stored.payment.payoutRetryAt).getTime()).toBeGreaterThan(Date.now() + 10 * 60 * 1000);
    await retryPendingRefundInvoices(new Date());
    expect(stripeMocks.transferCreate).toHaveBeenCalledTimes(1);

    await retryPendingRefundInvoices(new Date(Date.now() + 16 * 60 * 1000));
    expect(stripeMocks.transferCreate).toHaveBeenCalledTimes(2);
    stored = await Booking.findById(id).lean();
    expect(stored.payment).toMatchObject({ status: 'partially_refunded', transferStatus: 'succeeded', transferAmount: 142389 });
    row = await Payment.findOne({ booking: id }).lean();
    expect(row).toMatchObject({ status: 'partially_refunded', transferStatus: 'succeeded' });
    expect(stored.payment.payoutRetryAt).toBeUndefined();
    // Paid: the next run leaves it alone.
    await retryPendingRefundInvoices(new Date(Date.now() + 16 * 60 * 1000));
    expect(stripeMocks.transferCreate).toHaveBeenCalledTimes(2);
  });

  it('F2: the admin "Retry Payout Transfer" works for a partially refunded payment, also one left "completed" by the old code', async () => {
    // BK-2026-000084/85 on staging: the old failure branch wrote "completed".
    const id = await seedBk085({ status: 'completed', transferStatus: 'failed', transferAttempt: 1 });
    const row: any = await Payment.findOne({ booking: id }).lean();
    const res = response();
    await capturePayment({ params: { paymentId: String(row._id) }, user: { _id: new Types.ObjectId(), role: 'admin' } } as any, res);
    expect(res.statusCode).toBe(200);
    expect(stripeMocks.transferCreate.mock.calls[0][0]).toMatchObject({ amount: 142389 });
    const stored: any = await Booking.findById(id).lean();
    // The refund is visible again on the record.
    expect(stored.payment).toMatchObject({ status: 'partially_refunded', transferStatus: 'succeeded' });

    // A partially refunded payment whose remainder was never attempted.
    await Booking.collection.deleteMany({});
    await Payment.collection.deleteMany({});
    const pendingId = await seedBk085();
    const pendingRow: any = await Payment.findOne({ booking: pendingId }).lean();
    const pendingRes = response();
    await capturePayment({ params: { paymentId: String(pendingRow._id) }, user: { _id: new Types.ObjectId(), role: 'admin' } } as any, pendingRes);
    expect(pendingRes.statusCode).toBe(200);
  });

  // ── F3 ─────────────────────────────────────────────────────────────────────
  const seedDirect21 = async () => {
    // 10 % commission, 21 % VAT: professional 1500, customer 1650 + 346.50 = 1996.50.
    const id = await insertBooking({
      status: 'in_progress',
      quote: { amount: 1500, currency: 'EUR', description: 'QA r5 kitchen works' },
      payment: {
        status: 'authorized', currency: 'EUR', stripePaymentIntentId: 'pi_d21', stripeChargeId: 'ch_d21',
        amount: 1650, netAmount: 1650, vatAmount: 346.5, vatRate: 21, totalWithVat: 1996.5, reverseCharge: false,
        platformCommission: 150, professionalPayout: 1500, transferStatus: 'pending', discount: { totalDiscount: 0, originalAmount: 1650 },
      },
    });
    await paymentRow(id, {
      status: 'authorized', stripePaymentIntentId: 'pi_d21', stripeChargeId: 'ch_d21',
      amount: 1650, netAmount: 1650, vatAmount: 346.5, vatRate: 21, totalWithVat: 1996.5, reverseCharge: false,
      platformCommission: 150, professionalPayout: 1500, transferStatus: 'pending', refunds: [],
    });
    charges.ch_d21 = stripeCharge('ch_d21', { amount: 199650 });
    return id;
  };

  it('F3: a direct booking with 21 % VAT offers at most the professional share incl. VAT and refunds that cash', async () => {
    const id = await seedDirect21();
    // Before: 1500 (net) was offered and refunded as 1500 cash, leaving the
    // professional 260.33 + VAT of an offer meant to refund their full share.
    expect(maxRefundOffer(await Booking.findById(id))).toBe(1815);
    const tooHigh = await counterAndAccept(id, 1815.01);
    expect(tooHigh.counter.statusCode).toBe(400);
    expect(tooHigh.counter.body.data.maxCounterOffer).toBe(1815);
    await CancellationRequest.deleteMany({});

    charges.ch_d21 = stripeCharge('ch_d21', { amount: 199650, refunded: 181500 });
    const { counter, accepted } = await counterAndAccept(id, 1815);
    expect(counter.statusCode).toBe(200);
    expect(accepted.statusCode).toBe(200);
    expect(stripeMocks.refundCreate.mock.calls[0][0]).toMatchObject({ payment_intent: 'pi_d21', amount: 181500 });
    await vi.waitFor(async () => {
      const stored: any = await Booking.findById(id).lean();
      expect(stored.payment.transferStatus).toBe('succeeded');
    });
    const stored: any = await Booking.findById(id).lean();
    // Fixtract keeps its fee and the fee's VAT: 1996.50 - 1815 = 181.50.
    expect(stored).toMatchObject({ status: 'cancelled', payment: { status: 'partially_refunded', refundAmount: 1815, transferAmount: 0 } });
    expect(stripeMocks.transferCreate).not.toHaveBeenCalled();
  });

  it('F3: a smaller direct offer leaves the professional the rest of their share (SUP total = transfer)', async () => {
    const id = await seedDirect21();
    charges.ch_d21 = stripeCharge('ch_d21', { amount: 199650, refunded: 121000 });
    chargeRefunds.ch_d21 = [{ id: 're_1', amount: 121000, status: 'succeeded', balance_transaction: { amount: -121000 } }];
    const { accepted } = await counterAndAccept(id, 1210);
    expect(accepted.statusCode).toBe(200);
    expect(stripeMocks.refundCreate.mock.calls[0][0].amount).toBe(121000);
    await vi.waitFor(() => expect(stripeMocks.transferCreate).toHaveBeenCalledTimes(1));
    // Refund net 1210 x 1650 / 1996.50 = 1000; the professional keeps 500
    // (reverse-charge supplier, no VAT), paid from what is left of the charge.
    expect(stripeMocks.transferCreate.mock.calls[0][0]).toMatchObject({ amount: 50000, source_transaction: 'ch_d21' });
  });

  const seedQa1Milestones = async () => {
    stripeMocks.supplierVat = { rate: 21, reverseCharge: false };
    const id = await insertBooking({
      status: 'in_progress',
      quote: { amount: 900, currency: 'EUR', description: 'QA r5 kitchen works' },
      milestonePayments: [
        { title: 'Voorschot', amount: 200, order: 0, dueCondition: 'on_start', status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' },
        { title: 'Phase 1', amount: 300, order: 1, dueCondition: 'on_milestone_start', status: 'paid', workStatus: 'in_progress', paidStripePaymentIntentId: 'pi_p1' },
        { title: 'Phase 2', amount: 400, order: 2, dueCondition: 'on_milestone_start', status: 'pending', workStatus: 'pending' },
      ],
      payment: {
        status: 'authorized', currency: 'EUR', milestoneIndex: 1, stripePaymentIntentId: 'pi_p1', stripeChargeId: 'ch_p1',
        amount: 300, netAmount: 300, vatAmount: 63, vatRate: 21, totalWithVat: 363, reverseCharge: false,
        platformCommission: 0, professionalPayout: 300, transferStatus: 'pending', discount: { totalDiscount: 0, originalAmount: 300 },
      },
    });
    await paymentRow(id, { milestoneIndex: 0, status: 'authorized', stripePaymentIntentId: 'pi_v0', stripeChargeId: 'ch_v0',
      amount: 200, netAmount: 200, vatAmount: 42, vatRate: 21, totalWithVat: 242, platformCommission: 0, professionalPayout: 200, refunds: [] });
    await paymentRow(id, { milestoneIndex: 1, status: 'authorized', stripePaymentIntentId: 'pi_p1', stripeChargeId: 'ch_p1',
      amount: 300, netAmount: 300, vatAmount: 63, vatRate: 21, totalWithVat: 363, platformCommission: 0, professionalPayout: 300, refunds: [] });
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => ({ id: intentId, status: 'succeeded', latest_charge: intentId === 'pi_v0' ? 'ch_v0' : 'ch_p1' }));
    return id;
  };

  it('F3 / round 6 F: QA1 milestone example: max 605 (both paid milestones), accepting it refunds each on its own charge', async () => {
    const id = await seedQa1Milestones();
    charges.ch_v0 = stripeCharge('ch_v0', { amount: 24200, refunded: 24200 });
    charges.ch_p1 = stripeCharge('ch_p1', { amount: 36300, refunded: 36300 });

    // Voorschot (200 + 21 % = 242, completed) + Phase 1 (300 + 21 % = 363).
    // QA1 F3 offered 847: Phase 1 + the unpaid Phase 2, never the completed
    // Voorschot. Round 6 F: every paid milestone, never an unpaid one.
    expect(maxRefundOffer(await Booking.findById(id))).toBe(605);
    const { counter, accepted } = await counterAndAccept(id, 605);
    expect(counter.statusCode).toBe(200);
    expect(accepted.statusCode).toBe(200);
    // The current checkout first, then the Voorschot on its own charge.
    expect(stripeMocks.refundCreate).toHaveBeenCalledTimes(2);
    expect(stripeMocks.refundCreate.mock.calls[0][0]).toMatchObject({ payment_intent: 'pi_p1', amount: 36300 });
    expect(stripeMocks.refundCreate.mock.calls[1][0]).toMatchObject({ payment_intent: 'pi_v0', amount: 24200,
      metadata: { milestoneIndex: '0', operationKey: expect.stringMatching(/^refund-request-[a-f0-9]{24}-m0$/) } });
    const request: any = await CancellationRequest.findOne({ booking: id }).lean();
    expect(request).toMatchObject({ status: 'approved', refundAmount: 605 });
    await vi.waitFor(async () => {
      const stored: any = await Booking.findById(id).lean();
      expect(stored.payment.transferStatus).toBe('succeeded');
    });
    const stored: any = await Booking.findById(id).lean();
    expect(stored).toMatchObject({ status: 'cancelled', payment: { status: 'partially_refunded', refundAmount: 363, transferAmount: 0 } });
    expect(stored.milestonePayments[0]).toMatchObject({ refundedAmount: 242, refundedNetAmount: 200 });
    const voorschotRow: any = await Payment.findOne({ booking: id, milestoneIndex: 0 }).lean();
    expect(voorschotRow).toMatchObject({ status: 'refunded', professionalPayoutAfterRefund: 0 });
    expect(voorschotRow.refunds).toEqual([expect.objectContaining({ amount: 242, netAmount: 200, vatAmount: 42, refundId: 're_2' })]);
    // Nothing is left to pay out: both paid milestones went back.
    expect(stripeMocks.transferCreate).not.toHaveBeenCalled();

    // Stripe then reports the Phase 1 charge as fully refunded. Staging
    // (BK-2026-000090): the webhook turned the booking into a full refund.
    const refund = { id: 're_1', amount: 36300, status: 'succeeded', currency: 'eur', created: Math.floor(Date.now() / 1000), metadata: { bookingId: String(id), refundKind: 'booking' } };
    stripeMocks.refundList.mockResolvedValue({ data: [refund], has_more: false });
    stripeMocks.constructEvent.mockReturnValue({ id: `evt_${new Types.ObjectId()}`, type: 'charge.refunded', created: Math.floor(Date.now() / 1000),
      data: { object: { id: 'ch_p1', payment_intent: 'pi_p1', currency: 'eur', amount: 36300, amount_refunded: 36300, refunds: { data: [refund] } } } });
    const hook: any = response(); hook.send = function (body: unknown) { this.body = body; return this; };
    await handleWebhook({ headers: { 'stripe-signature': 'sig' }, body: Buffer.from('{}') } as any, hook);
    const afterHook: any = await Booking.findById(id).lean();
    expect(afterHook).toMatchObject({ status: 'cancelled', payment: { status: 'partially_refunded', refundAmount: 363 } });
  });

  it('round 6 F: a smaller offer takes the rest from the Voorschot, whose payout is net of its refund', async () => {
    const id = await seedQa1Milestones();
    charges.ch_v0 = stripeCharge('ch_v0', { amount: 24200, refunded: 3700 });
    charges.ch_p1 = stripeCharge('ch_p1', { amount: 36300, refunded: 36300 });
    const { accepted } = await counterAndAccept(id, 400);
    expect(accepted.statusCode).toBe(200);
    // 363 on Phase 1, the other 37 on the Voorschot.
    expect(stripeMocks.refundCreate.mock.calls.map(([params]) => [params.payment_intent, params.amount])).toEqual([['pi_p1', 36300], ['pi_v0', 3700]]);
    await vi.waitFor(() => expect(stripeMocks.transferCreate).toHaveBeenCalledTimes(1), { timeout: 10000 });
    // Voorschot: 200 - 37 / 1.21 (30.58) = 169.42 + 21 % supplier VAT = 205.00.
    expect(stripeMocks.transferCreate.mock.calls[0][0]).toMatchObject({ amount: 20500, source_transaction: 'ch_v0' });
    await vi.waitFor(async () => {
      const row: any = await Payment.findOne({ booking: id, milestoneIndex: 0 }).lean();
      // Its current payout (booking details): 200 - 30.58 = 169.42.
      expect(row).toMatchObject({ status: 'partially_refunded', transferStatus: 'succeeded', professionalPayoutAfterRefund: 169.42 });
    }, { timeout: 10000 });
  });

  it('round 6 F: a retry after the earlier charge failed refunds it once and never the current checkout again', async () => {
    const id = await seedQa1Milestones();
    charges.ch_v0 = stripeCharge('ch_v0', { amount: 24200, refunded: 24200 });
    charges.ch_p1 = stripeCharge('ch_p1', { amount: 36300, refunded: 36300 });
    let calls = 0;
    stripeMocks.refundCreate.mockImplementation(async (params: any) => {
      calls += 1;
      if (calls === 2) throw Object.assign(new Error('Stripe is down'), { type: 'StripeAPIError', statusCode: 500 });
      return { id: `re_${calls}`, amount: params.amount, status: 'succeeded', created: Math.floor(Date.now() / 1000), metadata: params.metadata };
    });
    await CancellationRequest.create({ booking: id, requestedBy: customerId, requestedRole: 'customer', status: 'pending', reason: 'QA r5 change of plans' });
    const failed = response();
    await professionalRespondToCancellation({ user: { _id: professionalId }, params: { bookingId: String(id) }, body: { decision: 'approve' } } as any, failed).catch(() => undefined);
    expect(stripeMocks.refundCreate).toHaveBeenCalledTimes(2);
    let request: any = await CancellationRequest.findOne({ booking: id }).lean();
    expect(request.status).not.toBe('approved');
    expect(request.refundCashPlan).toEqual([{ index: 1, amount: 363, current: true }, { index: 0, amount: 242, current: false }]);
    // Stripe holds the current checkout's refund under the request's key.
    stripeMocks.refundList.mockImplementation(async (params: any) => ({
      data: params?.payment_intent === 'pi_p1'
        ? [{ id: 're_1', amount: 36300, status: 'succeeded', metadata: { operationKey: `refund-request-${request._id}` } }] : [],
      has_more: false,
    }));
    await CancellationRequest.updateOne({ _id: request._id }, { $set: { status: 'pending' } });
    const retried = response();
    await professionalRespondToCancellation({ user: { _id: professionalId }, params: { bookingId: String(id) }, body: { decision: 'approve' } } as any, retried);
    expect(retried.statusCode).toBe(200);
    expect(retried.body.data.refundAmount).toBe(605);
    // Phase 1 once, the Voorschot attempt that failed, then the Voorschot.
    expect(stripeMocks.refundCreate.mock.calls.map(([params]) => params.payment_intent)).toEqual(['pi_p1', 'pi_v0', 'pi_v0']);
    request = await CancellationRequest.findOne({ booking: id }).lean();
    expect(request).toMatchObject({ status: 'approved', refundAmount: 605 });
  });

  it('round 6 F: a paid Voorschot whose charge has no Payment row is recorded from Stripe and becomes refundable', async () => {
    const id = await seedQa1Milestones();
    charges.ch_v0 = stripeCharge('ch_v0', { amount: 24200 });
    charges.ch_p1 = stripeCharge('ch_p1', { amount: 36300 });
    // Only the ledger records the Voorschot's charge; its Payment row is missing.
    await Payment.collection.deleteOne({ booking: id, milestoneIndex: 0 });
    await Booking.collection.updateOne({ _id: id }, { $push: { paymentDiscountLedger: {
      paymentIntentId: 'pi_v0', milestoneIndex: 0, currency: 'EUR', netAmount: 200, vatAmount: 42, vatRate: 21, totalWithVat: 242,
      platformCommission: 0, professionalPayout: 200, reverseCharge: false, originalAmount: 200, totalDiscount: 0, recordedAt: new Date(),
    } } } as any);
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => ({
      id: intentId, status: 'succeeded', amount: intentId === 'pi_v0' ? 24200 : 36300, currency: 'eur',
      latest_charge: intentId === 'pi_v0' ? 'ch_v0' : 'ch_p1',
      metadata: { bookingId: String(id), milestoneIndex: intentId === 'pi_v0' ? '0' : '1' },
    }));
    // Before: 363 (Phase 1 only) until someone pressed "Recheck payment".
    expect(await loadMaxRefundOffer(await Booking.findById(id))).toBe(605);
    const row: any = await Payment.findOne({ booking: id, milestoneIndex: 0 }).lean();
    expect(row).toMatchObject({ status: 'authorized', stripePaymentIntentId: 'pi_v0', stripeChargeId: 'ch_v0',
      netAmount: 200, vatAmount: 42, totalWithVat: 242, professionalPayout: 200, milestoneTitle: 'Voorschot' });
  });

  it('round 6 F: a Voorschot charge Stripe does not confirm stays out of the refund', async () => {
    const id = await seedQa1Milestones();
    charges.ch_p1 = stripeCharge('ch_p1', { amount: 36300 });
    await Payment.collection.deleteOne({ booking: id, milestoneIndex: 0 });
    await Booking.collection.updateOne({ _id: id }, { $push: { paymentDiscountLedger: {
      paymentIntentId: 'pi_v0', milestoneIndex: 0, netAmount: 200, vatAmount: 42, totalWithVat: 242, professionalPayout: 200, recordedAt: new Date(),
    } } } as any);
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => ({
      id: intentId, status: intentId === 'pi_v0' ? 'requires_payment_method' : 'succeeded', amount: 24200, currency: 'eur',
      latest_charge: 'ch_p1', metadata: { bookingId: String(id) },
    }));
    expect(await loadMaxRefundOffer(await Booking.findById(id))).toBe(363);
    expect(await Payment.exists({ booking: id, milestoneIndex: 0 })).toBeNull();
  });

  it('F3: reverse charge (BK-150) is unchanged: max 375, refund 250, the professional keeps 125', async () => {
    const id = await seedBk150();
    expect(maxRefundOffer(await Booking.findById(id))).toBe(375);
    charges.ch_bk150 = stripeCharge('ch_bk150', { amount: 41068, refunded: 25000 });
    chargeRefunds.ch_bk150 = [{ id: 're_1', amount: 25000, status: 'succeeded', balance_transaction: { amount: -25000 } }];
    const { accepted } = await counterAndAccept(id, 250);
    expect(accepted.statusCode).toBe(200);
    expect(stripeMocks.refundCreate.mock.calls[0][0].amount).toBe(25000);
    await vi.waitFor(() => expect(stripeMocks.transferCreate).toHaveBeenCalledTimes(1));
    // 410.68 - 250 = 160.68 (FIX total); 375 - 250 = 125 (SUP total = transfer).
    expect(stripeMocks.transferCreate.mock.calls[0][0]).toMatchObject({ amount: 12500, source_transaction: 'ch_bk150' });
    const stored: any = await Booking.findById(id).lean();
    expect(stored.payment).toMatchObject({ status: 'partially_refunded', refundAmount: 250, totalWithVat: 410.68 });
  });

  // ── N6 ─────────────────────────────────────────────────────────────────────
  it('N6: reopening a milestone cancels its never-paid PaymentIntent', async () => {
    const id = await insertBooking({
      status: 'in_progress',
      quote: { amount: 1500, currency: 'EUR', description: 'QA r5 kitchen works' },
      milestonePayments: [
        { title: 'Voorschot', amount: 500, order: 0, dueCondition: 'on_start', status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' },
        { title: 'Phase 1', amount: 500, order: 1, dueCondition: 'on_milestone_start', status: 'paid', workStatus: 'in_progress', paidAt: new Date(), paidStripePaymentIntentId: 'pi_unpaid', stripePaymentIntentId: 'pi_unpaid' },
      ],
      payment: {
        status: 'authorized', currency: 'EUR', milestoneIndex: 0, stripePaymentIntentId: 'pi_v0',
        amount: 500, netAmount: 500, vatAmount: 105, vatRate: 21, totalWithVat: 605, platformCommission: 0, professionalPayout: 500,
      },
    });
    await paymentRow(id, { milestoneIndex: 0, status: 'authorized', stripePaymentIntentId: 'pi_v0',
      amount: 500, netAmount: 500, vatAmount: 105, vatRate: 21, totalWithVat: 605, professionalPayout: 500 });
    stripeMocks.intentRetrieve.mockResolvedValue({ id: 'pi_unpaid', status: 'requires_payment_method', amount: 60500, currency: 'eur', metadata: { bookingId: String(id) } });
    expect(await reconcileMilestonePayments(String(id))).toMatchObject({ reopened: [1] });
    expect(stripeMocks.intentCancel).toHaveBeenCalledWith('pi_unpaid');
  });

  it('N6 (CodeRabbit round 5): a milestone is reopened only once Stripe confirms the cancellation', async () => {
    const id = await insertBooking({
      status: 'in_progress',
      quote: { amount: 1000, currency: 'EUR', description: 'QA r5 kitchen works' },
      milestonePayments: [
        { title: 'Voorschot', amount: 500, order: 0, dueCondition: 'on_start', status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' },
        { title: 'Phase 1', amount: 500, order: 1, dueCondition: 'on_milestone_start', status: 'paid', workStatus: 'in_progress', paidStripePaymentIntentId: 'pi_unpaid', stripePaymentIntentId: 'pi_unpaid' },
      ],
      payment: {
        status: 'authorized', currency: 'EUR', milestoneIndex: 0, stripePaymentIntentId: 'pi_v0',
        amount: 500, netAmount: 500, vatAmount: 105, vatRate: 21, totalWithVat: 605, platformCommission: 0, professionalPayout: 500,
      },
    });
    await paymentRow(id, { milestoneIndex: 0, status: 'authorized', stripePaymentIntentId: 'pi_v0',
      amount: 500, netAmount: 500, vatAmount: 105, vatRate: 21, totalWithVat: 605, professionalPayout: 500 });
    stripeMocks.intentRetrieve.mockResolvedValue({ id: 'pi_unpaid', status: 'requires_confirmation', amount: 60500, currency: 'eur', metadata: { bookingId: String(id) } });
    stripeMocks.intentCancel.mockRejectedValueOnce(new Error('payment_intent_unexpected_state'));
    // The cancel failed and the intent is still payable: not reopened (a
    // second checkout next to a payable one could charge twice), retried.
    expect(await reconcileMilestonePayments(String(id))).toMatchObject({ reopened: [], unresolved: [1] });
    let stored: any = await Booking.findById(id).lean();
    expect(stored.milestonePayments[1].status).toBe('paid');
    // The next run cancels it and only then reopens the milestone.
    expect(await reconcileMilestonePayments(String(id))).toMatchObject({ reopened: [1] });
    stored = await Booking.findById(id).lean();
    expect(stored.milestonePayments[1].status).toBe('pending');
  });

  it('N6 (CodeRabbit round 5): an intent that succeeded while its cancel failed is recorded, not reopened', async () => {
    const id = await insertBooking({
      status: 'in_progress',
      quote: { amount: 1000, currency: 'EUR', description: 'QA r5 kitchen works' },
      milestonePayments: [
        { title: 'Voorschot', amount: 500, order: 0, dueCondition: 'on_start', status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' },
        { title: 'Phase 1', amount: 500, order: 1, dueCondition: 'on_milestone_start', status: 'paid', workStatus: 'in_progress', paidStripePaymentIntentId: 'pi_late', stripePaymentIntentId: 'pi_late' },
      ],
      payment: {
        status: 'authorized', currency: 'EUR', milestoneIndex: 0, stripePaymentIntentId: 'pi_v0',
        amount: 500, netAmount: 500, vatAmount: 105, vatRate: 21, totalWithVat: 605, platformCommission: 0, professionalPayout: 500,
      },
    });
    await paymentRow(id, { milestoneIndex: 0, status: 'authorized', stripePaymentIntentId: 'pi_v0',
      amount: 500, netAmount: 500, vatAmount: 105, vatRate: 21, totalWithVat: 605, professionalPayout: 500 });
    await paymentRow(id, { milestoneIndex: 1, status: 'pending', stripePaymentIntentId: 'pi_late',
      amount: 500, netAmount: 500, vatAmount: 105, vatRate: 21, totalWithVat: 605, professionalPayout: 500 });
    stripeMocks.intentRetrieve
      .mockResolvedValueOnce({ id: 'pi_late', status: 'requires_confirmation', amount: 60500, currency: 'eur', metadata: { bookingId: String(id) } })
      .mockResolvedValue({ id: 'pi_late', status: 'succeeded', amount: 60500, currency: 'eur', latest_charge: 'ch_late', metadata: { bookingId: String(id), milestoneIndex: '1' } });
    stripeMocks.intentCancel.mockRejectedValueOnce(new Error('payment_intent_unexpected_state'));
    expect(await reconcileMilestonePayments(String(id))).toMatchObject({ recorded: [1], reopened: [] });
    const stored: any = await Booking.findById(id).lean();
    expect(stored.milestonePayments[1]).toMatchObject({ status: 'paid', paidStripePaymentIntentId: 'pi_late' });
    expect(await Payment.findOne({ booking: id, milestoneIndex: 1 }).lean()).toMatchObject({ status: 'authorized', stripeChargeId: 'ch_late' });
  });
  // ── CodeRabbit round 5 ─────────────────────────────────────────────────────
  const milestoneBooking = async (milestones: any[], payment: Record<string, any>, status = 'in_progress') => insertBooking({
    status,
    quote: { amount: 900, currency: 'EUR', description: 'QA r5 kitchen works' },
    milestonePayments: milestones,
    payment: { currency: 'EUR', reverseCharge: false, platformCommission: 0, transferStatus: 'pending',
      discount: { totalDiscount: 0 }, ...payment },
  });
  const voorschot = (extra: Record<string, any> = {}) => ({ title: 'Voorschot', amount: 200, order: 0, dueCondition: 'on_start',
    status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0', ...extra });
  const voorschotRow = (id: Types.ObjectId, extra: Record<string, any> = {}) => paymentRow(id, { milestoneIndex: 0, status: 'authorized',
    stripePaymentIntentId: 'pi_v0', stripeChargeId: 'ch_v0', amount: 200, netAmount: 200, vatAmount: 42, vatRate: 21, totalWithVat: 242,
    platformCommission: 0, professionalPayout: 200, refunds: [], ...extra });
  const approve = async (id: Types.ObjectId) => {
    await CancellationRequest.create({ booking: id, requestedBy: customerId, requestedRole: 'customer', status: 'pending', reason: 'QA r5 change of plans' });
    const res = response();
    await professionalRespondToCancellation({ user: { _id: professionalId }, params: { bookingId: String(id) }, body: { decision: 'approve' } } as any, res);
    return res;
  };

  it('CR5 / round 6 F: Approve refunds the paid milestone, completed or not; the unpaid one is simply not charged', async () => {
    const id = await milestoneBooking(
      [voorschot(), { title: 'Phase 1', amount: 300, order: 1, dueCondition: 'on_milestone_start', status: 'pending', workStatus: 'pending' }],
      { status: 'authorized', milestoneIndex: 0, stripePaymentIntentId: 'pi_v0', stripeChargeId: 'ch_v0',
        amount: 200, netAmount: 200, vatAmount: 42, vatRate: 21, totalWithVat: 242, professionalPayout: 200 },
    );
    await voorschotRow(id);
    charges.ch_v0 = stripeCharge('ch_v0', { amount: 24200 });
    stripeMocks.intentRetrieve.mockResolvedValue({ id: 'pi_v0', status: 'succeeded', latest_charge: 'ch_v0' });
    const res = await approve(id);
    expect(res.statusCode).toBe(200);
    // CR5 refunded nothing here (a completed milestone was never refundable).
    expect(res.body.data.refundAmount).toBe(242);
    expect(stripeMocks.refundCreate.mock.calls[0][0]).toMatchObject({ payment_intent: 'pi_v0', amount: 24200 });
    const stored: any = await Booking.findById(id).lean();
    expect(stored).toMatchObject({ status: 'cancelled', payment: { status: 'refunded', refundAmount: 242 } });
    expect(stripeMocks.transferCreate).not.toHaveBeenCalled();
  });

  it('CR5 / round 6 F: with an unpaid later checkout open, Approve cancels it and refunds the paid milestone on its own charge', async () => {
    const id = await milestoneBooking(
      [voorschot(), { title: 'Phase 1', amount: 300, order: 1, dueCondition: 'on_milestone_start', status: 'pending', workStatus: 'pending' }],
      { status: 'pending', milestoneIndex: 1, stripePaymentIntentId: 'pi_open',
        amount: 300, netAmount: 300, vatAmount: 63, vatRate: 21, totalWithVat: 363, professionalPayout: 300 },
    );
    await voorschotRow(id);
    charges.ch_v0 = stripeCharge('ch_v0', { amount: 24200, refunded: 24200 });
    stripeMocks.intentRetrieve.mockResolvedValue({ id: 'pi_v0', status: 'succeeded', latest_charge: 'ch_v0' });
    const res = await approve(id);
    expect(res.statusCode).toBe(200);
    expect(res.body.data.refundAmount).toBe(242);
    expect(stripeMocks.refundCreate).toHaveBeenCalledTimes(1);
    expect(stripeMocks.refundCreate.mock.calls[0][0]).toMatchObject({ payment_intent: 'pi_v0', amount: 24200 });
    await vi.waitFor(() => expect(stripeMocks.intentCancel).toHaveBeenCalledWith('pi_open'));
    const row: any = await Payment.findOne({ booking: id, milestoneIndex: 0 }).lean();
    expect(row).toMatchObject({ status: 'refunded' });
    // The Voorschot went back in full: nothing is paid out.
    expect(stripeMocks.transferCreate).not.toHaveBeenCalled();
    // Round 6 F: only an earlier milestone was refunded; an issued invoice
    // still gets its credit note (before, the credit step never ran).
    await vi.waitFor(() => expect(ensurePartialRefundCreditArtifacts).toHaveBeenCalledWith(String(id)));
  });

  it('CR5: an ended milestone payout that failed is retried by the daily job after its backoff', async () => {
    const id = await milestoneBooking(
      [voorschot(), { title: 'Phase 1', amount: 300, order: 1, dueCondition: 'on_milestone_start', status: 'pending', workStatus: 'pending' }],
      { status: 'pending', milestoneIndex: 1, stripePaymentIntentId: 'pi_open', milestonePayoutDue: true,
        amount: 300, netAmount: 300, vatAmount: 63, vatRate: 21, totalWithVat: 363, professionalPayout: 300 },
      'cancelled',
    );
    await voorschotRow(id);
    charges.ch_v0 = stripeCharge('ch_v0', { amount: 24200 });
    stripeMocks.intentRetrieve.mockResolvedValue({ id: 'pi_v0', status: 'succeeded', latest_charge: 'ch_v0' });
    stripeMocks.transferCreate.mockRejectedValueOnce(Object.assign(new Error('Your account has insufficient funds'), { type: 'StripeInvalidRequestError', statusCode: 400 }));
    await retryPendingRefundInvoices(new Date());
    let stored: any = await Booking.findById(id).lean();
    expect(stored.payment).toMatchObject({ milestonePayoutDue: true, payoutRetryCount: 1 });
    await retryPendingRefundInvoices(new Date(Date.now() + 16 * 60 * 1000));
    stored = await Booking.findById(id).lean();
    expect(stored.milestonePayments[0].payoutTransferId).toBeTruthy();
    expect(stored.payment.milestonePayoutDue).toBeUndefined();
  });

  it('CR5: an extra-cost refund on the charge lowers the highest offer, so an accepted offer is refundable', async () => {
    const id = await insertBooking({
      status: 'in_progress',
      quote: { amount: 100, currency: 'EUR', description: 'QA r5 kitchen works' },
      payment: { status: 'authorized', currency: 'EUR', stripePaymentIntentId: 'pi_x', stripeChargeId: 'ch_x',
        amount: 100, netAmount: 100, vatAmount: 21, vatRate: 21, totalWithVat: 121, reverseCharge: false,
        platformCommission: 0, professionalPayout: 100, transferStatus: 'pending', discount: { totalDiscount: 0, originalAmount: 100 } },
    });
    await paymentRow(id, { status: 'authorized', stripePaymentIntentId: 'pi_x', stripeChargeId: 'ch_x',
      amount: 100, netAmount: 100, vatAmount: 21, vatRate: 21, totalWithVat: 121, professionalPayout: 100,
      refunds: [{ amount: 30, kind: 'extra_cost', refundId: 're_extra', status: 'succeeded', refundedAt: new Date() }] });
    stripeMocks.refundList.mockResolvedValue({ data: [{ id: 're_extra', amount: 3000, status: 'succeeded' }], has_more: false });
    const booking = await Booking.findById(id);
    expect(maxRefundOffer(booking)).toBe(121);
    expect(await chargeRefundedTotal(booking)).toBe(30);
    expect(maxRefundOffer(booking, await chargeRefundedTotal(booking))).toBe(91);
    const tooHigh = await counterAndAccept(id, 121);
    expect(tooHigh.counter.statusCode).toBe(400);
    await CancellationRequest.collection.deleteMany({});
    const { counter, accepted } = await counterAndAccept(id, 91);
    expect(counter.statusCode).toBe(200);
    expect(accepted.statusCode).toBe(200);
    expect(stripeMocks.refundCreate.mock.calls[0][0]).toMatchObject({ payment_intent: 'pi_x', amount: 9100 });
  });

  it('CR5: a retry after a failed ledger write records the refund Stripe already made, not 0', async () => {
    stripeMocks.supplierVat = { rate: 21, reverseCharge: false };
    const requestId = new Types.ObjectId();
    const operationKey = `refund-request-${requestId}`;
    const id = await milestoneBooking([
      voorschot(),
      { title: 'Phase 1', amount: 300, order: 1, dueCondition: 'on_milestone_start', status: 'paid', workStatus: 'in_progress', paidStripePaymentIntentId: 'pi_p1' },
      { title: 'Phase 2', amount: 400, order: 2, dueCondition: 'on_milestone_start', status: 'pending', workStatus: 'pending' },
    ], {
      // The first attempt refunded 363 on Stripe and saved the booking, then
      // its ledger write failed (no refund fact recorded).
      status: 'partially_refunded', milestoneIndex: 1, stripePaymentIntentId: 'pi_p1', stripeChargeId: 'ch_p1',
      amount: 300, netAmount: 300, vatAmount: 63, vatRate: 21, totalWithVat: 363, professionalPayout: 300,
      refundAmount: 363, refundOperationKey: operationKey, refundedAt: new Date(),
    }, 'cancelled');
    await voorschotRow(id);
    await CancellationRequest.collection.insertOne({ _id: requestId, booking: id, requestedBy: customerId, requestedRole: 'customer',
      status: 'negotiating', reason: 'QA r5 change of plans', evidence: [], counterOfferAmount: 847, refundCashAttempt: 363,
      createdAt: new Date(), updatedAt: new Date() } as any);
    stripeMocks.refundList.mockResolvedValue({ data: [{ id: 're_prior', amount: 36300, status: 'succeeded',
      created: Math.floor(Date.now() / 1000), metadata: { operationKey } }], has_more: false });
    charges.ch_v0 = stripeCharge('ch_v0', { amount: 24200 });
    charges.ch_p1 = stripeCharge('ch_p1', { amount: 36300, refunded: 36300 });
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => ({ id: intentId, status: 'succeeded', latest_charge: intentId === 'pi_v0' ? 'ch_v0' : 'ch_p1' }));
    const accepted = response();
    await customerRespondToCounterOffer({ user: { _id: customerId }, params: { bookingId: String(id) }, body: { decision: 'accept' } } as any, accepted);
    expect(accepted.statusCode).toBe(200);
    // Before: the cap was already 0 (363 refunded), so the request was
    // approved as a 0 refund while the customer had received 363.
    expect(accepted.body.data.refundAmount).toBe(363);
    expect(stripeMocks.refundCreate).not.toHaveBeenCalled();
    const request: any = await CancellationRequest.findById(requestId).lean();
    expect(request).toMatchObject({ status: 'approved', refundAmount: 363 });
  });

  it('CR5: a provider refund of the whole current milestone keeps the booking partial when it arrives first', async () => {
    const id = await milestoneBooking([
      voorschot(),
      { title: 'Phase 1', amount: 300, order: 1, dueCondition: 'on_milestone_start', status: 'paid', workStatus: 'in_progress', paidStripePaymentIntentId: 'pi_p1' },
    ], { status: 'authorized', milestoneIndex: 1, stripePaymentIntentId: 'pi_p1', stripeChargeId: 'ch_p1',
      amount: 300, netAmount: 300, vatAmount: 63, vatRate: 21, totalWithVat: 363, professionalPayout: 300 });
    const refund = { id: 're_dash', amount: 36300, status: 'succeeded', currency: 'eur', created: Math.floor(Date.now() / 1000), metadata: {} };
    stripeMocks.refundList.mockResolvedValue({ data: [refund], has_more: false });
    stripeMocks.constructEvent.mockReturnValue({ id: `evt_${new Types.ObjectId()}`, type: 'charge.refunded', created: Math.floor(Date.now() / 1000),
      data: { object: { id: 'ch_p1', payment_intent: 'pi_p1', currency: 'eur', amount: 36300, amount_refunded: 36300, refunds: { data: [refund] } } } });
    const hook: any = response(); hook.send = function (body: unknown) { this.body = body; return this; };
    await handleWebhook({ headers: { 'stripe-signature': 'sig' }, body: Buffer.from('{}') } as any, hook);
    const stored: any = await Booking.findById(id).lean();
    // Before: "refunded" (the whole booking), although the Voorschot stays paid.
    expect(stored.payment).toMatchObject({ status: 'partially_refunded', refundAmount: 363 });
    expect(stored.status).not.toBe('refunded');
  });

  it('CR5: a fully refunded current share keeps the gross of an earlier milestone already paid out, and repairs its row', async () => {
    const id = await milestoneBooking([
      voorschot({ payoutTransferId: 'tr_old', payoutTransferAmount: 20000, payoutTransferCurrency: 'EUR', payoutGross: 200, payoutTransferredAt: new Date() }),
      { title: 'Phase 1', amount: 300, order: 1, dueCondition: 'on_milestone_start', status: 'paid', workStatus: 'in_progress', paidStripePaymentIntentId: 'pi_p1' },
    ], { status: 'partially_refunded', milestoneIndex: 1, stripePaymentIntentId: 'pi_p1', stripeChargeId: 'ch_p1',
      amount: 300, netAmount: 300, vatAmount: 63, vatRate: 21, totalWithVat: 363, professionalPayout: 300,
      refundAmount: 363, refundedAt: new Date(Date.now() - 60 * 60 * 1000) }, 'cancelled');
    // The earlier transfer succeeded but its Payment-row write failed.
    await voorschotRow(id);
    const result = await captureAndTransferPayment(String(id));
    expect(result).toMatchObject({ success: true, outcome: 'no_transfer_due' });
    expect(stripeMocks.transferCreate).not.toHaveBeenCalled();
    const stored: any = await Booking.findById(id).lean();
    // Before: 0 (the earlier 200 was dropped from the booking's payout total).
    expect(stored.payment).toMatchObject({ transferStatus: 'succeeded', transferAmount: 0, payoutTransferredGross: 200 });
    expect(await Payment.findOne({ booking: id, milestoneIndex: 0 }).lean()).toMatchObject({ stripeTransferId: 'tr_old', transferStatus: 'succeeded' });
  });

  it('CR5 review 2: an earlier payout reversed after a zero settlement is paid again, not reported as nothing due', async () => {
    const id = await milestoneBooking([
      voorschot({ payoutTransferId: 'tr_old', payoutReversedAt: new Date(), payoutGross: 200 }),
      { title: 'Phase 1', amount: 300, order: 1, dueCondition: 'on_milestone_start', status: 'paid', workStatus: 'in_progress', paidStripePaymentIntentId: 'pi_p1' },
    ], { status: 'partially_refunded', milestoneIndex: 1, stripePaymentIntentId: 'pi_p1', stripeChargeId: 'ch_p1',
      amount: 300, netAmount: 300, vatAmount: 63, vatRate: 21, totalWithVat: 363, professionalPayout: 300,
      refundAmount: 363, refundedAt: new Date(Date.now() - 60 * 60 * 1000),
      transferStatus: 'succeeded', transferAmount: 0, transferredAt: new Date() }, 'cancelled');
    await voorschotRow(id);
    charges.ch_v0 = stripeCharge('ch_v0', { amount: 24200 });
    stripeMocks.intentRetrieve.mockResolvedValue({ id: 'pi_v0', status: 'succeeded', latest_charge: 'ch_v0' });
    const result = await captureAndTransferPayment(String(id));
    expect(result).toMatchObject({ success: true, outcome: 'transferred' });
    expect(stripeMocks.transferCreate).toHaveBeenCalledTimes(1);
    expect(stripeMocks.transferCreate.mock.calls[0][0]).toMatchObject({ amount: 20000, source_transaction: 'ch_v0' });
  });

  it('CR5 review 2: an ended milestone booking keeps its payout marker until both invoices exist', async () => {
    const id = await milestoneBooking(
      [voorschot(), { title: 'Phase 1', amount: 300, order: 1, dueCondition: 'on_milestone_start', status: 'pending', workStatus: 'pending' }],
      { status: 'pending', milestoneIndex: 1, stripePaymentIntentId: 'pi_open', milestonePayoutDue: true,
        amount: 300, netAmount: 300, vatAmount: 63, vatRate: 21, totalWithVat: 363, professionalPayout: 300 },
      'cancelled',
    );
    await voorschotRow(id);
    charges.ch_v0 = stripeCharge('ch_v0', { amount: 24200 });
    stripeMocks.intentRetrieve.mockResolvedValue({ id: 'pi_v0', status: 'succeeded', latest_charge: 'ch_v0' });
    const invoices = { invoiceNumber: 'FIX-2026-000900', supplierInvoiceNumber: 'SUP-2026-000900' } as any;
    vi.mocked(ensureBookingInvoiceArtifacts)
      .mockRejectedValueOnce(new Error('S3 unavailable'))
      // Another worker holds the self-bill claim: only the customer invoice.
      .mockResolvedValueOnce({ invoiceNumber: 'FIX-2026-000900' } as any)
      .mockResolvedValueOnce(invoices);
    await retryPendingRefundInvoices(new Date());
    let stored: any = await Booking.findById(id).lean();
    // Paid out, but the invoice failed: the daily sweep still selects it.
    expect(stored.milestonePayments[0].payoutTransferId).toBeTruthy();
    expect(stored.payment.milestonePayoutDue).toBe(true);
    await retryPendingRefundInvoices(new Date(Date.now() + 16 * 60 * 1000));
    stored = await Booking.findById(id).lean();
    // No self-bill yet: still selected.
    expect(stored.payment.milestonePayoutDue).toBe(true);
    await retryPendingRefundInvoices(new Date(Date.now() + 24 * 60 * 60 * 1000));
    stored = await Booking.findById(id).lean();
    expect(stored.payment.milestonePayoutDue).toBeUndefined();
    expect(ensureBookingInvoiceArtifacts).toHaveBeenCalledTimes(3);
    // The retry generated the invoice without paying the milestone twice.
    expect(stripeMocks.transferCreate).toHaveBeenCalledTimes(1);
  });

  it('CR5: an admin release of a share settled without a transfer repairs the row and says no transfer was made', async () => {
    const id = await seedBk150();
    await Booking.updateOne({ _id: id }, { $set: {
      status: 'cancelled', 'payment.status': 'partially_refunded', 'payment.refundAmount': 375,
      'payment.refundedAt': new Date(Date.now() - 60 * 60 * 1000),
      // Settled on the booking; the Payment-row write that followed failed.
      'payment.transferStatus': 'succeeded', 'payment.transferAmount': 0, 'payment.transferredAt': new Date(),
    } });
    await Payment.updateOne({ booking: id }, { $set: { status: 'partially_refunded', transferStatus: 'pending' } });
    const row: any = await Payment.findOne({ booking: id }).lean();
    const res = response();
    await capturePayment({ params: { paymentId: String(row._id) } } as any, res);
    expect(res.statusCode).toBe(200);
    expect(res.body.msg).toMatch(/Nothing left to transfer/);
    expect(res.body.data).toMatchObject({ transferSucceeded: false, noTransferDue: true });
    expect(stripeMocks.transferCreate).not.toHaveBeenCalled();
    expect(await Payment.findOne({ booking: id }).lean()).toMatchObject({ transferStatus: 'succeeded', transferAmount: 0 });
  });

  it('CR5: a refund recorded only on the booking aggregate is deducted from the payout too', async () => {
    const id = await seedBk150();
    // 250 refunded by a legacy flow (aggregate only), then 100 with a fact.
    await Booking.updateOne({ _id: id }, { $set: {
      status: 'cancelled', 'payment.status': 'partially_refunded', 'payment.refundAmount': 350,
      'payment.refundedAt': new Date(Date.now() - 60 * 60 * 1000),
    } });
    await Payment.updateOne({ booking: id }, { $set: { status: 'partially_refunded',
      refunds: [{ amount: 100, kind: 'booking', refundId: 're_2', status: 'succeeded', refundedAt: new Date() }] } });
    charges.ch_bk150 = stripeCharge('ch_bk150', { amount: 41068, refunded: 35000 });
    chargeRefunds.ch_bk150 = [
      { id: 're_1', amount: 25000, status: 'succeeded', balance_transaction: { amount: -25000 } },
      { id: 're_2', amount: 10000, status: 'succeeded', balance_transaction: { amount: -10000 } },
    ];
    await payOutPartialRefundRemainder(String(id));
    // 375 - 350 = 25 (before: 375 - 100 = 275).
    expect(stripeMocks.transferCreate.mock.calls[0][0]).toMatchObject({ amount: 2500, source_transaction: 'ch_bk150' });
  });

  it('CR5: a retry after an ambiguous transfer error resends the same request, even after a later refund', async () => {
    const id = await seedBk150();
    await Booking.updateOne({ _id: id }, { $set: {
      status: 'cancelled', 'payment.status': 'partially_refunded', 'payment.refundAmount': 250,
      'payment.refundedAt': new Date(Date.now() - 60 * 60 * 1000),
    } });
    await Payment.updateOne({ booking: id }, { $set: { status: 'partially_refunded',
      refunds: [{ amount: 250, kind: 'booking', refundId: 're_1', status: 'succeeded', refundedAt: new Date() }] } });
    charges.ch_bk150 = stripeCharge('ch_bk150', { amount: 41068, refunded: 25000 });
    chargeRefunds.ch_bk150 = [{ id: 're_1', amount: 25000, status: 'succeeded', balance_transaction: { amount: -25000 } }];
    stripeMocks.transferCreate.mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' }));
    expect(await captureAndTransferPayment(String(id))).toMatchObject({ success: false });
    // Another 50 is refunded before the retry: a recomputed request would be
    // 75 under a new key, and both transfers could succeed.
    await Booking.updateOne({ _id: id }, { $set: { 'payment.refundAmount': 300 } });
    await Payment.updateOne({ booking: id }, { $push: { refunds: { amount: 50, kind: 'booking', refundId: 're_2', status: 'succeeded', refundedAt: new Date() } } } as any);
    expect(await captureAndTransferPayment(String(id))).toMatchObject({ success: true });
    const [first, firstOptions] = stripeMocks.transferCreate.mock.calls[0];
    const [second, secondOptions] = stripeMocks.transferCreate.mock.calls[1];
    expect(first).toMatchObject({ amount: 12500, source_transaction: 'ch_bk150' });
    expect(second).toMatchObject({ amount: first.amount, currency: first.currency, destination: first.destination, source_transaction: first.source_transaction });
    expect(secondOptions.idempotencyKey).toBe(firstOptions.idempotencyKey);
    const stored: any = await Booking.findById(id).lean();
    expect(stored.payment.transferPendingAmount).toBeUndefined();
  });

  it('CR5: reconciliation never records an orphan payment of another milestone with the same amount', async () => {
    const id = await milestoneBooking([
      voorschot(),
      { title: 'Phase 1', amount: 500, order: 1, dueCondition: 'on_milestone_start', status: 'paid', workStatus: 'in_progress', paidStripePaymentIntentId: 'pi_unpaid', stripePaymentIntentId: 'pi_unpaid' },
      { title: 'Phase 2', amount: 500, order: 2, dueCondition: 'on_milestone_start', status: 'pending', workStatus: 'pending' },
    ], { status: 'authorized', milestoneIndex: 0, stripePaymentIntentId: 'pi_v0', amount: 200, netAmount: 200, vatAmount: 42, vatRate: 21, totalWithVat: 242, professionalPayout: 200 });
    await voorschotRow(id);
    await paymentRow(id, { milestoneIndex: 1, status: 'pending', stripePaymentIntentId: 'pi_unpaid', amount: 500, netAmount: 500, vatAmount: 105, vatRate: 21, totalWithVat: 605, professionalPayout: 500 });
    await StripeEvent.create({ eventId: 'reconciliation:superseded_payment_intent_succeeded:pi_other', eventType: 'payment_intent.succeeded', status: 'processed',
      reconciliation: { required: true, reason: 'superseded_payment_intent_succeeded', bookingId: id, paymentIntentId: 'pi_other', detectedAt: new Date() } });
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => (intentId === 'pi_other'
      // Paid for Phase 2, same amount as Phase 1.
      ? { id: 'pi_other', status: 'succeeded', amount: 60500, currency: 'eur', latest_charge: 'ch_other', metadata: { bookingId: String(id), milestoneIndex: '2' } }
      : { id: intentId, status: 'requires_payment_method', amount: 60500, currency: 'eur', metadata: { bookingId: String(id), milestoneIndex: '1' } }));
    const outcome = await reconcileMilestonePayments(String(id));
    // Before: recorded as Phase 1's payment, leaving Phase 2 to be paid again.
    expect(outcome.recorded).toEqual([]);
    const stored: any = await Booking.findById(id).lean();
    expect(stored.milestonePayments[1].paidStripePaymentIntentId).toBe('pi_unpaid');
    expect(await StripeEvent.countDocuments({ 'reconciliation.paymentIntentId': 'pi_other', 'reconciliation.resolvedAt': null })).toBe(1);
  });

  // Legacy orphans: PaymentIntents created before checkouts carried a milestone tag.
  const phase = (order: number, intentId: string | null, status = 'paid') => ({ title: `Phase ${order}`, amount: 500, order,
    dueCondition: 'on_milestone_start', status, workStatus: status === 'paid' ? 'in_progress' : 'pending',
    ...(intentId ? { paidStripePaymentIntentId: intentId, stripePaymentIntentId: intentId } : {}) });
  const pendingRow = (id: Types.ObjectId, index: number, intentId: string, totalWithVat = 605) => paymentRow(id, {
    milestoneIndex: index, status: 'pending', stripePaymentIntentId: intentId,
    amount: 500, netAmount: 500, vatAmount: totalWithVat - 500, vatRate: 21, totalWithVat, professionalPayout: 500 });
  const orphanItem = (id: Types.ObjectId, intentId: string) => StripeEvent.create({
    eventId: `reconciliation:superseded_payment_intent_succeeded:${intentId}`, eventType: 'payment_intent.succeeded', status: 'processed',
    reconciliation: { required: true, reason: 'superseded_payment_intent_succeeded', bookingId: id, paymentIntentId: intentId, detectedAt: new Date() } });
  const mockIntents = (id: Types.ObjectId, paid: Record<string, { amount: number; milestoneIndex?: string }>) =>
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => (paid[intentId]
      ? { id: intentId, status: 'succeeded', amount: paid[intentId].amount, currency: 'eur', latest_charge: `ch_${intentId}`,
        metadata: { bookingId: String(id), ...(paid[intentId].milestoneIndex ? { milestoneIndex: paid[intentId].milestoneIndex } : {}) } }
      : { id: intentId, status: 'requires_payment_method', amount: 60500, currency: 'eur', metadata: { bookingId: String(id) } }));
  const v0Payment = { status: 'authorized', milestoneIndex: 0, stripePaymentIntentId: 'pi_v0', amount: 200, netAmount: 200, vatAmount: 42, vatRate: 21, totalWithVat: 242, professionalPayout: 200 };

  it('CR5 legacy: an untagged paid orphan with a unique amount is recorded on the only unrecorded milestone', async () => {
    const id = await milestoneBooking([voorschot(), phase(1, 'pi_unpaid'), phase(2, null, 'pending')], v0Payment);
    await voorschotRow(id);
    await pendingRow(id, 1, 'pi_unpaid');
    await orphanItem(id, 'pi_legacy');
    mockIntents(id, { pi_legacy: { amount: 60500 } });
    const outcome = await reconcileMilestonePayments(String(id));
    expect(outcome).toMatchObject({ recorded: [1], reopened: [], unresolved: [] });
    const stored: any = await Booking.findById(id).lean();
    expect(stored.milestonePayments[1]).toMatchObject({ status: 'paid', paidStripePaymentIntentId: 'pi_legacy' });
    expect(await Payment.findOne({ booking: id, milestoneIndex: 1 }).lean()).toMatchObject({ status: 'authorized', stripePaymentIntentId: 'pi_legacy', stripeChargeId: 'ch_pi_legacy' });
    expect(await StripeEvent.countDocuments({ 'reconciliation.paymentIntentId': 'pi_legacy', 'reconciliation.resolvedAt': null })).toBe(0);
  });

  it('CR5 legacy: an untagged orphan is not used when two unrecorded milestones cost the same', async () => {
    const id = await milestoneBooking([voorschot(), phase(1, 'pi_unpaid1'), phase(2, 'pi_unpaid2')], v0Payment);
    await voorschotRow(id);
    await pendingRow(id, 1, 'pi_unpaid1');
    await pendingRow(id, 2, 'pi_unpaid2');
    await orphanItem(id, 'pi_legacy_tie');
    mockIntents(id, { pi_legacy_tie: { amount: 60500 } });
    const outcome = await reconcileMilestonePayments(String(id));
    expect(outcome).toMatchObject({ recorded: [], reopened: [], unresolved: [1, 2] });
    expect(await Payment.countDocuments({ booking: id, stripePaymentIntentId: 'pi_legacy_tie' })).toBe(0);
    const stored: any = await Booking.findById(id).lean();
    expect(stored.milestonePayments.map((m: any) => m.paidStripePaymentIntentId)).toEqual(['pi_v0', 'pi_unpaid1', 'pi_unpaid2']);
    expect(await StripeEvent.countDocuments({ 'reconciliation.paymentIntentId': 'pi_legacy_tie', 'reconciliation.resolvedAt': null })).toBe(1);
  });

  it('CR5 legacy: two untagged orphans with the same amount leave the milestone unresolved', async () => {
    const id = await milestoneBooking([voorschot(), phase(1, 'pi_unpaid'), phase(2, null, 'pending')], v0Payment);
    await voorschotRow(id);
    await pendingRow(id, 1, 'pi_unpaid');
    await orphanItem(id, 'pi_legacy_a');
    await orphanItem(id, 'pi_legacy_b');
    mockIntents(id, { pi_legacy_a: { amount: 60500 }, pi_legacy_b: { amount: 60500 } });
    const outcome = await reconcileMilestonePayments(String(id));
    expect(outcome).toMatchObject({ recorded: [], reopened: [], unresolved: [1] });
    expect(await Payment.findOne({ booking: id, milestoneIndex: 1 }).lean()).toMatchObject({ status: 'pending', stripePaymentIntentId: 'pi_unpaid' });
    expect(await StripeEvent.countDocuments({ 'reconciliation.resolvedAt': null, 'reconciliation.bookingId': id })).toBe(2);
  });

  it('CR5 legacy: a tagged orphan of another milestone is still never adopted', async () => {
    const id = await milestoneBooking([voorschot(), phase(1, 'pi_unpaid'), phase(2, null, 'pending')], v0Payment);
    await voorschotRow(id);
    await pendingRow(id, 1, 'pi_unpaid');
    await orphanItem(id, 'pi_tagged');
    mockIntents(id, { pi_tagged: { amount: 60500, milestoneIndex: '2' } });
    const outcome = await reconcileMilestonePayments(String(id));
    expect(outcome).toMatchObject({ recorded: [], reopened: [], unresolved: [1] });
    expect(await Payment.countDocuments({ booking: id, stripePaymentIntentId: 'pi_tagged' })).toBe(0);
    expect(await StripeEvent.countDocuments({ 'reconciliation.paymentIntentId': 'pi_tagged', 'reconciliation.resolvedAt': null })).toBe(1);
  });

  it('CR5: reconciliation finishes a repair whose Payment row was settled before the booking write failed', async () => {
    const id = await milestoneBooking([
      voorschot(),
      { title: 'Phase 1', amount: 500, order: 1, dueCondition: 'on_milestone_start', status: 'paid', workStatus: 'in_progress', paidStripePaymentIntentId: 'pi_old', stripePaymentIntentId: 'pi_old' },
    ], { status: 'authorized', milestoneIndex: 0, stripePaymentIntentId: 'pi_v0', amount: 200, netAmount: 200, vatAmount: 42, vatRate: 21, totalWithVat: 242, professionalPayout: 200 });
    await voorschotRow(id);
    // The row already records the adopted intent; the milestone does not.
    await paymentRow(id, { milestoneIndex: 1, status: 'authorized', stripePaymentIntentId: 'pi_adopted', stripeChargeId: 'ch_adopted',
      amount: 500, netAmount: 500, vatAmount: 105, vatRate: 21, totalWithVat: 605, professionalPayout: 500 });
    await StripeEvent.create({ eventId: 'reconciliation:superseded_payment_intent_succeeded:pi_adopted', eventType: 'payment_intent.succeeded', status: 'processed',
      reconciliation: { required: true, reason: 'superseded_payment_intent_succeeded', bookingId: id, paymentIntentId: 'pi_adopted', detectedAt: new Date() } });
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => ({ id: intentId, status: intentId === 'pi_adopted' ? 'succeeded' : 'canceled',
      amount: 60500, currency: 'eur', latest_charge: `ch_${intentId}`, metadata: { bookingId: String(id), milestoneIndex: '1' } }));
    const outcome = await reconcileMilestonePayments(String(id));
    // Before: skipped (the row alone looked recorded).
    expect(outcome.recorded).toEqual([1]);
    const stored: any = await Booking.findById(id).lean();
    expect(stored.milestonePayments[1]).toMatchObject({ status: 'paid', paidStripePaymentIntentId: 'pi_adopted' });
    expect(await StripeEvent.countDocuments({ 'reconciliation.paymentIntentId': 'pi_adopted', 'reconciliation.resolvedAt': null })).toBe(0);
  });
});
