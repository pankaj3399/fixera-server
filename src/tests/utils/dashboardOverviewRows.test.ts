import { describe, expect, it } from "vitest";
import {
  OVERVIEW_LEDGER_NOT_LOADED,
  buildBookingListOverview,
  buildSharedBookingsRow,
  overviewLedgerFromPaymentRows,
  settledCompletionAddition,
  buildSharedQuoteRow,
  isPayNowEligible,
  isWarrantyActionEligible,
  pinnedVersionMoney,
  resolveArchiveRestoreTarget,
  resolvePinnedQuoteVersion,
  resolveSnapshotTitles,
  normalizePriceModel,
  joinAddress,
  selectedPriceModel,
} from "../../utils/bookingDetails/overviewRows";

describe("shared bookings overview rows", () => {
  it("prefers the booking-time snapshot over the live project", () => {
    const titles = resolveSnapshotTitles({
      project: { _id: "p1", title: "Live mutated title" },
      bookingSnapshot: {
        project: { id: "p1", title: "Snapshot title" },
        selectedSubproject: { title: "Snapshot subproject" },
      },
    });
    expect(titles).toEqual({
      projectId: "p1",
      projectTitle: "Snapshot title",
      subprojectTitle: "Snapshot subproject",
      titleSource: "booking_snapshot",
    });
  });

  it("falls back to the live project only when no snapshot exists", () => {
    const titles = resolveSnapshotTitles({ project: { _id: "p1", title: "Live title" } });
    expect(titles.titleSource).toBe("live_project");
    expect(titles.projectTitle).toBe("Live title");
    expect(titles.subprojectTitle).toBeNull();
  });

  it("reports paid price VAT-inclusive and unknown dates as null", () => {
    const row = buildSharedBookingsRow({
      _id: "b1",
      bookingNumber: "BK-2026-000001",
      status: "booked",
      createdAt: new Date("2026-03-01T10:00:00.000Z"),
      payment: { totalWithVat: 1210, currency: "EUR" },
    }, "customer");
    expect(row.paidPrice).toEqual({ amount: 1210, currency: "EUR", source: "recorded" });
    expect(row.plannedStart).toBeNull();
    expect(row.actualStart).toBeNull();
    expect(row.actualEnd).toBeNull();
  });

  it("ends the planned window at the execution end, never the buffer end (client bug list #22c)", () => {
    const row = buildSharedBookingsRow({
      _id: "b1",
      bookingNumber: "BK-2026-000110",
      status: "booked",
      scheduledStartDate: new Date("2026-11-02T00:00:00.000Z"),
      scheduledExecutionEndDate: new Date("2026-11-03T00:00:00.000Z"),
      scheduledBufferEndDate: new Date("2026-11-06T00:00:00.000Z"),
      payment: { totalWithVat: 1210, currency: "EUR" },
    }, "customer");
    // The timeline/duration frontend must consume plannedEnd (execution),
    // not the buffer/delivery window end.
    expect(row.plannedEnd).toBe(new Date("2026-11-03T00:00:00.000Z").toISOString());
  });

  it("keeps pro payout fields for professionals but strips them for customers", () => {
    const booking = {
      _id: "b1",
      status: "completed",
      payment: {
        totalWithVat: 1210,
        currency: "EUR",
        professionalPayout: 1089,
        transferredAt: new Date("2026-04-01T10:00:00.000Z"),
        transferStatus: "succeeded",
        status: "completed",
      },
    };
    const pro = buildSharedBookingsRow(booking, "professional");
    expect(pro.payoutAmount.amount).toBe(1089);
    expect(pro.payoutDate).toBe("2026-04-01T10:00:00.000Z");

    const customer = buildSharedBookingsRow(booking, "customer");
    expect(customer.payoutAmount).toEqual({ amount: null, currency: null, source: "not_recorded" });
    expect(customer.payoutDate).toBeNull();
    // Customer-own totals stay intact.
    expect(customer.paidPrice.amount).toBe(1210);
  });

  it("uses the actual transfer date only, never a capture fallback", () => {
    const row = buildSharedBookingsRow({
      _id: "b1",
      status: "completed",
      payment: {
        totalWithVat: 500,
        currency: "EUR",
        professionalPayout: 450,
        capturedAt: new Date("2026-04-01T10:00:00.000Z"),
        status: "completed",
      },
    }, "professional");
    expect(row.payoutDate).toBeNull();
  });

  it("reports refunds only when a refund record or status exists", () => {
    const withoutRefund = buildSharedBookingsRow({
      _id: "b1",
      status: "completed",
      payment: { totalWithVat: 500, currency: "EUR", status: "completed" },
    }, "professional");
    expect(withoutRefund.refundAmount).toEqual({ amount: null, currency: null, source: "not_recorded" });

    const withRefund = buildSharedBookingsRow({
      _id: "b1",
      status: "refunded",
      payment: { totalWithVat: 500, currency: "EUR", status: "refunded", refundAmount: 500 },
    }, "professional");
    expect(withRefund.refundAmount.amount).toBe(500);
  });
});

