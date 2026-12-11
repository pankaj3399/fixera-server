export interface VatPricingLineInput {
  description?: string;
  price: number;
  vatRate: number;
  vatCountry?: string;
  vatLabel?: string;
}

export interface VatLineBreakdown {
  description: string;
  netAmount: number;
  vatRate: number;
  vatAmount: number;
  totalAmount: number;
  vatCountry?: string;
  vatLabel?: string;
}

export interface VatLineCalculation {
  netAmount: number;
  vatAmount: number;
  total: number;
  vatRate: number;
  reverseCharge: boolean;
  vatBreakdown: VatLineBreakdown[];
}

const roundMoney = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

/**
 * A VAT rate as a tax authority states it: at most two decimals (21, 6, 8.1,
 * 5.5). A rate derived from rounded amounts (VAT over net) carries rounding
 * noise such as 20.999, which no Odoo tax and no EN16931 tax category matches.
 */
export const normalizeVatRate = (value: unknown): number => {
  const rate = Number(value);
  if (!Number.isFinite(rate)) return 0;
  return Math.round((rate + Number.EPSILON) * 100) / 100;
};

export const calculateVatFromPricingLines = (
  lines: VatPricingLineInput[],
  discountedNetAmount?: number
): VatLineCalculation | null => {
  const validLines = lines.filter((line) =>
    Number.isFinite(Number(line.price)) &&
    Number(line.price) > 0 &&
    Number.isFinite(Number(line.vatRate)) &&
    Number(line.vatRate) >= 0 &&
    Number(line.vatRate) <= 100
  );

  if (validLines.length === 0) return null;

  const originalNet = roundMoney(validLines.reduce((sum, line) => sum + Number(line.price), 0));
  if (!(originalNet > 0)) return null;

  const targetNet = Number.isFinite(discountedNetAmount) && Number(discountedNetAmount) > 0
    ? roundMoney(Number(discountedNetAmount))
    : originalNet;
  if (targetNet > originalNet) return null;
  const ratio = targetNet / originalNet;

  let allocatedNet = 0;
  const vatBreakdown = validLines.map((line, index) => {
    const isLast = index === validLines.length - 1;
    const remainingNet = roundMoney(targetNet - allocatedNet);
    const netAmount = isLast
      ? Math.max(0, remainingNet)
      : Math.max(0, Math.min(remainingNet, roundMoney(Number(line.price) * ratio)));
    allocatedNet = roundMoney(allocatedNet + netAmount);

    const vatRate = Number(line.vatRate);
    const vatAmount = roundMoney((netAmount * vatRate) / 100);
    return {
      description: String(line.description || `Line ${index + 1}`),
      netAmount,
      vatRate,
      vatAmount,
      totalAmount: roundMoney(netAmount + vatAmount),
      vatCountry: line.vatCountry,
      vatLabel: line.vatLabel,
    };
  });

  const vatAmount = roundMoney(vatBreakdown.reduce((sum, line) => sum + line.vatAmount, 0));
  // One rate on every line is the rate itself. Only a mix of rates gets a
  // blended rate, rounded to two decimals: VAT over net of rounded amounts is
  // never exact (20.999 for a 21% booking after a discount).
  const lineRates = new Set(vatBreakdown.map((line) => normalizeVatRate(line.vatRate)));
  const effectiveVatRate = lineRates.size === 1
    ? [...lineRates][0]
    : targetNet > 0 ? normalizeVatRate((vatAmount / targetNet) * 100) : 0;

  return {
    netAmount: targetNet,
    vatAmount,
    total: roundMoney(targetNet + vatAmount),
    vatRate: effectiveVatRate,
    reverseCharge: vatBreakdown.every((line) => line.vatRate === 0),
    vatBreakdown,
  };
};
