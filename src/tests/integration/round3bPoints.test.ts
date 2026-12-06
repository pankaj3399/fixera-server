import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * FT3 #12 round 3b on real Mongo: wallet points used at checkout leave the
 * wallet atomically when the checkout's intent is created, can never be spent
 * twice across concurrent checkouts, come back when the checkout is replaced
 * or cancelled, also work for the second milestone of a booking (the legacy
 * unique index blocked it), and add up in the customer's redeemed points.
 * Stripe and notifications are stand-ins; no provider is called.
 */

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const hasDisposableMongo = Boolean(testUri && /test/i.test(testUri));
const describeDb = hasDisposableMongo ? describe : describe.skip;

vi.hoisted(() => {
  process.env.S3_BUCKET_NAME = process.env.S3_BUCKET_NAME || 'fixera-uploads';
  process.env.AWS_REGION = process.env.AWS_REGION || 'us-east-1';
  process.env.AWS_ACCESS_KEY_ID = process.env.AWS_ACCESS_KEY_ID || 'test-key';
  process.env.AWS_SECRET_ACCESS_KEY = process.env.AWS_SECRET_ACCESS_KEY || 'test-secret';
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
  process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_round3b_points';
  process.env.STRIPE_PLATFORM_COMMISSION_PERCENT = '0';
});

const stripeMocks = vi.hoisted(() => ({
  intentCreate: vi.fn(),
  intentRetrieve: vi.fn(),
  intentCancel: vi.fn(),
  constructEvent: vi.fn(),
  milestoneDue: vi.fn(async () => ({ notified: true })),
}));

