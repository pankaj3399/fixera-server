import { beforeEach, describe, expect, it, vi } from "vitest";
import { inflateSync } from "node:zlib";

/**
 * Round 5, card "Final Touches Part 3 follow-up", Point 5: the invoices of a
 * partial refund, with the client's BK-2026-000150 amounts (reverse charge).
 *
 * Customer FIX: service at the original amount 419.06, loyalty -8.38, refund
 * -250.00, VAT on the remaining 160.68, TOTAL 160.68; every line adds up to
 * the total, no "Original total" line.
 * Supplier SUP: the professional's price 375.00, refund -250.00, TOTAL 125.00
 * (Fixtract keeps its 35.68 commission; the refund comes from the
 * professional's share).
 */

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

import { buildUblInvoiceXml, getPeppolLineItems, getPricingLinesForUbl } from "../../services/invoiceArtifacts";
import { generateBookingInvoice } from "../../services/invoiceGenerator";

const platform = { name: "Qlab BV", vatNumber: "BE1002103337", country: "BE" };
const cents = (value: number): number => Math.round((value + Number.EPSILON) * 100);

const pdfText = async (booking: any, kind: "customer" | "self_bill"): Promise<string> => {
  const { pdfBuffer } = await generateBookingInvoice(booking, { kind });
  const parts: string[] = [];
  let offset = 0;
  while (true) {
    const start = pdfBuffer.indexOf("stream", offset);
    if (start < 0) break;
    let contentStart = start + 6;
    if (pdfBuffer[contentStart] === 13) contentStart += 1;
    if (pdfBuffer[contentStart] === 10) contentStart += 1;
    const end = pdfBuffer.indexOf("endstream", contentStart);
    if (end < 0) break;
    try { parts.push(inflateSync(pdfBuffer.subarray(contentStart, end)).toString("latin1")); } catch { /* not text */ }
    offset = end + 9;
  }
  return [...parts.join("\n").matchAll(/<([0-9a-f]+)>/gi)]
    .map((match) => Buffer.from(match[1], "hex").toString("latin1"))
    .join("")
    .replace(/[^\x20-\x7E]/g, "");
};

const ublFacts = (xml: string) => {
  const amount = (tag: string) => Number(xml.match(new RegExp(`<cbc:${tag}[^>]*>([^<]+)</cbc:${tag}>`))?.[1] ?? NaN);
  const lines = [...xml.matchAll(/<cac:InvoiceLine>([\s\S]*?)<\/cac:InvoiceLine>/g)].map(([, body]) => ({
    amount: Number(body.match(/<cbc:LineExtensionAmount[^>]*>([^<]+)</)![1]),
    price: Number(body.match(/<cbc:PriceAmount[^>]*>([^<]+)</)![1]),
  }));
  const allowances = [...xml.matchAll(/<cac:AllowanceCharge>([\s\S]*?)<\/cac:AllowanceCharge>/g)].map(([, body]) => ({
    reason: body.match(/<cbc:AllowanceChargeReason>([^<]+)</)?.[1],
    amount: Number(body.match(/<cbc:Amount[^>]*>([^<]+)</)![1]),
  }));
  const monetary = xml.match(/<cac:LegalMonetaryTotal>([\s\S]*?)<\/cac:LegalMonetaryTotal>/)![1];
  const fromMonetary = (tag: string) => Number(monetary.match(new RegExp(`<cbc:${tag}[^>]*>([^<]+)<`))?.[1] ?? 0);
  const facts = {
    lines,
    allowances,
    lineExtension: fromMonetary("LineExtensionAmount"),
    allowanceTotal: fromMonetary("AllowanceTotalAmount"),
    taxExclusive: fromMonetary("TaxExclusiveAmount"),
    taxInclusive: fromMonetary("TaxInclusiveAmount"),
    payable: fromMonetary("PayableAmount"),
    taxTotal: amount("TaxAmount"),
  };
  // BR-27 and BR-CO-10/13/15: no negative price, lines - allowances = net.
  for (const line of lines) expect(line.price).toBeGreaterThanOrEqual(0);
  expect(cents(lines.reduce((sum, line) => sum + line.amount, 0))).toBe(cents(facts.lineExtension));
  expect(cents(allowances.reduce((sum, entry) => sum + entry.amount, 0))).toBe(cents(facts.allowanceTotal));
  expect(cents(facts.lineExtension - facts.allowanceTotal)).toBe(cents(facts.taxExclusive));
  expect(cents(facts.taxExclusive + facts.taxTotal)).toBe(cents(facts.taxInclusive));
  return facts;
};

