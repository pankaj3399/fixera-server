import { beforeEach, describe, expect, it, vi } from 'vitest';

// CodeRabbit round 5 (PR #262): payment reconciliation access for a project
// booking's assigned professional, and the payment-page payload of a checkout
// promoted to its booking during the request.
const mocks = vi.hoisted(() => ({
  bookingFindById: vi.fn(),
  projectFindById: vi.fn(),
  findOpenCheckout: vi.fn(),
  populateCheckout: vi.fn(),
  reconcile: vi.fn(),
}));

vi.mock('../../../models/booking', () => ({ default: { findById: mocks.bookingFindById } }));
vi.mock('../../../models/project', () => ({ default: { findById: mocks.projectFindById } }));
vi.mock('../../../utils/checkoutSession', () => ({
  findOpenCheckoutForCustomer: mocks.findOpenCheckout,
  populateCheckoutBooking: mocks.populateCheckout,
  hydrateCheckoutBooking: vi.fn(),
}));
vi.mock('../../../utils/milestonePaymentReconcile', () => ({ reconcileMilestonePayments: mocks.reconcile }));
vi.mock('../../../utils/customerPriceView', () => ({ bookingWithCustomerProjectPrices: async (booking: any) => booking }));
vi.mock('../../../utils/invoiceVisibility', () => ({ bookingForViewer: (booking: any) => booking }));
vi.mock('../../../services/stripe', () => ({
  stripe: { paymentIntents: { retrieve: vi.fn(), cancel: vi.fn() } },
  STRIPE_CONFIG: { supportedCurrencies: ['EUR'], defaultCurrency: 'EUR', environment: 'test', commissionPercent: 0 },
}));

import { paymentPageBooking, reconcileBookingPayments } from '../../../handlers/Booking/payment-integration';

const BOOKING_ID = '64b7f0c2a1b2c3d4e5f60718';
const CUSTOMER_ID = '64b7f0c2a1b2c3d4e5f60001';
const PRO_ID = '64b7f0c2a1b2c3d4e5f60002';

const response = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; });
  res.json = vi.fn((body: any) => { res.body = body; return res; });
  return res;
};

/** A thenable query that supports the chained calls the handlers use. */
const query = (doc: any) => {
  const q: any = {};
  q.select = vi.fn(() => q);
  q.populate = vi.fn(() => q);
  q.lean = vi.fn(() => Promise.resolve(doc));
  q.then = (resolve: any, reject: any) => Promise.resolve(doc).then(resolve, reject);
  return q;
};

describe('reconcileBookingPayments access (CodeRabbit round 5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.reconcile.mockResolvedValue({ recorded: [], reopened: [], unresolved: [], currentIntentSettled: false });
  });

  it('lets the project-assigned professional of a project booking reconcile', async () => {
    mocks.bookingFindById.mockReturnValue(query({ _id: BOOKING_ID, customer: CUSTOMER_ID, project: 'project-1' }));
    mocks.projectFindById.mockReturnValue(query({ professionalId: PRO_ID }));
    const res = response();
    await reconcileBookingPayments({ params: { bookingId: BOOKING_ID }, user: { _id: PRO_ID, role: 'professional' } } as any, res);
    // Before: 403, the handler only compared booking.professional.
    expect(res.statusCode).toBe(200);
    expect(mocks.reconcile).toHaveBeenCalledWith(BOOKING_ID);
  });

  it('still denies an unrelated professional', async () => {
    mocks.bookingFindById.mockReturnValue(query({ _id: BOOKING_ID, customer: CUSTOMER_ID, project: 'project-1' }));
    mocks.projectFindById.mockReturnValue(query({ professionalId: PRO_ID }));
    const res = response();
    await reconcileBookingPayments({ params: { bookingId: BOOKING_ID }, user: { _id: '64b7f0c2a1b2c3d4e5f60999', role: 'professional' } } as any, res);
    expect(res.statusCode).toBe(403);
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });

  it('uses the booking professional first', async () => {
    mocks.bookingFindById.mockReturnValue(query({ _id: BOOKING_ID, customer: CUSTOMER_ID, professional: PRO_ID, project: 'project-1' }));
    const res = response();
    await reconcileBookingPayments({ params: { bookingId: BOOKING_ID }, user: { _id: PRO_ID, role: 'professional' } } as any, res);
    expect(res.statusCode).toBe(200);
    expect(mocks.projectFindById).not.toHaveBeenCalled();
  });
});

describe('paymentPageBooking (CodeRabbit round 5)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns the promoted booking, not the stale checkout snapshot, once the checkout is no longer open', async () => {
    mocks.findOpenCheckout.mockResolvedValue(null);
    const promoted = { _id: BOOKING_ID, customer: { _id: CUSTOMER_ID }, status: 'booked', payment: { status: 'authorized' } };
    mocks.bookingFindById.mockReturnValue(query(promoted));
    const snapshot = { _id: BOOKING_ID, customer: CUSTOMER_ID, status: 'payment_pending', payment: { status: 'pending' } };
    const booking: any = await paymentPageBooking(BOOKING_ID, CUSTOMER_ID, snapshot, true);
    expect(booking).toMatchObject({ status: 'booked', payment: { status: 'authorized' } });
  });

  it('never returns another customer\'s booking', async () => {
    mocks.findOpenCheckout.mockResolvedValue(null);
    mocks.bookingFindById.mockReturnValue(query({ _id: BOOKING_ID, customer: { _id: '64b7f0c2a1b2c3d4e5f60777' }, status: 'booked' }));
    const snapshot = { _id: BOOKING_ID, customer: CUSTOMER_ID, status: 'payment_pending' };
    const booking: any = await paymentPageBooking(BOOKING_ID, CUSTOMER_ID, snapshot, true);
    expect(booking.status).toBe('payment_pending');
  });
});
