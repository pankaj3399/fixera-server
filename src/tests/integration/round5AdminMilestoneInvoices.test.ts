import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Round 5, card "Final Touches Part 3 follow-up", admin payments list on real
 * Mongo. A milestone booking has one Payment row per milestone while its FIX
 * and SUP documents are booking-level (BK-2026-000093 and -000094 on
 * staging). The milestone rows show the booking's documents, and generating
 * from a milestone row works at booking level and only once the app itself
 * would invoice the booking. S3, PDF numbering and Peppol are stand-ins.
 */

const mocks = vi.hoisted(() => ({ issued: [] as string[], upload: vi.fn(), dispatch: vi.fn() }));

vi.mock('../../models/platformSettings', () => ({ default: { getCurrentConfig: async () => ({
  companyAddress: { name: 'Test platform', country: 'BE' }, companyVatNumber: 'BE0123456789', commissionPercent: 10,
}) } }));
vi.mock('../../services/peppolDispatch', () => ({ maybeDispatchPeppolInvoice: mocks.dispatch }));
vi.mock('../../utils/s3Upload', () => ({
  uploadBufferToS3: mocks.upload,
  downloadBufferFromS3: vi.fn(async () => Buffer.from('<Invoice/>')),
  presignS3Url: vi.fn(async (url: string) => `https://signed.example/${encodeURIComponent(url)}`),
}));
vi.mock('../../services/invoiceGenerator', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/invoiceGenerator')>();
  return {
    ...actual,
    // Each call allocates one document number, as the real generator does.
    generateBookingInvoice: vi.fn(async (_booking: any, options: { kind?: string; creditNote?: boolean } = {}) => {
      const prefix = options.creditNote ? 'CN' : options.kind === 'self_bill' ? 'SUP' : 'FIX';
      const invoiceNumber = `${prefix}-2026-${String(900000 + mocks.issued.length).padStart(6, '0')}`;
      mocks.issued.push(invoiceNumber);
      return { invoiceNumber, pdfBuffer: Buffer.from('%PDF-1.4') };
    }),
  };
});
vi.mock('../../utils/notifications/notify', () => ({ notify: vi.fn(async () => ({})), notifyAsync: vi.fn() }));

import '../../models/user';
import '../../models/project';
import Booking from '../../models/booking';
import Payment from '../../models/payment';
import User from '../../models/user';
import { generatePaymentCreditNote, generatePaymentInvoice, getPayments } from '../../handlers/Admin/payments';

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = testUri && /test/i.test(testUri) ? describe : describe.skip;

const response = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; });
  res.json = vi.fn((body: any) => { res.body = body; return res; });
  return res;
};

const location = { type: 'Point', coordinates: [4.35, 50.85], address: 'Meidoorn 8', city: 'Mortsel', postalCode: '2640', country: 'BE' };
const INVOICE_FIELDS = ['invoiceNumber', 'invoiceUrl', 'supplierInvoiceNumber', 'supplierInvoiceUrl'];

let customerId: Types.ObjectId;
let professionalId: Types.ObjectId;

const bookingInvoice = {
  invoiceNumber: 'FIX-2026-000037', invoiceUrl: 's3://invoices/FIX-2026-000037.pdf', invoiceUblUrl: 's3://invoices/FIX-2026-000037.xml',
  supplierInvoiceNumber: 'SUP-2026-000034', supplierInvoiceUrl: 's3://invoices/SUP-2026-000034.pdf', supplierInvoiceUblUrl: 's3://invoices/SUP-2026-000034.xml',
  peppolDispatchStatus: 'skipped', peppolDispatchReason: 'Customer has no Peppol ID',
  supplierPeppolDispatchStatus: 'sent',
};