const refundReason = "Customer accepted negotiated refund: Project requirements changed significantly";

/** BK-2026-000150 as recorded (admin payment record, ft3f-03/04). */
const bk150 = (paymentOverrides: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): any => {
  const payment = {
    status: "partially_refunded",
    stripePaymentIntentId: "pi_bk150",
    currency: "EUR",
    amount: 410.68,
    netAmount: 410.68,
    vatAmount: 0,
    vatRate: 0,
    totalWithVat: 410.68,
    reverseCharge: true,
    platformCommission: 35.68,
    commissionPercent: 9.5,
    professionalPayout: 375,
    discount: { loyaltyTier: "Gold", loyaltyPercentage: 2, loyaltyAmount: 8.38, totalDiscount: 8.38, originalAmount: 419.06 },
    refundAmount: 250,
    refundReason,
    refundedAt: new Date("2026-12-02T15:16:00Z"),
    ...paymentOverrides,
  };
  return {
    _id: "booking-bk150",
    bookingNumber: "BK-2026-000150",
    location: { address: "Meidoorn 8", postalCode: "2640", city: "Mortsel", country: "BE" },
    customer: { name: "Customer", email: "customer@example.com", customerType: "business", vatNumber: "BE1001343569", location: { country: "BE" } },
    professional: { name: "Janssen", businessInfo: { country: "BE", companyName: "Janssen Electrical & Plumbing" } },
    rfqData: { serviceType: "Paint the Interior Walls at a Fixed Price" },
    quote: { amount: 375, description: "Paint the Interior Walls at a Fixed Price", currency: "EUR" },
    cancellation: { refundNote: "Parts already ordered" },
    payment,
    __commissionPercent: 9.5,
    __supplierVatDecision: { reverseCharge: true, appliedRate: 0 },
    __settledPayments: [{
      ...payment,
      refunds: [{ amount: 250, kind: "booking", refundId: "re_bk150", status: "succeeded", refundedAt: new Date("2026-12-02T15:16:00Z") }],
    }],
    ...extra,
  };
};

