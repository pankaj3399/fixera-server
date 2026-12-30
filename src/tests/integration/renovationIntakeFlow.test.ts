import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Notion "Renovation RFQ" 1b/1c (client test Dec 17): the customer picks the
 * intake slot in the RFQ wizard, free for the whole intake team; the
 * professional then accepts the intake, declines it and goes straight to a
 * quotation, or rejects the RFQ. An accepted intake can be cancelled or moved
 * and, once it starts, the professional gets the quotation request.
 */

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = testUri && /test/i.test(testUri) ? describe : describe.skip;

vi.hoisted(() => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
  process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_renovation_intake';
});
const { notifyMock } = vi.hoisted(() => ({ notifyMock: vi.fn(async (..._args: any[]) => ({ notificationId: 'n1' })) }));
vi.mock('../../utils/notifications/notify', () => ({ notify: notifyMock, notifyAsync: vi.fn() }));
vi.mock('../../services/stripe', () => ({
  stripe: {
    paymentIntents: { create: vi.fn(), retrieve: vi.fn(), cancel: vi.fn(), update: vi.fn() },
    charges: { retrieve: vi.fn() },
    balanceTransactions: { retrieve: vi.fn() },
    transfers: { create: vi.fn(), createReversal: vi.fn() },
    refunds: { create: vi.fn(), list: vi.fn(async () => ({ data: [], has_more: false })) },
    webhooks: { constructEvent: vi.fn() },
  },
  STRIPE_CONFIG: {
    environment: 'test', defaultCurrency: 'EUR', supportedCurrencies: ['EUR'],
    commissionPercent: 0, webhookSecret: 'whsec_test', frontendUrl: 'http://localhost:3000',
  },
}));

import Booking from '../../models/booking';
import CalendarReservation from '../../models/calendarReservation';
import Project from '../../models/project';
import { createBooking } from '../../handlers/Booking';
import {
  cancelIntake,
  getBookingIntakeSlots,
  requestIntakeReschedule,
  respondToIntakeRequest,
  respondToIntakeReschedule,
} from '../../handlers/Booking/renovationIntake';
import { getProjectIntakeSlots } from '../../handlers/Project';
import { respondToRFQ } from '../../handlers/Quotation';
import { loadSharedCalendarBusy } from '../../utils/support/calendarBusy';
import { buildBookingBlockedRanges } from '../../utils/bookingBlocks';
import { REQUEST_SWEEP_INTERVAL_MS, resetIntakeStartRequestSweep, runRenovationIntakeStartSweep, sweepIntakeStartsOnRequest } from '../../utils/renovationIntakeStart';
import { runRfqDeadlineCheck } from '../../utils/rfqDeadlineCheck';
import { getEventDef } from '../../utils/notifications/registry';
import { localizeNotificationText } from '../../i18n/notificationText';

const response = () => {
  const res: any = { statusCode: 200, body: undefined };
  res.status = vi.fn((code: number) => { res.statusCode = code; return res; });
  res.json = vi.fn((body: any) => { res.body = body; return res; });
  return res;
};

const ZONE = 'Europe/Brussels';
const pro = new Types.ObjectId();
const inez = new Types.ObjectId();
const ivo = new Types.ObjectId();
const executor = new Types.ObjectId();
const customer = new Types.ObjectId();
const renovation = new Types.ObjectId();
const painting = new Types.ObjectId();
const location = { type: 'Point', coordinates: [4.35, 50.85], address: 'Main street 1', city: 'Brussels', country: 'BE', postalCode: '1000' };
const HOUR = 60 * 60 * 1000;
// Monday 4 Jan 2027, 08:00 in Brussels.
const NOW = new Date('2027-01-04T07:00:00Z');