const seedMilestoneBooking = async (bookingNumber: string, status: string, payment: Record<string, any>, milestoneStatuses: string[]) => {
  const id = new Types.ObjectId();
  await Booking.collection.insertOne({
    _id: id, bookingNumber, bookingType: 'professional', status, customer: customerId, professional: professionalId, location,
    vatDecision: { action: 'standard_rate', country: 'BE', standardRate: 21, appliedRate: 21, reverseCharge: false },
    rfqData: { serviceType: 'Bathroom renovation', description: 'Bathroom' },
    quote: { amount: 1500, currency: 'EUR', description: 'Bathroom' },
    milestonePayments: milestoneStatuses.map((milestoneStatus, index) => ({
      title: `Phase ${index + 1}`, amount: 500, dueCondition: index === 0 ? 'on_start' : 'on_milestone_start',
      order: index, status: milestoneStatus, workStatus: milestoneStatus === 'paid' ? 'completed' : 'pending',
    })),
    payment: {
      currency: 'EUR', amount: 550, netAmount: 550, vatAmount: 115.5, vatRate: 21, totalWithVat: 665.5,
      reverseCharge: false, platformCommission: 50, professionalPayout: 500, ...payment,
    },
    createdAt: new Date(), updatedAt: new Date(),
  } as any);
  const rows = await Payment.collection.insertMany(milestoneStatuses.map((milestoneStatus, index) => ({
    booking: id, bookingNumber, customer: customerId, professional: professionalId, milestoneIndex: index,
    status: milestoneStatus === 'paid' ? 'completed' : 'pending', currency: 'EUR', method: 'card',
    amount: 550, netAmount: 550, vatAmount: 115.5, vatRate: 21, totalWithVat: 665.5, platformCommission: 50, professionalPayout: 500,
    createdAt: new Date(Date.now() + index),
  })) as any);
  return { id, rowIds: Object.values(rows.insertedIds).map(String) };
};

const list = async (search: string) => {
  const res = response();
  await getPayments({ query: { search } } as any, res);
  expect(res.statusCode).toBe(200);
  return res.body.data.payments as any[];
};

const post = async (handler: typeof generatePaymentInvoice, paymentId: string) => {
  const res = response();
  await handler({ params: { paymentId } } as any, res);
  return res;
};

