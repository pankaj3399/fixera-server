import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { inflateSync } from "node:zlib";

import type * as InvoiceArtifacts from "../../services/invoiceArtifacts";
import type * as InvoiceGenerator from "../../services/invoiceGenerator";
import { paymentConfirmationAmount } from "../../utils/paymentConfirmationAmount";

const mocks = vi.hoisted(() => ({
  platformSettings: vi.fn(),
  invoiceSequence: vi.fn(),
}));
vi.mock("../../models/platformSettings", () => ({
  default: { getCurrentConfig: mocks.platformSettings },
}));
vi.mock("../../models/invoiceSequence", () => ({
  default: { findOneAndUpdate: mocks.invoiceSequence },
}));

let buildUblInvoiceXml: typeof InvoiceArtifacts.buildUblInvoiceXml;
let generateBookingInvoice: typeof InvoiceGenerator.generateBookingInvoice;

beforeAll(async () => {
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_repeat_buyer_ubl");
  ({ buildUblInvoiceXml } = await import("../../services/invoiceArtifacts"));
  ({ generateBookingInvoice } = await import("../../services/invoiceGenerator"));
});

afterAll(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  mocks.platformSettings.mockResolvedValue({
    companyAddress: { name: "Fixtract", street: "Main 1", city: "Brussels", postalCode: "1000", country: "BE" },
    companyVatNumber: "BE1002103337",
  });
  mocks.invoiceSequence.mockResolvedValue({ value: 1 });
});

const platform = { name: "Fixtract", vatNumber: "BE1002103337", country: "BE" };
const cents = (value: number): number => Math.round((value + Number.EPSILON) * 100);
const amountOf = (xml: string, tag: string): number | undefined => {
  const match = xml.match(new RegExp(`<cbc:${tag}[^>]*>([^<]+)</cbc:${tag}>`));
  return match ? Number(match[1]) : undefined;
};

/**
 * Parses the UBL invoice and checks the EN16931 arithmetic a Peppol access
 * point validates: no negative item price (BR-27), line = qty × price,
 * BR-CO-10/11/13/14/15 totals, and the VAT breakdown per rate.
 */
const expectCompliantUbl = (xml: string) => {
  const lines = [...xml.matchAll(/<cac:InvoiceLine>([\s\S]*?)<\/cac:InvoiceLine>/g)].map(([, body]) => ({
    quantity: Number(body.match(/<cbc:InvoicedQuantity[^>]*>([^<]+)</)![1]),
    amount: Number(body.match(/<cbc:LineExtensionAmount[^>]*>([^<]+)</)![1]),
    price: Number(body.match(/<cbc:PriceAmount[^>]*>([^<]+)</)![1]),
    rate: Number(body.match(/<cac:ClassifiedTaxCategory>[\s\S]*?<cbc:Percent>([^<]+)</)![1]),
    description: body.match(/<cbc:Description>([^<]*)</)![1],
  }));
  const allowances = [...xml.matchAll(/<cac:AllowanceCharge>([\s\S]*?)<\/cac:AllowanceCharge>/g)].map(([, body]) => ({
    chargeIndicator: body.match(/<cbc:ChargeIndicator>([^<]+)</)![1],
    reasonCode: body.match(/<cbc:AllowanceChargeReasonCode>([^<]+)</)?.[1],
    reason: body.match(/<cbc:AllowanceChargeReason>([^<]+)</)?.[1],
    amount: Number(body.match(/<cbc:Amount[^>]*>([^<]+)</)![1]),
    rate: Number(body.match(/<cbc:Percent>([^<]+)</)![1]),
  }));
  const subtotals = [...xml.matchAll(/<cac:TaxSubtotal>([\s\S]*?)<\/cac:TaxSubtotal>/g)].map(([, body]) => ({
    taxable: Number(body.match(/<cbc:TaxableAmount[^>]*>([^<]+)</)![1]),
    tax: Number(body.match(/<cbc:TaxAmount[^>]*>([^<]+)</)![1]),
    rate: Number(body.match(/<cbc:Percent>([^<]+)</)![1]),
  }));
  const monetary = xml.match(/<cac:LegalMonetaryTotal>([\s\S]*?)<\/cac:LegalMonetaryTotal>/)![1];
  const totalLineExtension = amountOf(monetary, "LineExtensionAmount")!;
  const taxExclusive = amountOf(monetary, "TaxExclusiveAmount")!;
  const taxInclusive = amountOf(monetary, "TaxInclusiveAmount")!;
  const allowanceTotal = amountOf(monetary, "AllowanceTotalAmount") ?? 0;
  const taxTotal = Number(xml.match(/<cac:TaxTotal>\s*<cbc:TaxAmount[^>]*>([^<]+)</)![1]);

  // BR-27: an item net price is never negative; each line multiplies back.
  for (const line of lines) {
    expect(line.price).toBeGreaterThanOrEqual(0);
    expect(cents(line.quantity * line.price)).toBe(cents(line.amount));
  }
  for (const allowance of allowances) {
    expect(allowance.chargeIndicator).toBe("false");
    expect(allowance.reasonCode).toBe("95");
    expect(allowance.reason).toBeTruthy();
    expect(allowance.amount).toBeGreaterThan(0);
  }
  // BR-CO-10, BR-CO-11, BR-CO-13, BR-CO-15.
  expect(cents(lines.reduce((sum, line) => sum + line.amount, 0))).toBe(cents(totalLineExtension));
  expect(cents(allowances.reduce((sum, allowance) => sum + allowance.amount, 0))).toBe(cents(allowanceTotal));
  expect(cents(totalLineExtension - allowanceTotal)).toBe(cents(taxExclusive));
  expect(cents(taxExclusive + taxTotal)).toBe(cents(taxInclusive));
  // BR-CO-14 and the per-rate breakdown: lines minus allowances at that rate.
  expect(cents(subtotals.reduce((sum, subtotal) => sum + subtotal.tax, 0))).toBe(cents(taxTotal));
  expect(new Set(subtotals.map((subtotal) => subtotal.rate)).size).toBe(subtotals.length);
  for (const subtotal of subtotals) {
    const linesAtRate = lines.filter((line) => line.rate === subtotal.rate).reduce((sum, line) => sum + line.amount, 0);
    const allowancesAtRate = allowances.filter((entry) => entry.rate === subtotal.rate).reduce((sum, entry) => sum + entry.amount, 0);
    expect(cents(linesAtRate - allowancesAtRate)).toBe(cents(subtotal.taxable));
  }
  return { lines, allowances, subtotals, totalLineExtension, taxExclusive, taxInclusive, allowanceTotal, taxTotal };
};

