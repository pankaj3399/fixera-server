import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Round 5, the five CodeRabbit threads on PR 262 left open for "a lock across
 * refund, payout and reconcile", on real Mongo (replica set). Each test
 * forces the interleaving the thread describes; Stripe is a stand-in.
 *
 * 1. The refund amount is read under the booking's refund lease (round 6 F:
 *    a completed milestone is refundable too, so completing it meanwhile no
 *    longer changes the amount).
 * 2. A zero-cash cancellation is committed atomically, or stays retryable.
 * 3. A refund waits for a payout transfer whose outcome is unknown.
 * 4. A reopen never clears a milestone whose charge is recorded meanwhile.
 * 5. Confirm before the webhook in an interrupted adoption settles the row.
 */

vi.hoisted(() => {
  process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_round5_locks';
  process.env.STRIPE_PLATFORM_COMMISSION_PERCENT = '0';
});

const stripeMocks = vi.hoisted(() => ({
  intentCreate: vi.fn(),
  intentRetrieve: vi.fn(),
  intentCancel: vi.fn(),
  chargeRetrieve: vi.fn(),
  transferCreate: vi.fn(),
  refundCreate: vi.fn(),
}));

vi.mock('../../services/stripe', () => ({
  stripe: {
    paymentIntents: { create: stripeMocks.intentCreate, retrieve: stripeMocks.intentRetrieve, cancel: stripeMocks.intentCancel, update: vi.fn(),
      // Stripe's search (round 6 E: without it nothing is reopened).
      search: vi.fn(async () => ({ data: [] })) },
    charges: { retrieve: stripeMocks.chargeRetrieve },
    balanceTransactions: { retrieve: vi.fn() },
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

import Booking from '../../models/booking';
import Payment from '../../models/payment';
import User from '../../models/user';
import PlatformSettings from '../../models/platformSettings';
import StripeEvent from '../../models/stripeEvent';
import CancellationRequest from '../../models/cancellationRequest';
import { captureAndTransferPayment, confirmPayment, createPaymentIntent, executeRefund, RefundError } from '../../handlers/Stripe/payment';
import { acquireRefundLease } from '../../utils/refundLease';
import { settleSucceededPaymentIntent } from '../../handlers/Stripe/webhooks';
import { reconcileMilestonePayments } from '../../utils/milestonePaymentReconcile';
import { professionalRespondToCancellation } from '../../handlers/Booking/refundNegotiation';
import { updateMilestoneWorkStatus } from '../../handlers/Quotation';

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = testUri && /test/i.test(testUri) ? describe : describe.skip;

const response = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; });
  res.json = vi.fn((body: any) => { res.body = body; return res; });
  return res;
};

const location = { type: 'Point', coordinates: [4.35, 50.85], address: 'Meidoorn 8', city: 'Mortsel', postalCode: '2640', country: 'BE' };
const charged = { currency: 'EUR', amount: 500, netAmount: 500, vatAmount: 105, vatRate: 21, totalWithVat: 605,
  reverseCharge: false, platformCommission: 0, professionalPayout: 500 };

let customerId: Types.ObjectId;
let professionalId: Types.ObjectId;

/** Three 500 milestones (605 incl. VAT); `milestones` and `payment` override. */
const seed = async (milestones: Record<string, any>[], payment: Record<string, any>, extra: Record<string, any> = {}) => {
  const id = new Types.ObjectId();
  await Booking.collection.insertOne({
    _id: id,
    bookingNumber: `BK-LK-${String(id).slice(-6)}`,
    bookingType: 'professional',
    customer: customerId,
    professional: professionalId,
    location,
    status: 'in_progress',
    vatDecision: { action: 'standard_rate', country: 'BE', standardRate: 21, appliedRate: 21, reverseCharge: false },
    rfqData: { serviceType: 'Bathroom', description: 'Bathroom' },
    quote: { amount: 1500, currency: 'EUR', description: 'Bathroom' },
    milestonePayments: [0, 1, 2].map((index) => ({
      title: ['Voorschot', 'Phase 1', 'Phase 2'][index], amount: 500, dueCondition: index === 0 ? 'on_start' : 'on_milestone_start',
      order: index, status: 'pending', workStatus: 'pending', ...(milestones[index] || {}),
    })),
    payment: { ...charged, transferStatus: 'pending', ...payment },
    createdAt: new Date(),
    updatedAt: new Date(),
    ...extra,
  } as any);
  return id;
};

const row = (bookingId: Types.ObjectId, index: number, fields: Record<string, any>) => Payment.collection.insertOne({
  booking: bookingId, customer: customerId, professional: professionalId, milestoneIndex: index, method: 'card', ...charged, ...fields,
} as any);

/** The ledger entry the settled Voorschot charge has (its row alone is a partial record). */
const voorschotLedger = (bookingId: Types.ObjectId) => Booking.updateOne({ _id: bookingId }, { $push: { paymentDiscountLedger: {
  paymentIntentId: 'pi_v0', milestoneIndex: 0, netAmount: 500, vatAmount: 105, totalWithVat: 605, professionalPayout: 500,
  originalAmount: 500, totalDiscount: 0, recordedAt: new Date() } } } as any);

const requestRefund = (bookingId: Types.ObjectId) => CancellationRequest.create({
  booking: bookingId, requestedBy: customerId, requestedRole: 'customer', status: 'pending', reason: 'Poor communication',
});

const approve = async (bookingId: Types.ObjectId) => {
  const res = response();
  await professionalRespondToCancellation({ user: { _id: professionalId }, params: { bookingId: String(bookingId) }, body: { decision: 'approve' } } as any, res);
  return res;
};

const complete = async (bookingId: Types.ObjectId, index: number) => {
  const res = response();
  await updateMilestoneWorkStatus({ user: { _id: professionalId }, params: { bookingId: String(bookingId), index: String(index) }, body: { action: 'complete' } } as any, res);
  return res;
};

const succeeded = (id: string, bookingId: Types.ObjectId, milestoneIndex?: number) => ({
  id, status: 'succeeded', amount: 60500, currency: 'eur', latest_charge: `ch_${id}`,
  metadata: { bookingId: String(bookingId), ...(milestoneIndex !== undefined ? { milestoneIndex: String(milestoneIndex) } : {}) },
});

describeDb('round 5: CodeRabbit lock findings (disposable Mongo)', () => {
  beforeAll(async () => {
    await mongoose.connect(testUri!, { dbName: `r5_locks_${process.pid}_${Date.now().toString(36)}` });
    // Build every index first: a transaction on a collection whose indexes
    // are still being built fails with a transient "catalog changes" error.
    await Promise.all([Booking.syncIndexes(), User.syncIndexes(), Payment.syncIndexes(), StripeEvent.syncIndexes(), CancellationRequest.syncIndexes()]);
    await PlatformSettings.getCurrentConfig();
    await PlatformSettings.updateOne({}, { $set: { commissionPercent: 0 } });
    customerId = new Types.ObjectId();
    professionalId = new Types.ObjectId();
    await User.collection.insertMany([
      { _id: new Types.ObjectId(), role: 'admin', name: 'Admin', email: `a-${customerId}@locks.test` },
      { _id: customerId, role: 'customer', name: 'Farouk', email: `c-${customerId}@locks.test`, location },
      { _id: professionalId, role: 'professional', name: 'Janssen', email: `p-${professionalId}@locks.test`,
        stripe: { accountId: 'acct_locks', chargesEnabled: true, payoutsEnabled: true },
        businessInfo: { companyName: 'Janssen', country: 'BE', vatNumber: 'BE1001343569' } },
    ] as any[]);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    await Promise.all([
      Booking.collection.deleteMany({}), Payment.collection.deleteMany({}),
      StripeEvent.collection.deleteMany({}), CancellationRequest.collection.deleteMany({}),
    ]);
    stripeMocks.intentCancel.mockImplementation(async (id: string) => ({ id, status: 'canceled' }));
    stripeMocks.refundCreate.mockImplementation(async (params: any) => ({ id: 're_locks', status: 'succeeded', amount: params.amount, currency: 'eur' }));
    stripeMocks.transferCreate.mockImplementation(async (params: any) => ({ id: 'tr_locks', destination_payment: 'py_locks', amount: params.amount }));
    stripeMocks.chargeRetrieve.mockImplementation(async (id: string) => ({ id, currency: 'eur', amount: 60500, amount_refunded: 0,
      balance_transaction: { id: `txn_${id}`, amount: 60500, currency: 'eur' } }));
  });

  // ── 1 ──────────────────────────────────────────────────────────────────────
  it('1 / round 6 F: a milestone completed while its refund is being decided is still refunded on its own charge', async () => {
    const id = await seed(
      [{ status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' },
        { status: 'paid', workStatus: 'in_progress', paidStripePaymentIntentId: 'pi_v1', stripePaymentIntentId: 'pi_v1' }],
      { status: 'authorized', milestoneIndex: 1, stripePaymentIntentId: 'pi_v1', stripeChargeId: 'ch_v1' },
    );
    await row(id, 0, { status: 'authorized', stripePaymentIntentId: 'pi_v0' });
    await voorschotLedger(id);
    await row(id, 1, { status: 'authorized', stripePaymentIntentId: 'pi_v1', stripeChargeId: 'ch_v1' });
    await requestRefund(id);
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => succeeded(intentId, id));

    // The professional completes Phase 1 right after the approval read the
    // booking (when the request is claimed).
    const claim = CancellationRequest.findOneAndUpdate.bind(CancellationRequest);
    let completed: any;
    vi.spyOn(CancellationRequest, 'findOneAndUpdate').mockImplementationOnce((async (...args: any[]) => {
      completed = await complete(id, 1);
      return (claim as any)(...args);
    }) as any);
    const res = await approve(id);
    expect(completed.statusCode).toBe(200);
    expect(res.statusCode).toBe(200);
    // Round 5 refunded nothing here (a completed milestone was not
    // refundable). Round 6 F: both paid milestones, each on its own charge.
    expect(stripeMocks.refundCreate.mock.calls.map(([params]) => [params.payment_intent, params.amount])).toEqual([['pi_v1', 60500], ['pi_v0', 60500]]);
    expect(res.body.data.refundAmount).toBe(1210);
    const stored: any = await Booking.findById(id).lean();
    expect(stored.milestonePayments[1].workStatus).toBe('completed');
    expect(stored.refundLease).toBeUndefined();
  });

  it('1: while a refund holds the booking, the milestone cannot be completed', async () => {
    const id = await seed(
      [{ status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' },
        { status: 'paid', workStatus: 'in_progress', paidStripePaymentIntentId: 'pi_v1', stripePaymentIntentId: 'pi_v1' }],
      { status: 'authorized', milestoneIndex: 1, stripePaymentIntentId: 'pi_v1' },
      { refundLease: { holder: 'request:other', until: new Date(Date.now() + 60_000) } },
    );
    const blocked = await complete(id, 1);
    expect(blocked.statusCode).toBe(409);
    expect(blocked.body.error.code).toBe('REFUND_IN_PROGRESS');
    expect(((await Booking.findById(id).lean()) as any).milestonePayments[1].workStatus).toBe('in_progress');
    // An expired lease (the refund died) no longer blocks.
    await Booking.updateOne({ _id: id }, { $set: { 'refundLease.until': new Date(Date.now() - 1000) } });
    expect((await complete(id, 1)).statusCode).toBe(200);
  });

  // ── 2 ──────────────────────────────────────────────────────────────────────
  it('2: a zero-cash cancellation whose booking write fails stays retryable, then commits whole', async () => {
    // Voorschot paid, completed, paid out and already refunded in full
    // (round 7 A: a paid-out milestone is refundable, so only a used-up
    // charge leaves nothing), Phase 1 checkout open and unpaid: nothing is
    // refundable in cash and the booking ends.
    const id = await seed(
      [{ status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0', payoutTransferId: 'tr_v0', payoutTransferredAt: new Date(), refundedAmount: 605 },
        { workStatus: 'in_progress' }],
      { status: 'pending', milestoneIndex: 1, stripePaymentIntentId: 'pi_open' },
    );
    await row(id, 0, { status: 'authorized', stripePaymentIntentId: 'pi_v0' });
    await voorschotLedger(id);
    await requestRefund(id);
    const save = Booking.prototype.save;
    let failed = false;
    vi.spyOn(Booking.prototype, 'save').mockImplementation(async function (this: any, ...args: any[]) {
      if (!failed && this.status === 'cancelled') {
        failed = true;
        throw new Error('booking write failed');
      }
      return (save as any).apply(this, args);
    } as any);
    const res = await approve(id);
    expect(res.statusCode).toBe(500);
    // Before: the request was saved approved, the booking stayed open with no
    // payout marker, and the request could not be retried.
    const request: any = await CancellationRequest.findOne({ booking: id }).lean();
    expect(request.status).toBe('pending');
    let stored: any = await Booking.findById(id).lean();
    expect(stored.status).toBe('in_progress');
    expect(stored.payment.milestonePayoutDue).toBeUndefined();
    expect(stored.refundLease).toBeUndefined();

    const retried = await approve(id);
    expect(retried.statusCode).toBe(200);
    expect(((await CancellationRequest.findOne({ booking: id }).lean()) as any).status).toBe('approved');
    stored = await Booking.findById(id).lean();
    expect(stored.status).toBe('cancelled');
    expect(stored.payment.milestonePayoutDue).toBe(true);
    expect(stripeMocks.refundCreate).not.toHaveBeenCalled();
  });

  // ── 3 ──────────────────────────────────────────────────────────────────────
  it('3: a refund waits while a payout transfer has no confirmed outcome', async () => {
    // BK-150 shape: 375 payout, 250 refunded, the 125 remainder transfer
    // failed ambiguously and is saved for an exact retry.
    const id = await seed([], {}, {
      milestonePayments: [],
      status: 'cancelled',
      payment: {
        ...charged, totalWithVat: 410.68, netAmount: 410.68, amount: 410.68, vatAmount: 0, vatRate: 0, reverseCharge: true,
        professionalPayout: 375, status: 'partially_refunded', refundAmount: 250, stripePaymentIntentId: 'pi_bk150', stripeChargeId: 'ch_bk150',
        transferStatus: 'failed', transferIdempotencyKey: 'bk150:transfer:v2-a', transferPendingAmount: 12500, transferPendingCurrency: 'eur',
        transferPendingDestination: 'acct_locks', transferPendingSource: 'ch_bk150', transferPendingGross: 125, transferPendingVat: 0,
      },
    });
    await Payment.collection.insertOne({ booking: id, customer: customerId, professional: professionalId, milestoneIndex: null, method: 'card',
      currency: 'EUR', amount: 410.68, netAmount: 410.68, totalWithVat: 410.68, status: 'partially_refunded', stripePaymentIntentId: 'pi_bk150',
      refunds: [{ amount: 250, kind: 'booking', refundId: 're_bk150', status: 'succeeded', refundedAt: new Date() }] } as any);
    const attempt = executeRefund(String(id), { amount: 50, reason: 'Goodwill', operationKey: 'refund-request-locks-3' });
    await expect(attempt).rejects.toBeInstanceOf(RefundError);
    await expect(attempt).rejects.toMatchObject({ code: 'REFUND_RECONCILIATION_REQUIRED', httpStatus: 409 });
    // Before: 50 refunded, the entitlement fell to 75 and the saved 125
    // transfer would still be replayed.
    expect(stripeMocks.refundCreate).not.toHaveBeenCalled();
    const stored: any = await Booking.findById(id).lean();
    expect(stored.payment.refundAmount).toBe(250);
    expect(stored.payment.transferPendingAmount).toBe(12500);
  });

  // ── 4 ──────────────────────────────────────────────────────────────────────
  it('4: a charge settled after the row check and before the reopen write is never reopened', async () => {
    // Phase 1 "paid" on pi_q, which was never charged. The booking's current
    // checkout pi_p pays Phase 1 and succeeds while reconcile is reopening.
    const id = await seed(
      [{ status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' },
        { status: 'paid', workStatus: 'in_progress', paidStripePaymentIntentId: 'pi_q', stripePaymentIntentId: 'pi_q', paidAt: new Date() }],
      { status: 'pending', milestoneIndex: 1, stripePaymentIntentId: 'pi_p' },
    );
    await row(id, 0, { status: 'authorized', stripePaymentIntentId: 'pi_v0' });
    await voorschotLedger(id);
    await row(id, 1, { status: 'pending', stripePaymentIntentId: 'pi_p' });
    const intents: Record<string, any> = {
      pi_v0: succeeded('pi_v0', id, 0),
      pi_q: { id: 'pi_q', status: 'requires_payment_method', amount: 60500, currency: 'eur', metadata: { bookingId: String(id) } },
      pi_p: { id: 'pi_p', status: 'requires_payment_method', amount: 60500, currency: 'eur', metadata: { bookingId: String(id), milestoneIndex: '1' } },
    };
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => ({ ...intents[intentId] }));

    const exists = Payment.exists.bind(Payment);
    vi.spyOn(Payment, 'exists').mockImplementationOnce((async (...args: any[]) => {
      const before = await (exists as any)(...args);
      // The customer's payment of pi_p lands now: the webhook writes the
      // booking, then settles the Phase 1 row.
      intents.pi_p = succeeded('pi_p', id, 1);
      await settleSucceededPaymentIntent(intents.pi_p);
      return before;
    }) as any);

    const outcome = await reconcileMilestonePayments(String(id));
    expect(Payment.exists).toHaveBeenCalled();
    // Before: reopened [1], Phase 1 payable again although pi_p paid it.
    expect(outcome.reopened).toEqual([]);
    const stored: any = await Booking.findById(id).lean();
    expect(stored.milestonePayments[1].status).toBe('paid');
    expect(await Payment.findOne({ booking: id, milestoneIndex: 1 }).lean()).toMatchObject({ status: 'authorized', stripePaymentIntentId: 'pi_p' });
  });

  it('4: reconcile marks the milestone paid before it settles the row', async () => {
    const id = await seed(
      [{ status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' },
        { status: 'paid', workStatus: 'in_progress', paidStripePaymentIntentId: 'pi_ph1', stripePaymentIntentId: 'pi_ph1', paidAt: new Date() }],
      { status: 'authorized', milestoneIndex: 0, stripePaymentIntentId: 'pi_v0' },
    );
    await row(id, 0, { status: 'authorized', stripePaymentIntentId: 'pi_v0' });
    await voorschotLedger(id);
    await row(id, 1, { status: 'pending', stripePaymentIntentId: 'pi_old' });
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => succeeded(intentId, id, intentId === 'pi_v0' ? 0 : 1));
    const order: string[] = [];
    const bookingUpdate = Booking.updateOne.bind(Booking);
    const paymentUpdate = Payment.updateOne.bind(Payment);
    vi.spyOn(Booking, 'updateOne').mockImplementation(((filter: any, update: any, ...rest: any[]) => {
      if (update?.$set?.['milestonePayments.1.status'] === 'paid') order.push('milestone');
      return (bookingUpdate as any)(filter, update, ...rest);
    }) as any);
    vi.spyOn(Payment, 'updateOne').mockImplementation(((filter: any, update: any, ...rest: any[]) => {
      if (update?.$set?.status === 'authorized') order.push('row');
      return (paymentUpdate as any)(filter, update, ...rest);
    }) as any);
    expect(await reconcileMilestonePayments(String(id))).toMatchObject({ recorded: [1] });
    expect(order).toEqual(['milestone', 'row']);
  });

  // ── 5 ──────────────────────────────────────────────────────────────────────
  it('5: confirm before the webhook in an interrupted adoption leaves the row settled', async () => {
    // The adoption moved the booking to pi_p; its row write failed, so the
    // Phase 1 row still holds the cancelled pi_q.
    const id = await seed(
      [{ status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' }, { workStatus: 'in_progress' }],
      { status: 'pending', milestoneIndex: 1, stripePaymentIntentId: 'pi_p' },
    );
    await row(id, 0, { status: 'authorized', stripePaymentIntentId: 'pi_v0' });
    await voorschotLedger(id);
    await row(id, 1, { status: 'pending', stripePaymentIntentId: 'pi_q' });
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => succeeded(intentId, id, 1));

    const res = response();
    await confirmPayment({ user: { _id: customerId }, body: { bookingId: String(id), paymentIntentId: 'pi_p' } } as any, res);
    expect(res.statusCode).toBe(200);
    await settleSucceededPaymentIntent(succeeded('pi_p', id, 1) as any);

    // Before: the row moved to pi_p but stayed pending without its charge.
    expect(await Payment.findOne({ booking: id, milestoneIndex: 1 }).lean()).toMatchObject({
      status: 'authorized', stripePaymentIntentId: 'pi_p', stripeChargeId: 'ch_pi_p',
    });
    // A settled row is never taken over by a later repair.
    await settleSucceededPaymentIntent(succeeded('pi_p', id, 1) as any);
    expect(await Payment.countDocuments({ booking: id, milestoneIndex: 1 })).toBe(1);
  });

  // ── Follow-ups from CodeRabbit's re-review ─────────────────────────────────
  const paidPhase1 = () => seed(
    [{ status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' },
      { status: 'paid', workStatus: 'in_progress', paidStripePaymentIntentId: 'pi_v1', stripePaymentIntentId: 'pi_v1' }],
    { status: 'authorized', milestoneIndex: 1, stripePaymentIntentId: 'pi_v1', stripeChargeId: 'ch_v1' },
  );

  it('1: a failure while reading the refundable amount releases the claim and the lease', async () => {
    const id = await paidPhase1();
    await row(id, 1, { status: 'authorized', stripePaymentIntentId: 'pi_v1', stripeChargeId: 'ch_v1' });
    await requestRefund(id);
    const find = Payment.find.bind(Payment);
    vi.spyOn(Payment, 'find').mockImplementation(((...args: any[]) => {
      const query: any = (find as any)(...args);
      return {
        select: (...fields: any[]) => ({
          lean: async () => {
            if (await Booking.exists({ _id: id, 'refundLease.holder': { $exists: true } })) throw new Error('read failed');
            return query.select(...fields).lean();
          },
        }),
      };
    }) as any);
    // The lease must be gone before the claim is restored (a retry reuses the holder).
    const restore = CancellationRequest.updateOne.bind(CancellationRequest);
    const leaseAtRestore: unknown[] = [];
    vi.spyOn(CancellationRequest, 'updateOne').mockImplementation((async (filter: any, update: any, ...rest: any[]) => {
      if (filter?.status === 'processing') leaseAtRestore.push(((await Booking.findById(id).lean()) as any).refundLease);
      return (restore as any)(filter, update, ...rest);
    }) as any);
    const res = await approve(id);
    expect(res.statusCode).toBe(500);
    expect(leaseAtRestore).toEqual([undefined]);
    expect(((await CancellationRequest.findOne({ booking: id }).lean()) as any).status).toBe('pending');
    expect(((await Booking.findById(id).lean()) as any).refundLease).toBeUndefined();
  });

  it('1: a refund whose lease expired and was taken over never reaches the provider', async () => {
    const id = await paidPhase1();
    await Booking.updateOne({ _id: id }, { $set: { refundLease: { holder: 'request:late', until: new Date(Date.now() - 1000) } } });
    expect(await acquireRefundLease(id, 'request:other')).toBe('held');
    await expect(executeRefund(String(id), { amount: 10, operationKey: 'refund-request-late', leaseHolder: 'request:late' }))
      .rejects.toMatchObject({ code: 'REFUND_IN_PROGRESS', httpStatus: 409 });
    expect(stripeMocks.refundCreate).not.toHaveBeenCalled();
  });

  it('3: a refund waits while a payout transfer is in flight (key saved, no transfer yet)', async () => {
    const id = await paidPhase1();
    await Booking.updateOne({ _id: id }, { $set: { 'payment.transferIdempotencyKey': 'bk:transfer:v2-b', 'payment.transferStatus': 'pending' } });
    await expect(executeRefund(String(id), { amount: 10, operationKey: 'refund-request-inflight' }))
      .rejects.toMatchObject({ code: 'REFUND_RECONCILIATION_REQUIRED', httpStatus: 409 });
    expect(stripeMocks.refundCreate).not.toHaveBeenCalled();
  });

  it('3: a payout does not start its transfer while a refund holds the booking', async () => {
    const id = await seed([], {}, {
      milestonePayments: [],
      status: 'completed',
      payment: { ...charged, status: 'authorized', stripePaymentIntentId: 'pi_done', stripeChargeId: 'ch_done', transferStatus: 'pending' },
      refundLease: { holder: 'refund:running', until: new Date(Date.now() + 60_000) },
    });
    await Payment.collection.insertOne({ booking: id, customer: customerId, professional: professionalId, milestoneIndex: null, method: 'card',
      ...charged, status: 'authorized', stripePaymentIntentId: 'pi_done', stripeChargeId: 'ch_done' } as any);
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => succeeded(intentId, id));
    const result = await captureAndTransferPayment(String(id));
    expect(result).toMatchObject({ success: false, error: { code: 'REFUND_IN_PROGRESS' } });
    expect(stripeMocks.transferCreate).not.toHaveBeenCalled();
    const stored: any = await Booking.findById(id).lean();
    expect(stored.payment.transferIdempotencyKey).toBeUndefined();
    // Once the refund is done the payout runs.
    await Booking.updateOne({ _id: id }, { $unset: { refundLease: '' } });
    expect(await captureAndTransferPayment(String(id))).toMatchObject({ success: true });
    expect(stripeMocks.transferCreate).toHaveBeenCalledTimes(1);
  });

  it('4: a reopen and a new checkout that land before a recorder marks the milestone paid win', async () => {
    // Phase 1 "paid" on pi_q (never charged); pi_p, created for Phase 1,
    // succeeded and is reported as an unapplied charge.
    const id = await seed(
      [{ status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' },
        { status: 'paid', workStatus: 'in_progress', paidStripePaymentIntentId: 'pi_q', stripePaymentIntentId: 'pi_q', paidAt: new Date() }],
      { status: 'authorized', milestoneIndex: 0, stripePaymentIntentId: 'pi_v0' },
    );
    await row(id, 0, { status: 'authorized', stripePaymentIntentId: 'pi_v0' });
    await voorschotLedger(id);
    await row(id, 1, { status: 'pending', stripePaymentIntentId: 'pi_q' });
    await StripeEvent.collection.insertOne({ eventId: 'reconciliation:pi_p', type: 'payment_intent.succeeded', status: 'processed',
      reconciliation: { required: true, bookingId: id, paymentIntentId: 'pi_p', resolvedAt: null } } as any);
    const intents: Record<string, any> = {
      pi_v0: succeeded('pi_v0', id, 0),
      pi_q: { id: 'pi_q', status: 'requires_payment_method', amount: 60500, currency: 'eur', metadata: { bookingId: String(id) } },
      pi_p: succeeded('pi_p', id, 1),
    };
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => ({ ...intents[intentId] }));
    const bookingUpdate = Booking.updateOne.bind(Booking);
    let raced = false;
    vi.spyOn(Booking, 'updateOne').mockImplementation((async (filter: any, update: any, ...rest: any[]) => {
      if (!raced && update?.$set?.['milestonePayments.1.paidStripePaymentIntentId'] === 'pi_p') {
        raced = true;
        // Another reconcile reopened Phase 1 and the customer opened a new checkout.
        await bookingUpdate({ _id: id }, {
          $set: { 'milestonePayments.1.status': 'pending', 'payment.stripePaymentIntentId': 'pi_new', 'payment.status': 'pending', 'payment.milestoneIndex': 1 },
          $unset: { 'milestonePayments.1.paidAt': '', 'milestonePayments.1.paidStripePaymentIntentId': '' },
        });
      }
      return (bookingUpdate as any)(filter, update, ...rest);
    }) as any);
    const outcome = await reconcileMilestonePayments(String(id));
    expect(raced).toBe(true);
    // Before: Phase 1 marked paid with pi_p while the new checkout stays payable.
    expect(outcome.recorded).toEqual([]);
    const stored: any = await Booking.findById(id).lean();
    expect(stored.milestonePayments[1].status).toBe('pending');
    expect(await Payment.findOne({ booking: id, milestoneIndex: 1 }).lean()).toMatchObject({ status: 'pending', stripePaymentIntentId: 'pi_q' });
    // The charge stays an open operator item.
    expect(await StripeEvent.countDocuments({ 'reconciliation.paymentIntentId': 'pi_p', 'reconciliation.resolvedAt': null })).toBe(1);
  });

  it('5: a next checkout between confirm and the webhook still leaves the earlier row settled', async () => {
    const id = await seed(
      [{ status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' }, { workStatus: 'in_progress' }],
      { status: 'pending', milestoneIndex: 1, stripePaymentIntentId: 'pi_p' },
    );
    await row(id, 0, { status: 'authorized', stripePaymentIntentId: 'pi_v0' });
    await voorschotLedger(id);
    await row(id, 1, { status: 'pending', stripePaymentIntentId: 'pi_q' });
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => succeeded(intentId, id, intentId === 'pi_p' ? 1 : 0));
    const res = response();
    await confirmPayment({ user: { _id: customerId }, body: { bookingId: String(id), paymentIntentId: 'pi_p' } } as any, res);
    expect(res.statusCode).toBe(200);
    // The customer opens Phase 2's checkout before pi_p's webhook arrives.
    await Booking.updateOne({ _id: id }, { $set: {
      'payment.stripePaymentIntentId': 'pi_next', 'payment.status': 'pending', 'payment.milestoneIndex': 2, 'milestonePayments.2.workStatus': 'in_progress',
    } });
    await settleSucceededPaymentIntent(succeeded('pi_p', id, 1) as any);
    expect((await Payment.findOne({ booking: id, milestoneIndex: 1 }).lean() as any).status).toBe('pending');
    // Before: reconcile saw the ledger entry and skipped the pending row.
    const outcome = await reconcileMilestonePayments(String(id));
    expect(outcome.recorded).toEqual([1]);
    expect(await Payment.findOne({ booking: id, milestoneIndex: 1 }).lean()).toMatchObject({
      status: 'authorized', stripePaymentIntentId: 'pi_p', stripeChargeId: 'ch_pi_p',
    });
  });

  it('2: a zero-cash cancellation of a booking with a pending calendar release commits', async () => {
    const id = await seed(
      [{ status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' }, { workStatus: 'in_progress' }],
      { status: 'pending', milestoneIndex: 1, stripePaymentIntentId: 'pi_open' },
      { calendarReleasePending: true },
    );
    await row(id, 0, { status: 'authorized', stripePaymentIntentId: 'pi_v0' });
    await requestRefund(id);
    // Before: the hook's unsessioned write waited on the transaction's lock
    // until the transaction timed out.
    const res = await approve(id);
    expect(res.statusCode).toBe(200);
    const stored: any = await Booking.findById(id).lean();
    expect(stored.status).toBe('cancelled');
    expect(stored.calendarReleasePending).toBeUndefined();
  }, 20_000);

  it('3: a refund that finishes between the payout amount and its key save stops the payout', async () => {
    const id = await seed([], {}, {
      milestonePayments: [],
      status: 'completed',
      payment: { ...charged, status: 'authorized', stripePaymentIntentId: 'pi_done', stripeChargeId: 'ch_done', transferStatus: 'pending' },
    });
    await Payment.collection.insertOne({ booking: id, customer: customerId, professional: professionalId, milestoneIndex: null, method: 'card',
      ...charged, status: 'authorized', stripePaymentIntentId: 'pi_done', stripeChargeId: 'ch_done' } as any);
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => succeeded(intentId, id));
    // The payout reads the settled charge to size the transfer; a refund of
    // 50 completes (and releases its lease) right then.
    stripeMocks.chargeRetrieve.mockImplementationOnce(async (chargeId: string) => {
      await Booking.updateOne({ _id: id }, { $set: { 'payment.refundAmount': 50, 'payment.status': 'partially_refunded' } });
      return { id: chargeId, currency: 'eur', amount: 60500, amount_refunded: 0, balance_transaction: { id: 'txn', amount: 60500, currency: 'eur' } };
    });
    // Before: the transfer went out with the share from before the refund.
    expect(await captureAndTransferPayment(String(id))).toMatchObject({ success: false, error: { code: 'REFUND_IN_PROGRESS' } });
    expect(stripeMocks.transferCreate).not.toHaveBeenCalled();
  });

  it('4: no new checkout opens for a milestone with an unapplied succeeded charge', async () => {
    const id = await seed(
      [{ status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' }, { workStatus: 'in_progress' }],
      { status: 'authorized', milestoneIndex: 0, stripePaymentIntentId: 'pi_v0' },
    );
    await row(id, 0, { status: 'authorized', stripePaymentIntentId: 'pi_v0' });
    await voorschotLedger(id);
    await StripeEvent.collection.insertOne({ eventId: 'reconciliation:pi_p', type: 'payment_intent.succeeded', status: 'processed',
      reconciliation: { required: true, bookingId: id, paymentIntentId: 'pi_p', resolvedAt: null } } as any);
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => succeeded(intentId, id, intentId === 'pi_p' ? 1 : 0));
    stripeMocks.intentCreate.mockImplementation(async (params: any) => ({
      id: 'pi_second', client_secret: 'pi_second_secret', status: 'requires_payment_method', amount: params.amount, currency: params.currency,
      metadata: params.metadata,
    }));
    // Through the real checkout: before, it opened a second payable checkout.
    const created = await createPaymentIntent(String(id), String(customerId), 0, 1);
    expect(created).toMatchObject({ success: false, error: { code: 'PAYMENT_ALREADY_RECEIVED' } });
    expect(stripeMocks.intentCreate).not.toHaveBeenCalled();
    const stored: any = await Booking.findById(id).lean();
    expect(stored.payment.stripePaymentIntentId).toBe('pi_v0');
    expect(await Payment.countDocuments({ booking: id, milestoneIndex: 1 })).toBe(0);
  });

  it('5: a ledger-recorded charge whose row cannot be settled is reported unresolved', async () => {
    const id = await seed(
      [{ status: 'paid', workStatus: 'completed', paidStripePaymentIntentId: 'pi_v0' },
        { status: 'paid', workStatus: 'in_progress', paidStripePaymentIntentId: 'pi_p', stripePaymentIntentId: 'pi_p', paidAt: new Date() }],
      { status: 'pending', milestoneIndex: 2, stripePaymentIntentId: 'pi_next' },
    );
    await row(id, 0, { status: 'authorized', stripePaymentIntentId: 'pi_v0' });
    await voorschotLedger(id);
    await row(id, 1, { status: 'pending', stripePaymentIntentId: 'pi_q' });
    await Booking.updateOne({ _id: id }, { $push: { paymentDiscountLedger: { paymentIntentId: 'pi_p', milestoneIndex: 1, netAmount: 500,
      vatAmount: 105, totalWithVat: 605, professionalPayout: 500, originalAmount: 500, totalDiscount: 0, recordedAt: new Date() } } } as any);
    // Stripe cannot confirm pi_p right now.
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => (intentId === 'pi_p'
      ? { id: 'pi_p', status: 'processing', amount: 60500, currency: 'eur', metadata: { bookingId: String(id), milestoneIndex: '1' } }
      : { ...succeeded(intentId, id, 0), status: intentId === 'pi_next' ? 'requires_payment_method' : 'succeeded' }));
    // Before: skipped silently, the row stayed pending with nothing reported.
    expect((await reconcileMilestonePayments(String(id))).unresolved).toContain(1);
  });
});