describe("shared quote overview rows", () => {
  it("pins the recorded accepted version, not the mutable latest", () => {
    const booking = {
      acceptedQuoteVersion: 2,
      currentQuoteVersion: 4,
      quoteVersions: [
        { version: 2, totalAmount: 1000, currency: "EUR" },
        { version: 4, totalAmount: 2500, currency: "EUR" },
      ],
    };
    expect(resolvePinnedQuoteVersion(booking)).toEqual({ pinnedVersion: 2, pinnedVersionSource: "recorded" });
    expect(pinnedVersionMoney(booking).amount).toBe(1000);
  });

  it("infers the current version only when no accepted version is recorded", () => {
    const booking = {
      currentQuoteVersion: 3,
      quoteVersions: [{ version: 3, totalAmount: 750, currency: "EUR" }],
    };
    expect(resolvePinnedQuoteVersion(booking)).toEqual({ pinnedVersion: 3, pinnedVersionSource: "inferred_current" });
  });

  it("returns unknown money when the pinned version document is missing", () => {
    expect(pinnedVersionMoney({ currentQuoteVersion: 9, quoteVersions: [] }))
      .toEqual({ amount: null, currency: null, source: "not_recorded" });
  });

  it("renders RFQ-initial unfilled fields as null", () => {
    const row = buildSharedQuoteRow({ _id: "b1", status: "rfq", createdAt: new Date("2026-05-01T00:00:00.000Z") });
    expect(row.quotationNumber).toBeNull();
    expect(row.pinnedVersion).toBeNull();
    expect(row.quoteDate).toBeNull();
    expect(row.expiryDate).toBeNull();
    expect(row.quotePrice).toEqual({ amount: null, currency: null, source: "not_recorded" });
  });
});

describe("archive restore target", () => {
  it("never restores straight to published", () => {
    expect(resolveArchiveRestoreTarget("published")).toBe("draft");
    expect(resolveArchiveRestoreTarget(undefined)).toBe("draft");
  });

  it("preserves verified non-published states", () => {
    expect(resolveArchiveRestoreTarget("on_hold")).toBe("on_hold");
    expect(resolveArchiveRestoreTarget("draft")).toBe("draft");
    expect(resolveArchiveRestoreTarget("suspended")).toBe("suspended");
  });
});

describe("dashboard eligibility helpers", () => {
  it("marks quote_accepted and payment_pending as pay-now eligible", () => {
    expect(isPayNowEligible("quote_accepted")).toBe(true);
    expect(isPayNowEligible("payment_pending")).toBe(true);
    expect(isPayNowEligible("booked")).toBe(false);
  });

  it("marks completed bookings inside warranty coverage as eligible", () => {
    const now = new Date("2026-06-01T00:00:00.000Z").getTime();
    expect(isWarrantyActionEligible({
      status: "completed",
      warrantyCoverage: { duration: { value: 12, unit: "months" }, endsAt: "2027-01-01T00:00:00.000Z" },
    }, now)).toBe(true);
    expect(isWarrantyActionEligible({
      status: "completed",
      warrantyCoverage: { duration: { value: 12, unit: "months" }, endsAt: "2026-01-01T00:00:00.000Z" },
    }, now)).toBe(false);
    expect(isWarrantyActionEligible({ status: "booked" }, now)).toBe(false);
  });
});