const renovationProject = () => ({
  _id: renovation, professionalId: pro, title: 'Kitchen renovation', status: 'published',
  category: 'Renovation', service: 'Kitchen renovation', priceModel: 'rfq', timeMode: 'days',
  description: 'Kitchen renovation', media: { images: [] }, distance: { countryCode: 'BE', address: 'Main street 1', maxKmRange: 50, useCompanyAddress: false, noBorders: false },
  resources: [String(executor)], minResources: 1, minOverlapPercentage: 100,
  // Two intake team members: a slot is free only when both are.
  intakeMeeting: { enabled: true, resources: [String(inez), String(ivo)] },
  renovationPlanning: { fixeraManaged: true, resources: [] },
  subprojects: [{
    name: 'Kitchen', description: 'Full kitchen', pricing: { type: 'rfq' },
    executionDuration: { range: { min: 5, max: 20 }, unit: 'days' },
    intakeDuration: { value: 2, unit: 'hours', buffer: 1 },
  }],
});

const submitRfq = async (intakeSlot?: { date: string; startTime?: string }) => {
  const res = response();
  await createBooking({
    user: { _id: String(customer) },
    body: {
      bookingType: 'project', projectId: String(renovation), selectedSubprojectIndex: 0, timeZone: ZONE,
      rfqData: { serviceType: 'Kitchen renovation', description: 'Renovate the kitchen', answers: [] },
      ...(intakeSlot ? { intakeSlot } : {}),
    },
  } as any, res, vi.fn());
  return res;
};

const call = async (handler: (req: any, res: any) => Promise<unknown>, user: Types.ObjectId, bookingId: unknown, body: Record<string, unknown> = {}, query: Record<string, unknown> = {}) => {
  const res = response();
  await handler({ user: { _id: user }, params: { bookingId: String(bookingId) }, body, query } as any, res);
  return res;
};

const rfqWithIntake = async (startTime = '08:00', date = '2027-01-05') => {
  const res = await submitRfq({ date, startTime });
  expect(res.statusCode, JSON.stringify(res.body)).toBe(201);
  return String(res.body.booking._id);
};

const stored = async (bookingId: string): Promise<any> => Booking.findById(bookingId).lean();
const sent = () => notifyMock.mock.calls.map(([args]: any[]) => args);
const intakeKeys = (bookingId?: string) => CalendarReservation.countDocuments({
  sourceType: 'intake', ...(bookingId ? { sourceId: new Types.ObjectId(bookingId) } : {}),
});