vi.mock('../../services/stripe', () => ({
  stripe: {
    paymentIntents: {
      create: stripeMocks.intentCreate,
      retrieve: stripeMocks.intentRetrieve,
      cancel: stripeMocks.intentCancel,
    },
    refunds: { create: vi.fn(), list: vi.fn(async () => ({ data: [] })), retrieve: vi.fn() },
    transfers: { create: vi.fn(), createReversal: vi.fn() },
    charges: { retrieve: vi.fn() },
    balanceTransactions: { retrieve: vi.fn() },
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

vi.mock('../../utils/notifications/milestonePaymentDue', () => ({ notifyMilestonePaymentDue: stripeMocks.milestoneDue }));

vi.mock('../../utils/notifications/bookingPaymentNotify', () => ({
  notifyBookingPaymentConfirmed: vi.fn(async () => undefined),
}));
vi.mock('../../utils/notifications/notify', () => ({
  notify: vi.fn(async () => ({})),
  notifyAsync: vi.fn(),
}));

import { notifyBookingPaymentConfirmed } from '../../utils/notifications/bookingPaymentNotify';
import Referral from '../../models/referral';
import ReferralConfig from '../../models/referralConfig';
import { withReferralDiscount, releaseReferralReservation } from '../../utils/referralDiscount';
import { releaseUnpaidReferral } from '../../utils/releaseUnpaidReferral';
import Booking from '../../models/booking';
import Payment from '../../models/payment';
import User from '../../models/user';
import DiscountCode from '../../models/discountCode';
import DiscountCodeUsage from '../../models/discountCodeUsage';
import PlatformSettings from '../../models/platformSettings';
import StripeEvent from '../../models/stripeEvent';
import { createPaymentIntent, confirmPayment } from '../../handlers/Stripe/payment';
import { handleWebhook, reconciliationItemEventId } from '../../handlers/Stripe/webhooks';
import { inspectStripeReconciliationItems } from '../../scripts/migrate/checkStripeReconciliationItems';
import { buildDetailsForBookingDocument } from '../../handlers/Booking/details';
import { getSavingsSummary } from '../../handlers/User/savingsSummary';
import { recordPaymentDiscountSnapshot } from '../../utils/paymentDiscountLedger';
import { bookingForRequest } from '../../utils/invoiceVisibility';

const DAY_MS = 24 * 60 * 60 * 1000;

const response = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; });
  res.json = vi.fn((body: any) => { res.body = body; return res; });
  res.send = vi.fn((body: any) => { res.body = body; return res; });
  return res;
};

const location = {
  type: 'Point',
  coordinates: [4.35, 50.85],
  address: 'Main street 1',
  city: 'Brussels',
  country: 'BE',
  postalCode: '1000',
};

const createUser = async (overrides: Record<string, any>) => User.create({
  name: 'U',
  email: `u-${new Types.ObjectId()}@example.com`,
  phone: `+32${String(new Types.ObjectId()).slice(-9)}`,
  password: 'hashed-password',
  role: 'customer',
  accountStatus: 'active',
  location,
  ...overrides,
});

const createCode = (code: string, type: 'percentage' | 'fixed', value: number) => DiscountCode.create({
  code,
  type,
  value,
  isActive: true,
  perUserLimit: 1,
  validFrom: new Date(Date.now() - DAY_MS),
  validUntil: new Date(Date.now() + 30 * DAY_MS),
  createdBy: new Types.ObjectId(),
});

import PointTransaction from '../../models/pointTransaction';
import { ensurePointTransactionIndexes } from '../../utils/ensurePointTransactionIndexes';
import { ORPHANED_RESERVATION_AGE_MS, releaseOrphanedRedemptionReservations } from '../../utils/pointsReservationSweep';

let customerId: Types.ObjectId;
let professionalId: Types.ObjectId;
let intentCounter = 0;

const seedBooking = async (overrides: Record<string, unknown> = {}) => Booking.create({
  customer: customerId,
  professional: professionalId,
  bookingType: 'professional',
  status: 'quote_accepted',
  location,
  rfqData: { serviceType: 'Painting', description: 'Points', answers: [] },
  quote: { amount: 200, currency: 'EUR', description: 'Quote' },
  vatDecision: { action: 'standard_rate', country: 'BE', standardRate: 21, appliedRate: 21, answers: [] },
  statusHistory: [{ status: 'quote_accepted', timestamp: new Date(), updatedBy: customerId, note: 'seed' }],
  ...overrides,
});

const deliverEvent = async (event: { id: string; type: string; data: { object: any } }) => {
  stripeMocks.constructEvent.mockReturnValue({ created: Math.floor(Date.now() / 1000), ...event });
  const res = response();
  await handleWebhook({ headers: { 'stripe-signature': 'sig' }, body: Buffer.from('{}') } as any, res as any);
  return res;
};

const intentEvent = (type: string, bookingId: string, intentId: string) => ({
  id: `evt_${new Types.ObjectId()}`,
  type,
  data: {
    object: {
      id: intentId,
      object: 'payment_intent',
      amount: 10000,
      currency: 'eur',
      status: type === 'payment_intent.succeeded' ? 'succeeded' : 'canceled',
      latest_charge: `ch_${intentId}`,
      metadata: { bookingId },
    },
  },
});

const walletOf = async () => (await User.findById(customerId).lean())?.points;
const setWallet = (points: number) => User.updateOne(
  { _id: customerId },
  { $set: { points, pointsExpiry: new Date(Date.now() + 90 * DAY_MS) } },
);
const storedDiscount = async (bookingId: unknown) => ((await Booking.findById(bookingId).lean()) as any)?.payment?.discount;

describeDb('FT3 #12 round 3b: points redeemed at checkout (disposable Mongo)', () => {
  beforeAll(async () => {
    await mongoose.connect(testUri!, { dbName: `r3b_points_${process.pid}_${Date.now().toString(36)}`, autoCreate: false, autoIndex: false });
    await mongoose.connection.dropDatabase();
    await PlatformSettings.deleteMany({});
    await createUser({ role: 'admin' });
    customerId = (await createUser({ role: 'customer' }))._id;
    professionalId = (await createUser({
      role: 'professional',
      professionalStatus: 'approved',
      stripe: { accountId: 'acct_r3b_points', chargesEnabled: true, payoutsEnabled: true },
      businessInfo: { country: 'BE' },
    }))._id;
    await Promise.all([Payment.syncIndexes(), StripeEvent.syncIndexes()]);
    // The production collection still carries the legacy unique index.
    await PointTransaction.createCollection();
    await PointTransaction.collection.createIndex(
      { userId: 1, relatedBooking: 1, source: 1 },
      { unique: true, sparse: true, name: 'userId_1_relatedBooking_1_source_1' },
    );
    await ensurePointTransactionIndexes();
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    await Promise.all([
      Booking.deleteMany({}),
      Payment.deleteMany({}),
      PointTransaction.deleteMany({}),
      mongoose.connection.collection('stripeevents').deleteMany({}),
    ]);
    stripeMocks.intentCreate.mockImplementation(async () => {
      intentCounter += 1;
      const id = `pi_r3b_points_${intentCounter}`;
      return { id, client_secret: `${id}_secret`, status: 'requires_payment_method' };
    });
    stripeMocks.intentCancel.mockResolvedValue({ status: 'canceled' });
    stripeMocks.intentRetrieve.mockImplementation(async (id: string) => ({
      id, status: 'succeeded', latest_charge: `ch_${id}`, currency: 'eur',
    }));
  });

  it('drops the legacy unique index that blocked a second redemption on the same booking', async () => {
    const names = (await PointTransaction.collection.indexes()).map((index) => index.name);
    expect(names).not.toContain('userId_1_relatedBooking_1_source_1');
    expect(names).toContain('booking_completion_once_per_booking');
  });

  // The client case: 135 points, 100 used on BK-134 and 100 on BK-135.
  it('BK-134/BK-135: two checkouts of 100 points with 135 points never spend more than 135', async () => {
    await setWallet(135);
    const first = await seedBooking();
    const second = await seedBooking();

    const firstIntent = await createPaymentIntent(String(first._id), String(customerId), 100);
    expect(firstIntent.success).toBe(true);
    expect((await storedDiscount(first._id))).toMatchObject({ pointsRedeemed: 100, pointsDiscountAmount: 100 });
    // Before: still 135 here (the points only left on the webhook).
    expect(await walletOf()).toBe(35);

    const secondIntent = await createPaymentIntent(String(second._id), String(customerId), 100);
    expect(secondIntent.success).toBe(true);
    // Only the 35 points left can be used; before: 100 points (EUR 100) again.
    expect((await storedDiscount(second._id))).toMatchObject({ pointsRedeemed: 35, pointsDiscountAmount: 35 });
    expect(await walletOf()).toBe(0);

    // Both payments succeed; nothing is deducted a second time.
    for (const [booking, intent] of [[first, firstIntent], [second, secondIntent]] as const) {
      expect((await deliverEvent(intentEvent('payment_intent.succeeded', String(booking._id), intent.paymentIntentId!))).statusCode).toBe(200);
    }
    expect(await walletOf()).toBe(0);
    const spent = await PointTransaction.find({ userId: customerId, type: 'spend', source: 'redemption' }).lean();
    expect(spent.map((tx) => tx.amount).sort((a, b) => a - b)).toEqual([35, 100]);

    // FT3 #12: "redeemed points" accumulate: EUR 135 once both are paid.
    const summary = (await (async () => {
      const res = response();
      await getSavingsSummary({ user: { _id: customerId, role: 'customer' } } as any, res as any, vi.fn());
      return res.body.data;
    })());
    expect(summary.groups).toHaveLength(1);
    expect(summary.groups[0].byType.points).toBe(135);
  });

  // Staging finding: clamping to the EUR 0.50 Stripe minimum scaled the points
  // discount to EUR 99.50 while only 99 whole points were taken.
  it('the points discount always equals the whole points spent when clamped to the Stripe minimum', async () => {
    await setWallet(135);
    const booking = await seedBooking({ quote: { amount: 100, currency: 'EUR', description: 'Quote' } });
    const intent = await createPaymentIntent(String(booking._id), String(customerId), 135);
    expect(intent.success).toBe(true);
    const stored = await storedDiscount(booking._id);
    expect(Number.isInteger(stored.pointsRedeemed)).toBe(true);
    expect(stored.pointsDiscountAmount).toBe(stored.pointsRedeemed);
    expect(await walletOf()).toBe(135 - stored.pointsRedeemed);
  });

  it('concurrent checkouts reserve at most the balance', async () => {
    await setWallet(135);
    const [a, b] = [await seedBooking(), await seedBooking()];
    const results = await Promise.all([
      createPaymentIntent(String(a._id), String(customerId), 100),
      createPaymentIntent(String(b._id), String(customerId), 100),
    ]);
    const redeemed = await Promise.all([a, b].map(async (booking) => Number((await storedDiscount(booking._id))?.pointsRedeemed) || 0));
    const reserved = await PointTransaction.find({ userId: customerId, type: 'spend' }).lean();
    const reservedTotal = reserved.reduce((sum, tx) => sum + tx.amount, 0);
    expect(reservedTotal).toBeLessThanOrEqual(135);
    expect(await walletOf()).toBe(135 - reservedTotal);
    // Every successful checkout's discount is backed by its reservation.
    results.forEach((result, index) => {
      if (result.success) expect(redeemed[index]).toBeGreaterThan(0);
    });
    expect(redeemed.reduce((sum, value) => sum + value, 0)).toBe(reservedTotal);
  });

  it('returns the points of a replaced checkout and of a cancelled payment, once', async () => {
    await setWallet(135);
    const booking = await seedBooking();
    const bookingId = String(booking._id);
    const withPoints = await createPaymentIntent(bookingId, String(customerId), 100);
    expect(withPoints.success).toBe(true);
    expect(await walletOf()).toBe(35);

    // The customer goes back and pays without points: the old intent is
    // cancelled and its 100 points come back.
    stripeMocks.intentCancel.mockResolvedValue({ status: 'canceled' });
    // Round 5: a replaced checkout is checked first; these were never paid.
    stripeMocks.intentRetrieve.mockImplementation(async (id: string) => ({ id, status: 'requires_payment_method' }));
    const withoutPoints = await createPaymentIntent(bookingId, String(customerId), 0);
    expect(withoutPoints.success).toBe(true);
    expect(stripeMocks.intentCancel).toHaveBeenCalledWith(withPoints.paymentIntentId);
    expect(await walletOf()).toBe(135);

    // A new checkout with 50 points, then Stripe cancels that intent.
    const again = await createPaymentIntent(bookingId, String(customerId), 50);
    expect(await walletOf()).toBe(85);
    await deliverEvent(intentEvent('payment_intent.canceled', bookingId, again.paymentIntentId!));
    expect(await walletOf()).toBe(135);
    // A replayed cancellation returns nothing more.
    await deliverEvent(intentEvent('payment_intent.canceled', bookingId, again.paymentIntentId!));
    expect(await walletOf()).toBe(135);
  });

  it('a cancelled unpaid booking returns its reserved points', async () => {
    await setWallet(60);
    const booking = await seedBooking();
    expect((await createPaymentIntent(String(booking._id), String(customerId), 60)).success).toBe(true);
    expect(await walletOf()).toBe(0);
    const pending = await Booking.findById(booking._id);
    stripeMocks.intentRetrieve.mockResolvedValue({ status: 'requires_payment_method' });
    await releaseUnpaidReferral(pending!);
    expect(await walletOf()).toBe(60);
  });

  it('redeems points on the second milestone of the same booking too', async () => {
    await setWallet(150);
    const booking = await seedBooking({
      quote: { amount: 200, currency: 'EUR', description: 'Quote' },
      milestonePayments: [
        { title: 'Deposit', amount: 100, dueCondition: 'on_start', order: 0 },
        { title: 'Final', amount: 100, dueCondition: 'on_start', order: 1 },
      ],
    });
    const bookingId = String(booking._id);
    const first = await createPaymentIntent(bookingId, String(customerId), 50, 0);
    expect(first.success).toBe(true);
    await deliverEvent(intentEvent('payment_intent.succeeded', bookingId, first.paymentIntentId!));
    expect(await walletOf()).toBe(100);
    const second = await createPaymentIntent(bookingId, String(customerId), 50, 1);
    expect(second.success).toBe(true);
    expect((await storedDiscount(bookingId))).toMatchObject({ pointsRedeemed: 50, pointsDiscountAmount: 50 });
    // Before: the second redemption hit the unique index and was skipped.
    expect(await walletOf()).toBe(50);
    await deliverEvent(intentEvent('payment_intent.succeeded', bookingId, second.paymentIntentId!));
    expect(await walletOf()).toBe(50);
    const spent = await PointTransaction.find({ userId: customerId, type: 'spend', relatedBooking: booking._id }).lean();
    expect(spent.map((tx) => tx.amount)).toEqual([50, 50]);
  });

  it('confirming milestone A never writes its payment into the next milestone\'s row', async () => {
    const booking = await seedBooking({
      quote: { amount: 200, currency: 'EUR', description: 'Quote' },
      milestonePayments: [
        { title: 'Deposit', amount: 100, dueCondition: 'on_start', order: 0 },
        { title: 'Final', amount: 100, dueCondition: 'on_start', order: 1 },
      ],
    });
    const bookingId = String(booking._id);
    const first = await createPaymentIntent(bookingId, String(customerId), 0, 0);
    expect(first.success).toBe(true);
    const realUpdate = Booking.findOneAndUpdate.bind(Booking);
    vi.spyOn(Booking, 'findOneAndUpdate').mockImplementationOnce(((...args: any[]) => (async () => {
      const updated = await (realUpdate as any)(...args);
      // Milestone B is due now and the customer starts its checkout before
      // this confirmation reloads the booking.
      await Booking.collection.updateOne({ _id: booking._id }, { $set: {
        'payment.stripePaymentIntentId': 'pi_milestone_b', 'payment.milestoneIndex': 1, 'payment.status': 'pending',
      }, $unset: { 'payment.stripeChargeId': '' } });
      await Payment.collection.insertOne({ booking: booking._id, milestoneIndex: 1, status: 'pending',
        stripePaymentIntentId: 'pi_milestone_b', amount: 100, currency: 'EUR', customer: customerId, professional: professionalId } as any);
      return updated;
    })()) as any);
    const res = response();
    await confirmPayment({ body: { bookingId, paymentIntentId: first.paymentIntentId }, user: { _id: customerId } } as any, res as any);
    vi.restoreAllMocks();
    expect(res.statusCode).toBe(200);
    const rows = await Payment.find({ booking: booking._id }).sort({ milestoneIndex: 1 }).lean();
    expect(rows.map((row: any) => [row.milestoneIndex, row.status, row.stripePaymentIntentId])).toEqual([
      [0, 'authorized', first.paymentIntentId],
      [1, 'pending', 'pi_milestone_b'],
    ]);
    expect((rows[1] as any).stripeChargeId).toBeUndefined();
    expect(((await Booking.findById(booking._id).lean()) as any).milestonePayments[0].status).toBe('paid');
  });

  // A write that fails after it reached the database may still have committed:
  // the stored payment then carries the reservation and the discount. Its
  // points must stay spent (they used to be returned, so the discount was free).
  it('keeps the points when the booking write errors after committing', async () => {
    await setWallet(100);
    const booking = await seedBooking();
    const realSave = Booking.prototype.save;
    vi.spyOn(Booking.prototype, 'save').mockImplementationOnce(async function (this: any, ...args: any[]) {
      await realSave.apply(this, args as any);
      throw new Error('connection reset after the write');
    });
    const result = await createPaymentIntent(String(booking._id), String(customerId), 60);
    vi.restoreAllMocks();
    expect(result.success).toBe(false);
    const stored = await storedDiscount(booking._id);
    expect(stored?.pointsReservationKey).toBeTruthy();
    expect(await walletOf()).toBe(40);
    const reservation = await PointTransaction.findOne({ idempotencyKey: stored.pointsReservationKey }).lean();
    expect(reservation?.metadata?.checkoutPending).toBeUndefined();
  });

  it('returns the points of a checkout that was never stored, also when the immediate release failed', async () => {
    await setWallet(100);
    const booking = await seedBooking();
    // Stripe fails after the reservation; the release that follows cannot
    // reach the database either.
    stripeMocks.intentCreate.mockImplementationOnce(async () => {
      vi.spyOn(mongoose, 'startSession').mockRejectedValueOnce(new Error('primary stepped down'));
      throw new Error('stripe down');
    });
    const result = await createPaymentIntent(String(booking._id), String(customerId), 60);
    vi.restoreAllMocks();
    expect(result.success).toBe(false);
    // Nothing stored the key; the release failed: the points are still out.
    expect(await walletOf()).toBe(40);
    const [reservation] = await PointTransaction.find({ userId: customerId, type: 'spend' }).lean();
    expect(reservation?.metadata?.checkoutPending).toBe(true);

    // Too recent for the sweep: the request may still be running.
    expect((await releaseOrphanedRedemptionReservations(new Date())).checked).toBe(0);
    const later = new Date(Date.now() + ORPHANED_RESERVATION_AGE_MS + 1000);
    expect(await releaseOrphanedRedemptionReservations(later)).toMatchObject({ checked: 1, released: 1, bound: 0, errors: [] });
    expect(await walletOf()).toBe(100);
    // Once: a second sweep finds nothing.
    expect((await releaseOrphanedRedemptionReservations(later)).checked).toBe(0);
    expect(await walletOf()).toBe(100);
  });

  it('the sweep never returns the points of a stored checkout', async () => {
    await setWallet(100);
    const booking = await seedBooking();
    expect((await createPaymentIntent(String(booking._id), String(customerId), 60)).success).toBe(true);
    const key = (await storedDiscount(booking._id)).pointsReservationKey;
    // As if marking it stored had failed.
    await PointTransaction.updateOne({ idempotencyKey: key }, { $set: { 'metadata.checkoutPending': true } });
    const later = new Date(Date.now() + ORPHANED_RESERVATION_AGE_MS + 1000);
    expect(await releaseOrphanedRedemptionReservations(later)).toMatchObject({ checked: 1, released: 0, bound: 1 });
    expect(await walletOf()).toBe(40);
  });
});