const extractPdfText = (pdf: Buffer): string => {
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
      // Not a text stream.
    }
    offset = endOffset + marker.length;
  }
  return [...parts.join("\n").matchAll(/<([0-9a-f]+)>/gi)]
    .map((match) => Buffer.from(match[1], "hex").toString("latin1"))
    .join("");
};
const pdfText = async (booking: any, kind: "customer" | "self_bill") =>
  extractPdfText((await generateBookingInvoice(structuredClone(booking), { kind })).pdfBuffer);

// Professional price 250, 10% commission -> customer 275. Repeat-buyer 5%
// (13.75) -> discounted net 261.25. VAT 21% on the commissioned,
// discounted net: 54.86. Payable: 316.11.
const repeatBuyerBooking = {
  _id: "booking-repeat-buyer",
  bookingNumber: "BK-2026-000200",
  quote: { amount: 250, description: "Service" },
  quoteVersions: [],
  payment: {
    currency: "EUR",
    status: "completed",
    vatRate: 21,
    reverseCharge: false,
    netAmount: 261.25,
    amount: 261.25,
    vatAmount: 54.86,
    totalWithVat: 316.11,
    vatBreakdown: [
      { description: "Service", netAmount: 261.25, vatRate: 21, vatAmount: 54.86, totalAmount: 316.11 },
    ],
    discount: { repeatBuyerPercentage: 5, repeatBuyerAmount: 13.75, totalDiscount: 13.75, originalAmount: 275, finalAmount: 261.25 },
  },
  customer: { customerType: "individual", name: "Customer", location: { country: "BE" } },
  professional: { name: "Supplier", businessInfo: { vatNumber: "BE0123456848", country: "BE" } },
};

// The professional absorbs the discount on their own price: 13.75 / 1.10 =
// 12.50, exactly as calculateDiscountedPayouts reduces the payout.
const supplierBooking = (payment: Record<string, unknown> = {}) => ({
  ...repeatBuyerBooking,
  __commissionPercent: 10,
  __supplierVatDecision: { reverseCharge: false, appliedRate: 21 },
  payment: { ...repeatBuyerBooking.payment, ...payment },
});

