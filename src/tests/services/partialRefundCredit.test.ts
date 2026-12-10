import { beforeEach, describe, expect, it, vi } from "vitest";
import { inflateSync } from "node:zlib";

const mocks = vi.hoisted(() => ({
  activeClaim: undefined as string | undefined,
  platformSettings: vi.fn(),
  invoiceSequence: vi.fn(),
  bookingFindById: vi.fn(),
  bookingFindOneAndUpdate: vi.fn(),
  bookingUpdateOne: vi.fn(),
  paymentFindOneAndUpdate: vi.fn(),
  paymentFind: vi.fn(),
  upload: vi.fn(),
  peppol: vi.fn(),
  notify: vi.fn(),
  presign: vi.fn(), download: vi.fn(),
}));

vi.mock("../../models/platformSettings", () => ({
  default: { getCurrentConfig: mocks.platformSettings },
}));
vi.mock("../../models/invoiceSequence", () => ({
  default: { findOneAndUpdate: mocks.invoiceSequence },
}));
vi.mock("../../models/booking", () => ({
  default: {
    findById: (...args: unknown[]) => mocks.bookingFindById(...args),
    findOneAndUpdate: (...args: unknown[]) => mocks.bookingFindOneAndUpdate(...args),
    updateOne: (...args: unknown[]) => mocks.bookingUpdateOne(...args),
  },
}));
vi.mock("../../models/payment", () => ({
  default: {
    find: (...args: unknown[]) => mocks.paymentFind(...args),
    findOneAndUpdate: (...args: unknown[]) => mocks.paymentFindOneAndUpdate(...args),
    findByIdAndUpdate: vi.fn(),
  },
}));
vi.mock("../../utils/s3Upload", () => ({
  uploadBufferToS3: (...args: unknown[]) => mocks.upload(...args),
  downloadBufferFromS3: (...args: unknown[]) => mocks.download(...args),
  presignS3Url: (...args: unknown[]) => mocks.presign(...args),
}));
vi.mock("../../services/peppolDispatch", () => ({
  maybeDispatchPeppolInvoice: (...args: unknown[]) => mocks.peppol(...args),
}));
vi.mock("../../utils/notifications/notify", () => ({ notify: (...args: unknown[]) => mocks.notify(...args) }));

import {
  buildPartialRefundCreditInput,
  buildPartialRefundDescription,
  ensurePartialRefundCreditArtifacts,
} from "../../services/invoiceArtifacts";

const extractPdfStreamText = (pdf: Buffer): string => {
  const marker = Buffer.from("stream");
  const endMarker = Buffer.from("endstream");
  const parts: string[] = [];
  let offset = 0;
  while (true) {
    const streamOffset = pdf.indexOf(marker, offset);
    if (streamOffset < 0) break;
    let contentStart = streamOffset + marker.length;
    if (pdf[contentStart] === 13) contentStart += 1;
    if (pdf[contentStart] === 10) contentStart += 1;
    const endOffset = pdf.indexOf(endMarker, contentStart);
    if (endOffset < 0) break;
    try {
      parts.push(inflateSync(pdf.subarray(contentStart, endOffset)).toString("latin1"));
    } catch {
      // Non-compressed streams are not text-bearing PDFKit content.
    }
    offset = endOffset + marker.length;
  }
  return parts.join("\n");
};

const pdfText = (pdf: Buffer): string =>
  [...extractPdfStreamText(pdf).matchAll(/<([0-9a-f]+)>/gi)]
    .map((match) => Buffer.from(match[1], "hex").toString("latin1"))
    .join("");

const basePayment = (overrides: Record<string, unknown> = {}) => ({
  netAmount: 100,
  vatAmount: 21,
  vatRate: 21,
  totalWithVat: 121,
  currency: "EUR",
  reverseCharge: false,
  status: "partially_refunded",
  refundAmount: 21,
  refundReason: "Professional no-show",
  refundedAt: new Date("2026-10-29T00:00:00Z"),
  invoiceNumber: "FIX-2026-000001",
  invoiceUrl: "s3://bucket/FIX-2026-000001.pdf",
  supplierInvoiceNumber: "SUP-2026-000001",
  supplierInvoiceUrl: "s3://bucket/SUP-2026-000001.pdf",
  ...overrides,
});

const baseBooking = (payment: Record<string, unknown>) => ({
  _id: "booking-1",
  bookingNumber: "BK-1",
  location: { address: "Rue de la Loi 1", postalCode: "1000", city: "Brussels", country: "BE" },
  customer: { _id: "cust", name: "Customer", email: "customer@example.com", location: { country: "BE" } },
  professional: { _id: "pro", name: "Professional", businessInfo: { country: "BE" } },
  project: { title: "Service" },
  quote: { amount: 300, description: "Service", currency: "EUR" },
  quoteVersions: [
    { version: 1, totalAmount: 300, description: "Service", pricingLines: [{ description: "Service", price: 300, vatRate: 21 }] },
  ],
  currentQuoteVersion: 1,
  payment,
  cancellation: { adminResolutionNote: "Admin approved partial" },
  __supplierVatDecision: { reverseCharge: false, appliedRate: 21 },
});

const chainQuery = (doc: any) => {
  if (doc?.payment && mocks.activeClaim !== undefined) doc.payment.creditNoteGenerationClaim = mocks.activeClaim;
  const query: Record<string, unknown> = {};
  query.populate = vi.fn(() => query);
  query.select = vi.fn(() => query);
  query.lean = vi.fn(() => Promise.resolve(doc));
  (query as any).then = (resolve: (value: unknown) => unknown) => Promise.resolve(doc).then(resolve);
  return query;
};

