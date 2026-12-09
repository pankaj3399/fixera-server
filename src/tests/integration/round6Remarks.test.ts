import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Round 5, card "Final Touches Part 3 follow-up", on real Mongo. Stripe and
 * notifications are stand-ins; no provider is called.
 *
 * - Point 5: the rest of the professional's share is paid out after a
 *   partial refund (375 - 250 = 125); the milestone refund maximum is the
 *   sum of the milestones that are not completed.
 * - 13B: a payout larger than the customer's charge (platform-funded
 *   discounts + supplier VAT) is paid from the platform balance instead of
 *   being blocked (it stayed "Pending" with nothing transferred).
 * - 19D: every milestone payout transfer is recorded with its own amount on
 *   its own payment record (the amount was dropped: "Not recorded").
 * - 19E: a paid but unrecorded milestone charge is recorded from Stripe, a
 *   milestone marked paid without a charge is reopened, a paid checkout is
 *   never replaced (no second charge) and a replaced checkout the customer
 *   paid is adopted.
 */

vi.hoisted(() => {
  process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_round5_ft3';
  process.env.STRIPE_PLATFORM_COMMISSION_PERCENT = '0';
});

const stripeMocks = vi.hoisted(() => ({
  intentCreate: vi.fn(),
  intentRetrieve: vi.fn(),
  intentCancel: vi.fn(),
  chargeRetrieve: vi.fn(),
  balanceRetrieve: vi.fn(),
  transferCreate: vi.fn(),
  refundCreate: vi.fn(),
  supplierVat: { rate: 0, reverseCharge: true } as { rate: number; reverseCharge: boolean },
}));