it('derives the price model from the booking snapshot before the mutable project', () => {
  const row = buildSharedBookingsRow({ bookingSnapshot: { project: { priceModel: 'unit' } }, project: { priceModel: 'fixed' } }, 'professional');
  expect(row.priceModel).toBe('unit');
});
it('sends the project free-text price model as a translatable token (booking details and tables)', () => {
  // The project stores the pricing option name; the frontend translates tokens only.
  expect(selectedPriceModel({ bookingSnapshot: { project: { priceModel: 'Fixed Price' } } })).toBe('fixed');
  expect(buildSharedBookingsRow({ bookingSnapshot: { project: { priceModel: 'Fixed price' } } }, 'customer').priceModel).toBe('fixed');
  expect(buildSharedBookingsRow({ priceModel: 'Fixed Price' }, 'customer').priceModel).toBe('fixed');
  expect(selectedPriceModel({ project: { priceModel: 'Price per m²' } })).toBe('m2');
  expect(selectedPriceModel({ bookingSnapshot: { selectedSubproject: { pricing: { type: 'rfq' } } }, project: { priceModel: 'Something bespoke' } })).toBe('rfq');
  // Unrecognised text is still shown as recorded rather than dropped.
  expect(selectedPriceModel({ project: { priceModel: 'Something bespoke' } })).toBe('Something bespoke');
  expect(selectedPriceModel({})).toBeNull();
  for (const [text, token] of [
    ['fixed', 'fixed'], ['FIXED_PRICE', 'fixed'], ['Total price', 'fixed'], ['Unit price', 'unit'], ['price_per_unit', 'unit'],
    ['Per hour', 'hour'], ['Per day', 'day'], ['Per m2', 'm2'], ['Per room', 'room'], ['Per metre', 'meter'],
    ['Request for quote', 'rfq'], ['RFQ', 'rfq'], ['Vaste prijs', 'fixed'], ['Prix fixe', 'fixed'],
  ] as const) expect(normalizePriceModel(text), text).toBe(token);
  expect(normalizePriceModel('')).toBeNull();
  expect(normalizePriceModel(undefined)).toBeNull();
});
it('shows each service address part once when the street address already contains them', () => {
  const location = { address: 'Meir 1, 2000 Antwerpen, Belgium, Antwerpen, 2000, Belgium', city: 'Antwerpen', postalCode: '2000', country: 'BE' };
  expect(joinAddress(location)).toBe('Meir 1, 2000 Antwerpen, Belgium');
  expect(buildSharedBookingsRow({ location }, 'customer').serviceAddress).toBe('Meir 1, 2000 Antwerpen, Belgium');
  expect(buildSharedQuoteRow({ location }).serviceAddress).toBe('Meir 1, 2000 Antwerpen, Belgium');
  expect(joinAddress({ address: 'Rue de la Loi 16, 1000 Bruxelles, Belgique', city: 'Bruxelles', postalCode: '1000', country: 'BE' }))
    .toBe('Rue de la Loi 16, 1000 Bruxelles, Belgique');
  // Separate parts are still joined as before.
  expect(joinAddress({ address: 'Meir 1', city: 'Antwerpen', postalCode: '2000', country: 'BE' })).toBe('Meir 1, Antwerpen, 2000, BE');
  expect(joinAddress({})).toBeNull();
});
it('does not label a combined legacy price model as one model, and prefers the booked subproject pricing type', () => {
  for (const [text, token] of [
    ['Fixed Price', 'fixed'], ['Price per hour', 'hour'], ['m2', 'm2'], ['Price per square metre', 'm2'],
    ['Total price or m² of material', null], ['Total price or m² of material or per hour', null], ['Something bespoke', null],
  ] as const) expect(normalizePriceModel(text), text).toBe(token);
  // Ambiguous project text: the subproject type decides, else the raw text is shown as before.
  expect(selectedPriceModel({ bookingSnapshot: { project: { priceModel: 'Total price or m² of material' }, selectedSubproject: { pricing: { type: 'unit' } } } })).toBe('unit');
  expect(selectedPriceModel({ bookingSnapshot: { project: { priceModel: 'Total price or m² of material' } } })).toBe('Total price or m² of material');
  expect(buildSharedBookingsRow({ priceModel: 'Total price or m² of material' }, 'customer').priceModel).toBe('Total price or m² of material');
  // The subproject type wins over the project text; a unit-based project text only refines "unit".
  expect(selectedPriceModel({ bookingSnapshot: { project: { priceModel: 'Fixed Price' }, selectedSubproject: { pricing: { type: 'unit' } } } })).toBe('unit');
  expect(selectedPriceModel({ bookingSnapshot: { project: { priceModel: 'Price per m²' }, selectedSubproject: { pricing: { type: 'unit' } } } })).toBe('m2');
  expect(selectedPriceModel({ bookingSnapshot: { project: { priceModel: 'Price per hour' }, selectedSubproject: { pricing: { type: 'fixed' } } } })).toBe('fixed');
});
it('keeps a city or postal code that only appears inside the street name', () => {
  expect(joinAddress({ address: 'Rue de Namur 12', city: 'Namur', postalCode: '5000', country: 'BE' })).toBe('Rue de Namur 12, Namur, 5000, BE');
  expect(joinAddress({ address: 'Kerkstraat 1000', city: 'Brussel', postalCode: '1000', country: 'BE' })).toBe('Kerkstraat 1000, Brussel, 1000, BE');
  // Repeats of a later segment are still dropped, whitespace and case ignored.
  expect(joinAddress({ address: 'Rue de Namur 12, 5000  NAMUR', city: 'Namur', postalCode: '5000', country: 'BE' })).toBe('Rue de Namur 12, 5000  NAMUR, BE');
  expect(joinAddress({ address: 'Meir 1, Antwerpen', city: ' antwerpen ', postalCode: '2000', country: 'Belgium' })).toBe('Meir 1, Antwerpen, 2000, Belgium');
});
it('uses the recorded customer VAT-inclusive total for the pinned quote', () => {
  expect(pinnedVersionMoney({ currentQuoteVersion: 2, quoteVersions: [{ version: 2, totalAmount: 300, customerTotals: { totalWithVat: 363 }, currency: 'EUR' }] }).amount).toBe(363);
});
it('preserves a recorded zero refund and unknown when absent', () => {
  expect(buildSharedBookingsRow({ payment: { refundAmount: 0, currency: 'EUR' } }, 'professional').refundAmount.amount).toBe(0);
});
it('never shows the pre-VAT net for a priced version without a recorded VAT-inclusive total', () => {
  const priced = { version: 2, totalAmount: 300, currency: 'EUR', pricingLines: [{ description: 'Work', price: 300, vatRate: 21 }] };
  expect(pinnedVersionMoney({ currentQuoteVersion: 2, quoteVersions: [priced] })).toEqual({ amount: null, currency: null, source: 'not_recorded' });
  expect(pinnedVersionMoney({ currentQuoteVersion: 2, quoteVersions: [{ ...priced, totalWithVat: 363 }] }).amount).toBe(363);
  // Legacy versions without pricingLines keep the totalAmount fallback (0% VAT).
  expect(pinnedVersionMoney({ currentQuoteVersion: 2, quoteVersions: [{ version: 2, totalAmount: 300, currency: 'EUR' }] }).amount).toBe(300);
});
it('never presents an amount due as the paid price', () => {
  const due = { totalWithVat: 1210, currency: 'EUR', status: 'pending' };
  for (const status of ['quote_accepted', 'payment_pending']) {
    expect(buildSharedBookingsRow({ _id: 'b1', status, payment: { ...due, status: 'authorized' } }, 'customer').paidPrice)
      .toEqual({ amount: null, currency: null, source: 'not_recorded' });
  }
  // A later milestone's open checkout replaced booking.payment.
  expect(buildSharedBookingsRow({ _id: 'b1', status: 'in_progress', payment: due }, 'customer').paidPrice.amount).toBeNull();
  expect(buildSharedBookingsRow({ _id: 'b1', status: 'booked', payment: { ...due, status: 'authorized' } }, 'customer').paidPrice.amount).toBe(1210);
});