// Apply the filters and positional ledger writes used by the service so tests
// exercise older-credit updates without accidentally replacing the latest mirror.
const applyBookingUpdate = (doc: any) => async (filter: any, update: any) => {
  for (const [key, value] of Object.entries(filter)) {
    if (key.startsWith('payment.') && typeof value === 'string'
      && doc.payment[key.slice('payment.'.length)] !== value) return { modifiedCount: 0 };
  }
  for (const [key, value] of Object.entries(update.$set || {})) {
    if (key === 'payment.refundCreditLedger.$.dispatch') {
      const identity = filter['payment.refundCreditLedger'].$elemMatch;
      const fact = doc.payment.refundCreditLedger.find((entry: any) =>
        entry.side === identity.side && entry.invoiceNumber === identity.invoiceNumber);
      if (fact) fact.dispatch = value;
    } else if (key.startsWith('payment.')) doc.payment[key.slice('payment.'.length)] = value;
  }
  for (const key of Object.keys(update.$unset || {})) {
    if (key.startsWith('payment.')) delete doc.payment[key.slice('payment.'.length)];
  }
  const fact = update.$push?.['payment.refundCreditLedger'];
  if (fact) (doc.payment.refundCreditLedger ||= []).push(fact);
  return { modifiedCount: 1 };
};
const issuedFacts = (ledger: any[]) => JSON.stringify(ledger.map(({ dispatch, ...fact }) => fact));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.activeClaim = undefined;
  mocks.download.mockResolvedValue(Buffer.from("<CreditNote>original issued credit</CreditNote>"));
  mocks.platformSettings.mockResolvedValue({
    companyAddress: { name: "Fixtract", street: "Main 1", city: "Brussels", postalCode: "1000", country: "BE" },
    companyVatNumber: "BE0123456789",
    commissionPercent: 10,
  });
  mocks.invoiceSequence.mockResolvedValue({ value: 7 });
  mocks.upload.mockImplementation(async (buffer: Buffer, key: string) => `s3://bucket/${key}`);
  mocks.peppol.mockResolvedValue({ status: "skipped" });
  mocks.presign.mockResolvedValue(null);
  mocks.notify.mockResolvedValue({ notificationId: "n", emailSent: true, pushSent: false });
  mocks.bookingUpdateOne.mockResolvedValue({});
  mocks.paymentFindOneAndUpdate.mockResolvedValue({});
  mocks.paymentFind.mockReturnValue(chainQuery([]));
  mocks.bookingFindOneAndUpdate.mockImplementation(async (_filter: any, update: any) => {
    mocks.activeClaim = update?.$set?.['payment.creditNoteGenerationClaim'];
    return { _id: 'booking-1' };
  });
});

describe("partial-refund credit builders", () => {
  it("describes the refund once for both documents", () => {
    expect(
      buildPartialRefundDescription({
        amount: 21,
        currency: "EUR",
        date: new Date("2026-10-29T00:00:00Z"),
        reason: "Professional no-show",
        description: "Admin approved partial",
      }),
    ).toBe("Partial refund of 21.00 EUR on 2026-10-29: Professional no-show — Admin approved partial");
  });

  it("builds an exact-amounts credit input referencing the original invoice", () => {
    const input = buildPartialRefundCreditInput({
      side: "customer",
      net: 17.36,
      vat: 3.64,
      vatRate: 20.97,
      reverseCharge: false,
      currency: "EUR",
      relatedInvoiceNumber: "FIX-2026-000001",
      description: "Partial refund of 21.00 EUR",
    });
    expect(input).toMatchObject({
      side: "customer",
      documentType: "credit_note",
      relatedInvoiceNumber: "FIX-2026-000001",
      exactAmounts: true,
      payment: { netAmount: 17.36, vatAmount: 3.64, totalWithVat: 21, currency: "EUR" },
    });
    expect(input.lines).toHaveLength(1);
  });
});

