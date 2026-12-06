import mongoose, { Types } from 'mongoose';
import { inflateSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Round 3b, card "Final Touches Part 3.1" on real Mongo, with the client's
 * amounts. Stripe and notifications are stand-ins; Odoo is never called.
 *
 * - 25a: repeat-buyer discount on the SUP invoice of a direct checkout
 *   (25 m2 x EUR 10, commission 11.75 %): full-price first line, the whole
 *   customer repeat-buyer discount (13.98, configured by the professional on
 *   their project, so professional-funded) as its own line, paid = total.
 * - 25b: the UBL / Odoo vendor-bill lines carry 25 x 10.00 and the discount.
 * - 13A: extra cost reduced 80 -> 50 by an admin; the customer invoice shows
 *   50 + commission = 55.88 (was 34.93).
 * - 13B: extra cost declined (0); the payout includes the supplier VAT and the
 *   SUP unit price is 10.00 (was 10.06).
 * - 19D: a milestone quotation pays out every milestone, lists every milestone
 *   payment and accumulates them; the invoices cover all milestones.
 */

process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_round3b_invoices';

const stripeMocks = vi.hoisted(() => ({
  intentCreate: vi.fn(),
  intentRetrieve: vi.fn(),
  intentCancel: vi.fn(),
  chargeRetrieve: vi.fn(),
  balanceRetrieve: vi.fn(),
  transferCreate: vi.fn(),
}));

vi.mock('../../services/stripe', () => ({
  stripe: {
    paymentIntents: { create: stripeMocks.intentCreate, retrieve: stripeMocks.intentRetrieve, cancel: stripeMocks.intentCancel, update: vi.fn() },
    charges: { retrieve: stripeMocks.chargeRetrieve },
    balanceTransactions: { retrieve: stripeMocks.balanceRetrieve },
    transfers: { create: stripeMocks.transferCreate, createReversal: vi.fn() },
    refunds: { create: vi.fn(), list: vi.fn(async () => ({ data: [] })) },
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
const supplierVatLookup = vi.hoisted(() => ({ fail: false }));
vi.mock('../../utils/supplierPayoutVat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/supplierPayoutVat')>();
  return {
    ...actual,
    resolveSupplierPayoutVatRate: (async (...args: Parameters<typeof actual.resolveSupplierPayoutVatRate>) => {
      if (supplierVatLookup.fail) throw new Error('VAT lookup unavailable');
      return actual.resolveSupplierPayoutVatRate(...args);
    }) as typeof actual.resolveSupplierPayoutVatRate,
  };
});

import Booking from '../../models/booking';
import Payment from '../../models/payment';
import User from '../../models/user';
import PlatformSettings from '../../models/platformSettings';
import { captureAndTransferPayment, createPaymentIntent } from '../../handlers/Stripe/payment';
import { buildUblInvoiceXml, getPeppolLineItems, getPricingLinesForUbl } from '../../services/invoiceArtifacts';
import { generateBookingInvoice } from '../../services/invoiceGenerator';
import { getInvoicePayment } from '../../utils/invoiceSettlement';
import { buildDetailsForBookingDocument } from '../../handlers/Booking/details';
import { handleWebhook } from '../../handlers/Stripe/webhooks';
import { stripe } from '../../services/stripe';

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = testUri && /test/i.test(testUri) ? describe : describe.skip;
const platform = { name: 'Qlab BV', vatNumber: 'BE1002103337', country: 'BE' };
const supplierVat = { reverseCharge: false, appliedRate: 21, vatLabel: 'VAT (21%)' };

const pdfText = (pdf: Buffer): string => {
  const parts: string[] = [];
  let offset = 0;
  while (true) {
    const start = pdf.indexOf('stream', offset);
    if (start < 0) break;
    let contentStart = start + 6;
    if (pdf[contentStart] === 13) contentStart += 1;
    if (pdf[contentStart] === 10) contentStart += 1;
    const end = pdf.indexOf('endstream', contentStart);
    if (end < 0) break;
    try { parts.push(inflateSync(pdf.subarray(contentStart, end)).toString('latin1')); } catch { /* not text */ }
    offset = end + 9;
  }
  // The euro glyph is not plain text in the PDF font: keep printable ASCII (and m²).
  return [...parts.join('\n').matchAll(/<([0-9a-f]+)>/gi)].map((m) => Buffer.from(m[1], 'hex').toString('latin1')).join('')
    .replace(/[^\x20-\x7E²]/g, '');
};
const amount = (xml: string, tag: string) => Number(xml.match(new RegExp(`<cbc:${tag}[^>]*>([^<]+)<`))![1]);
const invoiceLines = (xml: string) => [...xml.matchAll(/<cac:InvoiceLine>([\s\S]*?)<\/cac:InvoiceLine>/g)].map(([, body]) => ({
  description: body.match(/<cbc:Description>([^<]*)</)?.[1] || body.match(/<cbc:Name>([^<]*)</)?.[1],
  quantity: Number(body.match(/<cbc:InvoicedQuantity[^>]*>([^<]+)</)![1]),
  amount: Number(body.match(/<cbc:LineExtensionAmount[^>]*>([^<]+)</)![1]),
  price: Number(body.match(/<cbc:PriceAmount[^>]*>([^<]+)</)![1]),
}));
const allowances = (xml: string) => [...xml.matchAll(/<cac:AllowanceCharge>([\s\S]*?)<\/cac:AllowanceCharge>/g)].map(([, body]) => ({
  reason: body.match(/<cbc:AllowanceChargeReason>([^<]+)</)?.[1],
  amount: Number(body.match(/<cbc:Amount[^>]*>([^<]+)</)![1]),
}));

let customerId: Types.ObjectId;
let professionalId: Types.ObjectId;

const loadForInvoice = async (id: unknown) => {
  const booking: any = await Booking.findById(id)
    .select('+paymentDiscountLedger')
    .populate('customer')
    .populate('professional');
  booking.__supplierVatDecision = supplierVat;
  booking.__settledPayments = await Payment.find({
    booking: booking._id, status: { $in: ['completed', 'partially_refunded', 'refunded'] },
  }).lean();
  return booking;
};

const stripeCharge = (chargeId: string, settledCents: number) => ({
  id: chargeId,
  currency: 'eur',
  balance_transaction: { id: `txn_${chargeId}`, amount: settledCents, currency: 'eur' },
});

/**
 * BK-2026-000133 as invoiced in the screenshot: a direct checkout of 25 m2 at
 * the professional's EUR 10.00 (customer 11.18 at 11.75 %), loyalty 1 %,
 * repeat buyer 5 % (13.98), code TEST25 3 % (8.39), and an extra 1 m2 at
 * EUR 10.00 paid at completion. No quote customer totals (direct checkout).
 */
const seedRepeatBuyerBooking = async (overrides: Record<string, any> = {}, paymentOverrides: Record<string, any> = {}) => {
  const id = new Types.ObjectId();
  await Booking.collection.insertOne({
    _id: id,
    bookingNumber: `BK-R3B-${String(id).slice(-6)}`,
    bookingType: 'professional',
    customer: customerId,
    professional: professionalId,
    status: 'completed',
    location: { type: 'Point', coordinates: [4.35, 50.85], address: 'mankevosstraat 6', city: 'Meise', postalCode: '1860', country: 'BE' },
    vatDecision: { action: 'standard_rate', country: 'BE', standardRate: 21, appliedRate: 21, reverseCharge: false },
    rfqData: { serviceType: 'Paint Interior Walls Priced per m²', description: 'Paint' },
    quote: { amount: 250, currency: 'EUR', description: 'Auto-generated checkout quote for Paint Interior Walls Priced per m²' },
    checkoutSnapshot: { pricingType: 'unit', unitAmount: 10, quantity: 25, unit: 'm²', baseSubtotal: 250, extraOptionsTotal: 0, totalAmount: 250, currency: 'EUR' },
    extraCosts: [{ type: 'unit_adjustment', name: 'Unit-based adjustment', justification: 'yes', amount: 10, unitPrice: 10, estimatedUnits: 25, actualUnits: 26, unit: 'm²' }],
    extraCostTotal: 10,
    extraCostStatus: 'confirmed',
    payment: {
      status: 'authorized',
      currency: 'EUR',
      stripePaymentIntentId: `pi_${id}`,
      stripeChargeId: `ch_${id}`,
      amount: 254.33,
      netAmount: 254.33,
      vatAmount: 53.41,
      vatRate: 21,
      totalWithVat: 307.74,
      reverseCharge: false,
      // FT3.2 #25a (client): the professional bears the whole repeat-buyer
      // discount: 250 - 13.98 = 236.02. Commission on the undiscounted price
      // (279.50 - 250 = 29.50) less the platform-funded loyalty 2.80 and code
      // 8.39 = 18.31. 236.02 + 18.31 = 254.33 = customer net.
      platformCommission: 18.31,
      professionalPayout: 236.02,
      transferStatus: 'pending',
      vatBreakdown: [{ description: 'Paint Interior Walls Priced per m²', netAmount: 254.33, vatRate: 21, vatAmount: 53.41, totalAmount: 307.74 }],
      discount: {
        loyaltyTier: 'Silver', loyaltyPercentage: 1, loyaltyAmount: 2.8,
        repeatBuyerPercentage: 5, repeatBuyerAmount: 13.98,
        codeDiscountAmount: 8.39, codeLabel: 'TEST25',
        pointsRedeemed: 0, pointsDiscountAmount: 0,
        totalDiscount: 25.17, originalAmount: 279.5,
      },
      // The extra cost was charged and paid out at completion (destination charge).
      extraCostAmount: 13.39,
      extraCostCustomerNetAmount: 11.07,
      extraCostVatAmount: 2.32,
      extraCostCustomerDiscount: 0.11,
      extraCostNetAmount: 10,
      extraCostCommissionPercent: 11.75,
      extraCostProfessionalPayout: 10,
      extraCostProfessionalPayoutVat: 2.1,
      extraCostStatus: 'succeeded',
      extraCostPaymentSucceeded: true,
      extraCostTransferStatus: 'succeeded',
      ...paymentOverrides,
    },
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as any);
  return id;
};

describeDb('round 3b invoices and payouts (disposable Mongo)', () => {
  beforeAll(async () => {
    await mongoose.connect(testUri!, { dbName: `r3b_invoices_${process.pid}_${Date.now().toString(36)}` });
    await Payment.syncIndexes();
    await PlatformSettings.getCurrentConfig();
    await PlatformSettings.updateOne({}, { $set: {
      commissionPercent: 11.75,
      companyVatNumber: 'BE1002103337',
      companyAddress: { name: 'Qlab BV', street: 'Galileilaan 11', city: 'Niel', postalCode: '2845', country: 'BE' },
    } });
    customerId = new Types.ObjectId();
    professionalId = new Types.ObjectId();
    await User.collection.insertMany([
      // Loyalty/points configs default-create themselves attributed to an admin.
      { _id: new Types.ObjectId(), role: 'admin', name: 'Admin', email: `a-${customerId}@r3b.test` },
      { _id: customerId, role: 'customer', name: 'Ibtissam', email: `c-${customerId}@r3b.test`, location: { country: 'BE', city: 'Meise' } },
      { _id: professionalId, role: 'professional', name: 'Janssen', email: `p-${professionalId}@r3b.test`,
        stripe: { accountId: 'acct_r3b', chargesEnabled: true, payoutsEnabled: true },
        businessInfo: { companyName: 'Janssen Electrical & Plumbing', country: 'BE', city: 'Brussels', postalCode: '1000', vatNumber: 'BE1001343569' } },
    ] as any[]);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    await Promise.all([Booking.collection.deleteMany({}), Payment.collection.deleteMany({})]);
    let transfers = 0;
    stripeMocks.transferCreate.mockImplementation(async (params: any) => {
      transfers += 1;
      return { id: `tr_${transfers}`, destination_payment: `py_${transfers}`, amount: params.amount };
    });
  });

  // ── 25a / 25b ────────────────────────────────────────────────────────────
  it('25a: the SUP first line is 25 x 10.00 = 250.00 and the repeat-buyer discount its own line', async () => {
    const id = await seedRepeatBuyerBooking({}, { status: 'completed', transferStatus: 'succeeded', professionalPayoutVat: 49.56, payoutTransferredGross: 285.58 });
    const booking = await loadForInvoice(id);
    const text = pdfText((await generateBookingInvoice(booking, { kind: 'self_bill' })).pdfBuffer);
    // Before: "9.44 236.02" (old) / "10.06 251.47" (commission read as 0).
    expect(text).toMatch(/25 m²\D{0,3}10\.00\D{0,3}250\.00/);
    expect(text).not.toContain('10.06');
    expect(text).not.toContain('236.02');
    // The client: the discount is the customer's full 13.98, on its own line,
    // exactly what the payout deducted (250 - 13.98 = 236.02).
    expect(text).toContain('-13.98');
    expect(text).not.toContain('12.51');
    // Net 250 + 10 - 13.98 = 246.02, VAT 51.66, total 297.68; fully paid out.
    expect(text).toContain('51.66');
    expect(text).toContain('297.68');
    expect(getInvoicePayment(booking, 'supplier', 297.68)).toEqual({ paidAmount: 297.68, settled: true });
  });

  it('25b: the UBL and the Odoo vendor-bill lines carry the full unit price and the discount', async () => {
    const id = await seedRepeatBuyerBooking({}, { status: 'completed', transferStatus: 'succeeded', professionalPayoutVat: 49.56, payoutTransferredGross: 285.58 });
    const booking = await loadForInvoice(id);
    const xml = buildUblInvoiceXml(booking, 'SUP-2026-000019', new Date('2026-10-24T00:00:00Z'), { selfBilling: true, platform });
    // Before: one line 25 x 9.4408 = 236.02 and no discount (Odoo screenshot).
    expect(invoiceLines(xml)).toEqual([
      expect.objectContaining({ quantity: 25, price: 10, amount: 250 }),
      expect.objectContaining({ quantity: 1, price: 10, amount: 10 }),
    ]);
    expect(allowances(xml)).toEqual([{ reason: 'Repeat buyer discount', amount: 13.98 }]);
    expect(amount(xml, 'TaxExclusiveAmount')).toBe(246.02);
    expect(amount(xml, 'TaxAmount')).toBe(51.66);
    expect(amount(xml, 'TaxInclusiveAmount')).toBe(297.68);
    expect(amount(xml, 'PrepaidAmount')).toBe(297.68);
    expect(amount(xml, 'PayableAmount')).toBe(0);
    // The Odoo vendor bill is built from these lines (peppolDispatch).
    const odooLines = getPeppolLineItems(getPricingLinesForUbl(booking, { selfBilling: true, platform }));
    expect(odooLines).toEqual([
      expect.objectContaining({ description: 'Paint Interior Walls Priced per m²', price: 250, quantity: 25, unitPrice: 10 }),
      expect.objectContaining({ description: 'Extra cost: Unit-based adjustment - yes', price: 10, quantity: 1, unitPrice: 10 }),
      expect.objectContaining({ description: 'Repeat buyer discount', price: -13.98 }),
    ]);
  });

  it('25a: the customer invoice keeps its lines (279.50 + 11.18, discounts as lines, total 321.13)', async () => {
    const id = await seedRepeatBuyerBooking({}, { status: 'completed' });
    const booking = await loadForInvoice(id);
    const text = pdfText((await generateBookingInvoice(booking, { kind: 'customer' })).pdfBuffer);
    expect(text).toMatch(/25 m²\D{0,3}11\.18\D{0,3}279\.50/);
    expect(text).toContain('-2.91');
    expect(text).toContain('-13.98');
    expect(text).toContain('-8.39');
    expect(text).toContain('55.73');
    expect(text).toContain('321.13');
  });

  it('25a: a booking paid out under the old rule (250 - 12.51) still shows 25 x 10.00 and total = payout', async () => {
    const id = await seedRepeatBuyerBooking({}, {
      status: 'completed', transferStatus: 'succeeded', professionalPayout: 237.49, platformCommission: 5.65,
      professionalPayoutVat: 49.87, payoutTransferredGross: 287.36,
    });
    const booking = await loadForInvoice(id);
    const text = pdfText((await generateBookingInvoice(booking, { kind: 'self_bill' })).pdfBuffer);
    expect(text).toMatch(/25 m²\D{0,3}10\.00\D{0,3}250\.00/);
    expect(text).not.toContain('10.06');
    expect(text).toContain('-12.51');
    expect(text).toContain('299.46');
    const xml = buildUblInvoiceXml(booking, 'SUP-LEGACY', new Date(), { selfBilling: true, platform });
    expect(invoiceLines(xml)[0]).toMatchObject({ quantity: 25, price: 10, amount: 250 });
    expect(allowances(xml)).toEqual([{ reason: 'Repeat buyer discount', amount: 12.51 }]);
    expect(amount(xml, 'TaxInclusiveAmount')).toBe(299.46);
    expect(amount(xml, 'PayableAmount')).toBe(0);
  });

  it('25a / 13B: the payout carries the supplier VAT, so the self-bill is fully paid', async () => {
    const id = await seedRepeatBuyerBooking();
    stripeMocks.chargeRetrieve.mockResolvedValue(stripeCharge(`ch_${id}`, 30774));
    const result = await captureAndTransferPayment(String(id));
    expect(result).toMatchObject({ success: true });
    // 236.02 + 21 % VAT. The extra cost already carried 10.00 + 2.10, so the
    // booking payout takes the remainder of one VAT rounding over the
    // self-bill (246.02 -> VAT 51.66): 297.68 - 12.10 - 236.02 = 49.56.
    // Before: 23749 (no VAT, and the old 12.51 share).
    expect(stripeMocks.transferCreate).toHaveBeenCalledTimes(1);
    expect(stripeMocks.transferCreate.mock.calls[0][0]).toMatchObject({ amount: 28558, currency: 'eur', destination: 'acct_r3b', source_transaction: `ch_${id}` });
    const stored: any = await Booking.findById(id).lean();
    expect(stored.payment).toMatchObject({ transferStatus: 'succeeded', professionalPayoutVat: 49.56, payoutTransferredGross: 285.58 });
    const booking = await loadForInvoice(id);
    // Before: "Paid via Fixtract 247.49, amount due 50.19".
    expect(getInvoicePayment(booking, 'supplier', 297.68)).toEqual({ paidAmount: 297.68, settled: true });
  });

  // ── 13B ──────────────────────────────────────────────────────────────────
  it('13B: a declined extra cost is left out, the unit price stays 10.00 and the payout includes VAT', async () => {
    const id = await seedRepeatBuyerBooking(
      {
        extraCosts: [{ type: 'condition', name: 'Extra work', justification: 'Hidden damage', amount: 80 }],
        extraCostTotal: 0,
        extraCostStatus: 'confirmed',
        dispute: { type: 'extra_costs', raisedAt: new Date(), raisedBy: customerId, resolvedAt: new Date(), reason: 'Too high' },
      },
      {
        extraCostAmount: undefined, extraCostCustomerNetAmount: undefined, extraCostVatAmount: undefined,
        extraCostCustomerDiscount: undefined, extraCostNetAmount: undefined, extraCostProfessionalPayout: undefined,
        extraCostProfessionalPayoutVat: undefined, extraCostStatus: undefined, extraCostPaymentSucceeded: undefined,
        extraCostTransferStatus: undefined, extraCostCommissionPercent: undefined, commissionPercent: 11.75,
      },
    );
    stripeMocks.chargeRetrieve.mockResolvedValue(stripeCharge(`ch_${id}`, 30774));
    expect(await captureAndTransferPayment(String(id))).toMatchObject({ success: true });
    // 236.02 + 49.56 VAT. Before: 23749.
    expect(stripeMocks.transferCreate.mock.calls[0][0]).toMatchObject({ amount: 28558 });
    const booking = await loadForInvoice(id);
    const text = pdfText((await generateBookingInvoice(booking, { kind: 'self_bill' })).pdfBuffer);
    expect(text).not.toContain('Extra cost');
    expect(text).toMatch(/25 m²\D{0,3}10\.00\D{0,3}250\.00/);
    expect(text).not.toContain('10.06');
    // 250 - 13.98 = 236.02, VAT 49.56, total 285.58, paid in full.
    expect(text).toContain('285.58');
    expect(getInvoicePayment(booking, 'supplier', 285.58)).toEqual({ paidAmount: 285.58, settled: true });
    const xml = buildUblInvoiceXml(booking, 'SUP-13B', new Date(), { selfBilling: true, platform });
    expect(invoiceLines(xml)).toEqual([expect.objectContaining({ quantity: 25, price: 10, amount: 250 })]);
    expect(amount(xml, 'PayableAmount')).toBe(0);
  });

  // ── 13A ──────────────────────────────────────────────────────────────────
  it('13A: an extra cost reduced from 80 to 50 is invoiced to the customer at 55.88 (50 + 11.75 %)', async () => {
    const id = await seedRepeatBuyerBooking(
      {
        extraCosts: [
          { type: 'condition', name: 'Extra work A', justification: 'Hidden leak', amount: 50 },
          { type: 'condition', name: 'Extra work B', justification: 'Extra coat', amount: 30 },
        ],
        extraCostTotal: 50,
        dispute: { type: 'extra_costs', raisedAt: new Date(), raisedBy: customerId, resolvedAt: new Date(), reason: 'Too high' },
        checkoutSnapshot: { pricingType: 'fixed', unitAmount: 100, quantity: 1, baseSubtotal: 100, extraOptionsTotal: 0, totalAmount: 100 },
        quote: { amount: 100, currency: 'EUR', description: 'Service' },
        quoteVersions: [],
        rfqData: { serviceType: 'Plumbing', description: 'Repair' },
      },
      {
        status: 'completed', amount: 111.75, netAmount: 111.75, vatAmount: 23.47, totalWithVat: 135.22, professionalPayout: 100,
        platformCommission: 11.75, discount: undefined,
        vatBreakdown: [{ description: 'Plumbing', netAmount: 111.75, vatRate: 21, vatAmount: 23.47, totalAmount: 135.22 }],
        // Charged AFTER the resolution, for the resolved 50.
        extraCostNetAmount: 50, extraCostCustomerNetAmount: 55.88, extraCostVatAmount: 11.73, extraCostAmount: 67.61,
        extraCostCustomerDiscount: 0, extraCostProfessionalPayout: 50, extraCostProfessionalPayoutVat: 10.5,
      },
    );
    const booking = await loadForInvoice(id);
    const xml = buildUblInvoiceXml(booking, 'FIX-13A', new Date(), { selfBilling: false, platform });
    const extraLines = invoiceLines(xml).filter((line) => String(line.description).startsWith('Extra cost'));
    // Before: 21.83 + 13.10 = 34.93 (the resolved charge scaled by 50/80 again).
    expect(extraLines.map((line) => line.amount)).toEqual([34.93, 20.95]);
    expect(Math.round(extraLines.reduce((sum, line) => sum + line.amount, 0) * 100) / 100).toBe(55.88);
    // 111.75 + 55.88 = 167.63 net; 23.47 + 11.73 VAT; total 135.22 + 67.61.
    expect(amount(xml, 'TaxExclusiveAmount')).toBe(167.63);
    expect(amount(xml, 'TaxInclusiveAmount')).toBe(202.83);
    const text = pdfText((await generateBookingInvoice(booking, { kind: 'customer' })).pdfBuffer);
    expect(text).toContain('34.93');
    expect(text).toContain('20.95');
    expect(text).toContain('202.83');
    // The SUP side stays the resolved 50 (31.25 + 18.75).
    const sup = buildUblInvoiceXml(booking, 'SUP-13A', new Date(), { selfBilling: true, platform });
    expect(invoiceLines(sup).filter((line) => String(line.description).startsWith('Extra cost')).map((line) => line.amount)).toEqual([31.25, 18.75]);
    expect(amount(sup, 'TaxExclusiveAmount')).toBe(150);
  });

  // ── 19D ──────────────────────────────────────────────────────────────────
  // Quotation: milestones 100 + 300 (professional), 10 % commission, 21 % VAT:
  // customer 133.10 + 399.30 = 532.40; payouts 100 + 300 (+ 21 % VAT).
  const seedMilestoneQuotation = async () => {
    const id = new Types.ObjectId();
    const ledger = [
      { paymentIntentId: 'pi_m0', milestoneIndex: 0, currency: 'EUR', netAmount: 110, vatAmount: 23.1, totalWithVat: 133.1, vatRate: 21, reverseCharge: false, platformCommission: 10, professionalPayout: 100, originalAmount: 110, loyaltyAmount: 0, repeatBuyerAmount: 0, pointsDiscountAmount: 0, codeDiscountAmount: 0, totalDiscount: 0, recordedAt: new Date() },
      { paymentIntentId: 'pi_m1', milestoneIndex: 1, currency: 'EUR', netAmount: 330, vatAmount: 69.3, totalWithVat: 399.3, vatRate: 21, reverseCharge: false, platformCommission: 30, professionalPayout: 300, originalAmount: 330, loyaltyAmount: 0, repeatBuyerAmount: 0, pointsDiscountAmount: 0, codeDiscountAmount: 0, totalDiscount: 0, recordedAt: new Date() },
    ];
    await Booking.collection.insertOne({
      _id: id,
      bookingNumber: `BK-R3B-M-${String(id).slice(-6)}`,
      bookingType: 'professional',
      customer: customerId,
      professional: professionalId,
      status: 'completed',
      location: { type: 'Point', coordinates: [4.35, 50.85], country: 'BE' },
      vatDecision: { action: 'standard_rate', country: 'BE', standardRate: 21, appliedRate: 21, reverseCharge: false },
      rfqData: { serviceType: 'Bathroom', description: 'Bathroom renovation' },
      quote: { amount: 400, currency: 'EUR', description: 'Bathroom' },
      quoteVersions: [{
        version: 1, quotationNumber: 'Q-R3B-1', scope: 'Full bathroom renovation', description: 'Bathroom', totalAmount: 400, currency: 'EUR',
        validUntil: new Date(Date.now() + 86_400_000),
        executionDuration: { value: 5, unit: 'days' }, preparationDuration: { value: 1, unit: 'days' }, warrantyDuration: { value: 1, unit: 'years' },
        customerTotals: { commissionPercent: 10 },
        pricingLines: [{ description: 'Bathroom renovation', price: 400, vatRate: 21 }],
        createdAt: new Date(),
      }],
      currentQuoteVersion: 1,
      milestonePayments: [
        { title: 'Deposit', amount: 100, dueCondition: 'on_start', order: 0, status: 'paid', paidAt: new Date(), stripePaymentIntentId: 'pi_m0', paidStripePaymentIntentId: 'pi_m0' },
        { title: 'Final', amount: 300, dueCondition: 'on_start', order: 1, status: 'paid', paidAt: new Date(), stripePaymentIntentId: 'pi_m1', paidStripePaymentIntentId: 'pi_m1' },
      ],
      paymentDiscountLedger: ledger,
      payment: {
        status: 'authorized', currency: 'EUR', milestoneIndex: 1,
        stripePaymentIntentId: 'pi_m1', stripeChargeId: 'ch_m1',
        amount: 330, netAmount: 330, vatAmount: 69.3, vatRate: 21, totalWithVat: 399.3, reverseCharge: false,
        platformCommission: 30, professionalPayout: 300, transferStatus: 'pending',
        discount: { originalAmount: 330, totalDiscount: 0 },
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    } as any);
    // As before the fix: milestone 0's row was overwritten by milestone 1's.
    await Payment.collection.insertOne({
      booking: id, customer: customerId, professional: professionalId, milestoneIndex: 1,
      stripePaymentIntentId: 'pi_m1', status: 'authorized', currency: 'EUR',
      amount: 330, netAmount: 330, vatAmount: 69.3, vatRate: 21, totalWithVat: 399.3, platformCommission: 30, professionalPayout: 300,
    } as any);
    return id;
  };

  it('19D: the payout covers every milestone, each from its own charge, with VAT', async () => {
    const id = await seedMilestoneQuotation();
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => ({ id: intentId, latest_charge: { id: 'ch_m0' } }));
    stripeMocks.chargeRetrieve.mockImplementation(async (chargeId: string) =>
      stripeCharge(chargeId, chargeId === 'ch_m0' ? 13310 : 39930));
    expect(await captureAndTransferPayment(String(id))).toMatchObject({ success: true });
    // Before: a single transfer of 30000 (the last milestone, no VAT).
    expect(stripeMocks.transferCreate.mock.calls.map(([params]) => [params.source_transaction, params.amount])).toEqual([
      ['ch_m0', 12100],
      ['ch_m1', 36300],
    ]);
    const stored: any = await Booking.findById(id).lean();
    expect(stored.milestonePayments[0]).toMatchObject({ payoutTransferId: 'tr_1', payoutGross: 121, payoutVat: 21 });
    expect(stored.payment).toMatchObject({ transferStatus: 'succeeded', payoutTransferredGross: 484, professionalPayoutVat: 63 });
    // A retried completion never pays the first milestone twice.
    const booking = await loadForInvoice(id);
    expect(getInvoicePayment(booking, 'supplier', 484)).toEqual({ paidAmount: 484, settled: true });
  });

  const mockMilestoneCharges = () => {
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => ({ id: intentId, latest_charge: { id: intentId === 'pi_m0' ? 'ch_m0' : 'ch_m1' } }));
    stripeMocks.chargeRetrieve.mockImplementation(async (chargeId: string) =>
      stripeCharge(chargeId, chargeId === 'ch_m0' ? 13310 : 39930));
  };
  const milestoneTransfers = () => stripeMocks.transferCreate.mock.calls
    .filter(([params]) => params.metadata?.type === 'milestone_payout')
    .map(([params, options]) => [params.amount, options.idempotencyKey]);

  it('19D: a retry resends the stored milestone attempt even when the VAT changed meanwhile', async () => {
    const id = await seedMilestoneQuotation();
    mockMilestoneCharges();
    // First run: the VAT lookup fails (paid without VAT) and the booking write
    // after the milestone transfer fails.
    supplierVatLookup.fail = true;
    const realSave = Booking.prototype.save;
    let saves = 0;
    vi.spyOn(Booking.prototype, 'save').mockImplementation(async function (this: any, ...args: any[]) {
      saves += 1;
      if (saves === 2) throw new Error('primary stepped down');
      return realSave.apply(this, args as any);
    });
    try {
      expect((await captureAndTransferPayment(String(id))).error?.code).toBe('TRANSFER_FAILED');
    } finally {
      supplierVatLookup.fail = false;
      vi.mocked(Booking.prototype.save).mockRestore();
    }
    // Retry with the VAT resolved (21 %): the same 100.00 attempt and key, not
    // a second 121.00 transfer under a new key.
    expect((await captureAndTransferPayment(String(id))).success).toBe(true);
    const [first, retry] = milestoneTransfers();
    expect(first).toEqual([10000, `milestone-payout:${id}:pi_m0:attempt-0`]);
    expect(retry).toEqual(first);
    const stored: any = await Booking.findById(id).lean();
    expect(stored.milestonePayments[0]).toMatchObject({ payoutTransferAmount: 10000, payoutGross: 100 });
    expect(stored.milestonePayments[0].payoutPendingAmount).toBeUndefined();
  });

  // CodeRabbit (round 4): the retry replayed the stored attempt to the
  // professional's CURRENT account. connectAccount can replace the account
  // while an attempt is pending; the replayed key then carried other
  // parameters (Stripe rejects it) and the attempt was recomputed under a new
  // key, so a second transfer could reach the new account.
  it('19D: a pending milestone attempt is retried to the account it was sent to', async () => {
    const id = await seedMilestoneQuotation();
    mockMilestoneCharges();
    stripeMocks.transferCreate.mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' }));
    expect((await captureAndTransferPayment(String(id))).error?.code).toBe('TRANSFER_FAILED');
    expect((await Booking.findById(id).lean() as any).milestonePayments[0].payoutPendingDestination).toBe('acct_r3b');
    await User.updateOne({ _id: professionalId }, { $set: { 'stripe.accountId': 'acct_replaced' } });
    try {
      expect((await captureAndTransferPayment(String(id))).success).toBe(true);
    } finally {
      await User.updateOne({ _id: professionalId }, { $set: { 'stripe.accountId': 'acct_r3b' } });
    }
    const attempts = stripeMocks.transferCreate.mock.calls
      .filter(([params]) => params.metadata?.type === 'milestone_payout')
      .map(([params, options]) => [params.destination, params.amount, options.idempotencyKey]);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);
    expect(attempts[1][0]).toBe('acct_r3b');
    expect((await Booking.findById(id).lean() as any).milestonePayments[0].payoutPendingDestination).toBeUndefined();
  });

  it('19D: a retry repairs the milestone Payment row without paying the milestone again', async () => {
    const id = await seedMilestoneQuotation();
    await Payment.collection.insertOne({ booking: id, customer: customerId, professional: professionalId, milestoneIndex: 0,
      stripePaymentIntentId: 'pi_m0', status: 'authorized', currency: 'EUR', amount: 110, totalWithVat: 133.1, professionalPayout: 100 } as any);
    mockMilestoneCharges();
    const realUpdateOne = Payment.updateOne.bind(Payment);
    let failed = false;
    vi.spyOn(Payment, 'updateOne').mockImplementation(((filter: any, ...rest: any[]) => {
      if (!failed && filter?.milestoneIndex === 0) {
        failed = true;
        return Promise.reject(new Error('primary stepped down')) as any;
      }
      return (realUpdateOne as any)(filter, ...rest);
    }) as any);
    try {
      expect((await captureAndTransferPayment(String(id))).error?.code).toBe('TRANSFER_FAILED');
      expect((await Payment.findOne({ booking: id, milestoneIndex: 0 }).lean())?.stripeTransferId).toBeUndefined();
      expect((await captureAndTransferPayment(String(id))).success).toBe(true);
    } finally {
      vi.mocked(Payment.updateOne).mockRestore();
    }
    expect(milestoneTransfers()).toHaveLength(1);
    expect(await Payment.findOne({ booking: id, milestoneIndex: 0 }).lean()).toMatchObject({
      stripeTransferId: 'tr_1', transferStatus: 'succeeded', status: 'completed',
    });
  });

  it('19D: a reversed milestone payout is recorded and paid out again under a new identity', async () => {
    const id = await seedMilestoneQuotation();
    await Booking.collection.updateOne({ _id: id }, { $set: {
      'milestonePayments.0.payoutTransferId': 'tr_old', 'milestonePayments.0.payoutTransferAmount': 12100,
      'milestonePayments.0.payoutTransferCurrency': 'EUR', 'milestonePayments.0.payoutGross': 121, 'milestonePayments.0.payoutVat': 21,
    } });
    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue({
      id: 'evt_reversed_m0', type: 'transfer.reversed', created: Math.floor(Date.now() / 1000),
      data: { object: { id: 'tr_old', object: 'transfer', amount: 12100, amount_reversed: 12100, reversed: true,
        metadata: { bookingId: String(id), type: 'milestone_payout', milestoneIndex: '0', paymentIntentId: 'pi_m0' } } },
    } as any);
    const res: any = { statusCode: 200, status(code: number) { this.statusCode = code; return this; }, json() { return this; }, send() { return this; } };
    await handleWebhook({ headers: { 'stripe-signature': 'sig' }, body: Buffer.from('{}') } as any, res);
    expect(res.statusCode).toBe(200);
    const reversed: any = await Booking.findById(id).lean();
    expect(reversed.milestonePayments[0]).toMatchObject({ payoutTransferId: 'tr_old', payoutAttempt: 1, payoutReversedTransferIds: ['tr_old'] });
    expect(reversed.milestonePayments[0].payoutReversedAt).toBeTruthy();
    // The booking details must not report the reversed payout as paid.
    const transferStatusOfMilestone0 = async () => {
      const details: any = await buildDetailsForBookingDocument({ booking: await Booking.findById(id), viewerRole: 'professional', user: { _id: professionalId } } as any);
      return details.payments.records.find((record: any) => record.kind === 'milestone' && record.milestoneIndex === 0)?.transfer?.status;
    };
    expect(await transferStatusOfMilestone0()).toBe('failed');
    mockMilestoneCharges();
    expect((await captureAndTransferPayment(String(id))).success).toBe(true);
    // Before: the reversed milestone counted as paid and was skipped.
    expect(milestoneTransfers()).toEqual([[12100, `milestone-payout:${id}:pi_m0:attempt-1`]]);
    const paid: any = await Booking.findById(id).lean();
    expect(paid.milestonePayments[0]).toMatchObject({ payoutTransferId: 'tr_1', payoutReversedTransferIds: ['tr_old'] });
    expect(paid.milestonePayments[0].payoutReversedAt).toBeUndefined();
    expect(await transferStatusOfMilestone0()).toBe('succeeded');
  });

  // CodeRabbit (round 4): after a COMPLETED payout (current transfer
  // succeeded), a reversal of milestone 0 is recorded on that milestone only;
  // the retry returned before the earlier-milestone loop, so milestone 0 stayed
  // reversed and unpaid while the caller saw success / INVALID_STATUS.
  it('19D: after a completed payout, a reversed earlier milestone is paid again on retry', async () => {
    const id = await seedMilestoneQuotation();
    mockMilestoneCharges();
    expect(await captureAndTransferPayment(String(id))).toMatchObject({ success: true });
    const completed: any = await Booking.findById(id).lean();
    expect(completed.payment).toMatchObject({ status: 'completed', transferStatus: 'succeeded' });
    const milestone0Transfer = completed.milestonePayments[0].payoutTransferId;
    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue({
      id: 'evt_reversed_after_complete', type: 'transfer.reversed', created: Math.floor(Date.now() / 1000),
      data: { object: { id: milestone0Transfer, object: 'transfer', amount: 12100, amount_reversed: 12100, reversed: true,
        metadata: { bookingId: String(id), type: 'milestone_payout', milestoneIndex: '0', paymentIntentId: 'pi_m0' } } },
    } as any);
    const res: any = { statusCode: 200, status(code: number) { this.statusCode = code; return this; }, json() { return this; }, send() { return this; } };
    await handleWebhook({ headers: { 'stripe-signature': 'sig' }, body: Buffer.from('{}') } as any, res);
    expect((await Booking.findById(id).lean() as any).milestonePayments[0].payoutReversedAt).toBeTruthy();
    stripeMocks.transferCreate.mockClear();

    expect(await captureAndTransferPayment(String(id))).toMatchObject({ success: true });
    // Only milestone 0 is paid again, under its new attempt identity; the
    // current (succeeded) transfer is not repeated.
    expect(stripeMocks.transferCreate.mock.calls.map(([params, options]) => [params.metadata?.type, params.amount, options.idempotencyKey]))
      .toEqual([['milestone_payout', 12100, `milestone-payout:${id}:pi_m0:attempt-1`]]);
    const repaid: any = await Booking.findById(id).lean();
    expect(repaid.milestonePayments[0].payoutReversedAt).toBeUndefined();
    expect(repaid.milestonePayments[0].payoutTransferId).not.toBe(milestone0Transfer);
    expect(repaid.milestonePayments[0].payoutReversedTransferIds).toEqual([milestone0Transfer]);
    // A further call has nothing left to pay (and keeps its old answer).
    stripeMocks.transferCreate.mockClear();
    await captureAndTransferPayment(String(id));
    expect(stripeMocks.transferCreate).not.toHaveBeenCalled();
  });

  it('19D: both invoices cover all milestones; the SUP invoice is fully paid', async () => {
    const id = await seedMilestoneQuotation();
    stripeMocks.intentRetrieve.mockImplementation(async (intentId: string) => ({ id: intentId, latest_charge: { id: 'ch_m0' } }));
    stripeMocks.chargeRetrieve.mockImplementation(async (chargeId: string) =>
      stripeCharge(chargeId, chargeId === 'ch_m0' ? 13310 : 39930));
    expect(await captureAndTransferPayment(String(id))).toMatchObject({ success: true });
    const booking = await loadForInvoice(id);
    const fix = buildUblInvoiceXml(booking, 'FIX-19D', new Date(), { selfBilling: false, platform });
    expect(amount(fix, 'TaxExclusiveAmount')).toBe(440);
    expect(amount(fix, 'TaxInclusiveAmount')).toBe(532.4);
    const sup = buildUblInvoiceXml(booking, 'SUP-19D', new Date(), { selfBilling: true, platform });
    expect(amount(sup, 'TaxExclusiveAmount')).toBe(400);
    expect(amount(sup, 'TaxInclusiveAmount')).toBe(484);
    expect(amount(sup, 'PayableAmount')).toBe(0);
    const supText = pdfText((await generateBookingInvoice(booking, { kind: 'self_bill' })).pdfBuffer);
    expect(supText).toContain('484.00');
  });

  it('19D: the booking details list every milestone payment and accumulate them, without a missing-row warning', async () => {
    const id = await seedMilestoneQuotation();
    const loaded = await Booking.findById(id);
    const details: any = await buildDetailsForBookingDocument({ booking: loaded, viewerRole: 'professional', user: { _id: professionalId } } as any);
    const milestoneRecords = details.payments.records.filter((record: any) => record.kind === 'milestone');
    // Before: only the last milestone (399.30) was listed.
    expect(milestoneRecords.map((record: any) => [record.milestoneIndex, record.totalWithVat, record.professionalPayout])).toEqual([
      [0, 133.1, 100],
      [1, 399.3, 300],
    ]);
    // Before: the overview payment showed the last milestone only (399.30).
    expect(details.booking.payment).toMatchObject({ totalWithVat: 532.4, netAmount: 440, vatAmount: 92.4 });
    expect(details.payments.notices.map((notice: any) => notice.code)).not.toContain('MILESTONE_PAYMENT_ROW_MISSING');
    expect(details.payments.milestones.map((milestone: any) => milestone.customerChargeTotalWithVat)).toEqual([133.1, 399.3]);
  });

  it('19D: every milestone checkout keeps its own Payment row', async () => {
    const id = new Types.ObjectId();
    await Booking.collection.insertOne({
      _id: id, bookingNumber: `BK-R3B-R-${String(id).slice(-6)}`, bookingType: 'professional',
      customer: customerId, professional: professionalId, status: 'quote_accepted',
      location: { type: 'Point', coordinates: [4.35, 50.85], country: 'BE' },
      vatDecision: { action: 'standard_rate', country: 'BE', standardRate: 21, appliedRate: 21, answers: [] },
      rfqData: { serviceType: 'Bathroom', description: 'Rows', answers: [] },
      quote: { amount: 200, currency: 'EUR', description: 'Quote' },
      milestonePayments: [
        { title: 'Deposit', amount: 100, dueCondition: 'on_start', order: 0 },
        { title: 'Final', amount: 100, dueCondition: 'on_start', order: 1 },
      ],
      statusHistory: [], createdAt: new Date(), updatedAt: new Date(),
    } as any);
    let created = 0;
    stripeMocks.intentCreate.mockImplementation(async () => {
      created += 1;
      return { id: `pi_rows_${created}`, client_secret: `pi_rows_${created}_secret`, status: 'requires_payment_method' };
    });
    expect((await createPaymentIntent(String(id), String(customerId), 0, 0)).success).toBe(true);
    await Booking.updateOne({ _id: id }, { $set: { 'payment.status': 'authorized', 'milestonePayments.0.status': 'paid' } });
    expect((await createPaymentIntent(String(id), String(customerId), 0, 1)).success).toBe(true);
    const rows = await Payment.find({ booking: id }).sort({ milestoneIndex: 1 }).lean();
    // Before: one row, overwritten with milestone 1.
    expect(rows.map((row) => [row.milestoneIndex, row.stripePaymentIntentId])).toEqual([[0, 'pi_rows_1'], [1, 'pi_rows_2']]);
  });
});