describe('recorded money on the shared bookings row', () => {
  it('never presents the pre-VAT payment.amount as the paid price', () => {
    // createPaymentIntent stores the net in payment.amount and the charge in totalWithVat.
    const payment = { amount: 110, netAmount: 110, vatAmount: 21, totalWithVat: 131, currency: 'EUR', status: 'authorized' };
    expect(buildSharedBookingsRow({ _id: 'b1', status: 'booked', payment }, 'customer').paidPrice)
      .toEqual({ amount: 131, currency: 'EUR', source: 'recorded' });
    const { totalWithVat: _omit, ...withoutTotal } = payment;
    expect(buildSharedBookingsRow({ _id: 'b1', status: 'booked', payment: withoutTotal }, 'customer').paidPrice)
      .toEqual({ amount: null, currency: null, source: 'not_recorded' });
  });

  const NOT_RECORDED = { amount: null, currency: null, source: 'not_recorded' };
  const ledger = (refunds: Array<Record<string, unknown>>) => overviewLedgerFromPaymentRows([{ _id: 'pay1', refunds }]);
  const EMPTY = ledger([]);

  it('reports the settled extra-cost charge from the payment, not unrecorded entry statuses', () => {
    const booking = {
      _id: 'b1',
      status: 'completed',
      extraCostStatus: 'confirmed',
      extraCostTotal: 20,
      // Real IExtraCost entries: no status, pre-commission/pre-VAT amounts.
      extraCosts: [{ type: 'other', name: 'Extra tile', justification: 'x', amount: 20 }],
      payment: {
        totalWithVat: 1210,
        currency: 'EUR',
        status: 'completed',
        extraCostAmount: 26.62,
        extraCostStatus: 'succeeded',
        extraCostPaymentSucceeded: true,
      },
    };
    expect(buildSharedBookingsRow(booking, 'customer', EMPTY).completionAddition)
      .toEqual({ amount: 26.62, currency: 'EUR', source: 'recorded' });
    // Without the ledger a refund may exist, so the addition is unknown.
    expect(buildSharedBookingsRow(booking, 'customer').completionAddition).toEqual(NOT_RECORDED);
    expect(buildSharedBookingsRow(booking, 'customer', OVERVIEW_LEDGER_NOT_LOADED).completionAddition).toEqual(NOT_RECORDED);
    // Pending, failed or missing extra-cost payments are not a settled
    // addition, and a refunded charge without its recorded refund is unknown.
    for (const extraCostStatus of ['pending', 'failed', 'refunded', undefined]) {
      expect(buildSharedBookingsRow({ ...booking, payment: { ...booking.payment, extraCostStatus } }, 'professional', EMPTY).completionAddition)
        .toEqual(NOT_RECORDED);
    }
    // A legacy invented entry status is ignored.
    expect(buildSharedBookingsRow({ _id: 'b2', status: 'completed', extraCosts: [{ status: 'paid', total: 50, amount: 50 }], payment: { totalWithVat: 10, currency: 'EUR', status: 'completed' } }, 'customer', EMPTY).completionAddition.amount)
      .toBeNull();
  });

  it('reports a returned negative adjustment from the ledger as a negative addition, excluding failed rows', () => {
    const payment = { totalWithVat: 500, currency: 'EUR', status: 'partially_refunded' };
    const facts = ledger([
      { amount: 30, kind: 'extra_cost', status: 'succeeded', refundId: 're_1' },
      { amount: 99, kind: 'extra_cost', status: 'failed', refundId: 're_2' },
    ]);
    const row = buildSharedBookingsRow({ _id: 'b1', status: 'completed', payment }, 'professional', facts);
    expect(row.completionAddition).toEqual({ amount: -30, currency: 'EUR', source: 'recorded' });
    // Extra-cost rows are not booking-price refunds.
    expect(row.refundAmount).toEqual(NOT_RECORDED);
    // booking.payment carries no refund rows; a payload field is never read.
    const fake = { ...payment, refunds: [{ amount: 30, kind: 'extra_cost', status: 'succeeded' }] };
    expect(buildSharedBookingsRow({ _id: 'b1', status: 'completed', payment: fake }, 'professional', EMPTY).completionAddition)
      .toEqual(NOT_RECORDED);
  });

  it('nets an extra-cost charge against its recorded refunds across the charge lifecycle', () => {
    const addition = (payment: Record<string, unknown>, refunds: Array<Record<string, unknown>>) =>
      settledCompletionAddition({ currency: 'EUR', ...payment }, ledger(refunds));
    const charged = { extraCostAmount: 121, extraCostStatus: 'succeeded' };
    const refunded = { extraCostAmount: 121, extraCostStatus: 'refunded' };
    // Charge then full refund: net 0, never -121.
    expect(addition(refunded, [{ amount: 121, kind: 'extra_cost', status: 'succeeded', refundId: 're_full' }])).toBe(0);
    // Partial refunds net to the remainder (legacy rows without status count).
    expect(addition(refunded, [{ amount: 40, kind: 'extra_cost', status: 'succeeded' }])).toBe(81);
    expect(addition(charged, [{ amount: 21, kind: 'extra_cost' }])).toBe(100);
    // Refunded charge with no recorded returned refund: amount unknown.
    expect(addition(refunded, [])).toBeNull();
    expect(addition(refunded, [{ amount: 121, kind: 'extra_cost', status: 'failed' }])).toBeNull();
    // Negative-only credit (no extra-cost charge) stays negative.
    expect(addition({}, [{ amount: 30, kind: 'extra_cost', status: 'succeeded' }])).toBe(-30);
    expect(addition({ extraCostStatus: 'failed', extraCostAmount: 50 }, [{ amount: 30, kind: 'extra_cost' }])).toBe(-30);
    // Failed/canceled refunds returned nothing.
    expect(addition(charged, [
      { amount: 121, kind: 'extra_cost', status: 'failed' },
      { amount: 121, kind: 'extra_cost', status: 'canceled' },
    ])).toBe(121);
    expect(addition({}, [{ amount: 30, kind: 'extra_cost', status: 'canceled' }])).toBeNull();
    // In-flight facts are unknown, not zero.
    expect(addition(charged, [{ amount: 21, kind: 'extra_cost', status: 'pending' }])).toBeNull();
    expect(addition({}, [{ amount: 30, kind: 'extra_cost', status: 'requires_action' }])).toBeNull();
    expect(addition({ extraCostStatus: 'pending', extraCostAmount: 121 }, [])).toBeNull();
    // A settled charge without a recorded amount is unknown.
    expect(addition({ extraCostStatus: 'succeeded' }, [])).toBeNull();
    // Booking-price refunds never touch the addition.
    expect(addition(charged, [{ amount: 500, kind: 'booking', status: 'succeeded' }])).toBe(121);
    // The same provider refund recorded twice is one fact.
    expect(addition(refunded, [
      { amount: 121, kind: 'extra_cost', status: 'succeeded', refundId: 're_dup' },
      { amount: 121, kind: 'extra_cost', status: 'succeeded', refundId: 're_dup' },
    ])).toBe(0);
    // Not loaded is unknown even for a plain settled charge.
    expect(settledCompletionAddition(charged, OVERVIEW_LEDGER_NOT_LOADED)).toBeNull();
  });

  it('counts only booking-price ledger refunds that returned money', () => {
    const row = (refunds: any[], extra: Record<string, unknown> = {}) => buildSharedBookingsRow({
      _id: 'b1',
      status: 'completed',
      payment: { totalWithVat: 500, currency: 'EUR', status: 'completed', ...extra },
    }, 'professional', ledger(refunds)).refundAmount;
    expect(row([{ amount: 100, status: 'failed' }])).toEqual(NOT_RECORDED);
    expect(row([{ amount: 100, status: 'canceled' }, { amount: 40, status: 'pending' }])).toEqual(NOT_RECORDED);
    expect(row([{ amount: 100, status: 'failed' }, { amount: 40, status: 'succeeded' }, { amount: 10 }]))
      .toEqual({ amount: 50, currency: 'EUR', source: 'recorded' });
    // Extra-cost rows are the completion addition, never the refund column.
    expect(row([{ amount: 40, kind: 'extra_cost', status: 'succeeded' }])).toEqual(NOT_RECORDED);
    // The recorded aggregate stays authoritative.
    expect(row([{ amount: 100, status: 'failed' }], { refundAmount: 25 }).amount).toBe(25);
    // Not loaded: only the aggregate can answer.
    expect(buildSharedBookingsRow({ _id: 'b1', status: 'completed', payment: { currency: 'EUR' } }, 'professional').refundAmount)
      .toEqual(NOT_RECORDED);
    // Customers get the cash they got back (round 6 C), not the pro-side share.
    expect(buildSharedBookingsRow({ _id: 'b1', status: 'completed', payment: { refundAmount: 25, currency: 'EUR' } }, 'customer', EMPTY).refundAmount.amount).toBe(25);
  });

  it('builds the list overview DTO with only computed money fields', () => {
    const overview = buildBookingListOverview({
      _id: 'b1',
      status: 'completed',
      payment: { totalWithVat: 1210, currency: 'EUR', status: 'completed', extraCostAmount: 121, extraCostStatus: 'refunded', professionalPayout: 900 },
    }, 'professional', ledger([{ amount: 121, kind: 'extra_cost', status: 'succeeded', refundId: 're_x', notes: 'internal' }]));
    expect(overview).toEqual({
      paidPrice: { amount: 1210, currency: 'EUR', source: 'recorded' },
      completionAddition: { amount: 0, currency: 'EUR', source: 'recorded' },
      payoutAmount: { amount: 900, currency: 'EUR', source: 'recorded' },
      payoutDate: null,
      refundAmount: { amount: null, currency: null, source: 'not_recorded' },
    });
    // Customers get no payout columns at all; their refund is the cash returned.
    expect(Object.keys(buildBookingListOverview({ _id: 'b1', status: 'completed', payment: { totalWithVat: 1210, currency: 'EUR', status: 'completed' } }, 'customer', EMPTY)))
      .toEqual(['paidPrice', 'completionAddition', 'refundAmount']);
    // Ledger facts keep only amount/kind/status.
    expect(ledger([{ amount: 5, kind: 'extra_cost', status: 'weird', refundId: 're_y', notes: 'n', refundedBy: 'u' }]))
      .toEqual({ loaded: true, refunds: [{ amount: 5, kind: 'extra_cost', status: 'unknown' }] });
    // An unrecognised status is not money returned.
    expect(settledCompletionAddition({}, ledger([{ amount: 5, kind: 'extra_cost', status: 'weird' }]))).toBeNull();
  });
});

