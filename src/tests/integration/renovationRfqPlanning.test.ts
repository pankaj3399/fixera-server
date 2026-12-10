import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Notion "Renovation RFQ" (status Test). Renovation is RFQ-only with an intake
 * meeting. The professional links three teams to durations:
 * - intake team: intake duration + intake buffer, blocked after the RFQ;
 * - planning team: the QUOTATION's preparation time, shown once accepted and
 *   paid, never blocking (several preparations may overlap);
 * - execution team: the QUOTATION's execution + buffer, only after the
 *   preparation has passed.
 * Offline planning: Fixtract plans no preparation or execution.
 */

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = testUri && /test/i.test(testUri) ? describe : describe.skip;

vi.hoisted(() => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
  process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_renovation_rfq';
});
const { notifyMock } = vi.hoisted(() => ({ notifyMock: vi.fn(async (..._args: any[]) => ({})) }));
vi.mock('../../utils/notifications/notify', () => ({ notify: notifyMock, notifyAsync: vi.fn() }));
const { intentRetrieve } = vi.hoisted(() => ({ intentRetrieve: vi.fn() }));
vi.mock('../../services/stripe', () => ({
  stripe: {
    paymentIntents: { create: vi.fn(), retrieve: intentRetrieve, cancel: vi.fn(), update: vi.fn() },
    charges: { retrieve: vi.fn() },
    balanceTransactions: { retrieve: vi.fn() },
    transfers: { create: vi.fn(), createReversal: vi.fn() },
    refunds: { create: vi.fn(), list: vi.fn(async () => ({ data: [], has_more: false })) },
    webhooks: { constructEvent: vi.fn() },
  },
  STRIPE_CONFIG: {
    environment: 'test', defaultCurrency: 'EUR', supportedCurrencies: ['EUR', 'USD', 'GBP', 'CAD', 'AUD'],
    commissionPercent: 0, webhookSecret: 'whsec_test', frontendUrl: 'http://localhost:3000',
  },
}));

import Booking from '../../models/booking';
import CalendarReservation from '../../models/calendarReservation';
import Project from '../../models/project';
import { createBooking } from '../../handlers/Booking';
import { buildScheduleUpdatePayload, ensurePaymentIntent, requestBookingReschedule, respondToBookingReschedule, setBookingSchedule } from '../../handlers/Booking/payment-integration';
import { submitProject } from '../../handlers/Project';
import { buildBookingBlockedRanges } from '../../utils/bookingBlocks';
import { buildProjectScheduleProposals, validateProjectScheduleSelection } from '../../utils/scheduleEngine';
import { loadSharedCalendarBusy } from '../../utils/support/calendarBusy';
import { getEventDef } from '../../utils/notifications/registry';
import { localizeNotificationText } from '../../i18n/notificationText';
import { bookingForViewer } from '../../utils/invoiceVisibility';
import { confirmPayment } from '../../handlers/Stripe/payment';
import { settleSucceededPaymentIntent } from '../../handlers/Stripe/webhooks';
import { runNotificationReminders } from '../../utils/notifications/runNotificationReminders';

const response = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; });
  res.json = vi.fn((body: any) => { res.body = body; return res; });
  return res;
};

const ZONE = 'Europe/Brussels';
const pro = new Types.ObjectId();
const intakeMember = new Types.ObjectId();
const planner = new Types.ObjectId();
const executor = new Types.ObjectId();
const customer = new Types.ObjectId();
const renovation = new Types.ObjectId();
const painting = new Types.ObjectId();
const location = { type: 'Point', coordinates: [4.35, 50.85], address: 'Main street 1', city: 'Brussels', country: 'BE', postalCode: '1000' };
const HOUR = 60 * 60 * 1000;

const renovationProject = (overrides: Record<string, unknown> = {}) => ({
  _id: renovation, professionalId: pro, title: 'Complete kitchen renovation in Brussels area', status: 'published',
  category: 'Renovation', service: 'Kitchen renovation', priceModel: 'rfq', timeMode: 'days',
  description: 'Kitchen renovation', media: { images: [] }, distance: { countryCode: 'BE', address: 'Main street 1', maxKmRange: 50, useCompanyAddress: false, noBorders: false },
  resources: [String(executor)], minResources: 1, minOverlapPercentage: 100,
  intakeMeeting: { enabled: true, resources: [String(intakeMember)] },
  renovationPlanning: { fixeraManaged: true, resources: [String(planner)] },
  subprojects: [{
    name: 'Kitchen', description: 'Full kitchen', pricing: { type: 'rfq', priceRange: { min: 5000, max: 20000 } },
    // The project's own durations differ from the quotation on purpose.
    preparationDuration: { value: 10, unit: 'days' },
    executionDuration: { range: { min: 5, max: 20 }, unit: 'days' },
    intakeDuration: { value: 2, unit: 'hours', buffer: 1 },
  }],
  ...overrides,
});

