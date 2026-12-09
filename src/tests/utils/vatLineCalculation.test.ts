import { describe, expect, it } from "vitest";
import { calculateVatFromPricingLines, normalizeVatRate } from "../../utils/vatLineCalculation";

describe("calculateVatFromPricingLines", () => {
  it("returns null when there are no valid lines", () => {
    expect(calculateVatFromPricingLines([])).toBeNull();
    expect(calculateVatFromPricingLines([{ price: 0, vatRate: 21 }])).toBeNull();
    expect(calculateVatFromPricingLines([{ price: NaN, vatRate: 21 }])).toBeNull();
  });

  it("calculates a single line", () => {
    const result = calculateVatFromPricingLines([
      { description: "Roof insulation", price: 1000, vatRate: 21 },
    ]);
    expect(result).not.toBeNull();
    expect(result!.netAmount).toBe(1000);
    expect(result!.vatAmount).toBe(210);
    expect(result!.total).toBe(1210);
    expect(result!.reverseCharge).toBe(false);
  });

  it("calculates mixed-rate lines and preserves per-line breakdown", () => {
    const result = calculateVatFromPricingLines([
      { description: "Renovation work", price: 1000, vatRate: 6 },
      { description: "New materials", price: 500, vatRate: 21 },
    ]);
    expect(result!.netAmount).toBe(1500);
    expect(result!.vatAmount).toBe(60 + 105);
    expect(result!.total).toBe(1665);
    expect(result!.vatBreakdown).toHaveLength(2);
    expect(result!.vatBreakdown[0].vatRate).toBe(6);
    expect(result!.vatBreakdown[1].vatRate).toBe(21);
  });

  it("prorates discounts across lines and keeps totals consistent", () => {
    const result = calculateVatFromPricingLines(
      [
        { description: "A", price: 600, vatRate: 21 },
        { description: "B", price: 400, vatRate: 6 },
      ],
      900 // 10% discount applied upstream
    );
    expect(result!.netAmount).toBe(900);
    const allocatedNet = result!.vatBreakdown.reduce((sum, line) => sum + line.netAmount, 0);
    expect(Math.round(allocatedNet * 100) / 100).toBe(900);
    // 540 * 21% + 360 * 6% = 113.4 + 21.6 = 135
    expect(result!.vatAmount).toBe(135);
    expect(result!.total).toBe(1035);
  });

  it("returns null when discounted net exceeds the original net", () => {
    const result = calculateVatFromPricingLines(
      [
        { description: "A", price: 600, vatRate: 21 },
        { description: "B", price: 400, vatRate: 6 },
      ],
      1100
    );
    expect(result).toBeNull();
  });

  it("keeps the final line non-negative under rounding pressure", () => {
    const result = calculateVatFromPricingLines(
      Array.from({ length: 9 }, (_, index) => ({
        description: `Line ${index + 1}`,
        price: 0.01,
        vatRate: 21,
      })),
      0.05
    );
    expect(result).not.toBeNull();
    expect(result!.vatBreakdown.every((line) => line.netAmount >= 0)).toBe(true);
    expect(result!.vatBreakdown.reduce((sum, line) => sum + line.netAmount, 0)).toBe(0.05);
  });

  it("flags reverse charge when every line is 0%", () => {
    const result = calculateVatFromPricingLines([
      { description: "B2B export", price: 250, vatRate: 0 },
    ]);
    expect(result!.reverseCharge).toBe(true);
    expect(result!.vatAmount).toBe(0);
    expect(result!.total).toBe(250);
  });

  it("does not flag reverse charge for mixed 0% and positive rates", () => {
    const result = calculateVatFromPricingLines([
      { description: "Exempt part", price: 100, vatRate: 0 },
      { description: "Taxed part", price: 100, vatRate: 21 },
    ]);
    expect(result!.reverseCharge).toBe(false);
  });

  it("keeps the shared line rate instead of a rate derived from rounded amounts", () => {
    // Per-line VAT rounding: 3 x round(0.05 x 21%) = 0.03 on 0.15, i.e. 20%.
    const result = calculateVatFromPricingLines([
      { price: 0.05, vatRate: 21 },
      { price: 0.05, vatRate: 21 },
      { price: 0.05, vatRate: 21 },
    ]);
    expect(result!.vatAmount).toBe(0.03);
    expect(result!.vatRate).toBe(21);
  });

  it("rounds a blended rate of mixed lines to two decimals", () => {
    const result = calculateVatFromPricingLines([
      { price: 100, vatRate: 6 },
      { price: 200, vatRate: 21 },
    ], 299.99);
    expect(result!.vatRate).toBe(Math.round(result!.vatRate * 100) / 100);
  });

  it("normalizes VAT rates to two decimals", () => {
    expect(normalizeVatRate(20.999)).toBe(21);
    expect(normalizeVatRate("8.1")).toBe(8.1);
    expect(normalizeVatRate(5.5)).toBe(5.5);
    expect(normalizeVatRate(undefined)).toBe(0);
  });
});