describe('FT2-13 — quote bookings and refunded payouts in the bookings overview', () => {
  const EMPTY = overviewLedgerFromPaymentRows([]);
  it('shows every settled milestone charge as the paid price, not only the latest', () => {
    const quote = { _id: 'q1', status: 'completed', milestonePayments: [{ status: 'paid' }, { status: 'paid' }],
      payment: { totalWithVat: 6031.09, currency: 'EUR', status: 'authorized', milestoneIndex: 1 } };
    expect(buildSharedBookingsRow(quote, 'customer', EMPTY, 9649.74).paidPrice.amount).toBe(9649.74);
    // Without the milestone ledger the recorded checkout stays the fallback.
    expect(buildSharedBookingsRow(quote, 'customer', EMPTY).paidPrice.amount).toBe(6031.09);
    // A plain booking ignores the milestone total.
    expect(buildSharedBookingsRow({ ...quote, milestonePayments: [] }, 'customer', EMPTY, 1).paidPrice.amount).toBe(6031.09);
  });

  it('keeps payout and refund on the professional basis', () => {
    // BK-26: 3,500 net / 4,235 incl. VAT, refunded in full.
    const full = buildSharedBookingsRow({ _id: 'b26', status: 'refunded',
      payment: { totalWithVat: 4235, currency: 'EUR', status: 'refunded', professionalPayout: 3500, refundAmount: 4235 } }, 'professional', EMPTY);
    // Round 6 G follow-up: payoutAmount is the payout after refunds (was 3500).
    expect(full.payoutAmount.amount).toBe(0);
    expect(full.refundAmount.amount).toBe(3500);
    // BK-27: 1,400 net / 1,694 incl. VAT, 700 refunded → payout 821.49 as on SUP-2026-000003.
    const partial = buildSharedBookingsRow({ _id: 'b27', status: 'cancelled',
      payment: { totalWithVat: 1694, currency: 'EUR', status: 'partially_refunded', professionalPayout: 1400, refundAmount: 700 } }, 'professional', EMPTY);
    // Round 6 G follow-up: the current payout itself (was 1400, with the
    // table subtracting the refund).
    expect(partial.payoutAmount.amount).toBe(821.49);
    expect(partial.refundAmount.amount).toBe(578.51);
  });
});