describe("25a/25b — repeat-buyer discount in the customer UBL invoice", () => {
  it("shows the full-price first line and the discount as a document-level allowance", () => {
    const xml = buildUblInvoiceXml(repeatBuyerBooking, "FIX-2026-000200", new Date("2026-10-15T00:00:00Z"), {
      selfBilling: false,
      platform,
    });
    const facts = expectCompliantUbl(xml);
    expect(facts.lines.map((line) => line.amount)).toEqual([275]);
    expect(facts.allowances).toEqual([
      expect.objectContaining({ reason: "Repeat buyer discount", amount: 13.75, rate: 21 }),
    ]);
    expect(facts.totalLineExtension).toBe(275);
    expect(facts.allowanceTotal).toBe(13.75);
    expect(facts.subtotals).toEqual([{ taxable: 261.25, tax: 54.86, rate: 21 }]);
    // Payable total is what was charged: 261.25 + 54.86.
    expect(xml).toMatch(/<cbc:TaxExclusiveAmount currencyID="EUR">261\.25<\/cbc:TaxExclusiveAmount>/);
    expect(xml).toMatch(/<cbc:TaxInclusiveAmount currencyID="EUR">316\.11<\/cbc:TaxInclusiveAmount>/);
    // UBL element order: allowances sit between the parties and the TaxTotal.
    expect(xml.indexOf("</cac:AccountingCustomerParty>")).toBeLessThan(xml.indexOf("<cac:AllowanceCharge>"));
    expect(xml.indexOf("</cac:AllowanceCharge>")).toBeLessThan(xml.indexOf("<cac:TaxTotal>"));
    expect(xml).not.toMatch(/<cbc:PriceAmount[^>]*>-/);
  });

  it("keeps the discount visible per VAT rate when rates are mixed", () => {
    const mixed = {
      ...repeatBuyerBooking,
      bookingNumber: "BK-2026-000201",
      payment: {
        currency: "EUR",
        vatRate: 21,
        reverseCharge: false,
        netAmount: 180,
        amount: 180,
        vatAmount: 24.3,
        totalWithVat: 204.3,
        vatBreakdown: [
          { description: "Work", netAmount: 90, vatRate: 21, vatAmount: 18.9, totalAmount: 108.9 },
          { description: "Materials", netAmount: 90, vatRate: 6, vatAmount: 5.4, totalAmount: 95.4 },
        ],
        discount: { repeatBuyerPercentage: 10, repeatBuyerAmount: 20, totalDiscount: 20, originalAmount: 200, finalAmount: 180 },
      },
    };
    const xml = buildUblInvoiceXml(mixed, "FIX-2026-000201", new Date("2026-10-15T00:00:00Z"), {
      selfBilling: false,
      platform,
    });
    const facts = expectCompliantUbl(xml);
    expect(facts.allowances.filter((entry) => entry.reason === "Repeat buyer discount")
      .map((entry) => [entry.rate, entry.amount]).sort()).toEqual([[21, 10], [6, 10]]);
    expect([...xml.matchAll(/<cac:InvoiceLine>[\s\S]*?Repeat buyer discount[\s\S]*?<\/cac:InvoiceLine>/g)]).toHaveLength(0);
    expect(facts.subtotals.sort((a, b) => a.rate - b.rate)).toEqual([
      { taxable: 90, tax: 5.4, rate: 6 },
      { taxable: 90, tax: 18.9, rate: 21 },
    ]);
    // Lines still reconcile: 200 - 20 net, 24.30 VAT, 204.30 payable.
    expect(facts.taxExclusive).toBe(180);
    expect(xml).toMatch(/<cbc:PayableAmount currencyID="EUR">204\.30<\/cbc:PayableAmount>/);
  });

  it("states the amount actually paid as the invoice total (PDF, UBL and confirmation email agree)", async () => {
    const paid = paymentConfirmationAmount(repeatBuyerBooking.payment, { amount: 31611, currency: "eur" });
    expect(paid).toBe(316.11);
    const xml = buildUblInvoiceXml(repeatBuyerBooking, "FIX-2026-000202", new Date("2026-10-15T00:00:00Z"), {
      selfBilling: false,
      platform,
    });
    expect(amountOf(xml, "TaxInclusiveAmount")).toBe(paid);
    expect(amountOf(xml, "PrepaidAmount")).toBe(paid);
    expect(amountOf(xml, "PayableAmount")).toBe(0);
    const text = await pdfText(repeatBuyerBooking, "customer");
    expect(text).toContain("275.00");
    expect(text).toContain("Repeat buyer discount");
    expect(text).toContain("13.75");
    expect(text).toContain("TOTAL");
    expect(text).toContain("316.11");
    expect(text).toContain("PAID via Fixtract");
    expect(text).toContain("The total and the amount paid already include the discounts listed above.");
  });
});

