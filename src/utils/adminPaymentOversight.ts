/**
 * Round 6 D/H: refund and VAT figures for the admin payment oversight list,
 * and an entry for every paid milestone of a milestone booking.
 *
 * Pure functions over a Payment row and its (populated) booking, so the list
 * handler stays one batched read.
 */

const money = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;
const num = (value: unknown): number | null => {
  const parsed = Number(value);
  return value != null && Number.isFinite(parsed) ? parsed : null;
};

/** Refund rows that returned cash (legacy rows without a status count). */
const cashRefunds = (row: any): any[] => (Array.isArray(row?.refunds) ? row.refunds : [])
  .filter((refund: any) => refund && Number(refund.amount) > 0 && !['failed', 'canceled', 'pending', 'requires_action'].includes(refund.status));

export type OversightRefundFigures = {
  /** Cash refunded to the customer on this payment, VAT included (booking and extra-cost refunds). */
  refundedTotal: number;
  /** VAT part of refundedTotal: the recorded split, else pro rata to the charge. */
  refundedVatAmount: number;
};

export const oversightRefundFigures = (row: any): OversightRefundFigures => {
  const refunds = cashRefunds(row);
  const net = num(row?.netAmount) ?? 0;
  const vat = num(row?.vatAmount) ?? 0;
  const extraTotal = num(row?.extraCostAmount) ?? 0;
  const extraVat = num(row?.extraCostVatAmount) ?? 0;
  const vatOf = (refund: any): number => {
    const recorded = num(refund.vatAmount);
    if (recorded != null) return recorded;
    const amount = Number(refund.amount) || 0;
    if (refund.kind === 'extra_cost') return extraTotal > 0 ? amount * extraVat / extraTotal : 0;
    return net + vat > 0 ? amount * vat / (net + vat) : 0;
  };
  return {
    refundedTotal: money(refunds.reduce((sum, refund) => sum + (Number(refund.amount) || 0), 0)),
    refundedVatAmount: money(refunds.reduce((sum, refund) => sum + vatOf(refund), 0)),
  };
};

/**
 * The VAT on the professional's payout of this payment, as transferred: the
 * current checkout's payoutVat on booking.payment, an earlier milestone's on
 * its milestone entry. Null while that payout has not been transferred.
 */
const professionalPayoutVat = (row: any, booking: any): number | null => {
  const index = typeof row?.milestoneIndex === 'number' ? row.milestoneIndex : null;
  const payment = booking?.payment || {};
  const sameCheckout = row?.stripePaymentIntentId && payment.stripePaymentIntentId
    ? String(row.stripePaymentIntentId) === String(payment.stripePaymentIntentId)
    : index === (typeof payment.milestoneIndex === 'number' ? payment.milestoneIndex : null);
  if (sameCheckout && payment.transferStatus === 'succeeded') return num(payment.professionalPayoutVat) ?? 0;
  if (index != null) {
    const milestone = booking?.milestonePayments?.[index];
    if (milestone?.payoutTransferId && !milestone.payoutReversedAt) return num(milestone.payoutVat) ?? 0;
  }
  if (row?.transferStatus === 'succeeded' && index == null) return num(payment.professionalPayoutVat);
  return null;
};

export type OversightVatFigures = {
  /** VAT the customer paid on this payment and kept paid: charged VAT (booking + extra cost) minus refunded VAT. */
  customerVatAmount: number;
  /** VAT on the professional's transferred payout (self-billed); null before the payout. */
  professionalVatAmount: number | null;
  /** customerVatAmount minus professionalVatAmount; null while the professional VAT is unknown. */
  vatDifference: number | null;
};

export const oversightVatFigures = (row: any, booking: any, refunds: OversightRefundFigures): OversightVatFigures => {
  const charged = (num(row?.vatAmount) ?? 0) + (num(row?.extraCostVatAmount) ?? 0);
  const customerVatAmount = money(Math.max(0, charged - refunds.refundedVatAmount));
  const professionalVatAmount = professionalPayoutVat(row, booking);
  return {
    customerVatAmount,
    professionalVatAmount: professionalVatAmount == null ? null : money(professionalVatAmount),
    vatDifference: professionalVatAmount == null ? null : money(customerVatAmount - professionalVatAmount),
  };
};

/**
 * Entries for paid milestones that have no Payment row (H): the charge is
 * known from the per-payment ledger (or the booking checkout), so the list
 * shows every milestone instead of only the rows that were written. The
 * entry is flagged `ledgerOnly` and carries no provider actions.
 */
export const missingMilestoneEntries = (
  booking: any,
  existingIndexes: Set<number>,
  ledger: any[],
  template: Record<string, any>,
): Record<string, any>[] => {
  const milestones: any[] = Array.isArray(booking?.milestonePayments) ? booking.milestonePayments : [];
  const entries: Record<string, any>[] = [];
  milestones.forEach((milestone, index) => {
    if (milestone?.status !== 'paid' || existingIndexes.has(index)) return;
    const intentId = String(milestone.paidStripePaymentIntentId || milestone.stripePaymentIntentId || '');
    const fromLedger = ledger.find((entry) => intentId && entry.paymentIntentId === intentId)
      || ledger.find((entry) => entry.milestoneIndex === index);
    const current = booking.payment?.milestoneIndex === index ? booking.payment : null;
    const source = fromLedger || current || {};
    entries.push({
      ...template,
      _id: `milestone:${String(booking._id)}:${index}`,
      milestoneIndex: index,
      milestoneTitle: milestone.title || null,
      ledgerOnly: true,
      status: 'completed',
      currency: source.currency || booking.payment?.currency || 'EUR',
      stripePaymentIntentId: intentId || undefined,
      amount: num(source.netAmount) ?? num(milestone.amount) ?? 0,
      netAmount: num(source.netAmount),
      vatAmount: num(source.vatAmount),
      totalWithVat: num(source.totalWithVat),
      platformCommission: num(source.platformCommission),
      professionalPayout: num(source.professionalPayout),
      refunds: [],
      transferStatus: milestone.payoutTransferId && !milestone.payoutReversedAt ? 'succeeded' : 'pending',
      transferredAt: milestone.payoutTransferredAt,
      createdAt: milestone.paidAt || template.createdAt,
    });
  });
  return entries;
};