const submitRfq = async () => {
  const res = response();
  await createBooking({
    user: { _id: String(customer) },
    body: {
      bookingType: 'project', projectId: String(renovation), selectedSubprojectIndex: 0, timeZone: ZONE,
      rfqData: { serviceType: 'Kitchen renovation', description: 'Renovate the kitchen', answers: [] },
    },
  } as any, res, vi.fn());
  return res;
};

/** A quote booking whose accepted quotation says: 2 days preparation, 3 days execution, 1 day buffer. */
const acceptedQuoteBooking = async () => Booking.create({
  customer, professional: pro, project: renovation, bookingType: 'project', status: 'quote_accepted', selectedSubprojectIndex: 0,
  rfqData: { serviceType: 'Kitchen renovation', description: 'Quote' }, location,
  vatDecision: { action: 'standard_rate', country: 'BE', standardRate: 21, appliedRate: 21 },
  currentQuoteVersion: 1, acceptedQuoteVersion: 1,
  quoteVersions: [{
    version: 1, quotationNumber: `QT-2027-${Date.now()}-v1`, scope: 'Kitchen renovation works', description: 'Kitchen renovation',
    warrantyDuration: { value: 12, unit: 'months' }, validUntil: new Date('2027-02-01T00:00:00Z'), createdAt: new Date('2027-01-01T00:00:00Z'),
    totalAmount: 10000, currency: 'EUR',
    preparationDuration: { value: 2, unit: 'days' }, executionDuration: { value: 3, unit: 'days' }, bufferDuration: { value: 1, unit: 'days' },
  }],
  quote: { amount: 10000, currency: 'EUR' },
  milestonePayments: [{ title: 'Deposit', amount: 10000, order: 0, status: 'pending', dueCondition: 'on_start' }],
});

