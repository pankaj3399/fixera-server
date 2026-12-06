import { beforeEach, describe, expect, it, vi } from 'vitest';

// CodeRabbit round 5 (PR #262): completion must read the milestones after its
// own reconciliation even when that run changed nothing (another one may have
// reopened a milestone after this request loaded the booking), and must not
// claim the team was notified about an unverified milestone payment.
const mocks = vi.hoisted(() => ({
  bookingFindById: vi.fn(),
  bookingFindOneAndUpdate: vi.fn(),
  reconcile: vi.fn(),
}));

vi.mock('../../../models/booking', () => ({ default: {
  findById: mocks.bookingFindById,
  findOneAndUpdate: mocks.bookingFindOneAndUpdate,
} }));
vi.mock('../../../utils/milestonePaymentReconcile', () => ({ reconcileMilestonePayments: mocks.reconcile }));
vi.mock('../../../services/stripe', () => ({
  stripe: { paymentIntents: { retrieve: vi.fn() } },
  STRIPE_CONFIG: { environment: 'test', supportedCurrencies: ['EUR'], defaultCurrency: 'EUR', commissionPercent: 0 },
}));
vi.mock('../../../handlers/Stripe/payment', () => ({ captureAndTransferPayment: vi.fn() }));

import { customerConfirmCompletion } from '../../../handlers/Booking/completion';

const CUSTOMER_ID = 'customer-1';

const booking = (secondMilestoneStatus: string) => ({
  _id: 'booking-1',
  customer: CUSTOMER_ID,
  status: 'professional_completed',
  extraCostTotal: 0,
  milestonePayments: [
    { title: 'Deposit', amount: 100, status: 'paid' },
    { title: 'Phase 2', amount: 200, status: secondMilestoneStatus },
  ],
  payment: { status: 'authorized' },
});

const response = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; });
  res.json = vi.fn((body: any) => { res.body = body; return res; });
  return res;
};

describe('customerConfirmCompletion after milestone reconciliation (CodeRabbit round 5)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('reloads the booking even when its reconciliation changed nothing', async () => {
    // Loaded with both milestones paid; another reconciliation reopened
    // Phase 2 before this one ran, so this run reports no change.
    mocks.bookingFindById
      .mockResolvedValueOnce(booking('paid'))
      .mockResolvedValue(booking('pending'));
    mocks.reconcile.mockResolvedValue({ recorded: [], reopened: [], unresolved: [], currentIntentSettled: false });
    const res = response();
    await customerConfirmCompletion({ params: { bookingId: 'booking-1' }, user: { _id: CUSTOMER_ID } } as any, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.error.code).toBe('MILESTONES_UNPAID');
    expect(mocks.bookingFindOneAndUpdate).not.toHaveBeenCalled();
  });

  it('does not claim the team was notified about an unverified milestone payment', async () => {
    mocks.bookingFindById.mockResolvedValue(booking('paid'));
    mocks.reconcile.mockResolvedValue({ recorded: [], reopened: [], unresolved: [1], currentIntentSettled: false });
    const res = response();
    await customerConfirmCompletion({ params: { bookingId: 'booking-1' }, user: { _id: CUSTOMER_ID } } as any, res);
    expect(res.statusCode).toBe(409);
    expect(res.body.error.code).toBe('MILESTONE_PAYMENT_UNRECORDED');
    expect(res.body.error.message).not.toMatch(/notified/i);
  });

  it('guards the completion write against a milestone reopened after the check', async () => {
    mocks.bookingFindById.mockResolvedValue(booking('paid'));
    mocks.reconcile.mockResolvedValue({ recorded: [], reopened: [], unresolved: [], currentIntentSettled: false });
    // The write finds nothing: a milestone was reopened in between.
    mocks.bookingFindOneAndUpdate.mockResolvedValue(null);
    const reopened = { ...booking('pending'), select: undefined };
    mocks.bookingFindById
      .mockResolvedValueOnce(booking('paid'))
      .mockResolvedValueOnce(booking('paid'))
      .mockReturnValue({ select: async () => reopened });
    const res = response();
    await customerConfirmCompletion({ params: { bookingId: 'booking-1' }, user: { _id: CUSTOMER_ID } } as any, res);
    const [filter] = mocks.bookingFindOneAndUpdate.mock.calls[0];
    expect(filter.milestonePayments).toEqual({ $not: { $elemMatch: { status: { $ne: 'paid' }, amount: { $gt: 0 } } } });
    expect(res.statusCode).toBe(400);
    expect(res.body.error.code).toBe('MILESTONES_UNPAID');
  });
});