vi.mock('../../services/stripe', () => ({
  stripe: {
    paymentIntents: { create: stripeMocks.intentCreate, retrieve: stripeMocks.intentRetrieve, cancel: stripeMocks.intentCancel, update: vi.fn() },
    charges: { retrieve: stripeMocks.chargeRetrieve },
    balanceTransactions: { retrieve: stripeMocks.balanceRetrieve },
    transfers: { create: stripeMocks.transferCreate, createReversal: vi.fn() },
    refunds: { create: stripeMocks.refundCreate, list: vi.fn(async () => ({ data: [], has_more: false })) },
    webhooks: { constructEvent: vi.fn() },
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
vi.mock('../../utils/notifications/milestonePaymentDue', () => ({ notifyMilestonePaymentDue: vi.fn(async () => ({ notified: true })) }));
vi.mock('../../utils/notifications/notifyBookingCancelledAndRefunded', () => ({ notifyBookingCancelledAndRefunded: vi.fn() }));
vi.mock('../../services/invoiceArtifacts', () => ({
  CREDIT_GENERATION_CLAIM_TTL_MS: 900000,
  ensurePartialRefundCreditArtifacts: vi.fn(async () => 'generate'),
  ensureBookingInvoiceArtifacts: vi.fn(async () => undefined),
}));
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
import { captureAndTransferPayment, confirmPayment, createPaymentIntent } from '../../handlers/Stripe/payment';
import { payOutPartialRefundRemainder } from '../../utils/refundFinalization';
import { reconcileMilestonePayments, unrecordedPaidMilestones } from '../../utils/milestonePaymentReconcile';
import { settleSucceededPaymentIntent } from '../../handlers/Stripe/webhooks';
import {
  customerRespondToCounterOffer,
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
const charge = (chargeId: string, cents: number) => ({
  id: chargeId, currency: 'eur', balance_transaction: { id: `txn_${chargeId}`, amount: cents, currency: 'eur' },
});

let customerId: Types.ObjectId;
let professionalId: Types.ObjectId;
let intents = 0;

const insertBooking = async (doc: Record<string, any>) => {
  const id = new Types.ObjectId();
  await Booking.collection.insertOne({
    _id: id,
    bookingNumber: `BK-R5-${String(id).slice(-6)}`,
    bookingType: 'professional',
    customer: customerId,
    professional: professionalId,
    location,
    vatDecision: { action: 'standard_rate', country: 'BE', standardRate: 21, appliedRate: 21, reverseCharge: false },
    rfqData: { serviceType: 'Paint the Interior Walls at a Fixed Price', description: 'Paint' },
    createdAt: new Date(),
    updatedAt: new Date(),
    ...doc,
  } as any);
  return id;
};

/** Three milestones like BK-2026-000152 (500 each, 10 % commission, 21 % VAT: 605 each). */
const seedMilestoneBooking = async (milestones: Record<string, any>[], payment: Record<string, any>, extra: Record<string, any> = {}) =>
  insertBooking({
    status: 'in_progress',
    quote: { amount: 1500, currency: 'EUR', description: 'Bathroom' },
    milestonePayments: milestones.map((milestone, index) => ({
      title: ['Voorschot', 'Phase 1', 'Phase 2'][index], amount: 500, dueCondition: index === 0 ? 'on_start' : 'on_milestone_start',
      order: index, status: 'pending', workStatus: 'pending', ...milestone,
    })),
    payment: {
      currency: 'EUR', amount: 550, netAmount: 550, vatAmount: 115.5, vatRate: 21, totalWithVat: 665.5,
      reverseCharge: false, platformCommission: 50, professionalPayout: 500, transferStatus: 'pending',
      discount: { originalAmount: 550, totalDiscount: 0 },
      ...payment,
    },
    ...extra,
  });

const milestoneRow = (bookingId: Types.ObjectId, index: number, fields: Record<string, any>) => Payment.collection.insertOne({
  booking: bookingId, customer: customerId, professional: professionalId, milestoneIndex: index, currency: 'EUR', method: 'card',
  amount: 550, netAmount: 550, vatAmount: 115.5, vatRate: 21, totalWithVat: 665.5, platformCommission: 50, professionalPayout: 500,
  ...fields,
} as any);

describeDb('round 5: Final Touches Part 3 follow-up (disposable Mongo)', () => {
  beforeAll(async () => {
    await mongoose.connect(testUri!, { dbName: `r6_remarks_${process.pid}_${Date.now().toString(36)}` });
    await Promise.all([Payment.syncIndexes(), StripeEvent.syncIndexes()]);
    await PlatformSettings.getCurrentConfig();
    await PlatformSettings.updateOne({}, { $set: { commissionPercent: 10 } });
    customerId = new Types.ObjectId();
    professionalId = new Types.ObjectId();
    await User.collection.insertMany([
      { _id: new Types.ObjectId(), role: 'admin', name: 'Admin', email: `a-${customerId}@r5.test` },
      { _id: customerId, role: 'customer', name: 'Farouk', email: `c-${customerId}@r5.test`, location },
      { _id: professionalId, role: 'professional', name: 'Janssen', email: `p-${professionalId}@r5.test`,
        stripe: { accountId: 'acct_r5', chargesEnabled: true, payoutsEnabled: true },
        businessInfo: { companyName: 'Janssen Electrical & Plumbing', country: 'BE', vatNumber: 'BE1001343569' } },
    ] as any[]);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    stripeMocks.supplierVat = { rate: 0, reverseCharge: true };
    await Promise.all([
      Booking.collection.deleteMany({}), Payment.collection.deleteMany({}),
      StripeEvent.collection.deleteMany({}), CancellationRequest.collection.deleteMany({}),
    ]);
    let transfers = 0;
    stripeMocks.transferCreate.mockImplementation(async (params: any) => {
      transfers += 1;
      return { id: `tr_${transfers}`, destination_payment: `py_${transfers}`, amount: params.amount };
    });
    stripeMocks.intentCreate.mockImplementation(async () => {
      intents += 1;
      const id = `pi_r5_${intents}`;
      return { id, client_secret: `${id}_secret`, status: 'requires_payment_method' };
    });
    stripeMocks.intentCancel.mockImplementation(async (id: string) => ({ id, status: 'canceled' }));
  });

  // ── C: a milestone refund lands on the refunded charge's row ───────────────
  it('C: records a milestone checkout refund on that milestone row (the booking row was refused by the intent index)', async () => {
    const { recordBasePaymentRefund } = await import('../../utils/paymentRefundLedger');
    const id = await seedMilestoneBooking([{ status: 'paid', paidStripePaymentIntentId: 'pi_m0', stripePaymentIntentId: 'pi_m0' }, {}, {}],
      { status: 'partially_refunded', milestoneIndex: 0, stripePaymentIntentId: 'pi_m0', stripeChargeId: 'ch_m0', refundAmount: 100 });
    await milestoneRow(id, 0, { status: 'completed', stripePaymentIntentId: 'pi_m0', stripeChargeId: 'ch_m0' });
    const booking = await Booking.findById(id);
    expect(await recordBasePaymentRefund({ booking, set: { status: 'partially_refunded' },
      refund: { amount: 100, refundId: 're_m0', kind: 'booking', status: 'succeeded', refundedAt: new Date() } })).toBe(true);
    const rows: any[] = await Payment.find({ booking: id }).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ milestoneIndex: 0, status: 'partially_refunded' });
    expect(rows[0].refunds.map((refund: any) => refund.refundId)).toEqual(['re_m0']);
    // The overview reads the same ledger.
    const { loadOverviewRefundLedgers } = await import('../../utils/paymentRefundLedger');
    const ledger = (await loadOverviewRefundLedgers([id])).get(String(id));
    expect(ledger).toEqual({ loaded: true, refunds: [{ amount: 100, kind: 'booking', status: 'succeeded' }] });
  });

  // ── A: a payout above what is left of its charge ───────────────────────────
  const seedOverCharge = async () => insertBooking({
    status: 'cancelled',
    quote: { amount: 375, currency: 'EUR', description: 'Paint' },
    vatDecision: { action: 'standard_rate', country: 'BE', standardRate: 21, appliedRate: 0, reverseCharge: true },
    payment: {
      status: 'partially_refunded', currency: 'EUR', stripePaymentIntentId: 'pi_bk146', stripeChargeId: 'ch_bk146',
      amount: 300, netAmount: 300, vatAmount: 0, vatRate: 0, totalWithVat: 300, reverseCharge: true,
      platformCommission: 0, professionalPayout: 375, transferStatus: 'pending',
      // A platform-funded discount: the customer paid less than the payout.
      discount: { pointsDiscountAmount: 75, totalDiscount: 75, originalAmount: 375 },
      refundAmount: 100, refundedAt: new Date(Date.now() - 60 * 60 * 1000),
    },
  });
  const refundedCharge = () => ({ ...charge('ch_bk146', 30000), amount: 30000, amount_refunded: 10000 });

  it('A: funds the payout from what is left of the charge and only the rest from the platform balance', async () => {
    const id = await seedOverCharge();
    stripeMocks.chargeRetrieve.mockResolvedValue(refundedCharge());
    expect(await captureAndTransferPayment(String(id))).toMatchObject({ success: true, outcome: 'transferred' });
    // Payout 375 - refund 100 = 275; the charge has 200 left after its refund.
    const calls = stripeMocks.transferCreate.mock.calls.map(([params, options]) => ({ params, options }));
    expect(calls).toHaveLength(2);
    expect(calls[0].params).toMatchObject({ amount: 7500 });
    expect(calls[0].params.source_transaction).toBeUndefined();
    expect(calls[1].params).toMatchObject({ amount: 20000, source_transaction: 'ch_bk146' });
    const stored: any = await Booking.findById(id).lean();
    expect(stored.payment).toMatchObject({ status: 'partially_refunded', transferStatus: 'succeeded', transferAmount: 20000,
      balanceTopUpAmount: 7500, balanceTopUpCurrency: 'EUR' });
  });

  it('A: a failed platform part keeps the reason and a retry sends it under a new key, never twice', async () => {
    const id = await seedOverCharge();
    stripeMocks.chargeRetrieve.mockResolvedValue(refundedCharge());
    const insufficient = Object.assign(new Error('Your account has insufficient funds.'), { type: 'StripeInvalidRequestError', statusCode: 400 });
    stripeMocks.transferCreate.mockRejectedValueOnce(insufficient);
    const failed = await captureAndTransferPayment(String(id));
    expect(failed).toMatchObject({ success: false, error: { code: 'TRANSFER_FAILED' } });
    let stored: any = await Booking.findById(id).lean();
    expect(stored.payment.transferStatus).toBe('failed');
    expect(stored.payment.transferFailureReason).toMatch(/insufficient funds/);
    expect(stored.payment.transferIdempotencyKey).toBeUndefined();
    const row: any = await Payment.findOne({ booking: id }).lean();
    expect(row).toMatchObject({ status: 'partially_refunded', transferStatus: 'failed' });
    // Only the platform part was attempted.
    expect(stripeMocks.transferCreate).toHaveBeenCalledTimes(1);
    const firstKey = stripeMocks.transferCreate.mock.calls[0][1].idempotencyKey;

    // Retry: the platform part under a new key, then the charge part.
    expect(await captureAndTransferPayment(String(id))).toMatchObject({ success: true });
    expect(stripeMocks.transferCreate).toHaveBeenCalledTimes(3);
    expect(stripeMocks.transferCreate.mock.calls[1][1].idempotencyKey).not.toBe(firstKey);
    stored = await Booking.findById(id).lean();
    expect(stored.payment).toMatchObject({ transferStatus: 'succeeded', transferAmount: 20000, balanceTopUpAmount: 7500 });
  });

  it('A: a recorded platform part is not sent again when the charge part is retried', async () => {
    const id = await seedOverCharge();
    stripeMocks.chargeRetrieve.mockResolvedValue(refundedCharge());
    const rejected = Object.assign(new Error('Destination account is restricted.'), { type: 'StripeInvalidRequestError', statusCode: 400 });
    let transfers = 0;
    stripeMocks.transferCreate.mockImplementation(async (params: any) => {
      transfers += 1;
      if (transfers === 2) throw rejected;
      return { id: `tr_${transfers}`, destination_payment: `py_${transfers}`, amount: params.amount };
    });
    expect(await captureAndTransferPayment(String(id))).toMatchObject({ success: false, error: { code: 'TRANSFER_FAILED' } });
    let stored: any = await Booking.findById(id).lean();
    expect(stored.payment).toMatchObject({ transferStatus: 'failed', balanceTopUpTransferId: 'tr_1', balanceTopUpAmount: 7500 });
    expect(stored.payment.transferFailureReason).toMatch(/Destination account is restricted/);
    expect(await captureAndTransferPayment(String(id))).toMatchObject({ success: true });
    const amounts = stripeMocks.transferCreate.mock.calls.map(([params]) => params.amount);
    expect(amounts).toEqual([7500, 20000, 20000]);
    stored = await Booking.findById(id).lean();
    expect(stored.payment).toMatchObject({ transferStatus: 'succeeded', stripeTransferId: 'tr_3', balanceTopUpAmount: 7500 });
  });
});