describeDb('Renovation RFQ: intake, preparation and execution planning (disposable Mongo)', () => {
  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // Monday 4 Jan 2027, 08:00 in Brussels.
    vi.setSystemTime(new Date('2027-01-04T07:00:00Z'));
    await mongoose.connect(testUri!, { dbName: `renovation_rfq_${process.pid}_${Date.now().toString(36)}`, autoCreate: false, autoIndex: false });
    const availability = Object.fromEntries(['monday', 'tuesday', 'wednesday', 'thursday', 'friday'].map(key => [key, { available: true, startTime: '08:00', endTime: '17:00' }]));
    const employee = (id: Types.ObjectId, name: string) => ({
      _id: id, name, email: `${name.toLowerCase()}-reno@test.example`, role: 'employee',
      employee: { companyId: String(pro), isActive: true, availabilityPreference: 'same_as_company' },
    });
    await mongoose.connection.collection('users').insertMany([
      { _id: pro, name: 'Reno Pro', email: 'reno-pro@test.example', role: 'professional', professionalStatus: 'approved',
        businessInfo: { timezone: ZONE, country: 'BE' }, companyAvailability: availability },
      employee(intakeMember, 'Ines'), employee(planner, 'Pieter'), employee(executor, 'Eddy'),
      { _id: customer, name: 'Reno Customer', email: 'reno-customer@test.example', role: 'customer', customerType: 'individual', location },
    ]);
    await mongoose.connection.collection('projects').insertMany([
      renovationProject(),
      { _id: painting, professionalId: pro, title: 'Painting', status: 'published', category: 'Painting', service: 'Painting',
        resources: [String(planner)], minResources: 1, minOverlapPercentage: 100, timeMode: 'days', distance: { countryCode: 'BE' },
        subprojects: [{ name: 'Wall', pricing: { type: 'fixed', amount: 100 }, executionDuration: { value: 1, unit: 'days' } }] },
    ]);
    await mongoose.connection.createCollection('counters');
    await CalendarReservation.createCollection();
    await CalendarReservation.createIndexes();
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    vi.useRealTimers();
  });

  beforeEach(async () => {
    await Booking.deleteMany({});
    await CalendarReservation.deleteMany({});
    await Project.collection.replaceOne({ _id: renovation }, renovationProject());
  });

  it('blocks the intake team for intake duration + intake buffer as soon as the RFQ is submitted', async () => {
    const res = await submitRfq();
    expect(res.statusCode, JSON.stringify(res.body)).toBe(201);
    const booking: any = await Booking.findById(res.body.booking._id).lean();
    expect(booking.status).toBe('rfq');
    const intake = booking.intakeSchedule;
    expect(intake.resources.map(String)).toEqual([String(intakeMember)]);
    // Never within the hour: one working day of notice. Sent Monday 08:00, so
    // the first free intake slot is Tuesday 08:00 Brussels, 2 hours, then a
    // 1 hour buffer.
    expect(new Date(intake.startDate).toISOString()).toBe('2027-01-05T07:00:00.000Z');
    expect(new Date(intake.endDate).getTime() - new Date(intake.startDate).getTime()).toBe(2 * HOUR);
    expect(new Date(intake.bufferEndDate).getTime() - new Date(intake.endDate).getTime()).toBe(1 * HOUR);

    // The intake blocks the intake team (engine, meetings, support, team calendars) ...
    const busy = await loadSharedCalendarBusy([intakeMember, planner, executor]);
    expect(busy.byUser.get(String(intakeMember))).toEqual([{ start: Date.parse('2027-01-05T07:00:00Z'), end: Date.parse('2027-01-05T10:00:00Z') }]);
    expect(busy.byUser.has(String(planner))).toBe(false);
    expect(busy.byUser.has(String(executor))).toBe(false);
    const ranges = await buildBookingBlockedRanges(intakeMember);
    expect(ranges.map((range) => range.reason)).toEqual(['intake', 'intake-buffer']);

    // ... so the next RFQ's intake starts after this intake and its buffer.
    const second = await submitRfq();
    const secondIntake: any = (await Booking.findById(second.body.booking._id).lean())!.intakeSchedule;
    expect(new Date(secondIntake.startDate).toISOString()).toBe('2027-01-05T10:00:00.000Z');

    // A rejected (cancelled) RFQ releases its intake.
    await Booking.updateOne({ _id: booking._id }, { $set: { status: 'cancelled' } });
    const after = await loadSharedCalendarBusy([intakeMember]);
    expect(after.byUser.get(String(intakeMember))).toEqual([{ start: Date.parse('2027-01-05T10:00:00Z'), end: Date.parse('2027-01-05T13:00:00Z') }]);
  });

  it('never gives two RFQs sent at the same moment the same intake slot', async () => {
    const responses = await Promise.all([submitRfq(), submitRfq(), submitRfq()]);
    for (const res of responses) expect(res.statusCode, JSON.stringify(res.body)).toBe(201);
    const intakes = (await Booking.find({ _id: { $in: responses.map((res) => res.body.booking._id) } }).lean())
      .map((booking: any) => booking.intakeSchedule)
      .sort((a: any, b: any) => new Date(a.startDate).getTime() - new Date(b.startDate).getTime());
    expect(intakes.map((intake: any) => new Date(intake.startDate).toISOString())).toEqual([
      '2027-01-05T07:00:00.000Z', '2027-01-05T10:00:00.000Z', '2027-01-05T13:00:00.000Z',
    ]);
    for (let index = 1; index < intakes.length; index += 1) {
      expect(new Date(intakes[index].startDate).getTime()).toBeGreaterThanOrEqual(new Date(intakes[index - 1].bufferEndDate).getTime());
    }
    // Each intake holds its own reservation keys (3 hours = 12 quarter-hour keys).
    expect(await CalendarReservation.countDocuments({ sourceType: 'intake' })).toBe(36);
  });

  it('frees a released intake for the next RFQ, however the RFQ was ended', async () => {
    const rfq = await submitRfq();
    // Ended with a plain update (no save hook), as the RFQ reject handler does.
    await Booking.updateOne({ _id: rfq.body.booking._id }, { $set: { status: 'cancelled' } });
    expect(await CalendarReservation.countDocuments({ sourceType: 'intake' })).toBe(12);
    const next = await submitRfq();
    const intake: any = (await Booking.findById(next.body.booking._id).lean())!.intakeSchedule;
    expect(new Date(intake.startDate).toISOString()).toBe('2027-01-05T07:00:00.000Z');
    expect(await CalendarReservation.countDocuments({ sourceType: 'intake' })).toBe(12);
    expect(await CalendarReservation.countDocuments({ sourceType: 'intake', sourceId: new Types.ObjectId(String(next.body.booking._id)) })).toBe(12);
  });

  it('tells the professional the intake time and shows it to the customer without the intake team', async () => {
    notifyMock.mockClear();
    const res = await submitRfq();
    expect(res.statusCode, JSON.stringify(res.body)).toBe(201);
    const call = notifyMock.mock.calls.find((args: any[]) => args[0]?.eventKey === 'professional.rfq_received') as any[];
    expect(call[0].context.intakeTime).toBe('2027-01-05 08:00-10:00 (Europe/Brussels)');
    const built = getEventDef('professional.rfq_received')!.build(call[0].context);
    expect(built.body).toBe('Reno Customer sent you a new quotation request. Intake meeting: 2027-01-05 08:00-10:00 (Europe/Brussels).');
    expect(localizeNotificationText(built.body, 'nl')).toBe('Reno Customer heeft je een nieuwe offerteaanvraag gestuurd. Intakegesprek: 2027-01-05 08:00-10:00 (Europe/Brussels).');
    expect(localizeNotificationText(built.body, 'fr')).toBe('Reno Customer vous a envoyé une nouvelle demande de devis. Visite sur place : 2027-01-05 08:00-10:00 (Europe/Brussels).');

    // Booking detail: the professional sees the intake team, the customer the time only.
    const stored: any = await Booking.findById(res.body.booking._id).lean();
    expect(bookingForViewer(stored, 'professional').intakeSchedule.resources.map(String)).toEqual([String(intakeMember)]);
    const customerView = bookingForViewer(stored, 'customer');
    expect(new Date(customerView.intakeSchedule.startDate).toISOString()).toBe('2027-01-05T07:00:00.000Z');
    expect(customerView.intakeSchedule.timeZone).toBe('Europe/Brussels');
    expect(customerView.intakeSchedule.resources).toBeUndefined();
  });

  it('gives every intake at least one working day of notice, also for an RFQ sent after hours or before a weekend', async () => {
    // Friday 8 Jan 2027, 18:00 Brussels: the notice day is Monday, the intake Tuesday.
    vi.setSystemTime(new Date('2027-01-08T17:00:00Z'));
    try {
      const res = await submitRfq();
      const intake: any = (await Booking.findById(res.body.booking._id).lean())!.intakeSchedule;
      expect(new Date(intake.startDate).toISOString()).toBe('2027-01-12T07:00:00.000Z');
    } finally {
      vi.setSystemTime(new Date('2027-01-04T07:00:00Z'));
    }
  });

  it('schedules the execution with the quotation durations, only after the quotation preparation has passed', async () => {
    const booking = await acceptedQuoteBooking();
    // Quotation preparation is 2 working days (Mon, Tue): Tuesday is too early ...
    const early = await buildScheduleUpdatePayload({ booking, scheduledStartDate: '2027-01-05' });
    expect(early.success).toBe(false);
    // ... Wednesday is fine, although the project itself says 10 days of preparation.
    const update = await buildScheduleUpdatePayload({ booking, scheduledStartDate: '2027-01-06' });
    expect(update.success, JSON.stringify(update)).toBe(true);
    const data = (update as any).data;
    expect(new Date(data.scheduledStartDate).toISOString()).toBe('2027-01-05T23:00:00.000Z');
    // Execution: 3 working days from the quotation (Wed-Fri), not the project's 5-20 days.
    expect(new Date(data.scheduledExecutionEndDate).toISOString().slice(0, 10)).toBe('2027-01-08');
    expect(data.scheduledBufferEndDate).toBeInstanceOf(Date);
    expect((data.assignedTeamMembers || []).map(String)).toEqual([String(executor)]);
    // Preparation for the planning team: the quotation's 2 days, from now.
    expect(data.preparationSchedule.resources.map(String)).toEqual([String(planner)]);
    expect(new Date(data.preparationSchedule.startDate).toISOString()).toBe('2027-01-04T07:00:00.000Z');
    expect(new Date(data.preparationSchedule.endDate).toISOString()).toBe('2027-01-05T23:00:00.000Z');
  });

  it("never lets a booking's own intake conflict with its own schedule", async () => {
    // The intake team doubles as the execution team, and this booking's own
    // intake takes all of Wednesday: the booking may still start Wednesday.
    await Project.collection.updateOne({ _id: renovation }, { $set: { 'intakeMeeting.resources': [String(executor)] } });
    const booking = await acceptedQuoteBooking();
    await Booking.updateOne({ _id: booking._id }, { $set: { intakeSchedule: {
      startDate: new Date('2027-01-06T07:00:00Z'), endDate: new Date('2027-01-06T15:00:00Z'), bufferEndDate: new Date('2027-01-06T16:00:00Z'), resources: [executor],
    } } });
    const res = response();
    await setBookingSchedule({ user: { _id: customer }, params: { bookingId: String(booking._id) }, body: { scheduledStartDate: '2027-01-06' } } as any, res);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);

    // Another booking's intake on that day still blocks it.
    const other = await acceptedQuoteBooking();
    const blocked = await buildScheduleUpdatePayload({ booking: other, scheduledStartDate: '2027-01-06' });
    expect(blocked.success).toBe(false);
  });

  it('shows the quoted preparation to the planning team only after the quotation is accepted AND paid, and never as blocking', async () => {
    const booking = await acceptedQuoteBooking();
    const res = response();
    await setBookingSchedule({ user: { _id: customer }, params: { bookingId: String(booking._id) }, body: { scheduledStartDate: '2027-01-06' } } as any, res);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    const stored: any = await Booking.findById(booking._id).lean();
    expect(stored.preparationSchedule.resources.map(String)).toEqual([String(planner)]);

    // Accepted but not paid: nothing on the planning team's calendar yet.
    expect(await buildBookingBlockedRanges(planner, { includePreparation: true })).toEqual([]);

    await Booking.updateOne({ _id: booking._id }, { $set: { status: 'booked' } });
    const shown = await buildBookingBlockedRanges(planner, { includePreparation: true });
    expect(shown.map((range) => [range.reason, range.startDate, range.endDate])).toEqual([
      ['preparation', '2027-01-04T07:00:00.000Z', '2027-01-05T23:00:00.000Z'],
    ]);
    // Availability and conflict checks never see it.
    expect(await buildBookingBlockedRanges(planner)).toEqual([]);
    expect((await loadSharedCalendarBusy([planner])).byUser.has(String(planner))).toBe(false);
  });

  it('carries the preparation through an accepted reschedule, and gives one to a booking that had none', async () => {
    const reschedule = async (bookingId: unknown, date: string) => {
      const request = response();
      await requestBookingReschedule({ user: { _id: pro }, params: { bookingId: String(bookingId) }, body: { scheduledStartDate: date, reason: 'Supplier delay' } } as any, request);
      expect(request.statusCode, JSON.stringify(request.body)).toBe(200);
      const answer = response();
      await respondToBookingReschedule({ user: { _id: customer }, params: { bookingId: String(bookingId) }, body: { action: 'accept' } } as any, answer);
      expect(answer.statusCode, JSON.stringify(answer.body)).toBe(200);
      return Booking.findById(bookingId).lean() as any;
    };

    // Carried: the preparation set at schedule selection survives the move.
    const booking = await acceptedQuoteBooking();
    const res = response();
    await setBookingSchedule({ user: { _id: customer }, params: { bookingId: String(booking._id) }, body: { scheduledStartDate: '2027-01-06' } } as any, res);
    expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    await Booking.updateOne({ _id: booking._id }, { $set: { status: 'booked', 'payment.status': 'completed' } });
    const moved = await reschedule(booking._id, '2027-01-13');
    expect(new Date(moved.scheduledStartDate).toISOString().slice(0, 10)).toBe('2027-01-12');
    expect(moved.preparationSchedule.resources.map(String)).toEqual([String(planner)]);
    expect(new Date(moved.preparationSchedule.endDate).toISOString()).toBe('2027-01-05T23:00:00.000Z');

    // Recomputed: a paid booking scheduled before preparation windows existed.
    const legacy = await acceptedQuoteBooking();
    const legacyRes = response();
    await setBookingSchedule({ user: { _id: customer }, params: { bookingId: String(legacy._id) }, body: { scheduledStartDate: '2027-01-20' } } as any, legacyRes);
    expect(legacyRes.statusCode, JSON.stringify(legacyRes.body)).toBe(200);
    await Booking.updateOne({ _id: legacy._id }, { $set: { status: 'booked', 'payment.status': 'completed' }, $unset: { preparationSchedule: 1 } });
    const legacyMoved = await reschedule(legacy._id, '2027-01-27');
    expect(legacyMoved.preparationSchedule.resources.map(String)).toEqual([String(planner)]);
    expect(new Date(legacyMoved.preparationSchedule.endDate).getTime()).toBeLessThanOrEqual(new Date(legacyMoved.scheduledStartDate).getTime());
    expect((await buildBookingBlockedRanges(planner, { includePreparation: true })).filter((range) => range.reason === 'preparation')).toHaveLength(2);
  });

  it('holds the execution slot before payment as a lease, never as a permanent block', async () => {
    const pick = async (bookingId: unknown, date: string) => {
      const res = response();
      await setBookingSchedule({ user: { _id: customer }, params: { bookingId: String(bookingId) }, body: { scheduledStartDate: date } } as any, res);
      return res;
    };
    const first = await acceptedQuoteBooking();
    expect((await pick(first._id, '2027-01-06')).statusCode).toBe(200);
    const held: any = await Booking.findById(first._id).lean();
    expect(new Date(held.scheduleHoldExpiresAt).toISOString()).toBe('2027-01-04T08:00:00.000Z');
    const rows = await CalendarReservation.find({ sourceType: 'booking', sourceId: first._id }).lean();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row: any) => new Date(row.expiresAt).toISOString() === '2027-01-04T08:00:00.000Z')).toBe(true);

    // While the customer pays, nobody else gets the slot.
    const second = await acceptedQuoteBooking();
    expect((await pick(second._id, '2027-01-06')).statusCode).not.toBe(200);
    expect((await buildBookingBlockedRanges(executor)).length).toBeGreaterThan(0);

    vi.setSystemTime(new Date('2027-01-04T08:01:00Z'));
    try {
      // Unpaid after the lease: the slot is free again for everyone.
      expect(await buildBookingBlockedRanges(executor)).toEqual([]);
      const taken = await pick(second._id, '2027-01-06');
      expect(taken.statusCode, JSON.stringify(taken.body)).toBe(200);
      expect(await CalendarReservation.countDocuments({ sourceType: 'booking', sourceId: first._id })).toBe(0);

      // The first customer comes back to pay: the slot is gone, pick another date.
      const payment = response();
      await ensurePaymentIntent({ user: { _id: customer }, params: { bookingId: String(first._id) }, body: {} } as any, payment);
      expect(payment.statusCode).toBe(409);
      expect(payment.body.error.code).toBe('SCHEDULE_HOLD_EXPIRED');

      // A paid booking blocks for good, whatever its old lease said.
      await Booking.updateOne({ _id: second._id }, { $set: { status: 'booked', scheduleHoldExpiresAt: new Date('2027-01-04T07:30:00Z') } });
      expect((await buildBookingBlockedRanges(executor)).length).toBeGreaterThan(0);
      expect((await pick(first._id, '2027-01-06')).statusCode).not.toBe(200);
    } finally {
      vi.setSystemTime(new Date('2027-01-04T07:00:00Z'));
    }
  });

  it('re-checks the start date when the payment lands after the hold expired', async () => {
    const pick = async (bookingId: unknown, date: string) => {
      const res = response();
      await setBookingSchedule({ user: { _id: customer }, params: { bookingId: String(bookingId) }, body: { scheduledStartDate: date } } as any, res);
      expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
    };
    const withPendingPayment = async (bookingId: unknown, intentId: string) => {
      await Booking.updateOne({ _id: bookingId }, { $set: { payment: {
        status: 'pending', stripePaymentIntentId: intentId, amount: 10000, totalWithVat: 12100, currency: 'EUR', milestoneIndex: 0,
      } } });
    };
    const succeeded = (intentId: string, bookingId: unknown) => ({
      id: intentId, status: 'succeeded', amount: 1210000, currency: 'eur', latest_charge: `ch_${intentId}`,
      metadata: { bookingId: String(bookingId), milestoneIndex: '0' },
    });
    const rowsOf = (bookingId: unknown) => CalendarReservation.find({ sourceType: 'booking', sourceId: bookingId }).lean();
    notifyMock.mockClear();

    // 1. Taken meanwhile (webhook path): keep the payment, never double-book.
    const late = await acceptedQuoteBooking();
    await pick(late._id, '2027-01-06');
    await withPendingPayment(late._id, 'pi_late');
    vi.setSystemTime(new Date('2027-01-04T08:01:00Z'));
    try {
      const other = await acceptedQuoteBooking();
      await pick(other._id, '2027-01-06');
      await settleSucceededPaymentIntent(succeeded('pi_late', late._id) as any);

      const paid: any = await Booking.findById(late._id).lean();
      expect(paid.status).toBe('booked');
      expect(paid.payment.status).toBe('authorized');
      expect(paid.needsNewStartDate).toBe(true);
      expect(paid.scheduleHoldExpiresAt).toBeUndefined();
      expect(await rowsOf(late._id)).toHaveLength(0);
      expect((await rowsOf(other._id)).length).toBeGreaterThan(0);
      // Only the other booking blocks the executor on those days.
      const blocks = await buildBookingBlockedRanges(executor);
      expect(blocks.length).toBeGreaterThan(0);
      expect(blocks.every((block: any) => String(block.bookingId) === String(other._id))).toBe(true);
      const sent = notifyMock.mock.calls.map(([args]: any[]) => `${args.eventKey}:${args.userId}`);
      expect(sent).toEqual(expect.arrayContaining([
        `customer.booking_needs_new_date:${String(customer)}`,
        `professional.booking_needs_new_date:${String(pro)}`,
      ]));
      for (const key of ['customer.booking_needs_new_date', 'professional.booking_needs_new_date']) {
        const built = getEventDef(key)!.build({ bookingId: String(late._id) });
        expect(localizeNotificationText(built.body, 'nl')).not.toBe(built.body);
        expect(localizeNotificationText(built.body, 'fr')).not.toBe(built.body);
      }

      // The professional proposes a new date, the customer accepts: the flag goes.
      const request = response();
      await requestBookingReschedule({ user: { _id: pro }, params: { bookingId: String(late._id) }, body: { scheduledStartDate: '2027-01-20', reason: 'Supplier delay' } } as any, request);
      expect(request.statusCode, JSON.stringify(request.body)).toBe(200);
      const answer = response();
      await respondToBookingReschedule({ user: { _id: customer }, params: { bookingId: String(late._id) }, body: { action: 'accept' } } as any, answer);
      expect(answer.statusCode, JSON.stringify(answer.body)).toBe(200);
      const moved: any = await Booking.findById(late._id).lean();
      expect(moved.needsNewStartDate).toBeUndefined();
      expect((await rowsOf(late._id)).length).toBeGreaterThan(0);

      // 2. Still free (confirm path): claim the dates again, for good.
      const free = await acceptedQuoteBooking();
      await pick(free._id, '2027-01-27');
      await withPendingPayment(free._id, 'pi_free');
      vi.setSystemTime(new Date('2027-01-04T09:02:00Z'));
      intentRetrieve.mockResolvedValue(succeeded('pi_free', free._id));
      const confirmed = response();
      await confirmPayment({ user: { _id: customer }, body: { bookingId: String(free._id), paymentIntentId: 'pi_free' } } as any, confirmed);
      expect(confirmed.statusCode, JSON.stringify(confirmed.body)).toBe(200);
      const kept: any = await Booking.findById(free._id).lean();
      expect(kept.status).toBe('booked');
      expect(kept.needsNewStartDate).toBeUndefined();
      expect(kept.scheduleHoldExpiresAt).toBeUndefined();
      const keptRows = await rowsOf(free._id);
      expect(keptRows.length).toBeGreaterThan(0);
      expect(keptRows.every((row: any) => !row.expiresAt)).toBe(true);
    } finally {
      vi.setSystemTime(new Date('2027-01-04T07:00:00Z'));
    }
  });

  it('sends no start-date reminder for dates a paid booking lost, until a new date is accepted', async () => {
    const pastStart = { scheduledStartDate: new Date('2026-12-28T23:00:00Z'), scheduledExecutionEndDate: new Date('2026-12-31T16:00:00Z') };
    const lost = await acceptedQuoteBooking();
    const kept = await acceptedQuoteBooking();
    await Booking.updateMany({ _id: { $in: [lost._id, kept._id] } }, { $set: { status: 'booked', ...pastStart } });
    await Booking.updateOne({ _id: lost._id }, { $set: { needsNewStartDate: true } });
    notifyMock.mockClear();
    await runNotificationReminders();
    const reminded = notifyMock.mock.calls
      .map(([args]: any[]) => args)
      .filter((args: any) => args.eventKey === 'professional.booking_not_started_reminder')
      .map((args: any) => args.entityId);
    expect(reminded).toEqual([String(kept._id)]);
    expect((await Booking.findById(lost._id).lean() as any).notificationReminders?.notStartedCount ?? 0).toBe(0);
  });

  it('lets preparations overlap and keeps the planning team bookable during a preparation', async () => {
    const baseline = await buildProjectScheduleProposals(String(painting), 0);
    for (let index = 0; index < 2; index += 1) {
      await Booking.create({
        customer, professional: pro, project: renovation, bookingType: 'project', status: 'booked',
        rfqData: { serviceType: 'Kitchen renovation', description: `Prep ${index}` }, location,
        vatDecision: { action: 'standard_rate', country: 'BE', standardRate: 21, appliedRate: 21 },
        quote: { amount: 10000, currency: 'EUR' },
        preparationSchedule: { startDate: new Date('2027-01-04T07:00:00Z'), endDate: new Date('2027-01-08T16:00:00Z'), resources: [planner] },
      });
    }
    const shown = await buildBookingBlockedRanges(planner, { includePreparation: true });
    expect(shown.filter((range) => range.reason === 'preparation')).toHaveLength(2);

    // The planner (sole resource of a painting project) is still bookable on
    // every day of both preparations.
    const proposals = await buildProjectScheduleProposals(String(painting), 0);
    expect(proposals?.earliestBookableDate).toBe(baseline?.earliestBookableDate);
    const validation = await validateProjectScheduleSelection({ projectId: String(painting), subprojectIndex: 0, startDate: '2027-01-05' });
    expect(validation.valid, (validation as any).reason).toBe(true);
  });

  it('keeps planning a legacy project whose fixeraManaged is the old default false (no explicit mode)', async () => {
    // Saved before the planning choice existed: the model stored fixeraManaged
    // false by default, and the engine planned it anyway. Nothing flips.
    await Project.collection.updateOne({ _id: renovation }, { $set: { renovationPlanning: { fixeraManaged: false, resources: [String(planner)] } } });
    const booking = await acceptedQuoteBooking();
    const update = await buildScheduleUpdatePayload({ booking, scheduledStartDate: '2027-01-06' });
    expect(update.success, JSON.stringify(update)).toBe(true);
    const data = (update as any).data;
    expect(new Date(data.scheduledExecutionEndDate).toISOString().slice(0, 10)).toBe('2027-01-08');
    expect((data.assignedTeamMembers || []).map(String)).toEqual([String(executor)]);
    expect(data.preparationSchedule.resources.map(String)).toEqual([String(planner)]);
  });

  it('offline planning: the intake is still planned, but Fixtract plans no preparation or execution', async () => {
    await Project.collection.updateOne({ _id: renovation }, { $set: { 'renovationPlanning.fixeraManaged': false, 'renovationPlanning.mode': 'offline' } });
    const rfq = await submitRfq();
    expect(rfq.statusCode, JSON.stringify(rfq.body)).toBe(201);
    expect((await Booking.findById(rfq.body.booking._id).lean() as any).intakeSchedule.resources.map(String)).toEqual([String(intakeMember)]);

    const booking = await acceptedQuoteBooking();
    const update = await buildScheduleUpdatePayload({ booking, scheduledStartDate: '2027-01-06' });
    expect(update.success).toBe(true);
    const data = (update as any).data;
    expect(data.scheduledStartDate).toBeInstanceOf(Date);
    expect(data.scheduledExecutionEndDate).toBeUndefined();
    expect(data.scheduledBufferEndDate).toBeUndefined();
    expect(data.preparationSchedule).toBeUndefined();
  });

  it('refuses to submit a renovation project that is not RFQ-only or has no intake team', async () => {
    const draft = new Types.ObjectId();
    await mongoose.connection.collection('projects').insertOne(renovationProject({
      _id: draft, status: 'draft', customerPresence: 'available',
      description: 'A complete kitchen renovation with demolition, plumbing, electricity, tiling and the installation of new cabinets.',
      intakeMeeting: { enabled: true, resources: [] },
      subprojects: [{ name: 'Kitchen', description: 'Full kitchen', pricing: { type: 'fixed', amount: 9000 }, executionDuration: { value: 5, unit: 'days' } }],
    }));
    const res = response();
    await submitProject({ params: { id: String(draft) }, user: { id: String(pro), _id: pro } } as any, res);
    expect(res.statusCode).toBe(400);
    const messages = (res.body?.qualityChecks || []).map((check: any) => check.message);
    // The message says exactly what to change.
    expect(messages).toContain('Renovation is quote-only: in step 2, set the pricing of every package to RFQ (Request for Quote), then submit again.');
    expect(messages).toContain('Renovation needs an intake team: in step 1, under Intake Meeting, select at least one team member, then submit again.');
  });

  it('leaves a published renovation project that predates the rule bookable and searchable', async () => {
    // Published before the rule: fixed pricing and no intake team.
    await Project.collection.replaceOne({ _id: renovation }, renovationProject({
      title: 'Legacy fixed price kitchen renovation project',
      intakeMeeting: { enabled: false, resources: [] },
      subprojects: [{ name: 'Kitchen', description: 'Full kitchen', pricing: { type: 'fixed', amount: 9000 }, executionDuration: { value: 2, unit: 'days' } }],
    }));
    const { search } = await import('../../handlers/Search');
    const found: any = response();
    await search({ query: { type: 'projects', q: 'Legacy fixed price kitchen', limit: '20' } } as any, found);
    expect((found.body?.results || []).map((project: any) => project.title)).toContain('Legacy fixed price kitchen renovation project');
    const proposals = await buildProjectScheduleProposals(String(renovation), 0);
    expect(proposals?.earliestProposal).toBeTruthy();
    const validation = await validateProjectScheduleSelection({ projectId: String(renovation), subprojectIndex: 0, startDate: '2027-01-06' });
    expect(validation.valid, (validation as any).reason).toBe(true);
  });
});