describe("25a — repeat-buyer discount on the supplier self-bill", () => {
  it("payout recorded under the old rule (250 - 13.75 / 1.10): full-price line, the deducted 12.50 as its own discount, net = payout", async () => {
    const booking = supplierBooking({ professionalPayout: 237.5 });
    const xml = buildUblInvoiceXml(booking, "SUP-2026-000200", new Date("2026-10-15T00:00:00Z"), {
      selfBilling: true,
      platform,
    });
    const facts = expectCompliantUbl(xml);
    expect(facts.lines.map((line) => line.amount)).toEqual([250]);
    expect(facts.allowances).toEqual([
      expect.objectContaining({ reason: "Repeat buyer discount", amount: 12.5, rate: 21 }),
    ]);
    // Net = payout 237.50 (250 - 12.50); VAT 49.88; total 287.38.
    expect(facts.taxExclusive).toBe(237.5);
    expect(facts.taxTotal).toBe(49.88);
    expect(facts.taxInclusive).toBe(287.38);

    const text = await pdfText(booking, "self_bill");
    expect(text).toContain("250.00");
    // The discount is listed exactly once and deducted exactly once.
    expect(text.split("Repeat buyer discount")).toHaveLength(2);
    expect(text).toContain("12.50");
    expect(text).toContain("49.88");
    expect(text).toContain("287.38");
    expect(text).not.toContain("237.50 ");
    expect(text).not.toContain("13.75");
  });

  it.each([
    ["recorded payout (current rule)", { professionalPayout: 236.25 }],
    ["legacy row without a recorded payout", {}],
  ])("%s: full-price line, the whole customer discount (professional-funded) as its own line", async (_label, payment) => {
    const booking = supplierBooking(payment);
    const xml = buildUblInvoiceXml(booking, "SUP-2026-000200", new Date("2026-10-15T00:00:00Z"), {
      selfBilling: true,
      platform,
    });
    const facts = expectCompliantUbl(xml);
    expect(facts.lines.map((line) => line.amount)).toEqual([250]);
    expect(facts.allowances).toEqual([
      expect.objectContaining({ reason: "Repeat buyer discount", amount: 13.75, rate: 21 }),
    ]);
    // FT3.2 #25a: net = 250 - 13.75 = 236.25; VAT 49.61; total 285.86.
    expect(facts.taxExclusive).toBe(236.25);
    expect(facts.taxTotal).toBe(49.61);
    expect(facts.taxInclusive).toBe(285.86);

    const text = await pdfText(booking, "self_bill");
    expect(text).toContain("250.00");
    expect(text.split("Repeat buyer discount")).toHaveLength(2);
    expect(text).toContain("13.75");
    expect(text).toContain("49.61");
    expect(text).toContain("285.86");
    expect(text).not.toContain("12.50");
  });

  it("deducts a partial refund from the supplier line without moving the net by a cent", async () => {
    const plain = supplierBooking({ professionalPayout: 237.5 });
    const refunded = supplierBooking({
      professionalPayout: 237.5,
      status: "partially_refunded",
      refundAmount: 100,
      refundReason: "Partial cancellation",
      refundedAt: new Date("2026-10-20T00:00:00Z"),
    });
    const xml = buildUblInvoiceXml(refunded, "SUP-2026-000201", new Date("2026-10-21T00:00:00Z"), {
      selfBilling: true,
      platform,
    });
    const facts = expectCompliantUbl(xml);
    // Point 5 round 5: the refund comes out of the professional's share as its
    // own allowance: the net of the 100.00 customer refund (100 x 261.25 /
    // 316.11 = 82.65) is deducted from 237.50, leaving 154.85.
    expect(facts.taxExclusive).toBe(154.85);
    expect(facts.allowances).toEqual([
      expect.objectContaining({ reason: "Repeat buyer discount", amount: 12.5 }),
      expect.objectContaining({ reason: "Refund", amount: 82.65 }),
    ]);
    expect(cents(facts.lines[0].amount - facts.allowances[0].amount - facts.allowances[1].amount)).toBe(cents(facts.taxExclusive));
    // Without the refund the split is the plain 250 / 12.50.
    const plainFacts = expectCompliantUbl(buildUblInvoiceXml(plain, "SUP-X", new Date(), { selfBilling: true, platform }));
    expect(plainFacts.allowances[0].amount).toBe(12.5);
  });

  it("adds no discount line without a repeat-buyer discount", () => {
    const booking = supplierBooking({ professionalPayout: 250, discount: undefined, netAmount: 275, totalWithVat: 332.75, vatAmount: 57.75, vatBreakdown: [] });
    const xml = buildUblInvoiceXml(booking, "SUP-2026-000203", new Date(), { selfBilling: true, platform });
    const facts = expectCompliantUbl(xml);
    expect(facts.allowances).toHaveLength(0);
    expect(xml).not.toContain("AllowanceTotalAmount");
    expect(facts.lines.map((line) => line.amount)).toEqual([250]);
  });
});

