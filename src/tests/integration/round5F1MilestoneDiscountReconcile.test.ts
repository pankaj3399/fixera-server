import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Round 5 QA6 F1 on real Mongo (BK-2026-000096). A 3-milestone quotation of
 * 200 / 300 / 400 at 21 % VAT for a Silver (2 %, cap 25) customer: the
 * loyalty discount is 18, split 4 / 6 / 8. Milestone 1 is put in the
 * BK-2026-000152 state (paid, its Payment row pending, its ledger entry
 * missing) and the automatic reconcile records it again. Before the fix the
 * entry read "no discount", so milestone 3's checkout gave 12 instead of 8
 * and the FIX invoice showed 896 of service and 18 of loyalty.
 *
 * Milestones 2 and 3 are paid through the real checkout and webhook code;
 * Stripe is a stand-in that remembers the intents it created.
 */

vi.hoisted(() => {
  process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_round5_f1';
  process.env.STRIPE_PLATFORM_COMMISSION_PERCENT = '0';
});

const stripeMocks = vi.hoisted(() => ({
  intents: new Map<string, any>(),
  intentCreate: vi.fn(),
  intentRetrieve: vi.fn(),
  intentCancel: vi.fn(),
}));

vi.mock('../../services/stripe', () => ({
  stripe: {
    paymentIntents: { create: stripeMocks.intentCreate, retrieve: stripeMocks.intentRetrieve, cancel: stripeMocks.intentCancel, update: vi.fn(),
      // Stripe's search (round 6 E: without it nothing is reopened).
      search: vi.fn(async () => ({ data: [] })) },
    charges: { retrieve: vi.fn() },
    balanceTransactions: { retrieve: vi.fn() },
    transfers: { create: vi.fn(), createReversal: vi.fn() },
    refunds: { create: vi.fn(), list: vi.fn(async () => ({ data: [], has_more: false })) },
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

import Booking from '../../models/booking';
import Payment from '../../models/payment';
import User from '../../models/user';
import PlatformSettings from '../../models/platformSettings';
import StripeEvent from '../../models/stripeEvent';
import DiscountCodeUsage from '../../models/discountCodeUsage';
import LoyaltyConfig, { defaultLoyaltyTiers } from '../../models/loyaltyConfig';
import { createPaymentIntent } from '../../handlers/Stripe/payment';
import { settleSucceededPaymentIntent } from '../../handlers/Stripe/webhooks';
import { reconcileMilestonePayments } from '../../utils/milestonePaymentReconcile';
import { buildUblInvoiceXml } from '../../services/invoiceArtifacts';

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = testUri && /test/i.test(testUri) ? describe : describe.skip;
const platform = { name: 'Qlab BV', vatNumber: 'BE1002103337', country: 'BE' };
const location = { type: 'Point', coordinates: [4.35, 50.85], address: 'Meidoorn 8', city: 'Mortsel', postalCode: '2640', country: 'BE' };

const amount = (xml: string, tag: string) => Number(xml.match(new RegExp(`<cbc:${tag}[^>]*>([^<]+)<`))![1]);
const invoiceLineAmounts = (xml: string) => [...xml.matchAll(/<cac:InvoiceLine>([\s\S]*?)<\/cac:InvoiceLine>/g)]
  .map(([, body]) => Number(body.match(/<cbc:LineExtensionAmount[^>]*>([^<]+)</)![1]));
const allowances = (xml: string) => [...xml.matchAll(/<cac:AllowanceCharge>([\s\S]*?)<\/cac:AllowanceCharge>/g)].map(([, body]) => ({
  reason: body.match(/<cbc:AllowanceChargeReason>([^<]+)</)?.[1],
  amount: Number(body.match(/<cbc:Amount[^>]*>([^<]+)</)![1]),
}));
const sum = (values: number[]) => Math.round(values.reduce((total, value) => total + value, 0) * 100) / 100;

let customerId: Types.ObjectId;
let professionalId: Types.ObjectId;

const seedBk096 = async () => {
  const id = new Types.ObjectId();
  await Booking.collection.insertOne({
    _id: id,
    bookingNumber: `BK-F1-${String(id).slice(-6)}`,
    bookingType: 'professional',
    customer: customerId,
    professional: professionalId,
    location,
    status: 'booked',
    vatDecision: { action: 'standard_rate', country: 'BE', standardRate: 21, appliedRate: 21, reverseCharge: false },
    rfqData: { serviceType: 'Kitchen', description: 'QA6 kitchen' },
    quote: { amount: 900, currency: 'EUR', description: 'QA6 kitchen' },
    milestonePayments: [
      { title: 'QA6 Voorschot', amount: 200, dueCondition: 'on_start', order: 0, status: 'pending', workStatus: 'pending' },
      { title: 'QA6 Phase 1', amount: 300, dueCondition: 'on_milestone_start', order: 1, status: 'pending', workStatus: 'pending' },
      { title: 'QA6 Phase 2', amount: 400, dueCondition: 'on_milestone_start', order: 2, status: 'pending', workStatus: 'pending' },
    ],
    createdAt: new Date(),
    updatedAt: new Date(),
  } as any);
  return id;
};

/** The customer pays the checkout of `index` through the real code; Stripe reports success. */
const payMilestone = async (id: Types.ObjectId, index: number) => {
  if (index > 0) await Booking.updateOne({ _id: id }, { $set: { [`milestonePayments.${index}.workStatus`]: 'in_progress', status: 'in_progress' } });
  const created = await createPaymentIntent(String(id), String(customerId), 0, index);
  expect(created).toMatchObject({ success: true, milestoneIndex: index });
  const intent = stripeMocks.intents.get(created.paymentIntentId!);
  intent.status = 'succeeded';
  await settleSucceededPaymentIntent(intent);
  return intent;
};

const ledgerOf = async (id: Types.ObjectId) => {
  const stored: any = await Booking.findById(id).select('+paymentDiscountLedger').lean();
  return [...(stored.paymentDiscountLedger || [])].sort((a: any, b: any) => a.milestoneIndex - b.milestoneIndex);
};

describeDb('round 5 QA6 F1: a re-recorded milestone keeps its discount (disposable Mongo)', () => {
  beforeAll(async () => {
    await mongoose.connect(testUri!, { dbName: `r5_f1_${process.pid}_${Date.now().toString(36)}` });
    await Promise.all([Payment.syncIndexes(), StripeEvent.syncIndexes()]);
    await PlatformSettings.getCurrentConfig();
    await PlatformSettings.updateOne({}, { $set: { commissionPercent: 0 } });
    await LoyaltyConfig.collection.deleteMany({});
    await LoyaltyConfig.collection.insertOne({
      globalSettings: { isEnabled: true, minBookingAmount: 10, roundingRule: 'floor' },
      tiers: defaultLoyaltyTiers().map((tier: any) => (tier.name === 'Silver'
        ? { ...tier, discountPercentage: 2, maxDiscountAmount: 25, isActive: true }
        : tier)),
      lastModifiedBy: new Types.ObjectId(),
      version: 1,
    } as any);
    customerId = new Types.ObjectId();
    professionalId = new Types.ObjectId();
    await User.collection.insertMany([
      { _id: new Types.ObjectId(), role: 'admin', name: 'Admin', email: `a-${customerId}@f1.test` },
      { _id: customerId, role: 'customer', name: 'qa-r5-c2', email: `c-${customerId}@f1.test`, location,
        loyaltyLevel: 'Silver', totalSpent: 1500 },
      { _id: professionalId, role: 'professional', name: 'qa-c-sophie', email: `p-${professionalId}@f1.test`,
        stripe: { accountId: 'acct_f1', chargesEnabled: true, payoutsEnabled: true },
        businessInfo: { companyName: 'Sophie Dubois', country: 'BE', vatNumber: 'BE1001343569' } },
    ] as any[]);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    stripeMocks.intents.clear();
    await Promise.all([Booking.collection.deleteMany({}), Payment.collection.deleteMany({}), StripeEvent.collection.deleteMany({})]);
    let created = 0;
    stripeMocks.intentCreate.mockImplementation(async (params: any) => {
      created += 1;
      const id = `pi_f1_${created}`;
      const intent = { id, client_secret: `${id}_secret`, status: 'requires_payment_method', amount: params.amount,
        currency: params.currency, metadata: params.metadata, latest_charge: `ch_f1_${created}` };
      stripeMocks.intents.set(id, intent);
      return { ...intent };
    });
    stripeMocks.intentRetrieve.mockImplementation(async (id: string) => {
      const intent = stripeMocks.intents.get(id);
      if (!intent) throw Object.assign(new Error('No such payment_intent'), { code: 'resource_missing', statusCode: 404 });
      return { ...intent };
    });
    stripeMocks.intentCancel.mockImplementation(async (id: string) => {
      const intent = stripeMocks.intents.get(id);
      intent.status = 'canceled';
      return { ...intent };
    });
  });

  it.each([
    ['a row written by the current checkout (it keeps its own discount)', false],
    ['a legacy row with no discount snapshot (staging BK-096)', true],
  ])('BK-096 with %s: 4 / 6 / 8 off, 18 in total, FIX lines 900 and loyalty 18', async (_label, legacyRow) => {
    const id = await seedBk096();

    // Milestone 1: 200 - 4 = 196 + 21 % = 237.16.
    const first = await payMilestone(id, 0);
    expect(first.amount).toBe(23716);
    expect((await ledgerOf(id))[0]).toMatchObject({ milestoneIndex: 0, originalAmount: 200, loyaltyAmount: 4, totalDiscount: 4 });

    // QA's BK-152 state: milestone 1 stays paid, its row is pending without a
    // charge, its ledger entry is gone; milestone 2 is marked paid on a new
    // untagged intent that was never confirmed.
    await Payment.updateOne({ booking: id, milestoneIndex: 0 }, {
      $set: { status: 'pending' }, $unset: { stripeChargeId: '', authorizedAt: '', capturedAt: '', ...(legacyRow ? { discount: '' } : {}) },
    });
    if (!legacyRow) expect((await Payment.findOne({ booking: id, milestoneIndex: 0 }).lean())?.discount).toMatchObject({ loyaltyAmount: 4, originalAmount: 200 });
    stripeMocks.intents.set('pi_sim', { id: 'pi_sim', status: 'requires_payment_method', amount: 35574, currency: 'eur', metadata: { bookingId: String(id) } });
    await Booking.updateOne({ _id: id }, {
      $set: {
        'milestonePayments.1.status': 'paid', 'milestonePayments.1.stripePaymentIntentId': 'pi_sim', 'milestonePayments.1.paidAt': new Date(),
        'payment.status': 'authorized', 'payment.stripePaymentIntentId': 'pi_sim', 'payment.milestoneIndex': 1,
        'payment.netAmount': 294, 'payment.totalWithVat': 355.74,
        'payment.discount': { loyaltyTier: 'Silver', loyaltyPercentage: 2, loyaltyAmount: 6, totalDiscount: 6, originalAmount: 300 },
      },
      $pull: { paymentDiscountLedger: { milestoneIndex: 0 } },
    } as any);

    const outcome = await reconcileMilestonePayments(String(id));
    expect(outcome).toMatchObject({ recorded: [0], reopened: [1], unresolved: [] });
    const [recovered] = await ledgerOf(id);
    // Before: originalAmount 0, loyaltyAmount 0, totalDiscount 0.
    expect(recovered).toMatchObject({
      paymentIntentId: first.id, milestoneIndex: 0, netAmount: 196, totalWithVat: 237.16,
      originalAmount: 200, loyaltyAmount: 4, totalDiscount: 4,
    });
    expect(await Payment.findOne({ booking: id, milestoneIndex: 0 }).lean()).toMatchObject({ status: 'authorized', stripePaymentIntentId: first.id });

    // Milestones 2 and 3 through the real checkout.
    const second = await payMilestone(id, 1);
    expect(second.amount).toBe(35574);
    const third = await payMilestone(id, 2);
    // 400 - 8 = 392 + 21 % = 474.32 (before: 400 - 12 = 388, 469.48).
    expect(third.amount).toBe(47432);

    const ledger = await ledgerOf(id);
    expect(ledger.map((entry: any) => [entry.milestoneIndex, entry.originalAmount, entry.loyaltyAmount, entry.totalDiscount])).toEqual([
      [0, 200, 4, 4], [1, 300, 6, 6], [2, 400, 8, 8],
    ]);
    expect(sum(ledger.map((entry: any) => entry.loyaltyAmount))).toBe(18);

    // The FIX invoice: service 900, loyalty 18, total = what was collected.
    await Payment.updateMany({ booking: id }, { $set: { status: 'completed' } });
    await Booking.updateOne({ _id: id }, { $set: { status: 'completed', 'payment.status': 'completed' } });
    const booking: any = await Booking.findById(id).select('+paymentDiscountLedger').populate('customer').populate('professional');
    booking.__settledPayments = await Payment.find({ booking: id, status: 'completed' }).lean();
    const xml = buildUblInvoiceXml(booking, 'FIX-F1', new Date(), { selfBilling: false, platform });
    // Before: lines 896.00 and loyalty 18 (with 22 actually given).
    expect(sum(invoiceLineAmounts(xml))).toBe(900);
    expect(allowances(xml)).toEqual([expect.objectContaining({ amount: 18 })]);
    expect(amount(xml, 'TaxExclusiveAmount')).toBe(882);
    expect(amount(xml, 'TaxInclusiveAmount')).toBe(sum([237.16, 355.74, 474.32]));
  });

  it('a legacy row whose discount cannot be rebuilt is left for an operator, never recorded as no discount', async () => {
    const id = await seedBk096();
    const first = await payMilestone(id, 0);
    await Payment.updateOne({ booking: id, milestoneIndex: 0 }, { $set: { status: 'pending' }, $unset: { discount: '', stripeChargeId: '' } });
    await Booking.updateOne({ _id: id }, { $pull: { paymentDiscountLedger: { milestoneIndex: 0 } } } as any);
    // The customer was Bronze since: the rebuilt 0 % does not explain the 4 off.
    await User.updateOne({ _id: customerId }, { $set: { loyaltyLevel: 'Bronze', totalSpent: 0 } });
    // Make the paid intent no longer the booking's current checkout.
    await Booking.updateOne({ _id: id }, { $set: { 'payment.stripePaymentIntentId': 'pi_other' } });
    try {
      const outcome = await reconcileMilestonePayments(String(id));
      expect(outcome).toMatchObject({ recorded: [], unresolved: [0] });
      expect(await ledgerOf(id)).toEqual([]);
      expect(await Payment.findOne({ booking: id, milestoneIndex: 0 }).lean()).toMatchObject({ status: 'pending', stripePaymentIntentId: first.id });
    } finally {
      await User.updateOne({ _id: customerId }, { $set: { loyaltyLevel: 'Silver', totalSpent: 1500 } });
    }
  });

  it.each([
    ['no other snapshot of the booking records its tier', async (_id: Types.ObjectId) => undefined],
    ['the booking used a discount code', async (id: Types.ObjectId) => {
      await DiscountCodeUsage.collection.insertOne({ booking: id, user: customerId, code: new Types.ObjectId(), discountAmount: 4, usedAt: new Date() } as any);
    }],
    ['the customer was upgraded to Silver after a Bronze checkout', async (id: Types.ObjectId) => {
      await Booking.updateOne({ _id: id }, { $set: { 'payment.discount': { loyaltyTier: 'Bronze', loyaltyPercentage: 0, totalDiscount: 0, originalAmount: 300 } } });
    }],
  ])('a legacy discount is not rebuilt when %s', async (_label, arrange) => {
    const id = await seedBk096();
    const first = await payMilestone(id, 0);
    await Payment.updateOne({ booking: id, milestoneIndex: 0 }, { $set: { status: 'pending' }, $unset: { discount: '', stripeChargeId: '' } });
    await Booking.updateOne({ _id: id }, {
      $pull: { paymentDiscountLedger: { milestoneIndex: 0 } },
      $set: { 'payment.stripePaymentIntentId': 'pi_other' }, $unset: { 'payment.discount': '' },
    } as any);
    await arrange(id);
    const outcome = await reconcileMilestonePayments(String(id));
    expect(outcome).toMatchObject({ recorded: [], unresolved: [0] });
    expect(await ledgerOf(id)).toEqual([]);
    expect(await Payment.findOne({ booking: id, milestoneIndex: 0 }).lean()).toMatchObject({ status: 'pending', stripePaymentIntentId: first.id });
  });

  it('a settled row whose ledger write failed gets its ledger entry on the next run', async () => {
    const id = await seedBk096();
    const first = await payMilestone(id, 0);
    await Booking.updateOne({ _id: id }, { $pull: { paymentDiscountLedger: { milestoneIndex: 0 } } } as any);
    expect((await Payment.findOne({ booking: id, milestoneIndex: 0 }).lean() as any).status).toBe('authorized');
    // Before: the settled row counted as recorded and the entry stayed missing.
    expect(await reconcileMilestonePayments(String(id))).toMatchObject({ recorded: [0] });
    expect((await ledgerOf(id))[0]).toMatchObject({ paymentIntentId: first.id, originalAmount: 200, loyaltyAmount: 4, totalDiscount: 4 });
  });

  it('a settled legacy row whose discount cannot be rebuilt is reported unresolved', async () => {
    const id = await seedBk096();
    await payMilestone(id, 0);
    await Payment.updateOne({ booking: id, milestoneIndex: 0 }, { $unset: { discount: '' } });
    await Booking.updateOne({ _id: id }, {
      $pull: { paymentDiscountLedger: { milestoneIndex: 0 } }, $unset: { 'payment.discount': '' },
    } as any);
    // Before: the failed repair was not reported and completion went ahead.
    expect(await reconcileMilestonePayments(String(id))).toMatchObject({ recorded: [], unresolved: [0] });
    expect(await ledgerOf(id)).toEqual([]);
  });
});