describe("ensurePartialRefundCreditArtifacts", () => {
  it("issues partial FIX+SUP credit notes with metadata and exact amounts", async () => {
    mocks.bookingFindById.mockImplementation(() => chainQuery(baseBooking(basePayment())));

    const outcome = await ensurePartialRefundCreditArtifacts("booking-1");
    expect(outcome).toBe("credited");

    const sets = mocks.bookingUpdateOne.mock.calls.map((call) => (call[1] as any)?.$set || {});
    const merged = Object.assign({}, ...sets);
    expect(String(merged["payment.creditNoteNumber"])).toMatch(/^FIX-CN-/);
    expect(String(merged["payment.supplierCreditNoteNumber"])).toMatch(/^SUP-CN-/);
    expect(merged["payment.creditNoteRelatedInvoiceNumber"]).toBe("FIX-2026-000001");
    expect(merged["payment.supplierCreditNoteRelatedInvoiceNumber"]).toBe("SUP-2026-000001");

    const uploads = mocks.upload.mock.calls.map((call) => call as unknown[]);
    const pdfBuffers = uploads.filter((call) => String(call[1]).endsWith(".pdf")).map((call) => call[0] as Buffer);
    const xmlTexts = uploads
      .filter((call) => String(call[1]).endsWith(".xml"))
      .map((call) => (call[0] as Buffer).toString("utf8"));
    expect(pdfBuffers).toHaveLength(2);
    expect(xmlTexts).toHaveLength(2);

    const fixText = pdfText(pdfBuffers[0]);
    expect(fixText).toContain("CREDIT NOTE");
    expect(fixText).toContain("21.00");
    expect(fixText).toContain("17.36");
    expect(fixText).toContain("FIX-2026-000001");
    expect(fixText).toContain("Partial refund of 21.00 EUR");
    expect(fixText).toContain("Professional no-show");
    expect(fixText).not.toContain("Original total");

    const fixXml = xmlTexts.find((xml) => xml.includes("FIX-CN-")) || "";
    expect(fixXml).toContain("CreditNote");
    expect(fixXml).toContain("Partial refund of 21.00 EUR");
    expect(fixXml).toContain("FIX-2026-000001");
    expect(fixXml).toContain("17.36");
    expect(fixXml).toContain("21.00");

    // Supplier credit: the refund comes out of the professional's share, so
    // the self-bill is credited the refund's net (17.36) with the issued
    // supplier VAT, as a self-bill generated after the refund leaves out.
    const supText = pdfText(pdfBuffers[1]);
    expect(supText).toContain("SUP-2026-000001");
    expect(supText).toContain("17.36");
    expect(supText).toContain("21.01");
  });

  it("round 6 B: a credit that has no exact 21% split keeps 21% VAT in the UBL and the Odoo lines", async () => {
    mocks.bookingFindById.mockImplementation(() => chainQuery(baseBooking(basePayment())));
    expect(await ensurePartialRefundCreditArtifacts("booking-1")).toBe("credited");
    const xmlTexts = mocks.upload.mock.calls
      .filter((call) => String(call[1]).endsWith(".xml"))
      .map((call) => (call[0] as Buffer).toString("utf8"));
    const fixXml = xmlTexts.find((xml) => xml.includes("FIX-CN-")) || "";
    const subtotal = fixXml.match(/<cac:TaxSubtotal>([\s\S]*?)<\/cac:TaxSubtotal>/)?.[1] || "";
    expect(subtotal).toContain("<cbc:Percent>21.00</cbc:Percent>");
    expect(subtotal).toMatch(/<cbc:TaxableAmount[^>]*>-?17\.36</);
    expect(subtotal).toMatch(/<cbc:TaxAmount[^>]*>-?3\.64</);
    expect(fixXml).toMatch(/<cbc:TaxInclusiveAmount[^>]*>-?21\.00</);
    // Every Odoo line carries a statutory rate, so each maps to an Odoo tax.
    for (const [args] of mocks.peppol.mock.calls as any[]) {
      expect(args.lineItems.length).toBeGreaterThan(0);
      for (const line of args.lineItems) expect(line.vatRate).toBe(21);
      expect(args.vatRate).toBe(21);
    }
    const customer = (mocks.peppol.mock.calls as any[]).find(([args]) => args.side === "customer")?.[0];
    expect(customer.totalWithVat).toBe(21);
  });

  it("is idempotent: a retry never issues a second credit note", async () => {
    mocks.bookingFindById.mockImplementation(() =>
      chainQuery(
        baseBooking(
          basePayment({
            invoiceSettlementBasis: {
              customer: { netAmount: 100, vatAmount: 21, totalWithVat: 121, refundAmount: 0 },
              supplier: { netAmount: 300, vatAmount: 63, totalWithVat: 363, refundAmount: 0 },
            },
            refundCreditLedger: [
              { side: 'customer', key: 'legacy-first', refundAmount: 21, netAmount: 17.36, vatAmount: 3.64 },
              { side: 'supplier', key: 'legacy-first', refundAmount: 21, netAmount: 52.07, vatAmount: 10.93 },
            ],
            creditNoteNumber: "FIX-CN-2026-000007",
            creditNoteUrl: "s3://bucket/FIX-CN-2026-000007.pdf",
            supplierCreditNoteNumber: "SUP-CN-2026-000007",
            supplierCreditNoteUrl: "s3://bucket/SUP-CN-2026-000007.pdf",
          })
        )
      )
    );

    const outcome = await ensurePartialRefundCreditArtifacts("booking-1");
    expect(outcome).toBe("credited");
    expect(mocks.upload).not.toHaveBeenCalled();
    expect(mocks.invoiceSequence).not.toHaveBeenCalled();
    expect(mocks.bookingFindOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  it("completes only the missing side when a retry left a half-finished pair", async () => {
    mocks.bookingFindById.mockImplementation(() =>
      chainQuery(
        baseBooking(
          basePayment({
            invoiceSettlementBasis: {
              customer: { netAmount: 100, vatAmount: 21, totalWithVat: 121, refundAmount: 0 },
              supplier: { netAmount: 300, vatAmount: 63, totalWithVat: 363, refundAmount: 0 },
            },
            refundCreditLedger: [
              { side: 'customer', key: 'legacy-first', refundAmount: 21, netAmount: 17.36, vatAmount: 3.64 },
            ],
            creditNoteNumber: "FIX-CN-2026-000007",
            creditNoteUrl: "s3://bucket/FIX-CN-2026-000007.pdf",
          })
        )
      )
    );

    const outcome = await ensurePartialRefundCreditArtifacts("booking-1");
    expect(outcome).toBe("credited");
    const pdfUploads = mocks.upload.mock.calls.filter((call) => String(call[1]).endsWith(".pdf"));
    expect(pdfUploads).toHaveLength(1);
    const sets = mocks.bookingUpdateOne.mock.calls.map((call) => (call[1] as any)?.$set || {});
    const merged = Object.assign({}, ...sets);
    expect(merged["payment.supplierCreditNoteNumber"]).toMatch(/^SUP-CN-/);
    expect(merged["payment.creditNoteNumber"]).toBeUndefined();
  });

  it('#3 creates a second credit for only the new refund delta and keeps retry idempotency', async () => {
    const doc = baseBooking(basePayment({ refundAmount: 36.3,
      creditNoteNumber: 'FIX-CN-FIRST', creditNoteUrl: 's3://first.pdf',
      supplierCreditNoteNumber: 'SUP-CN-FIRST', supplierCreditNoteUrl: 's3://supplier-first.pdf',
      invoiceSettlementBasis: {
        customer: { netAmount: 100, vatAmount: 21, totalWithVat: 121, refundAmount: 0 },
        supplier: { netAmount: 300, vatAmount: 63, totalWithVat: 363, refundAmount: 0 },
      },
      refundCreditLedger: [
        { side: 'customer', key: 're_first', refundAmount: 24.2, netAmount: 20, vatAmount: 4.2 },
        { side: 'supplier', key: 're_first', refundAmount: 24.2, netAmount: 20, vatAmount: 4.2 },
      ],
    }));
    (doc as any).__settledPayments = [{ status: 'completed', stripePaymentIntentId: 'pi_paid',
      refunds: [{ refundId: 're_first', amount: 24.2, netAmount: 20, vatAmount: 4.2 },
        { refundId: 're_second', amount: 12.1, netAmount: 10, vatAmount: 2.1 }] }];
    mocks.paymentFind.mockReturnValue(chainQuery((doc as any).__settledPayments));
    mocks.bookingFindById.mockImplementation(() => chainQuery(doc));
    mocks.bookingUpdateOne.mockImplementation(async (_filter: any, update: any) => {
      const fact = update.$push?.['payment.refundCreditLedger'];
      if (fact) (doc.payment.refundCreditLedger as any[]).push(fact);
      return { modifiedCount: 1 };
    });
    expect(await ensurePartialRefundCreditArtifacts('booking-1')).toBe('credited');
    const xmls = mocks.upload.mock.calls.filter(call => String(call[1]).endsWith('.xml')).map(call => (call[0] as Buffer).toString());
    expect(xmls).toHaveLength(2);
    expect(xmls[0]).toContain('<cbc:TaxInclusiveAmount currencyID="EUR">-12.10</cbc:TaxInclusiveAmount>');
    // Supplier: the second refund's net (10) plus the issued 21 % VAT.
    expect(xmls[1]).toContain('<cbc:TaxInclusiveAmount currencyID="EUR">-12.10</cbc:TaxInclusiveAmount>');
    mocks.upload.mockClear();
    expect(await ensurePartialRefundCreditArtifacts('booking-1')).toBe('credited');
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it.each([
    { status: 'queued', reason: 'UBL artifact stored; manual Peppol dispatch required', pending: false },
    { status: 'queued', reason: 'Invoice posted in Odoo; Peppol send requested and delivery status is still pending', pending: true },
    { status: 'failed', reason: 'Missing active Odoo sales tax for VAT rates 21', pending: false },
  ])('issues both sides of a second refund while the prior dispatch is $status ($reason)', async ({ status, reason, pending }) => {
    const firstFacts = [
      { side: 'customer', key: 're_first', refundAmount: 24.2, netAmount: 20, vatAmount: 4.2,
        invoiceNumber: 'FIX-CN-FIRST', invoiceUrl: 's3://first.pdf', invoiceUblUrl: 's3://first.xml', generatedAt: new Date('2026-10-29') },
      { side: 'supplier', key: 're_first', refundAmount: 24.2, netAmount: 20, vatAmount: 4.2,
        invoiceNumber: 'SUP-CN-FIRST', invoiceUrl: 's3://supplier-first.pdf', invoiceUblUrl: 's3://supplier-first.xml', generatedAt: new Date('2026-10-29') },
    ];
    const originalFacts = issuedFacts(firstFacts);
    const doc = baseBooking(basePayment({ refundAmount: 36.3,
      creditNoteNumber: firstFacts[0].invoiceNumber, creditNoteUrl: firstFacts[0].invoiceUrl,
      creditNotePeppolDispatchStatus: status, creditNotePeppolDispatchReason: reason,
      supplierCreditNoteNumber: firstFacts[1].invoiceNumber, supplierCreditNoteUrl: firstFacts[1].invoiceUrl,
      supplierCreditNotePeppolDispatchStatus: status, supplierCreditNotePeppolDispatchReason: reason,
      invoiceSettlementBasis: {
        customer: { netAmount: 100, vatAmount: 21, totalWithVat: 121, refundAmount: 0 },
        supplier: { netAmount: 300, vatAmount: 63, totalWithVat: 363, refundAmount: 0 },
      },
      refundCreditLedger: [...firstFacts],
    }));
    mocks.paymentFind.mockReturnValue(chainQuery([{ status: 'completed', stripePaymentIntentId: 'pi_paid',
      refunds: [{ refundId: 're_first', amount: 24.2, netAmount: 20, vatAmount: 4.2 },
        { refundId: 're_second', amount: 12.1, netAmount: 10, vatAmount: 2.1 }] }]));
    mocks.bookingFindById.mockImplementation(() => chainQuery(doc));
    mocks.bookingUpdateOne.mockImplementation(applyBookingUpdate(doc));
    mocks.peppol.mockResolvedValue({ status, reason });

    expect(await ensurePartialRefundCreditArtifacts('booking-1')).toBe(pending ? 'busy' : 'credited');
    const xmls = mocks.upload.mock.calls.filter(call => String(call[1]).endsWith('.xml')).map(call => (call[0] as Buffer).toString());
    expect(xmls).toHaveLength(2);
    expect(xmls[0]).toContain('<cbc:TaxInclusiveAmount currencyID="EUR">-12.10</cbc:TaxInclusiveAmount>');
    // Supplier: the second refund's net (10) plus the issued 21 % VAT.
    expect(xmls[1]).toContain('<cbc:TaxInclusiveAmount currencyID="EUR">-12.10</cbc:TaxInclusiveAmount>');
    expect(mocks.peppol).toHaveBeenCalledTimes(pending ? 4 : 2);
    expect(mocks.download).toHaveBeenCalledTimes(pending ? 2 : 0);
    expect(mocks.invoiceSequence).toHaveBeenCalledTimes(2);
    expect(doc.payment.refundCreditLedger).toHaveLength(4);
    expect(issuedFacts((doc.payment.refundCreditLedger as any[]).slice(0, 2))).toBe(originalFacts);
    expect(mocks.bookingUpdateOne.mock.calls.filter(([, update]) => update.$push?.['payment.invoiceArtifactHistory'])).toHaveLength(2);

    mocks.peppol.mockClear(); mocks.upload.mockClear(); mocks.download.mockClear(); mocks.invoiceSequence.mockClear();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await ensurePartialRefundCreditArtifacts('booking-1')).toBe(pending ? 'busy' : 'credited');
    }
    expect(mocks.peppol).toHaveBeenCalledTimes(pending ? 12 : 0);
    expect(mocks.download).toHaveBeenCalledTimes(pending ? 12 : 0);
    expect(mocks.upload).not.toHaveBeenCalled();
    expect(mocks.invoiceSequence).not.toHaveBeenCalled();
    expect(doc.payment.refundCreditLedger).toHaveLength(4);
  });

  it('#3 credits only the increment after the first refund was included in net invoices', async () => {
    const doc = baseBooking(basePayment({ refundAmount: 36.3,
      invoiceSettlementBasis: {
        customer: { netAmount: 80, vatAmount: 16.8, totalWithVat: 96.8, refundAmount: 24.2 },
        supplier: { netAmount: 280, vatAmount: 58.8, totalWithVat: 338.8, refundAmount: 24.2 },
      },
    }));
    mocks.bookingFindById.mockImplementation(() => chainQuery(doc));
    expect(await ensurePartialRefundCreditArtifacts('booking-1')).toBe('credited');
    const xmls = mocks.upload.mock.calls.filter(call => String(call[1]).endsWith('.xml')).map(call => (call[0] as Buffer).toString());
    expect(xmls[0]).toContain('<cbc:TaxInclusiveAmount currencyID="EUR">-12.10</cbc:TaxInclusiveAmount>');
    // Supplier: the second refund's net (10) plus the issued 21 % VAT.
    expect(xmls[1]).toContain('<cbc:TaxInclusiveAmount currencyID="EUR">-12.10</cbc:TaxInclusiveAmount>');
  });

  it('#3 refuses to guess the covered amount of a legacy credit without facts', async () => {
    mocks.bookingFindById.mockImplementation(() => chainQuery(baseBooking(basePayment({
      creditNoteNumber: 'FIX-CN-LEGACY', creditNoteUrl: 's3://legacy.pdf',
    }))));
    await expect(ensurePartialRefundCreditArtifacts('booking-1')).rejects.toThrow('lack recorded coverage');
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it('#3 never dispatches a credit after losing its generation claim', async () => {
    const doc = baseBooking(basePayment({ invoiceSettlementBasis: {
      customer: { netAmount: 100, vatAmount: 21, totalWithVat: 121, refundAmount: 0 },
      supplier: { netAmount: 300, vatAmount: 63, totalWithVat: 363, refundAmount: 0 },
    } }));
    mocks.bookingFindById.mockImplementation(() => chainQuery(doc));
    mocks.bookingUpdateOne.mockImplementation(async (_filter: any, update: any) => ({
      modifiedCount: update.$push?.['payment.refundCreditLedger'] ? 0 : 1,
    }));
    await expect(ensurePartialRefundCreditArtifacts('booking-1')).rejects.toThrow('claim expired');
    expect(mocks.peppol).not.toHaveBeenCalled();
  });

  it("round 6 F: a refund of only an earlier milestone after the invoice credits it, UBL with its 21% VAT", async () => {
    // The current checkout (Phase 1) was not refunded; the Voorschot was,
    // on its own charge, after the invoice was issued.
    const doc: any = baseBooking(basePayment({
      status: "completed", refundAmount: undefined, refundReason: undefined, refundedAt: undefined,
      milestoneIndex: 1, stripePaymentIntentId: "pi_p1", netAmount: 300, vatAmount: 63, totalWithVat: 363,
      invoiceSettlementBasis: {
        customer: { netAmount: 500, vatAmount: 105, totalWithVat: 605, refundAmount: 0 },
        supplier: { netAmount: 500, vatAmount: 105, totalWithVat: 605, refundAmount: 0 },
      },
    }));
    doc.milestonePayments = [
      { title: "Voorschot", amount: 200, status: "paid", paidStripePaymentIntentId: "pi_v0" },
      { title: "Phase 1", amount: 300, status: "paid", paidStripePaymentIntentId: "pi_p1" },
    ];
    const rows = [
      { status: "refunded", milestoneIndex: 0, stripePaymentIntentId: "pi_v0", netAmount: 200, vatAmount: 42, vatRate: 21,
        totalWithVat: 242, professionalPayout: 200,
        refunds: [{ refundId: "re_m0", amount: 242, netAmount: 200, vatAmount: 42, reason: "Customer cancelled",
          refundedAt: new Date("2026-12-01T00:00:00Z") }] },
      { status: "completed", milestoneIndex: 1, stripePaymentIntentId: "pi_p1", netAmount: 300, vatAmount: 63, vatRate: 21,
        totalWithVat: 363, professionalPayout: 300, refunds: [] },
    ];
    mocks.paymentFind.mockReturnValue(chainQuery(rows));
    mocks.bookingFindById.mockImplementation(() => chainQuery(doc));
    mocks.bookingUpdateOne.mockImplementation(applyBookingUpdate(doc));

    // Before: "skip" (the current checkout was not partially refunded).
    expect(await ensurePartialRefundCreditArtifacts("booking-1")).toBe("credited");
    const xmls = mocks.upload.mock.calls.filter(call => String(call[1]).endsWith(".xml")).map(call => (call[0] as Buffer).toString());
    expect(xmls).toHaveLength(2);
    const fixXml = xmls.find((xml) => xml.includes("FIX-CN-")) || "";
    expect(fixXml).toContain("FIX-2026-000001");
    expect(fixXml).toContain('<cbc:TaxInclusiveAmount currencyID="EUR">-242.00</cbc:TaxInclusiveAmount>');
    const subtotal = fixXml.match(/<cac:TaxSubtotal>([\s\S]*?)<\/cac:TaxSubtotal>/)?.[1] || "";
    expect(subtotal).toContain("<cbc:Percent>21.00</cbc:Percent>");
    expect(subtotal).toMatch(/<cbc:TaxableAmount[^>]*>-?200\.00</);
    expect(subtotal).toMatch(/<cbc:TaxAmount[^>]*>-?42\.00</);
    expect(fixXml).toContain("Customer cancelled");

    // A retry never issues a second pair.
    mocks.upload.mockClear();
    expect(await ensurePartialRefundCreditArtifacts("booking-1")).toBe("credited");
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it("round 6 F: an earlier milestone refund before the invoice exists issues no credit", async () => {
    const doc: any = baseBooking(basePayment({ status: "authorized", refundAmount: undefined,
      invoiceNumber: undefined, invoiceUrl: undefined, supplierInvoiceNumber: undefined, supplierInvoiceUrl: undefined }));
    doc.milestonePayments = [{ title: "Voorschot", amount: 200, status: "paid" }, { title: "Phase 1", amount: 300, status: "paid" }];
    mocks.paymentFind.mockReturnValue(chainQuery([{ status: "refunded", milestoneIndex: 0, refunds: [{ refundId: "re_m0", amount: 242 }] }]));
    mocks.bookingFindById.mockImplementation(() => chainQuery(doc));
    expect(await ensurePartialRefundCreditArtifacts("booking-1")).toBe("skip");
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it("returns generate when no invoice exists yet", async () => {
    mocks.bookingFindById.mockImplementation(() =>
      chainQuery(baseBooking(basePayment({ invoiceNumber: undefined, invoiceUrl: undefined, supplierInvoiceNumber: undefined, supplierInvoiceUrl: undefined })))
    );
    expect(await ensurePartialRefundCreditArtifacts("booking-1")).toBe("generate");
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it("skips full refunds and non-refunds without touching documents", async () => {
    mocks.bookingFindById.mockImplementation(() =>
      chainQuery(baseBooking(basePayment({ status: "refunded", refundAmount: 121 })))
    );
    expect(await ensurePartialRefundCreditArtifacts("booking-1")).toBe("skip");
    expect(mocks.upload).not.toHaveBeenCalled();
    expect(mocks.bookingFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it("credits the customer invoice and the refunded supplier share when a dust remainder rounds to zero", async () => {
    mocks.bookingFindById.mockImplementation(() =>
      chainQuery(baseBooking(basePayment({ refundAmount: 120.996, refundReason: "Dust" })))
    );

    const outcome = await ensurePartialRefundCreditArtifacts("booking-1");
    expect(outcome).toBe("credited");
    const sets = mocks.bookingUpdateOne.mock.calls.map((call) => (call[1] as any)?.$set || {});
    const merged = Object.assign({}, ...sets);
    expect(String(merged["payment.creditNoteNumber"])).toMatch(/^FIX-CN-/);
    expect(merged["payment.supplierCreditNoteNumber"]).toMatch(/^SUP-CN-/);
    const pdfUploads = mocks.upload.mock.calls.filter((call) => String(call[1]).endsWith(".pdf"));
    expect(pdfUploads).toHaveLength(2);
    expect(pdfText(pdfUploads[0][0] as Buffer)).toContain("121.00");
    // The refund (100 net) comes out of the professional's share only.
    expect(pdfText(pdfUploads[1][0] as Buffer)).toContain("121.00");
  });

  it('returns busy when another credit worker owns the claim', async () => {
    mocks.bookingFindById.mockImplementation(() => chainQuery(baseBooking(basePayment())));
    mocks.bookingFindOneAndUpdate.mockResolvedValueOnce(null);
    expect(await ensurePartialRefundCreditArtifacts('booking-1')).toBe('busy');
    expect(mocks.invoiceSequence).not.toHaveBeenCalled();
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it('does not reserve credit numbers or upload when the claim is lost before generation', async () => {
    mocks.bookingFindById.mockImplementation(() => chainQuery(baseBooking(basePayment())));
    mocks.platformSettings.mockImplementationOnce(async () => {
      mocks.activeClaim = 'another-worker';
      return { companyAddress: { country: 'BE' }, companyVatNumber: 'BE0123456789' };
    });
    await expect(ensurePartialRefundCreditArtifacts('booking-1')).rejects.toThrow('claim expired');
    expect(mocks.invoiceSequence).not.toHaveBeenCalled();
    expect(mocks.upload).not.toHaveBeenCalled();
    expect(mocks.peppol).not.toHaveBeenCalled();
  });

  it('allows slow credit work a fifteen-minute lease rather than reclaiming after one minute', async () => {
    const claim = `GENERATING-CN-${Date.now() - 120000}-slow`;
    mocks.bookingFindById.mockImplementation(() => chainQuery(baseBooking(basePayment({ creditNoteGenerationClaim: claim }))));
    mocks.bookingFindOneAndUpdate.mockResolvedValueOnce(null);
    expect(await ensurePartialRefundCreditArtifacts('booking-1')).toBe('busy');
    expect(mocks.bookingUpdateOne.mock.calls.some(([, update]) => update.$unset?.['payment.creditNoteGenerationClaim'] !== undefined)).toBe(false);
  });

  it.each([
    { recordedStatus: 'queued', providerStatus: 'sent' },
    { recordedStatus: 'queued', providerStatus: 'queued' },
    { recordedStatus: 'queued', providerStatus: 'failed' },
    { recordedStatus: 'queued', providerStatus: 'lost-claim' },
    { recordedStatus: 'failed', providerStatus: 'sent' },
  ])('retries the original $recordedStatus credit without generating artifacts (provider $providerStatus)', async ({ recordedStatus, providerStatus }) => {
    const fact = { side: 'customer', key: 'recorded', refundAmount: 21, netAmount: 17.36, vatAmount: 3.64,
      invoiceNumber: 'FIX-CN-ORIGINAL', invoiceUrl: 's3://original.pdf', invoiceUblUrl: 's3://original.xml', generatedAt: new Date('2026-10-29') };
    const doc = baseBooking(basePayment({
      creditNoteNumber: fact.invoiceNumber, creditNoteUrl: fact.invoiceUrl, creditNoteUblUrl: fact.invoiceUblUrl,
      creditNotePeppolDispatchStatus: recordedStatus, creditNotePeppolDispatchReason: 'The Peppol send request timed out; Odoo may still be processing it.',
      supplierCreditNotePeppolDispatchStatus: 'sent',
      refundCreditLedger: [fact, { ...fact, side: 'supplier', invoiceNumber: 'SUP-CN-ORIGINAL' }],
      invoiceSettlementBasis: { customer: { netAmount: 100, vatAmount: 21, totalWithVat: 121, refundAmount: 0 },
        supplier: { netAmount: 300, vatAmount: 63, totalWithVat: 363, refundAmount: 0 } },
    }));
    const originalLedger = issuedFacts(doc.payment.refundCreditLedger as any[]);
    mocks.bookingFindById.mockImplementation(() => chainQuery(doc));
    mocks.peppol.mockResolvedValue({ status: providerStatus, reason: providerStatus === 'failed' ? 'Odoo reported a Peppol delivery error. Check the EDI documents in Odoo, then generate the invoice again.' : undefined, reference: 'odoo-account.move-123' });
    if (providerStatus === 'lost-claim') {
      mocks.download.mockImplementationOnce(async () => { mocks.activeClaim = 'another-worker'; return Buffer.from('<CreditNote/>'); });
      await expect(ensurePartialRefundCreditArtifacts('booking-1')).rejects.toThrow('claim expired');
      expect(mocks.peppol).not.toHaveBeenCalled(); expect(mocks.upload).not.toHaveBeenCalled(); return;
    }
    expect(await ensurePartialRefundCreditArtifacts('booking-1')).toBe(providerStatus === 'queued' ? 'busy' : 'credited');
    expect(mocks.download).toHaveBeenCalledWith(fact.invoiceUblUrl);
    expect(mocks.peppol).toHaveBeenCalledWith(expect.objectContaining({ invoiceNumber: fact.invoiceNumber,
      ublXml: '<CreditNote>original issued credit</CreditNote>', invoiceUblUrl: fact.invoiceUblUrl,
      invoicePdfUrl: fact.invoiceUrl, netAmount: 17.36, totalWithVat: 21, issueDate: fact.generatedAt }));
    expect(mocks.invoiceSequence).not.toHaveBeenCalled(); expect(mocks.upload).not.toHaveBeenCalled();
    expect(issuedFacts(doc.payment.refundCreditLedger as any[])).toBe(originalLedger);
    expect(mocks.bookingUpdateOne.mock.calls.some(([, update]) => update.$set?.['payment.refundInvoiceRetryAt'] instanceof Date)).toBe(true);
    expect(mocks.bookingUpdateOne.mock.calls.some(([, update]) => update.$push || update.$set?.['payment.creditNoteNumber'])).toBe(false);
    if (providerStatus === 'sent') {
      doc.payment.creditNotePeppolDispatchStatus = 'sent'; mocks.peppol.mockClear();
      expect(await ensurePartialRefundCreditArtifacts('booking-1')).toBe('credited'); expect(mocks.peppol).not.toHaveBeenCalled();
    }
  });

  it.each(['customer', 'supplier'] as const)('retries two pending %s credits independently and preserves the latest mirror', async side => {
    const fact = (invoiceNumber: string, factSide = side, dispatch: any = { status: 'queued', reference: `odoo-${invoiceNumber}` }) => ({
      side: factSide, key: invoiceNumber, refundAmount: 12.1, netAmount: factSide === 'customer' ? 10 : 30,
      vatAmount: factSide === 'customer' ? 2.1 : 6.3, invoiceNumber,
      invoiceUrl: `s3://${invoiceNumber}.pdf`, invoiceUblUrl: `s3://${invoiceNumber}.xml`, generatedAt: new Date('2026-10-29'), dispatch,
    });
    const other = side === 'customer' ? 'supplier' : 'customer';
    const ledger = [fact('FIRST'), fact('SECOND'),
      { ...fact('OTHER', other, { status: 'sent' }), refundAmount: 24.2 }];
    const prefix = side === 'customer' ? 'creditNote' : 'supplierCreditNote';
    const doc = baseBooking(basePayment({ refundAmount: 24.2,
      [`${prefix}Number`]: 'SECOND', [`${prefix}PeppolDispatchStatus`]: 'sent',
      [`${prefix}PeppolDispatchReason`]: 'Old pending reason',
      refundCreditLedger: ledger, invoiceSettlementBasis: {
        customer: { netAmount: 100, vatAmount: 21, totalWithVat: 121, refundAmount: 0 },
        supplier: { netAmount: 300, vatAmount: 63, totalWithVat: 363, refundAmount: 0 },
      },
    }));
    const original = issuedFacts(ledger);
    mocks.bookingFindById.mockImplementation(() => chainQuery(doc));
    mocks.bookingUpdateOne.mockImplementation(applyBookingUpdate(doc));
    mocks.peppol.mockImplementation(async ({ invoiceNumber }) => ({
      status: invoiceNumber === 'FIRST' ? 'queued' : 'sent', provider: 'odoo', attempts: 0,
      reference: `odoo-${invoiceNumber}`, reason: invoiceNumber === 'FIRST' ? 'Delivery in progress' : undefined,
    }));
    expect(await ensurePartialRefundCreditArtifacts('booking-1')).toBe('busy');
    expect(mocks.peppol.mock.calls.map(([args]) => args.invoiceNumber)).toEqual(['FIRST', 'SECOND']);
    expect(ledger[0].dispatch).toMatchObject({ status: 'queued', reference: 'odoo-FIRST', provider: 'odoo', attempts: 0, lastAttemptAt: expect.any(Date) });
    expect(ledger[1].dispatch.status).toBe('sent');
    expect(doc.payment[`${prefix}PeppolDispatchStatus`]).toBe('sent');
    expect(doc.payment[`${prefix}PeppolDispatchReference`]).toBe('odoo-SECOND');
    expect(doc.payment[`${prefix}PeppolDispatchReason`]).toBeUndefined();
    expect(mocks.paymentFindOneAndUpdate).toHaveBeenCalledWith(expect.objectContaining({
      refundCreditLedger: { $elemMatch: { side, invoiceNumber: 'FIRST' } },
    }), expect.objectContaining({ $set: { 'refundCreditLedger.$.dispatch': expect.objectContaining({ status: 'queued' }) } }));
    mocks.peppol.mockClear();
    mocks.peppol.mockResolvedValue({ status: 'sent', provider: 'odoo', reference: 'odoo-FIRST', attempts: 0 });
    expect(await ensurePartialRefundCreditArtifacts('booking-1')).toBe('credited');
    expect(mocks.peppol.mock.calls.map(([args]) => args.invoiceNumber)).toEqual(['FIRST']);
    expect(doc.payment[`${prefix}PeppolDispatchReference`]).toBe('odoo-SECOND');
    expect(doc.payment[`${prefix}PeppolDispatchReason`]).toBeUndefined();
    mocks.peppol.mockClear();
    expect(await ensurePartialRefundCreditArtifacts('booking-1')).toBe('credited');
    expect(mocks.peppol).not.toHaveBeenCalled();
    expect(issuedFacts(ledger)).toBe(original);
    expect(mocks.upload).not.toHaveBeenCalled();
    expect(mocks.invoiceSequence).not.toHaveBeenCalled();
  });

  it('adopts legacy dispatch state only for the matching latest invoice number', async () => {
    const ledger: any[] = ['OLD-UNKNOWN', 'LATEST'].map(invoiceNumber => ({
      side: 'customer', key: invoiceNumber, refundAmount: 10.5, netAmount: 8.68, vatAmount: 1.82,
      invoiceNumber, invoiceUblUrl: `s3://${invoiceNumber}.xml`, generatedAt: new Date('2026-10-29'),
    }));
    const doc = baseBooking(basePayment({ refundCreditLedger: ledger,
      creditNoteNumber: 'LATEST', creditNotePeppolDispatchStatus: 'queued', creditNotePeppolDispatchReference: 'odoo-latest',
      invoiceSettlementBasis: { customer: { netAmount: 100, vatAmount: 21, totalWithVat: 121, refundAmount: 0 } },
    }));
    mocks.bookingFindById.mockImplementation(() => chainQuery(doc));
    mocks.bookingUpdateOne.mockImplementation(applyBookingUpdate(doc));
    mocks.peppol.mockResolvedValue({ status: 'sent', attempts: 0 });
    expect(await ensurePartialRefundCreditArtifacts('booking-1')).toBe('credited');
    expect(mocks.peppol.mock.calls.map(([args]) => args.invoiceNumber)).toEqual(['LATEST']);
    expect(ledger[0].dispatch).toBeUndefined();
    expect(ledger[1].dispatch).toMatchObject({ status: 'sent', reference: 'odoo-latest', attempts: 0 });
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it('creates and dispatches a new delta even if an older credit artifact cannot be read', async () => {
    const ledger: any[] = [{ side: 'customer', key: 'first', refundAmount: 12.1, netAmount: 10, vatAmount: 2.1,
      invoiceNumber: 'OLD', invoiceUblUrl: 's3://old.xml', generatedAt: new Date('2026-10-29'), dispatch: { status: 'queued' } }];
    const doc = baseBooking(basePayment({ refundAmount: 24.2, refundCreditLedger: ledger,
      invoiceSettlementBasis: { customer: { netAmount: 100, vatAmount: 21, totalWithVat: 121, refundAmount: 0 } },
    }));
    mocks.bookingFindById.mockImplementation(() => chainQuery(doc));
    mocks.bookingUpdateOne.mockImplementation(applyBookingUpdate(doc));
    mocks.download.mockRejectedValueOnce(new Error('Artifact storage unavailable'));
    mocks.peppol.mockResolvedValue({ status: 'sent' });
    expect(await ensurePartialRefundCreditArtifacts('booking-1')).toBe('busy');
    expect(mocks.peppol).toHaveBeenCalledTimes(1);
    expect(mocks.peppol).toHaveBeenCalledWith(expect.objectContaining({ invoiceNumber: expect.stringMatching(/^FIX-CN-/), totalWithVat: 12.1 }));
    expect(ledger[0].dispatch.status).toBe('queued');
    expect(ledger).toHaveLength(2);
    expect(ledger[1].dispatch.status).toBe('sent');
  });

  it('keeps a new queued dispatch durably retryable after recording the artifact and ledger', async () => {
    mocks.bookingFindById.mockImplementation(() => chainQuery(baseBooking(basePayment())));
    mocks.peppol.mockResolvedValue({ status: 'queued' });
    expect(await ensurePartialRefundCreditArtifacts('booking-1')).toBe('busy');
    expect(mocks.peppol).toHaveBeenCalledTimes(2);
    expect(mocks.bookingUpdateOne.mock.calls.filter(([, update]) => update.$push?.['payment.refundCreditLedger'])).toHaveLength(2);
    const saved = mocks.bookingUpdateOne.mock.calls.find(([, update]) => update.$push?.['payment.refundCreditLedger']);
    expect(saved?.[1].$set['payment.refundInvoiceRetryAt']).toBeInstanceOf(Date);
    expect(saved?.[1].$set['payment.creditNotePeppolDispatchStatus']).toBe('queued');
    expect(saved?.[1].$push['payment.refundCreditLedger'].invoiceNumber).toMatch(/^FIX-CN-/);
  });

});