describe("25a — repeat-buyer discount on a booking with an extra option (customer invoice)", () => {
  // Shape of BK-2026-000025 on staging: fixed €800 package + €150 option,
  // 10 % repeat-buyer discount (95), no VAT breakdown and no quote pricing
  // lines, recorded payout 855 at 0 % commission.
  const optionBooking = (commission: number) => {
    const full = 950 * (1 + commission / 100);
    const repeat = Math.round(full * 0.1 * 100) / 100;
    const net = Math.round((full - repeat) * 100) / 100;
    const vat = Math.round(net * 0.21 * 100) / 100;
    return {
      _id: `booking-repeat-option-${commission}`,
      bookingNumber: "BK-2026-000025",
      __commissionPercent: commission,
      quote: { amount: 800, description: "Painting" },
      quoteVersions: [],
      checkoutSnapshot: { pricingType: "fixed", unitAmount: 800, quantity: 1, baseSubtotal: 800, extraOptionsTotal: 150, totalAmount: 950 },
      selectedExtraOptions: [{ extraOptionId: "opt-1", bookedPrice: 150 }],
      project: { extraOptions: [{ _id: "opt-1", name: "Premium Paint" }] },
      payment: {
        currency: "EUR",
        status: "completed",
        vatRate: 21,
        reverseCharge: false,
        netAmount: net,
        amount: net,
        vatAmount: vat,
        totalWithVat: Math.round((net + vat) * 100) / 100,
        professionalPayout: Math.round((950 - repeat / (1 + commission / 100)) * 100) / 100,
        vatBreakdown: [],
        discount: { repeatBuyerPercentage: 10, repeatBuyerAmount: repeat, totalDiscount: repeat, originalAmount: full },
      },
      customer: { customerType: "individual", name: "Customer", location: { country: "BE" } },
      professional: { name: "Supplier", businessInfo: { vatNumber: "BE0123456848", country: "BE" } },
    };
  };

  it.each([0, 10])("commission %s %%: full-price service and option lines, discount on its own line", async (commission) => {
    const booking = optionBooking(commission);
    const factor = 1 + commission / 100;
    const xml = buildUblInvoiceXml(booking, "FIX-2026-000005", new Date("2026-11-20T00:00:00Z"), {
      selfBilling: false,
      platform,
    });
    const facts = expectCompliantUbl(xml);
    expect(facts.lines.map((line) => line.amount)).toEqual([
      Math.round(800 * factor * 100) / 100,
      Math.round(150 * factor * 100) / 100,
    ]);
    expect(facts.allowances).toEqual([
      expect.objectContaining({ reason: "Repeat buyer discount", amount: booking.payment.discount.repeatBuyerAmount }),
    ]);
    expect(facts.taxExclusive).toBe(booking.payment.netAmount);
    expect(facts.taxInclusive).toBe(booking.payment.totalWithVat);

    const text = await pdfText(booking, "customer");
    const money = (value: number) => value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).replace(/[.,]/g, "\\$&");
    // The extracted PDF text keeps a non-latin1 placeholder for the € sign.
    expect(text).toMatch(new RegExp(`Painting \\(21% VAT\\)\\D?${money(800 * factor)}`));
    expect(text).toMatch(new RegExp(`Option: Premium Paint \\(21% VAT\\)\\D?${money(150 * factor)}`));
    expect(text).toMatch(new RegExp(`Repeat buyer discount-\\D?${money(booking.payment.discount.repeatBuyerAmount)}`));
    expect(text).toMatch(new RegExp(`TOTAL\\D?${money(booking.payment.totalWithVat)}`));
    expect(text).not.toContain("783.33");
    expect(text).not.toContain("166.67");
    expect(text).not.toContain("Payment discount adjustment");
    expect(text).not.toContain("Platform commission");
  });
});

