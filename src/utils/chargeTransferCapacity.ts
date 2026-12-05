import { stripe } from '../services/stripe';

/**
 * QA1 F1 (round 5): a transfer tied to a charge (`source_transaction`) may not
 * exceed what is LEFT of that charge in the settlement currency. Refunds of
 * the charge reduce it, so the original settled amount (the charge's balance
 * transaction) is not enough to decide whether the transfer fits.
 */

/** Converted minor amounts are rounded down: a cent may never go over. */
export const floorMinorAmount = (value: number): number => Math.floor(value + 1e-6);

const isLiveRefund = (refund: any): boolean => !['failed', 'canceled'].includes(String(refund?.status));

/**
 * Settlement-currency minor units already refunded from a charge. Taken from
 * each refund's own balance transaction when Stripe has one; otherwise the
 * refund is converted at the charge's settlement rate, rounded UP so the
 * capacity can only be under-estimated. The larger of the two estimates wins.
 */
export const refundedSettlementAmount = async (charge: any, settledAmount: number): Promise<number> => {
  const refundedCharge = Number(charge?.amount_refunded) || 0;
  if (!(refundedCharge > 0) || !(settledAmount > 0)) return 0;
  const chargeAmount = Number(charge?.amount) || 0;
  const toSettlement = (amount: number) => (chargeAmount > 0
    ? Math.ceil(amount * settledAmount / chargeAmount - 1e-6)
    : settledAmount);
  const proportional = toSettlement(refundedCharge);
  let fromRefunds = 0;
  try {
    let after: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const list: any = await stripe.refunds.list({
        charge: String(charge.id),
        limit: 100,
        expand: ['data.balance_transaction'],
        ...(after ? { starting_after: after } : {}),
      } as any);
      for (const refund of list?.data || []) {
        if (!isLiveRefund(refund)) continue;
        const balance = refund?.balance_transaction;
        fromRefunds += balance && typeof balance === 'object' && typeof balance.amount === 'number'
          ? Math.abs(balance.amount)
          : toSettlement(Number(refund?.amount) || 0);
      }
      if (!list?.has_more || !list.data?.length) break;
      after = list.data[list.data.length - 1].id;
    }
  } catch (error: any) {
    console.error(`[PAYOUT] Refund history of charge ${charge?.id} is unavailable; using the charge's refunded amount:`, error?.message || error);
  }
  return Math.min(settledAmount, Math.max(proportional, fromRefunds));
};

/** What is left of a settled charge for transfers, after its refunds. */
export const chargeTransferCapacity = async (charge: any, settledAmount: number): Promise<number> =>
  Math.max(0, settledAmount - await refundedSettlementAmount(charge, settledAmount));