describeDb('round 5: admin payments list for milestone bookings (disposable Mongo)', () => {
  beforeAll(async () => {
    await mongoose.connect(testUri!, { dbName: `r5_admin_ms_${process.pid}_${Date.now().toString(36)}` });
    await Payment.syncIndexes();
    customerId = new Types.ObjectId();
    professionalId = new Types.ObjectId();
    await User.collection.insertMany([
      { _id: customerId, role: 'customer', name: 'Farouk', email: `c-${customerId}@r5.test`, location },
      { _id: professionalId, role: 'professional', name: 'Janssen', email: `p-${professionalId}@r5.test`,
        businessInfo: { companyName: 'Janssen Electrical & Plumbing', country: 'BE', vatNumber: 'BE1001343569' } },
    ] as any[]);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.issued.length = 0;
    mocks.upload.mockImplementation(async (_buffer: Buffer, key: string) => `s3://${key}`);
    mocks.dispatch.mockResolvedValue({ status: 'skipped', reason: 'Peppol disabled in tests', provider: 'none', attempts: 0 });
    await Promise.all([Booking.collection.deleteMany({}), Payment.collection.deleteMany({})]);
  });

  it('every milestone row shows the booking invoice and self-bill with Peppol status', async () => {
    await seedMilestoneBooking('BK-2026-000094', 'completed', { status: 'completed', ...bookingInvoice }, ['paid', 'paid', 'paid']);

    const rows = await list('BK-2026-000094');
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.invoiceScope).toBe('booking');
      expect(row.invoiceNumber).toBe('FIX-2026-000037');
      expect(row.supplierInvoiceNumber).toBe('SUP-2026-000034');
      expect(row.invoiceUrl).toBe(`https://signed.example/${encodeURIComponent(bookingInvoice.invoiceUrl)}`);
      expect(row.invoiceUblUrl).toContain('signed.example');
      expect(row.supplierInvoiceUrl).toContain('signed.example');
      expect(row.supplierInvoiceUblUrl).toContain('signed.example');
      expect(row.peppolDispatchStatus).toBe('skipped');
      expect(row.peppolDispatchReason).toBe('Customer has no Peppol ID');
      expect(row.supplierPeppolDispatchStatus).toBe('sent');
      expect(row.canGenerateBookingInvoice).toBe(false);
      expect(row.canGenerateBookingCreditNote).toBe(false);
      // The booking internals used for this are not sent along.
      expect(row.booking.payment).toBeUndefined();
      expect(row.booking.milestonePayments).toBeUndefined();
      expect(row.booking.bookingNumber).toBe('BK-2026-000094');
    }
  });

  it('refuses to invoice a milestone booking that is still in progress and writes nothing', async () => {
    const { id, rowIds } = await seedMilestoneBooking('BK-2026-990004', 'in_progress', { status: 'pending' }, ['paid', 'pending', 'pending']);

    const [listed] = await list('BK-2026-990004').then((rows) => rows.filter((row) => row.milestoneIndex === 0));
    expect(listed.canGenerateBookingInvoice).toBe(false);
    expect(listed.invoiceNumber).toBeUndefined();

    const res = await post(generatePaymentInvoice, rowIds[0]);
    expect(res.statusCode).toBe(400);
    expect(res.body.msg).toMatch(/not finished yet/);
    expect(mocks.issued).toEqual([]);
    expect(mocks.upload).not.toHaveBeenCalled();
    const booking: any = await Booking.findById(id).lean();
    expect(booking.payment.invoiceNumber).toBeUndefined();
    for (const row of await Payment.find({ booking: id }).lean()) {
      for (const field of INVOICE_FIELDS) expect((row as any)[field]).toBeUndefined();
    }

    const credit = await post(generatePaymentCreditNote, rowIds[0]);
    expect(credit.statusCode).toBe(400);
    expect(mocks.issued).toEqual([]);
  });

  it('invoices a finished milestone booking once, at booking level, never on a milestone row', async () => {
    const { id, rowIds } = await seedMilestoneBooking('BK-2026-990005', 'completed', { status: 'completed' }, ['paid', 'paid', 'paid']);
    expect((await list('BK-2026-990005')).every((row) => row.canGenerateBookingInvoice === true)).toBe(true);

    const first = await post(generatePaymentInvoice, rowIds[1]);
    expect(first.statusCode).toBe(200);
    expect(first.body.data.invoiceScope).toBe('booking');
    expect(mocks.issued).toEqual(['FIX-2026-900000', 'SUP-2026-900001']);

    const booking: any = await Booking.findById(id).lean();
    expect(booking.payment.invoiceNumber).toBe('FIX-2026-900000');
    expect(booking.payment.supplierInvoiceNumber).toBe('SUP-2026-900001');
    for (const row of await Payment.find({ booking: id }).lean()) {
      for (const field of INVOICE_FIELDS) expect((row as any)[field]).toBeUndefined();
    }

    // Another milestone row of the same booking issues no second number.
    const second = await post(generatePaymentInvoice, rowIds[2]);
    expect(second.statusCode).toBe(200);
    expect(second.body.data.invoiceNumber).toBe('FIX-2026-900000');
    expect(mocks.issued).toHaveLength(2);

    const rows = await list('BK-2026-990005');
    expect(rows.map((row) => row.invoiceNumber)).toEqual(['FIX-2026-900000', 'FIX-2026-900000', 'FIX-2026-900000']);
    expect(rows.every((row) => row.canGenerateBookingInvoice === false)).toBe(true);
  });

  it('offers a milestone booking credit note only after a full refund, issued at booking level', async () => {
    const { id, rowIds } = await seedMilestoneBooking('BK-2026-990006', 'cancelled', { status: 'refunded', ...bookingInvoice }, ['paid', 'paid']);
    const rows = await list('BK-2026-990006');
    expect(rows.every((row) => row.canGenerateBookingCreditNote === true)).toBe(true);

    const res = await post(generatePaymentCreditNote, rowIds[0]);
    expect(res.statusCode).toBe(200);
    expect(mocks.issued).toHaveLength(2);
    const booking: any = await Booking.findById(id).lean();
    expect(booking.payment.creditNoteNumber).toBe(mocks.issued[0]);
    for (const row of await Payment.find({ booking: id }).lean()) {
      expect((row as any).creditNoteNumber).toBeUndefined();
    }
    expect((await list('BK-2026-990006')).every((row) => row.creditNoteNumber === mocks.issued[0])).toBe(true);

    // A completed booking that was not refunded gets no full credit note.
    const completed = await seedMilestoneBooking('BK-2026-990007', 'completed', { status: 'completed', ...bookingInvoice }, ['paid']);
    const refused = await post(generatePaymentCreditNote, completed.rowIds[0]);
    expect(refused.statusCode).toBe(400);
    expect(mocks.issued).toHaveLength(2);
  });

  it('leaves direct bookings as they were: own row fields, row status rules', async () => {
    const id = new Types.ObjectId();
    await Booking.collection.insertOne({
      _id: id, bookingNumber: 'BK-2026-990008', bookingType: 'professional', status: 'in_progress',
      customer: customerId, professional: professionalId, location,
      payment: { status: 'completed', invoiceNumber: 'FIX-BOOKING-ONLY', invoiceUrl: 's3://booking-only.pdf' },
    } as any);
    const row = await Payment.collection.insertOne({
      booking: id, bookingNumber: 'BK-2026-990008', customer: customerId, professional: professionalId, milestoneIndex: null,
      status: 'pending', currency: 'EUR', amount: 100, invoiceNumber: 'FIX-ROW', invoiceUrl: 's3://row.pdf',
    } as any);

    const [listed] = await list('BK-2026-990008');
    expect(listed.invoiceNumber).toBe('FIX-ROW');
    expect(listed.invoiceScope).toBeUndefined();
    expect(listed.canGenerateBookingInvoice).toBeUndefined();
    expect(listed.booking.status).toBe('in_progress');
    expect(listed.booking.payment).toBeUndefined();

    const res = await post(generatePaymentInvoice, String(row.insertedId));
    expect(res.statusCode).toBe(400);
    expect(res.body.msg).toBe('Cannot generate invoice for payment with status "pending".');
    expect(mocks.issued).toEqual([]);
  });

  // ── Round 6 D/H ─────────────────────────────────────────────────────────────
  it('round 6 H: lists every paid milestone, also one whose charge has no Payment row', async () => {
    const { id } = await seedMilestoneBooking('BK-2026-000152', 'in_progress', { status: 'completed', milestoneIndex: 0 }, ['paid', 'paid', 'pending']);
    // The second milestone was charged but its row is gone; the ledger knows it.
    await Payment.collection.deleteOne({ booking: id, milestoneIndex: 1 });
    await Booking.collection.updateOne({ _id: id }, { $set: { paymentDiscountLedger: [
      { paymentIntentId: 'pi_m1', milestoneIndex: 1, currency: 'EUR', netAmount: 550, vatAmount: 115.5, totalWithVat: 665.5,
        platformCommission: 50, professionalPayout: 500 },
    ], 'milestonePayments.1.paidStripePaymentIntentId': 'pi_m1' } });
    const rows = await list('BK-2026-000152');
    expect(rows.map((row) => row.milestoneIndex).sort()).toEqual([0, 1, 2]);
    const ledgerOnly = rows.find((row) => row.milestoneIndex === 1);
    expect(ledgerOnly).toMatchObject({ ledgerOnly: true, status: 'completed', totalWithVat: 665.5, professionalPayout: 500,
      milestoneTitle: 'Phase 2', stripePaymentIntentId: 'pi_m1' });
    expect(rows.find((row) => row.milestoneIndex === 0)).toMatchObject({ milestoneTitle: 'Phase 1' });
    expect(ledgerOnly.booking.milestonePayments).toBeUndefined();
  });

  it('round 6 D: every row carries its refund and the VAT difference customer minus professional', async () => {
    const { id } = await seedMilestoneBooking('BK-2026-000146', 'cancelled', {
      status: 'partially_refunded', milestoneIndex: 0, stripePaymentIntentId: 'pi_d0', transferStatus: 'succeeded', professionalPayoutVat: 42,
    }, ['paid']);
    await Payment.collection.updateOne({ booking: id, milestoneIndex: 0 }, { $set: { stripePaymentIntentId: 'pi_d0', status: 'partially_refunded',
      refunds: [
        { amount: 121, netAmount: 100, vatAmount: 21, kind: 'booking', refundId: 're_d1', status: 'succeeded', refundedAt: new Date() },
        { amount: 60.5, kind: 'booking', refundId: 're_d2', status: 'failed', refundedAt: new Date() },
      ] } });
    const [row] = await list('BK-2026-000146');
    // Charged VAT 115.50, refunded VAT 21.00: the customer kept paying 94.50.
    expect(row).toMatchObject({ refundedTotal: 121, refundedVatAmount: 21, customerVatAmount: 94.5,
      professionalVatAmount: 42, vatDifference: 52.5 });
    // Before the payout the professional VAT is unknown, so is the difference.
    await Booking.collection.updateOne({ _id: id }, { $set: { 'payment.transferStatus': 'pending' } });
    const [pending] = await list('BK-2026-000146');
    expect(pending).toMatchObject({ customerVatAmount: 94.5, professionalVatAmount: null, vatDifference: null });
  });
});