describe("F1-1 — loyalty + repeat-buyer discount on a booking with an extra option (customer invoice)", () => {
  // BK-2026-000054 on staging: €800 package + €150 option, Gold loyalty 5 %
  // (47.50) + repeat buyer 10 % (95) at 0 % commission; net 807.50, payout
  // 855 (the professional absorbs only the repeat-buyer share).
  const loyaltyBooking = (commission: number) => {
    const factor = 1 + commission / 100;
    const full = Math.round(950 * factor * 100) / 100;
    const repeat = Math.round(full * 0.1 * 100) / 100;
    const loyalty = Math.round(full * 0.05 * 100) / 100;
    const net = Math.round((full - repeat - loyalty) * 100) / 100;
    const vat = Math.round(net * 0.21 * 100) / 100;
    return {
      _id: `booking-loyalty-repeat-${commission}`,
      bookingNumber: "BK-2026-000054",
      __commissionPercent: commission,
      quote: { amount: 800, description: "Painting" },
      quoteVersions: [],
      checkoutSnapshot: { pricingType: "fixed", unitAmount: 800, quantity: 1, baseSubtotal: 800, extraOptionsTotal: 150, totalAmount: 950 },
      selectedExtraOptions: [{ extraOptionId: "opt-1", bookedPrice: 150 }],
      project: { extraOptions: [{ _id: "opt-1", name: "Premium Paint" }] },
      payment: {
        currency: "EUR",
        status: "completed",
        vatRate: 21,
        reverseCharge: false,
        netAmount: net,
        amount: net,
        vatAmount: vat,
        totalWithVat: Math.round((net + vat) * 100) / 100,
        professionalPayout: Math.round((950 - repeat / factor) * 100) / 100,
        vatBreakdown: [],
        discount: {
          loyaltyAmount: loyalty,
          repeatBuyerPercentage: 10,
          repeatBuyerAmount: repeat,
          totalDiscount: Math.round((loyalty + repeat) * 100) / 100,
          originalAmount: full,
        },
      },
      customer: { customerType: "individual", name: "Customer", location: { country: "BE" } },
      professional: { name: "Supplier", businessInfo: { vatNumber: "BE0123456848", country: "BE" } },
    };
  };

  it.each([0, 10])("commission %i percent: lines at full price, each discount its own line / allowance", async (commission) => {
    const booking = loyaltyBooking(commission);
    const factor = 1 + commission / 100;
    const xml = buildUblInvoiceXml(booking, "FIX-2026-000012", new Date("2026-11-20T00:00:00Z"), {
      selfBilling: false,
      platform,
    });
    const facts = expectCompliantUbl(xml);
    expect(facts.lines.map((line) => line.amount)).toEqual([
      Math.round(800 * factor * 100) / 100,
      Math.round(150 * factor * 100) / 100,
    ]);
    expect(facts.allowances).toEqual(expect.arrayContaining([
      expect.objectContaining({ reason: "Loyalty discount", amount: booking.payment.discount.loyaltyAmount }),
      expect.objectContaining({ reason: "Repeat buyer discount", amount: booking.payment.discount.repeatBuyerAmount }),
    ]));
    expect(facts.allowances).toHaveLength(2);
    expect(facts.taxExclusive).toBe(booking.payment.netAmount);
    expect(facts.taxInclusive).toBe(booking.payment.totalWithVat);

    const text = await pdfText(booking, "customer");
    const money = (value: number) => value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).replace(/[.,]/g, "\\$&");
    expect(text).toMatch(new RegExp(`Painting \\(21% VAT\\)\\D?${money(800 * factor)}`));
    expect(text).toMatch(new RegExp(`Option: Premium Paint \\(21% VAT\\)\\D?${money(150 * factor)}`));
    expect(text).toMatch(new RegExp(`Loyalty discount-\\D?${money(booking.payment.discount.loyaltyAmount)}`));
    expect(text).toMatch(new RegExp(`Repeat buyer discount-\\D?${money(booking.payment.discount.repeatBuyerAmount)}`));
    expect(text).toMatch(new RegExp(`TOTAL\\D?${money(booking.payment.totalWithVat)}`));
    expect(text).not.toContain("808.33");
    expect(text).not.toContain("141.67");
    expect(text).not.toContain("Payment discount adjustment");
    expect(text).not.toContain("Platform commission");
  });
});