describeDb('Renovation RFQ intake: slot picking and professional actions (disposable Mongo)', () => {
  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    await mongoose.connect(testUri!, { dbName: `renovation_intake_${process.pid}_${Date.now().toString(36)}`, autoCreate: false, autoIndex: false });
    const availability = Object.fromEntries(['monday', 'tuesday', 'wednesday', 'thursday', 'friday'].map(key => [key, { available: true, startTime: '08:00', endTime: '17:00' }]));
    const employee = (id: Types.ObjectId, name: string, extra: Record<string, unknown> = {}) => ({
      _id: id, name, email: `${name.toLowerCase()}-intake@test.example`, role: 'employee',
      employee: { companyId: String(pro), isActive: true, availabilityPreference: 'same_as_company' }, ...extra,
    });
    await mongoose.connection.collection('users').insertMany([
      { _id: pro, name: 'Reno Pro', username: 'renopro', email: 'intake-pro@test.example', role: 'professional', professionalStatus: 'approved',
        businessInfo: { timezone: ZONE, country: 'BE' }, companyAvailability: availability },
      // Ivo is away Tuesday 12:00-17:00 Brussels: no intake then, although Inez is free.
      employee(inez, 'Inez'),
      employee(ivo, 'Ivo', { blockedRanges: [{ startDate: new Date('2027-01-05T11:00:00Z'), endDate: new Date('2027-01-05T16:00:00Z'), reason: 'Away' }] }),
      employee(executor, 'Eddy'),
      { _id: customer, name: 'Reno Customer', email: 'intake-customer@test.example', role: 'customer', customerType: 'individual', location },
    ]);
    await mongoose.connection.collection('projects').insertMany([
      renovationProject(),
      { _id: painting, professionalId: pro, title: 'Painting', status: 'published', category: 'Painting', service: 'Painting',
        resources: [String(executor)], minResources: 1, minOverlapPercentage: 100, timeMode: 'days', distance: { countryCode: 'BE' },
        subprojects: [{ name: 'Wall', pricing: { type: 'rfq' }, executionDuration: { value: 1, unit: 'days' } }] },
    ]);
    await mongoose.connection.createCollection('counters');
    await CalendarReservation.createCollection();
    await CalendarReservation.createIndexes();
  });

  afterAll(async () => {
    await mongoose.connection.db!.dropDatabase();
    await mongoose.disconnect();
    vi.useRealTimers();
  });

  beforeEach(async () => {
    vi.setSystemTime(NOW);
    notifyMock.mockClear();
    await Booking.deleteMany({});
    await CalendarReservation.deleteMany({});
    await Project.collection.replaceOne({ _id: renovation }, renovationProject());
  });

  describe('1b: intake slots in the RFQ wizard', () => {
    it('lists the slots in which the whole intake team is free, after the lead time', async () => {
      const res = response();
      await getProjectIntakeSlots({ params: { id: String(renovation) }, query: { subprojectIndex: '0', days: '3' } } as any, res);
      expect(res.statusCode).toBe(200);
      expect(res.body).toMatchObject({ success: true, hasIntake: true, mode: 'hours', timeZone: ZONE, duration: { value: 2, unit: 'hours' } });
      // Monday is the notice day; Tuesday and Wednesday are listed.
      expect(res.body.days.map((day: any) => day.date)).toEqual(['2027-01-05', '2027-01-06']);
      const tuesday = res.body.days[0].slots.map((slot: any) => slot.startTime);
      // 2 hours + 1 hour buffer inside 08:00-17:00, and Ivo is away from 12:00.
      expect(tuesday).toEqual(['08:00', '08:30', '09:00']);
      expect(res.body.days[1].slots.map((slot: any) => slot.startTime)).toContain('14:00');
      expect(res.body.days[0].slots[0]).toEqual({ startTime: '08:00', startDate: '2027-01-05T07:00:00.000Z', endDate: '2027-01-05T09:00:00.000Z' });
    });

    it('leaves non-renovation RFQs without an intake', async () => {
      const res = response();
      await getProjectIntakeSlots({ params: { id: String(painting) }, query: {} } as any, res);
      expect(res.body).toEqual({ success: true, hasIntake: false });
      const rfq = response();
      await createBooking({
        user: { _id: String(customer) },
        body: { bookingType: 'project', projectId: String(painting), selectedSubprojectIndex: 0, rfqData: { serviceType: 'Painting', description: 'Walls', answers: [] } },
      } as any, rfq, vi.fn());
      expect(rfq.statusCode, JSON.stringify(rfq.body)).toBe(201);
      expect((await stored(rfq.body.booking._id)).intakeSchedule).toBeUndefined();
      expect(sent().map((args) => args.eventKey)).toContain('professional.rfq_received');
    });

    it('refuses a renovation RFQ without a picked intake slot, or with a slot that is not free', async () => {
      const missing = await submitRfq();
      expect(missing.statusCode).toBe(400);
      expect(missing.body.code).toBe('INTAKE_SLOT_REQUIRED');
      expect(missing.body.msg).toBe('Please choose a time slot for the intake meeting.');
      // Ivo is away at 13:00.
      const busy = await submitRfq({ date: '2027-01-05', startTime: '13:00' });
      expect(busy.statusCode).toBe(409);
      expect(busy.body.code).toBe('INTAKE_SLOT_TAKEN');
      expect(await Booking.countDocuments({})).toBe(0);
    });

    it('reserves exactly the picked slot for every intake team member, and takes it out of the listing', async () => {
      const bookingId = await rfqWithIntake('08:30');
      const intake = (await stored(bookingId)).intakeSchedule;
      expect(intake).toMatchObject({ status: 'requested', timeZone: ZONE });
      expect(new Date(intake.startDate).toISOString()).toBe('2027-01-05T07:30:00.000Z');
      expect(new Date(intake.bufferEndDate).getTime() - new Date(intake.startDate).getTime()).toBe(3 * HOUR);
      // 3 hours of 15-minute keys for each of the two members.
      expect(await intakeKeys(bookingId)).toBe(24);
      const busy = await loadSharedCalendarBusy([inez, ivo]);
      expect(busy.byUser.get(String(inez))).toEqual([{ start: Date.parse('2027-01-05T07:30:00Z'), end: Date.parse('2027-01-05T10:30:00Z') }]);

      const res = response();
      await getProjectIntakeSlots({ params: { id: String(renovation) }, query: { subprojectIndex: '0', from: '2027-01-05', days: '1' } } as any, res);
      expect(res.body.days).toEqual([]);
      // A racing RFQ on an overlapping slot is refused, not moved.
      const late = await submitRfq({ date: '2027-01-05', startTime: '08:00' });
      expect(late.statusCode).toBe(409);
    });
  });

  describe('1c: professional actions', () => {
    it('only lets the professional answer, and blocks the quotation request until the intake is answered', async () => {
      const bookingId = await rfqWithIntake();
      expect((await call(respondToIntakeRequest, customer, bookingId, { action: 'accept' })).statusCode).toBe(403);
      const early = await call(respondToRFQ, pro, bookingId, { action: 'accepted' });
      expect(early.statusCode).toBe(409);
      expect(early.body.error.code).toBe('INTAKE_PENDING');
      expect((await stored(bookingId)).status).toBe('rfq');
    });

    it('accept intake: stays on the team calendars, quotation request only once the intake starts', async () => {
      const bookingId = await rfqWithIntake();
      const accepted = await call(respondToIntakeRequest, pro, bookingId, { action: 'accept' });
      expect(accepted.statusCode, JSON.stringify(accepted.body)).toBe(200);
      const booking = await stored(bookingId);
      expect(booking.status).toBe('rfq');
      expect(booking.intakeSchedule.status).toBe('accepted');
      expect(booking.intakeSchedule.acceptedAt).toBeTruthy();
      expect(await intakeKeys(bookingId)).toBe(24);
      const ranges = await buildBookingBlockedRanges(ivo);
      expect(ranges.map((range: any) => [range.reason, range.intakeStatus])).toEqual([['intake', 'accepted'], ['intake-buffer', 'accepted']]);

      const toCustomer = sent().find((args) => args.eventKey === 'customer.renovation_intake_accepted');
      expect(toCustomer.userId).toBe(String(customer));
      const built = getEventDef('customer.renovation_intake_accepted')!.build(toCustomer.context);
      expect(built.body).toBe('renopro accepted your intake meeting: 2027-01-05 08:00-10:00 (Europe/Brussels).');
      expect(localizeNotificationText(built.body, 'nl')).toBe('renopro heeft je intakegesprek aanvaard: 2027-01-05 08:00-10:00 (Europe/Brussels).');
      expect(localizeNotificationText(built.title, 'fr')).toBe('Visite sur place confirmée');

      // Answered once only.
      expect((await call(respondToIntakeRequest, pro, bookingId, { action: 'decline' })).statusCode).toBe(409);
      // Before the start: no quotation request, no accept.
      expect((await runRenovationIntakeStartSweep()).notified).toBe(0);
      const tooEarly = await call(respondToRFQ, pro, bookingId, { action: 'accepted' });
      expect(tooEarly.statusCode).toBe(409);
      expect(tooEarly.body.error.code).toBe('INTAKE_NOT_STARTED');
      // The RFQ waiting for its intake is never auto-cancelled.
      await runRfqDeadlineCheck();
      expect((await stored(bookingId)).status).toBe('rfq');

      // The intake starts: one quotation request, then the normal RFQ accept.
      vi.setSystemTime(new Date('2027-01-05T07:00:00Z'));
      notifyMock.mockClear();
      expect((await runRenovationIntakeStartSweep()).notified).toBe(1);
      expect((await runRenovationIntakeStartSweep()).notified).toBe(0);
      const request = sent().find((args) => args.eventKey === 'professional.renovation_quotation_request');
      expect(request).toMatchObject({ userId: String(pro), subjectUserId: String(customer) });
      const requestCopy = getEventDef('professional.renovation_quotation_request')!.build(request.context);
      expect(requestCopy.title).toBe('Quotation request');
      expect(requestCopy.body).toBe('The intake meeting with Reno Customer has started. Accept or reject the quotation request.');
      expect(localizeNotificationText(requestCopy.body, 'nl')).toBe('Het intakegesprek met Reno Customer is begonnen. Aanvaard of weiger de offerteaanvraag.');
      const ok = await call(respondToRFQ, pro, bookingId, { action: 'accepted' });
      expect(ok.statusCode, JSON.stringify(ok.body)).toBe(200);
      const after = await stored(bookingId);
      expect(after.status).toBe('rfq_accepted');
      expect(after.rfqDeadline).toBeTruthy();
      // The intake that took place stays on the calendars.
      expect(await intakeKeys(bookingId)).toBe(24);
    });

    it('decline intake & accept quotation: cancels the intake for the whole team and accepts the RFQ', async () => {
      const bookingId = await rfqWithIntake();
      const res = await call(respondToIntakeRequest, pro, bookingId, { action: 'decline' });
      expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
      const booking = await stored(bookingId);
      expect(booking.status).toBe('rfq_accepted');
      expect(booking.rfqResponse.action).toBe('accepted');
      expect(new Date(booking.rfqDeadline).getTime()).toBeGreaterThan(NOW.getTime());
      expect(booking.intakeSchedule).toMatchObject({ status: 'cancelled', cancellationKind: 'declined' });
      expect(await intakeKeys()).toBe(0);
      expect((await loadSharedCalendarBusy([inez, ivo])).byUser.size).toBe(0);
      expect(await buildBookingBlockedRanges(inez)).toEqual([]);
      const toCustomer = sent().find((args) => args.eventKey === 'customer.renovation_intake_declined');
      const built = getEventDef('customer.renovation_intake_declined')!.build(toCustomer.context);
      expect(built.body).toBe('renopro declined the intake meeting and will send you a quotation directly.');
      expect(localizeNotificationText(built.body, 'fr')).toBe('renopro a refusé la visite sur place et vous enverra directement un devis.');
      // The slot is free again for the next customer.
      await rfqWithIntake();
    });

    it('reject: cancels the intake for the whole team and the RFQ, a reason is required', async () => {
      const bookingId = await rfqWithIntake();
      expect((await call(respondToRFQ, pro, bookingId, { action: 'rejected' })).statusCode).toBe(400);
      const res = await call(respondToRFQ, pro, bookingId, { action: 'rejected', rejectionReason: 'Fully booked' });
      expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
      const booking = await stored(bookingId);
      expect(booking.status).toBe('cancelled');
      expect(booking.intakeSchedule).toMatchObject({ status: 'cancelled', cancellationKind: 'rejected' });
      expect(await intakeKeys()).toBe(0);
      expect(sent().map((args) => args.eventKey)).toContain('customer.rfq_rejected');
    });

    it('cancel an accepted intake: either party, frees the team, and the RFQ is answered like a normal RFQ', async () => {
      const bookingId = await rfqWithIntake();
      // Not before it is accepted.
      expect((await call(cancelIntake, customer, bookingId)).statusCode).toBe(409);
      await call(respondToIntakeRequest, pro, bookingId, { action: 'accept' });
      const res = await call(cancelIntake, customer, bookingId, { reason: 'Away that day' });
      expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
      const booking = await stored(bookingId);
      expect(booking.status).toBe('rfq');
      expect(booking.intakeSchedule).toMatchObject({ status: 'cancelled', cancellationKind: 'cancelled', cancellationReason: 'Away that day' });
      expect(String(booking.intakeSchedule.cancelledBy)).toBe(String(customer));
      expect(await intakeKeys()).toBe(0);
      const toPro = sent().find((args) => args.eventKey === 'professional.renovation_intake_cancelled');
      expect(toPro.userId).toBe(String(pro));
      expect(getEventDef('professional.renovation_intake_cancelled')!.build(toPro.context).body)
        .toBe('Reno Customer cancelled the intake meeting of 2027-01-05 08:00-10:00 (Europe/Brussels).');
      // Without an intake the quotation request is open straight away.
      const accepted = await call(respondToRFQ, pro, bookingId, { action: 'accepted' });
      expect(accepted.statusCode, JSON.stringify(accepted.body)).toBe(200);
    });

    it('reschedule: the other party accepts, the intake moves on every calendar; declines keep it', async () => {
      const bookingId = await rfqWithIntake();
      // Not before the intake is accepted.
      expect((await call(requestIntakeReschedule, customer, bookingId, { date: '2027-01-06', startTime: '10:00' })).statusCode).toBe(409);
      await call(respondToIntakeRequest, pro, bookingId, { action: 'accept' });

      // The booking's own intake never blocks its own slot list.
      const slots = await call(getBookingIntakeSlots, customer, bookingId, {}, { from: '2027-01-05', days: '1' });
      expect(slots.body.days[0].slots.map((slot: any) => slot.startTime)).toEqual(['08:00', '08:30', '09:00']);

      // A slot that is not free is refused.
      expect((await call(requestIntakeReschedule, customer, bookingId, { date: '2027-01-05', startTime: '13:00' })).body.error.code).toBe('INTAKE_SLOT_TAKEN');
      const asked = await call(requestIntakeReschedule, customer, bookingId, { date: '2027-01-06', startTime: '10:00', reason: 'Work meeting' });
      expect(asked.statusCode, JSON.stringify(asked.body)).toBe(200);
      expect((await stored(bookingId)).intakeSchedule.rescheduleRequest).toMatchObject({ status: 'pending', requestedByRole: 'customer', reason: 'Work meeting' });
      expect(sent().find((args) => args.eventKey === 'professional.renovation_intake_reschedule_requested').context.intakeTime)
        .toBe('2027-01-06 10:00-12:00 (Europe/Brussels)');
      // One pending request at a time, and the requester cannot answer it.
      expect((await call(requestIntakeReschedule, pro, bookingId, { date: '2027-01-06', startTime: '14:00' })).statusCode).toBe(409);
      expect((await call(respondToIntakeReschedule, customer, bookingId, { action: 'accept' })).statusCode).toBe(403);

      // Meanwhile the old slot still holds the team.
      expect(await intakeKeys(bookingId)).toBe(24);
      const moved = await call(respondToIntakeReschedule, pro, bookingId, { action: 'accept' });
      expect(moved.statusCode, JSON.stringify(moved.body)).toBe(200);
      const booking = await stored(bookingId);
      expect(new Date(booking.intakeSchedule.startDate).toISOString()).toBe('2027-01-06T09:00:00.000Z');
      expect(new Date(booking.intakeSchedule.bufferEndDate).toISOString()).toBe('2027-01-06T12:00:00.000Z');
      expect(booking.intakeSchedule.rescheduleRequest.status).toBe('accepted');
      expect(booking.intakeSchedule.status).toBe('accepted');
      expect(await intakeKeys(bookingId)).toBe(24);
      const busy = await loadSharedCalendarBusy([inez]);
      expect(busy.byUser.get(String(inez))).toEqual([{ start: Date.parse('2027-01-06T09:00:00Z'), end: Date.parse('2027-01-06T12:00:00Z') }]);
      const answered = sent().find((args) => args.eventKey === 'customer.renovation_intake_reschedule_answered');
      expect(getEventDef('customer.renovation_intake_reschedule_answered')!.build(answered.context).body)
        .toBe('renopro accepted the new intake time: 2027-01-06 10:00-12:00 (Europe/Brussels).');
      // The old slot is free for others again.
      await rfqWithIntake('08:00');

      // Declined: the intake stays where it is.
      await call(requestIntakeReschedule, pro, bookingId, { date: '2027-01-07', startTime: '08:00' });
      const declined = await call(respondToIntakeReschedule, customer, bookingId, { action: 'decline' });
      expect(declined.statusCode).toBe(200);
      const kept = await stored(bookingId);
      expect(kept.intakeSchedule.rescheduleRequest.status).toBe('declined');
      expect(new Date(kept.intakeSchedule.startDate).toISOString()).toBe('2027-01-06T09:00:00.000Z');
    });

    it('reschedule: accepting fails when another RFQ took the proposed slot meanwhile', async () => {
      const bookingId = await rfqWithIntake();
      await call(respondToIntakeRequest, pro, bookingId, { action: 'accept' });
      await call(requestIntakeReschedule, pro, bookingId, { date: '2027-01-06', startTime: '10:00' });
      await rfqWithIntake('10:00', '2027-01-06');
      const res = await call(respondToIntakeReschedule, customer, bookingId, { action: 'accept' });
      expect(res.statusCode).toBe(409);
      expect(res.body.error.code).toBe('INTAKE_SLOT_TAKEN');
      const booking = await stored(bookingId);
      expect(new Date(booking.intakeSchedule.startDate).toISOString()).toBe('2027-01-05T07:00:00.000Z');
      expect(await intakeKeys(bookingId)).toBe(24);
    });

    it('treats an intake planned before intake statuses existed as a request', async () => {
      const bookingId = await rfqWithIntake();
      await Booking.collection.updateOne({ _id: new Types.ObjectId(bookingId) }, { $unset: { 'intakeSchedule.status': 1 } });
      expect((await call(respondToRFQ, pro, bookingId, { action: 'accepted' })).body.error.code).toBe('INTAKE_PENDING');
      const res = await call(respondToIntakeRequest, pro, bookingId, { action: 'accept' });
      expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
      expect((await stored(bookingId)).intakeSchedule.status).toBe('accepted');
    });

    it('a requested intake whose time passed unanswered can no longer be accepted; declining still works', async () => {
      const bookingId = await rfqWithIntake();
      vi.setSystemTime(new Date('2027-01-05T07:30:00Z'));
      const late = await call(respondToIntakeRequest, pro, bookingId, { action: 'accept' });
      expect(late.statusCode).toBe(409);
      expect(late.body.error.code).toBe('INTAKE_TIME_PASSED');
      expect((await stored(bookingId)).intakeSchedule.status).toBe('requested');
      const declined = await call(respondToIntakeRequest, pro, bookingId, { action: 'decline' });
      expect(declined.statusCode, JSON.stringify(declined.body)).toBe(200);
      expect((await stored(bookingId)).status).toBe('rfq_accepted');
    });

    it('serverless: any API request sends the quotation request of a started intake, at most once a minute per instance', async () => {
      resetIntakeStartRequestSweep();
      const bookingId = await rfqWithIntake();
      expect((await call(respondToIntakeRequest, pro, bookingId, { action: 'accept' })).statusCode).toBe(200);
      notifyMock.mockClear();
      // Stored in the bell first, then emailed and pushed: count the second.
      const requests = () => sent().filter((args) => args.eventKey === 'professional.renovation_quotation_request' && args.delivery?.sendEmail !== false);
      // Off in tests unless enabled.
      expect(sweepIntakeStartsOnRequest({ now: Date.now() })).toBeNull();

      // The intake starts; the next API request sends the quotation request.
      const start = new Date('2027-01-05T07:00:00Z').getTime();
      vi.setSystemTime(new Date(start));
      const first = sweepIntakeStartsOnRequest({ now: start, enabled: true });
      expect(first).not.toBeNull();
      await first;
      expect(requests()).toHaveLength(1);
      expect((await stored(bookingId)).intakeSchedule.quotationRequestedAt).toBeTruthy();
      // Within a minute this instance does not query again.
      expect(sweepIntakeStartsOnRequest({ now: start + 30 * 1000, enabled: true })).toBeNull();
      // Later requests check again, and the request is never sent twice.
      await sweepIntakeStartsOnRequest({ now: start + REQUEST_SWEEP_INTERVAL_MS, enabled: true });
      expect(requests()).toHaveLength(1);
    });
  });
});