describe("Point 5 round 5: partial refund invoices (BK-2026-000150)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.platformSettings.mockResolvedValue({
      companyAddress: { name: "Qlab BV", street: "Galileilaan 11", city: "Niel", postalCode: "2845", country: "BE" },
      companyVatNumber: "BE1002103337",
      commissionPercent: 9.5,
    });
    mocks.invoiceSequence.mockResolvedValue({ value: 32 });
  });

  it("customer PDF: 419.06 - 8.38 - 250.00 = 160.68, no original-total line", async () => {
    const text = await pdfText(bk150(), "customer");
    expect(text).not.toContain("Original total");
    expect(text).toContain("Paint the Interior Walls at a Fixed Price (Reverse Charge)419.06");
    expect(text).not.toContain("169.06");
    expect(text).toContain("Loyalty discount-8.38");
    expect(text).toContain(`Refund: ${refundReason} (02/12/2026)-250.00`);
    expect(text).toContain("Parts already ordered");
    expect(text).toContain("VAT (Reverse charge)0.00");
    expect(text).toContain("TOTAL160.68");
    expect(cents(419.06 - 8.38 - 250)).toBe(cents(160.68));
  });

  it("customer UBL: the same lines add up to the payable 160.68", () => {
    const xml = buildUblInvoiceXml(bk150(), "FIX-2026-000032", new Date("2026-12-02T00:00:00Z"), { selfBilling: false, platform });
    const facts = ublFacts(xml);
    expect(facts.lines.map((line) => line.amount)).toEqual([419.06]);
    expect(facts.allowances).toEqual([
      expect.objectContaining({ reason: "Loyalty discount", amount: 8.38 }),
      expect.objectContaining({ reason: "Refund", amount: 250 }),
    ]);
    expect(facts.taxExclusive).toBe(160.68);
    expect(facts.taxInclusive).toBe(160.68);
    expect(facts.payable).toBe(0); // paid via Fixtract
  });

  it("supplier self-bill PDF: 375.00 - 250.00 = 125.00", async () => {
    const text = await pdfText(bk150(), "self_bill");
    expect(text).not.toContain("Original total");
    expect(text).toContain("Paint the Interior Walls at a Fixed Price (Reverse Charge)375.00");
    expect(text).not.toContain("146.72");
    expect(text).toContain(`Refund: ${refundReason} (02/12/2026)-250.00`);
    expect(text).toContain("TOTAL125.00");
  });

  it("supplier self-bill UBL: 375.00 line, 250.00 refund allowance, 125.00 total", () => {
    const xml = buildUblInvoiceXml(bk150(), "SUP-2026-000025", new Date("2026-12-02T00:00:00Z"), { selfBilling: true, platform });
    const facts = ublFacts(xml);
    expect(facts.lines.map((line) => line.amount)).toEqual([375]);
    expect(facts.allowances).toEqual([expect.objectContaining({ reason: "Refund", amount: 250 })]);
    expect(facts.taxExclusive).toBe(125);
    expect(facts.taxInclusive).toBe(125);
  });

  it("with VAT the VAT is computed on the post-refund amount and the lines still add up", async () => {
    // Same booking at 21 %: charged 410.68 net + 86.24 VAT = 496.92.
    const vatBooking = bk150(
      { reverseCharge: false, vatRate: 21, vatAmount: 86.24, totalWithVat: 496.92 },
      { __supplierVatDecision: { reverseCharge: false, appliedRate: 21 } },
    );
    vatBooking.__settledPayments[0] = { ...vatBooking.__settledPayments[0], reverseCharge: false, vatRate: 21, vatAmount: 86.24, totalWithVat: 496.92 };
    const xml = buildUblInvoiceXml(vatBooking, "FIX-VAT", new Date(), { selfBilling: false, platform });
    const facts = ublFacts(xml);
    // Refund 250.00 gross: 206.61 net + 43.39 VAT; remaining net 204.07.
    expect(facts.allowances.find((entry) => entry.reason === "Refund")?.amount).toBe(206.61);
    expect(facts.taxExclusive).toBe(204.07);
    expect(facts.taxInclusive).toBe(246.92);
    expect(Math.abs(facts.taxTotal - 204.07 * 0.21)).toBeLessThanOrEqual(0.01);

    const text = await pdfText(vatBooking, "customer");
    expect(text).toContain("TOTAL246.92");
    // Supplier: 375 - 206.61 = 168.39 net, VAT on it.
    const sup = ublFacts(buildUblInvoiceXml(vatBooking, "SUP-VAT", new Date(), { selfBilling: true, platform }));
    expect(sup.taxExclusive).toBe(168.39);
    expect(sup.taxInclusive).toBe(203.75);
  });

  it("round 6 B/I: a stored rate with rounding noise (20.999) still gives one 21% VAT group on FIX and SUP", () => {
    const vatBooking = bk150(
      { reverseCharge: false, vatRate: 20.999, vatAmount: 86.24, totalWithVat: 496.92 },
      { __supplierVatDecision: { reverseCharge: false, appliedRate: 21 } },
    );
    vatBooking.__settledPayments[0] = { ...vatBooking.__settledPayments[0], reverseCharge: false, vatRate: 20.999, vatAmount: 86.24, totalWithVat: 496.92 };
    for (const selfBilling of [false, true]) {
      const xml = buildUblInvoiceXml(vatBooking, selfBilling ? "SUP-VAT" : "FIX-VAT", new Date(), { selfBilling, platform });
      const facts = ublFacts(xml);
      const subtotals = [...xml.matchAll(/<cac:TaxSubtotal>([\s\S]*?)<\/cac:TaxSubtotal>/g)];
      expect(subtotals).toHaveLength(1);
      expect(subtotals[0][1]).toContain("<cbc:Percent>21.00</cbc:Percent>");
      expect(facts.taxTotal).toBeGreaterThan(0);
      expect(cents(facts.taxTotal)).toBe(cents(Number(subtotals[0][1].match(/<cbc:TaxAmount[^>]*>([^<]+)</)![1])));
      // The Odoo move lines: every line, the refund included, at 21%.
      const items = getPeppolLineItems(getPricingLinesForUbl(vatBooking, { selfBilling, platform }));
      expect(items.some((line) => line.description === "Refund")).toBe(true);
      for (const line of items) expect(line.vatRate).toBe(21);
    }
  });

  it("a booking without a refund keeps its invoice lines unchanged", async () => {
    const plain = bk150({ status: "completed", refundAmount: undefined, refundReason: undefined, refundedAt: undefined }, { __settledPayments: [] });
    const text = await pdfText(plain, "customer");
    expect(text).toContain("(Reverse Charge)419.06");
    expect(text).toContain("TOTAL410.68");
    expect(text).not.toContain("Refund");
    const sup = await pdfText(plain, "self_bill");
    expect(sup).toContain("TOTAL375.00");
  });
});
