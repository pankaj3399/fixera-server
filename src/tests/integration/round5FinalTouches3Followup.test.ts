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
    paymentIntents: { create: stripeMocks.intentCreate, retrieve: stripeMocks.intentRetrieve, cancel: stripeMocks.intentCancel, update: vi.fn(),
      // Stripe's search (round 6 E: without it nothing is reopened).
      search: vi.fn(async () => ({ data: [] })) },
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
    await mongoose.connect(testUri!, { dbName: `r5_ft3f_${process.pid}_${Date.now().toString(36)}` });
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

  // ── Point 5 ────────────────────────────────────────────────────────────────
  const seedBk150 = async () => {
    const id = await insertBooking({
      status: 'cancelled',
      quote: { amount: 375, currency: 'EUR', description: 'Paint the Interior Walls at a Fixed Price' },
      vatDecision: { action: 'standard_rate', country: 'BE', standardRate: 21, appliedRate: 0, reverseCharge: true },
      payment: {
        status: 'partially_refunded', currency: 'EUR', stripePaymentIntentId: 'pi_bk150', stripeChargeId: 'ch_bk150',
        amount: 410.68, netAmount: 410.68, vatAmount: 0, vatRate: 0, totalWithVat: 410.68, reverseCharge: true,
        platformCommission: 35.68, professionalPayout: 375, transferStatus: 'pending',
        refundAmount: 250, refundedAt: new Date(Date.now() - 60 * 60 * 1000), refundReason: 'Customer accepted negotiated refund',
        discount: { loyaltyAmount: 8.38, totalDiscount: 8.38, originalAmount: 419.06 },
      },
    });
    await Payment.collection.insertOne({
      booking: id, customer: customerId, professional: professionalId, milestoneIndex: null, currency: 'EUR', method: 'card',
      status: 'partially_refunded', stripePaymentIntentId: 'pi_bk150', stripeChargeId: 'ch_bk150',
      amount: 410.68, netAmount: 410.68, vatAmount: 0, vatRate: 0, totalWithVat: 410.68, reverseCharge: true,
      platformCommission: 35.68, professionalPayout: 375, transferStatus: 'pending',
      refunds: [{ amount: 250, kind: 'booking', refundId: 're_bk150', status: 'succeeded', refundedAt: new Date() }],
    } as any);
    stripeMocks.chargeRetrieve.mockResolvedValue(charge('ch_bk150', 41068));
    return id;
  };

  it('Point 5: the professional is paid the remaining 125.00 after the 250.00 partial refund', async () => {
    const id = await seedBk150();
    await payOutPartialRefundRemainder(String(id));
    expect(stripeMocks.transferCreate).toHaveBeenCalledTimes(1);
    const [params] = stripeMocks.transferCreate.mock.calls[0];
    expect(params).toMatchObject({ amount: 12500, currency: 'eur', destination: 'acct_r5', source_transaction: 'ch_bk150' });
    const stored: any = await Booking.findById(id).lean();
    // The refund stays visible; the payout is recorded with its amount.
    expect(stored.payment).toMatchObject({ status: 'partially_refunded', transferStatus: 'succeeded', stripeTransferId: 'tr_1', transferAmount: 12500 });
    const row: any = await Payment.findOne({ booking: id }).lean();
    expect(row).toMatchObject({ status: 'partially_refunded', transferStatus: 'succeeded', transferAmount: 12500, transferCurrency: 'EUR' });
    // Idempotent: a second run (cron retry) never pays twice.
    await payOutPartialRefundRemainder(String(id));
    expect(stripeMocks.transferCreate).toHaveBeenCalledTimes(1);
  });

  it('Point 5: with supplier VAT the remainder payout carries VAT on the remainder only', async () => {
    stripeMocks.supplierVat = { rate: 21, reverseCharge: false };
    const id = await seedBk150();
    await payOutPartialRefundRemainder(String(id));
    // 125.00 + 21 % = 151.25
    expect(stripeMocks.transferCreate.mock.calls[0][0].amount).toBe(15125);
  });

  it('Point 5 / round 6 F: the milestone refund maximum is the sum of the PAID milestones, completed ones included', async () => {
    const id = await seedMilestoneBooking(
      [
        { status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' },
        { workStatus: 'in_progress' },
        { workStatus: 'pending' },
      ],
      { status: 'authorized', milestoneIndex: 0, stripePaymentIntentId: 'pi_v0', stripeChargeId: 'ch_v0' },
    );
    await milestoneRow(id, 0, { status: 'authorized', stripePaymentIntentId: 'pi_v0', stripeChargeId: 'ch_v0' });
    const booking = await Booking.findById(id);
    // Before: the max was the last checkout's customer net (519.63 in ft3f-05).
    // QA1 F3 made it 2 x 500 + 21 % = 1210 (the two milestones not completed,
    // one of them unpaid). Round 6 F: only paid milestones are refundable,
    // completed or not: the Voorschot's 500 + 21 % = 605 (Fixtract's 50 fee
    // and its VAT stay).
    expect(maxRefundOffer(booking)).toBe(605);
    await CancellationRequest.create({ booking: id, requestedBy: customerId, requestedRole: 'customer', status: 'pending', reason: 'Poor communication' });

    const tooHigh = response();
    await professionalRespondToCancellation({ user: { _id: professionalId }, params: { bookingId: String(id) }, body: { decision: 'counter', amount: 605.01 } } as any, tooHigh);
    expect(tooHigh.statusCode).toBe(400);
    expect(tooHigh.body.data.maxCounterOffer).toBe(605);

    const both = response();
    await professionalRespondToCancellation({ user: { _id: professionalId }, params: { bookingId: String(id) }, body: { decision: 'counter', amount: 605 } } as any, both);
    expect(both.statusCode).toBe(200);

    // Accepted: the completed, paid Voorschot is refunded on its charge.
    stripeMocks.refundCreate.mockResolvedValue({ id: 're_v0', amount: 60500, status: 'succeeded', created: Math.floor(Date.now() / 1000) });
    const accepted = response();
    await customerRespondToCounterOffer({ user: { _id: customerId }, params: { bookingId: String(id) }, body: { decision: 'accept' } } as any, accepted);
    expect(accepted.statusCode).toBe(200);
    expect(stripeMocks.refundCreate).toHaveBeenCalledTimes(1);
    expect(stripeMocks.refundCreate.mock.calls[0][0]).toMatchObject({ payment_intent: 'pi_v0', amount: 60500 });
    const ended: any = await Booking.findById(id).lean();
    expect(ended).toMatchObject({ status: 'cancelled', payment: { status: 'partially_refunded', refundAmount: 605 } });
  });

  it('Point 5: a direct booking offer is capped at the professional share (excluding the Fixtract fee)', async () => {
    const id = await seedBk150();
    await Booking.updateOne({ _id: id }, { $set: { status: 'in_progress', 'payment.status': 'authorized' }, $unset: { 'payment.refundAmount': '' } });
    expect(maxRefundOffer(await Booking.findById(id))).toBe(375);
  });

  // ── 13B ────────────────────────────────────────────────────────────────────
  it('13B: a payout above the customer charge is transferred from the platform balance', async () => {
    stripeMocks.supplierVat = { rate: 6, reverseCharge: false };
    // BK-2026-000134: extra costs cancelled by the dispute; the customer paid
    // 169.53 (platform-funded discounts), the professional is owed 237.49 + 6 %.
    const id = await insertBooking({
      status: 'completed',
      quote: { amount: 250, currency: 'EUR', description: 'Paint Interior Walls Priced per m²' },
      extraCosts: [{ type: 'unit_adjustment', name: 'Unit-based adjustment', justification: 'One more m²', amount: 10 }],
      extraCostTotal: 0,
      extraCostStatus: 'confirmed',
      payment: {
        status: 'authorized', currency: 'EUR', stripePaymentIntentId: 'pi_bk134', stripeChargeId: 'ch_bk134',
        amount: 159.93, netAmount: 159.93, vatAmount: 9.6, vatRate: 6, totalWithVat: 169.53, reverseCharge: false,
        platformCommission: 0, professionalPayout: 237.49, transferStatus: 'pending',
        discount: { repeatBuyerAmount: 12.51, pointsDiscountAmount: 90, totalDiscount: 102.51, originalAmount: 262.44 },
      },
    });
    stripeMocks.chargeRetrieve.mockResolvedValue(charge('ch_bk134', 16953));
    expect(await captureAndTransferPayment(String(id))).toMatchObject({ success: true });
    // Before: blocked as "does not reconcile" and nothing was recorded.
    // Round 6 A: the charge funds what it holds (169.53), only the rest
    // (82.21) comes from the platform balance; 251.74 in all.
    const [topUp] = stripeMocks.transferCreate.mock.calls[0];
    const [main] = stripeMocks.transferCreate.mock.calls[1];
    expect(topUp).toMatchObject({ amount: 8221 });
    expect(topUp.source_transaction).toBeUndefined();
    expect(main).toMatchObject({ amount: 16953, source_transaction: 'ch_bk134' });
    const stored: any = await Booking.findById(id).lean();
    expect(stored.payment).toMatchObject({ status: 'completed', transferStatus: 'succeeded', transferAmount: 16953,
      balanceTopUpAmount: 8221, payoutTransferredGross: 251.74 });
  });

  // ── 19D ────────────────────────────────────────────────────────────────────
  it('19D: every milestone payout is recorded on its own payment record with its own amount', async () => {
    stripeMocks.supplierVat = { rate: 21, reverseCharge: false };
    const id = await seedMilestoneBooking(
      [
        { status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_m0', stripePaymentIntentId: 'pi_m0' },
        { status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_m1', stripePaymentIntentId: 'pi_m1' },
        { status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_m2', stripePaymentIntentId: 'pi_m2' },
      ],
      { status: 'authorized', milestoneIndex: 2, stripePaymentIntentId: 'pi_m2', stripeChargeId: 'ch_m2' },
      { status: 'completed' },
    );
    for (const index of [0, 1, 2]) await milestoneRow(id, index, { status: 'authorized', stripePaymentIntentId: `pi_m${index}` });
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => ({ id: intentId, latest_charge: { id: intentId.replace('pi_', 'ch_') } }));
    stripeMocks.chargeRetrieve.mockImplementation(async (chargeId: string) => charge(chargeId, 66550));
    expect(await captureAndTransferPayment(String(id))).toMatchObject({ success: true });
    // 500.00 + 21 % = 605.00 per milestone, each from its own charge.
    expect(stripeMocks.transferCreate.mock.calls.map(([params]) => [params.source_transaction, params.amount])).toEqual([
      ['ch_m0', 60500], ['ch_m1', 60500], ['ch_m2', 60500],
    ]);
    const rows: any[] = await Payment.find({ booking: id }).sort({ milestoneIndex: 1 }).lean();
    expect(rows.map((row) => [row.milestoneIndex, row.transferStatus, row.transferAmount])).toEqual([
      [0, 'succeeded', 60500], [1, 'succeeded', 60500], [2, 'succeeded', 60500],
    ]);
  });

  // ── 19E ────────────────────────────────────────────────────────────────────
  const succeeded = (id: string, bookingId: Types.ObjectId, cents = 66550) => ({
    id, status: 'succeeded', amount: cents, currency: 'eur', latest_charge: `ch_${id}`, metadata: { bookingId: String(bookingId) },
  });

  it('19E: a milestone marked paid whose charge was never recorded is recorded from Stripe', async () => {
    // BK-2026-000152: Phase 1 "Paid" with "customer charge not recorded".
    const id = await seedMilestoneBooking(
      [
        { status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' },
        { status: 'paid', workStatus: 'completed', paidAt: new Date(), paidStripePaymentIntentId: 'pi_ph1', stripePaymentIntentId: 'pi_ph1' },
        { workStatus: 'in_progress' },
      ],
      { status: 'authorized', milestoneIndex: 0, stripePaymentIntentId: 'pi_v0' },
    );
    await milestoneRow(id, 0, { status: 'authorized', stripePaymentIntentId: 'pi_v0' });
    await milestoneRow(id, 1, { status: 'pending', stripePaymentIntentId: 'pi_ph1' });
    await Booking.updateOne({ _id: id }, { $push: { paymentDiscountLedger: { paymentIntentId: 'pi_v0', milestoneIndex: 0, netAmount: 550, vatAmount: 115.5, totalWithVat: 665.5, professionalPayout: 500, recordedAt: new Date() } } } as any);
    expect(await unrecordedPaidMilestones(String(id))).toEqual([1]);

    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => succeeded(intentId, id));
    const outcome = await reconcileMilestonePayments(String(id));
    expect(outcome).toMatchObject({ recorded: [1], reopened: [], unresolved: [] });
    expect(await Payment.findOne({ booking: id, milestoneIndex: 1 }).lean()).toMatchObject({ status: 'authorized', stripeChargeId: 'ch_pi_ph1' });
    expect(await unrecordedPaidMilestones(String(id))).toEqual([]);
    // Idempotent.
    expect(await reconcileMilestonePayments(String(id))).toMatchObject({ recorded: [], reopened: [], unresolved: [] });
  });

  it('19E: a milestone marked paid without any charge is reopened so the customer can pay it', async () => {
    const id = await seedMilestoneBooking(
      [
        { status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' },
        { status: 'paid', workStatus: 'in_progress', paidAt: new Date(), paidStripePaymentIntentId: 'pi_unpaid', stripePaymentIntentId: 'pi_unpaid' },
        { workStatus: 'pending' },
      ],
      { status: 'authorized', milestoneIndex: 0, stripePaymentIntentId: 'pi_v0' },
    );
    await milestoneRow(id, 0, { status: 'authorized', stripePaymentIntentId: 'pi_v0' });
    stripeMocks.intentRetrieve.mockResolvedValue({ id: 'pi_unpaid', status: 'canceled', amount: 66550, currency: 'eur', metadata: { bookingId: String(id) } });
    expect(await reconcileMilestonePayments(String(id))).toMatchObject({ recorded: [], reopened: [1] });
    const stored: any = await Booking.findById(id).lean();
    expect(stored.milestonePayments[1].status).toBe('pending');
    expect(stored.milestonePayments[1].paidAt).toBeUndefined();
    // QA1 N6: an intent that is already canceled is not cancelled again.
    expect(stripeMocks.intentCancel).not.toHaveBeenCalled();
  });

  it('19E (CodeRabbit review 2): a charge recorded while the reopen runs is never reopened', async () => {
    const id = await seedMilestoneBooking(
      [
        { status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' },
        { status: 'paid', workStatus: 'in_progress', paidAt: new Date(), paidStripePaymentIntentId: 'pi_unpaid', stripePaymentIntentId: 'pi_unpaid' },
        { workStatus: 'pending' },
      ],
      { status: 'authorized', milestoneIndex: 0, stripePaymentIntentId: 'pi_v0' },
    );
    await milestoneRow(id, 0, { status: 'authorized', stripePaymentIntentId: 'pi_v0' });
    stripeMocks.intentRetrieve.mockResolvedValue({ id: 'pi_unpaid', status: 'requires_payment_method', amount: 66550, currency: 'eur', metadata: { bookingId: String(id) } });
    stripeMocks.intentCancel.mockImplementationOnce(async (intentId: string) => {
      // A webhook records another succeeded intent on milestone 1 meanwhile.
      await Booking.updateOne({ _id: id }, { $set: {
        'milestonePayments.1.paidStripePaymentIntentId': 'pi_late', 'milestonePayments.1.stripePaymentIntentId': 'pi_late',
      } });
      return { id: intentId, status: 'canceled' };
    });
    expect(await reconcileMilestonePayments(String(id))).toMatchObject({ reopened: [], unresolved: [1] });
    const stored: any = await Booking.findById(id).lean();
    expect(stored.milestonePayments[1]).toMatchObject({ status: 'paid', paidStripePaymentIntentId: 'pi_late' });
  });

  it('19E (CodeRabbit review 2): a milestone whose row was settled meanwhile is not reopened', async () => {
    const id = await seedMilestoneBooking(
      [
        { status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' },
        { status: 'paid', workStatus: 'in_progress', paidAt: new Date(), paidStripePaymentIntentId: 'pi_unpaid', stripePaymentIntentId: 'pi_unpaid' },
        { workStatus: 'pending' },
      ],
      { status: 'authorized', milestoneIndex: 0, stripePaymentIntentId: 'pi_v0' },
    );
    await milestoneRow(id, 0, { status: 'authorized', stripePaymentIntentId: 'pi_v0' });
    await milestoneRow(id, 1, { status: 'pending', stripePaymentIntentId: 'pi_unpaid' });
    stripeMocks.intentRetrieve.mockResolvedValue({ id: 'pi_unpaid', status: 'requires_payment_method', amount: 66550, currency: 'eur', metadata: { bookingId: String(id) } });
    stripeMocks.intentCancel.mockImplementationOnce(async (intentId: string) => {
      // Another recorder wrote the row and stopped before the milestone.
      await Payment.updateOne({ booking: id, milestoneIndex: 1 }, { $set: { status: 'authorized', stripePaymentIntentId: 'pi_late' } });
      return { id: intentId, status: 'canceled' };
    });
    expect(await reconcileMilestonePayments(String(id))).toMatchObject({ reopened: [] });
    expect(((await Booking.findById(id).lean()) as any).milestonePayments[1].status).toBe('paid');
  });

  const seedOpenCheckout = async () => {
    const id = await seedMilestoneBooking(
      [{ status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' }, { workStatus: 'in_progress' }, { workStatus: 'pending' }],
      { status: 'pending', milestoneIndex: 1, stripePaymentIntentId: 'pi_open', stripeClientSecret: 'pi_open_secret', totalWithVat: 665.5 },
    );
    await milestoneRow(id, 0, { status: 'authorized', stripePaymentIntentId: 'pi_v0' });
    await milestoneRow(id, 1, { status: 'pending', stripePaymentIntentId: 'pi_open' });
    await Booking.updateOne({ _id: id }, { $push: { paymentDiscountLedger: { paymentIntentId: 'pi_v0', milestoneIndex: 0, netAmount: 550, vatAmount: 115.5, totalWithVat: 665.5, professionalPayout: 500, recordedAt: new Date() } } } as any);
    return id;
  };

  it('19E: a checkout the customer already paid is applied, never replaced or shown again', async () => {
    const id = await seedOpenCheckout();
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => succeeded(intentId, id));
    const again = await createPaymentIntent(String(id), String(customerId), 0, 1);
    expect(again).toMatchObject({ success: false, error: { code: 'PAYMENT_ALREADY_RECEIVED' } });
    // No second PaymentIntent, the paid one is not cancelled.
    expect(stripeMocks.intentCreate).not.toHaveBeenCalled();
    expect(stripeMocks.intentCancel).not.toHaveBeenCalled();
    const stored: any = await Booking.findById(id).select('+paymentDiscountLedger').lean();
    expect(stored.milestonePayments[1]).toMatchObject({ status: 'paid', paidStripePaymentIntentId: 'pi_open' });
    expect(stored.payment.status).toBe('authorized');
    expect(stored.paymentDiscountLedger.some((entry: any) => entry.milestoneIndex === 1)).toBe(true);
    expect(await Payment.findOne({ booking: id, milestoneIndex: 1 }).lean()).toMatchObject({ status: 'authorized' });
  });

  it('19E: the confirm call of a paid but replaced checkout reports success and records it', async () => {
    const id = await seedOpenCheckout();
    // The customer paid pi_paid; the booking moved on to pi_open meanwhile.
    // pi_paid was created for milestone 1 (its metadata), like the open one.
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => (intentId === 'pi_paid'
      ? { ...succeeded('pi_paid', id), metadata: { bookingId: String(id), milestoneIndex: '1' } }
      : { id: intentId, status: 'requires_payment_method', amount: 66550, currency: 'eur', metadata: { bookingId: String(id), milestoneIndex: '1' } }));
    const res = response();
    await confirmPayment({ user: { _id: customerId }, body: { bookingId: String(id), paymentIntentId: 'pi_paid' } } as any, res);
    // Before: 400 PAYMENT_INTENT_MISMATCH, hidden by the page, form shown again.
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ success: true, data: { reconciled: true } });
    // The replaced (unpaid) checkout is cancelled and the paid intent adopted.
    expect(stripeMocks.intentCancel).toHaveBeenCalledWith('pi_open');
    const stored: any = await Booking.findById(id).lean();
    expect(stored.payment).toMatchObject({ stripePaymentIntentId: 'pi_paid', status: 'authorized' });
    expect(stored.milestonePayments[1]).toMatchObject({ status: 'paid', paidStripePaymentIntentId: 'pi_paid' });
    expect(await Payment.findOne({ booking: id, milestoneIndex: 1 }).lean()).toMatchObject({ status: 'authorized', stripePaymentIntentId: 'pi_paid' });
    expect(await StripeEvent.countDocuments({ 'reconciliation.paymentIntentId': 'pi_paid', 'reconciliation.resolvedAt': null })).toBe(0);
  });

  it('19E (CodeRabbit review 2): an adoption interrupted after the booking write is finished on the next run', async () => {
    const id = await seedOpenCheckout();
    // The booking already holds the adopted pi_paid; the row write failed and
    // the row still names the cancelled pi_open.
    await Booking.updateOne({ _id: id }, { $set: { 'payment.stripePaymentIntentId': 'pi_paid' }, $unset: { 'payment.stripeClientSecret': '' } });
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => (intentId === 'pi_paid'
      ? { ...succeeded('pi_paid', id), metadata: { bookingId: String(id), milestoneIndex: '1' } }
      : { id: intentId, status: 'canceled', amount: 66550, currency: 'eur', metadata: { bookingId: String(id), milestoneIndex: '1' } }));
    expect(await reconcileMilestonePayments(String(id))).toMatchObject({ currentIntentSettled: true });
    expect(await Payment.findOne({ booking: id, milestoneIndex: 1 }).lean()).toMatchObject({ status: 'authorized', stripePaymentIntentId: 'pi_paid' });
    const stored: any = await Booking.findById(id).lean();
    expect(stored.milestonePayments[1]).toMatchObject({ status: 'paid', paidStripePaymentIntentId: 'pi_paid' });
  });

  it('19E (CodeRabbit review 2): a webhook settling an adopted intent first takes the stale row over', async () => {
    const id = await seedOpenCheckout();
    // The booking adopted pi_paid; the row write failed and still names pi_open.
    await Booking.updateOne({ _id: id }, { $set: { 'payment.stripePaymentIntentId': 'pi_paid' }, $unset: { 'payment.stripeClientSecret': '' } });
    await settleSucceededPaymentIntent({ ...succeeded('pi_paid', id), metadata: { bookingId: String(id), milestoneIndex: '1' } } as any);
    expect(await Payment.findOne({ booking: id, milestoneIndex: 1 }).lean()).toMatchObject({ status: 'authorized', stripePaymentIntentId: 'pi_paid' });
    expect(await Payment.countDocuments({ booking: id, milestoneIndex: 1 })).toBe(1);
  });

  it('19E: a failing Payment row write no longer fails the confirm call after the milestone is paid', async () => {
    const id = await seedOpenCheckout();
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => succeeded(intentId, id));
    const spy = vi.spyOn(Payment, 'updateOne').mockRejectedValueOnce(new Error('E11000 duplicate key'));
    try {
      const res = response();
      await confirmPayment({ user: { _id: customerId }, body: { bookingId: String(id), paymentIntentId: 'pi_open' } } as any, res);
      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
    } finally {
      spy.mockRestore();
    }
    // The charge is recorded (ledger), so the milestone is not "paid without a charge".
    expect(await unrecordedPaidMilestones(String(id))).toEqual([]);
  });
});