describe('round 6 C/G: refund and payout in the bookings overview', () => {
  const EMPTY = overviewLedgerFromPaymentRows([]);
  it('takes the whole refund (net of VAT) off the professional payout, as the self-bill does', () => {
    // BK-150: reverse charge, 410.68 charged, payout 375, refund 250 → 125 left.
    const bk150 = { _id: 'b150', status: 'cancelled', payment: { totalWithVat: 410.68, netAmount: 410.68, vatAmount: 0,
      currency: 'EUR', status: 'partially_refunded', professionalPayout: 375, refundAmount: 250 } };
    const pro = buildSharedBookingsRow(bk150, 'professional', EMPTY);
    expect(pro.refundAmount.amount).toBe(250);
    // Round 6 G follow-up: the current payout, after the refund (was 375).
    expect(pro.payoutAmount.amount).toBe(125);
    // At 21%: 250 incl. VAT is 206.61 off the payout.
    const vat = { ...bk150, payment: { ...bk150.payment, netAmount: 410.68, vatAmount: 86.24, totalWithVat: 496.92 } };
    expect(buildSharedBookingsRow(vat, 'professional', EMPTY).refundAmount.amount).toBe(206.61);
    // Never more than the payout.
    const full = { ...bk150, payment: { ...bk150.payment, refundAmount: 410.68 } };
    expect(buildSharedBookingsRow(full, 'professional', EMPTY).refundAmount.amount).toBe(375);
    // The customer sees the cash returned.
    expect(buildBookingListOverview(vat, 'customer', EMPTY).refundAmount).toEqual({ amount: 250, currency: 'EUR', source: 'recorded' });
  });

  it('sums the payout over every paid milestone with the latest payout date', () => {
    const booking = { _id: 'm1', status: 'completed', milestonePayments: [{ status: 'paid' }, { status: 'paid' }],
      payment: { totalWithVat: 121, netAmount: 100, vatAmount: 21, currency: 'EUR', status: 'completed', milestoneIndex: 1,
        professionalPayout: 90, transferredAt: new Date('2026-11-01T00:00:00Z') } };
    const summary = { payout: 270, payoutDate: '2026-12-01T00:00:00.000Z' };
    const overview = buildBookingListOverview(booking, 'professional', EMPTY, 363, summary);
    expect(overview.payoutAmount).toEqual({ amount: 270, currency: 'EUR', source: 'recorded' });
    expect(overview.payoutDate).toBe('2026-12-01T00:00:00.000Z');
    // Without the summary the latest checkout stays the fallback.
    expect(buildBookingListOverview(booking, 'professional', EMPTY, 363).payoutAmount!.amount).toBe(90);
    // Customers never get payout facts.
    expect(buildBookingListOverview(booking, 'customer', EMPTY, 363, summary).payoutAmount).toBeUndefined();
  });

  it('round 6 G follow-up: a milestone booking shows the current payout, after each milestone\'s refund', () => {
    const booking = { _id: 'm2', status: 'cancelled', milestonePayments: [{ status: 'paid' }, { status: 'paid' }],
      payment: { totalWithVat: 363, netAmount: 300, vatAmount: 63, currency: 'EUR', status: 'partially_refunded', milestoneIndex: 1,
        professionalPayout: 300, refundAmount: 363 } };
    const overview = buildBookingListOverview(booking, 'professional', EMPTY, 605,
      { payout: 500, currentPayout: 169.42, payoutDate: null });
    // Before: 500, the payout before refunds.
    expect(overview.payoutAmount).toEqual({ amount: 169.42, currency: 'EUR', source: 'recorded' });
  });
});
