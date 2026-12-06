/**
 * Round 3b, merged result of the planning engine (22a/22b/24a/24b) and the
 * timezone work (23b/23c):
 *
 * - 22c: booking creation, an accepted reschedule and a planning save store
 *   the execution end on the last execution day; the buffer stays in its own
 *   fields after it (the timeline bar then never runs into the buffer).
 * - 22b x 23c: an hour-mode reschedule to 12:00 on 26 Oct 2026 (the day after
 *   the EU DST switch) for a professional with no stored zone and a local-
 *   language country ("België") is re-planned like a new booking (free
 *   attendees) and stored as 11:00Z, i.e. 12:00 in Brussels.
 *
 * Disposable-DB tests: run only with a test-named FIXERA_TEST_MONGODB_URI.
 */
import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DateTime } from 'luxon';

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = testUri && /test/i.test(testUri) ? describe : describe.skip;

vi.hoisted(() => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'round3b-merged-test-jwt-secret';
  process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || 'sk_test_round3b-merged';
});
vi.mock('../../utils/notifications/notify', () => ({ notify: vi.fn() }));
const bufferLookup = vi.hoisted(() => ({ fail: false }));
vi.mock('../../utils/scheduleEngine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/scheduleEngine')>();
  return {
    ...actual,
    buildDayModeBufferAfterExecution: (async (...args: Parameters<typeof actual.buildDayModeBufferAfterExecution>) => {
      if (bufferLookup.fail) throw new Error('blocked-data query failed');
      return actual.buildDayModeBufferAfterExecution(...args);
    }) as typeof actual.buildDayModeBufferAfterExecution,
  };
});

import Booking from '../../models/booking';
import CalendarReservation from '../../models/calendarReservation';
import { requestBookingReschedule, respondToBookingReschedule } from '../../handlers/Booking/payment-integration';
import { updateBookingPlanning } from '../../handlers/Booking/planning';
import { createBooking } from '../../handlers/Booking';
import { reserveBookingCalendar } from '../../utils/support/bookingCalendar';

const TZ = 'Europe/Brussels';
const response = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn() });
const localDay = (key: string) => DateTime.fromISO(key, { zone: TZ }).startOf('day').toJSDate();
const localTime = (key: string, time: string) => DateTime.fromISO(`${key}T${time}`, { zone: TZ }).toJSDate();
const localKey = (date: Date | string | undefined | null) =>
  date ? DateTime.fromJSDate(new Date(date), { zone: 'utc' }).setZone(TZ).toISODate() : null;
const planKeys = (plan: any[] | undefined) =>
  (plan || []).flatMap((entry) => entry.days.map((d: any) => new Date(d).toISOString().slice(0, 10)));
const lastPlanKey = (plan: any[] | undefined) => planKeys(plan).sort().pop();
const weekAvailability = () => Object.fromEntries(
  ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'].map((key) => [key, { available: true, startTime: '09:00', endTime: '17:00' }]),
);
const dayKeysBetween = (from: string, to: string) => {
  const keys: string[] = [];
  let cursor = DateTime.fromISO(from);
  const end = DateTime.fromISO(to);
  while (cursor <= end) {
    keys.push(cursor.toISODate()!);
    cursor = cursor.plus({ days: 1 });
  }
  return keys;
};

const expectExecutionThenBuffer = (booking: any) => {
  const end = localKey(booking.scheduledExecutionEndDate);
  // The execution ends on the last planned execution day ...
  if (booking.resourcePlan?.length) expect(end).toBe(lastPlanKey(booking.resourcePlan));
  // ... and the buffer, kept in its own fields, starts on a later day.
  if (booking.scheduledBufferStartDate) {
    expect(localKey(booking.scheduledBufferStartDate)! > end!).toBe(true);
    expect(new Date(booking.scheduledBufferEndDate).getTime()).toBeGreaterThan(new Date(booking.scheduledBufferStartDate).getTime());
  }
};

// The BK-2026-000128 team (Farouk, Michal, Mo; min 2 at 70%, 10 days) with a
// 2-day buffer, like the client's booking whose bar ran into 25-26 Nov.
describeDb('round 3b #22c: the stored execution end is the last execution day', () => {
  const farouk = new Types.ObjectId();
  const michal = new Types.ObjectId();
  const mo = new Types.ObjectId();
  const customer = new Types.ObjectId();
  const project = new Types.ObjectId();
  let bookingId: Types.ObjectId;

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-20T08:00:00Z'));
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    await mongoose.connect(testUri!, { dbName: `r3b_merged_days_${process.pid}_${Date.now().toString(36)}`, autoCreate: false, autoIndex: false });
    await mongoose.connection.collection('users').insertMany([
      {
        _id: farouk, name: 'Farouk', email: 'farouk-r3bm@test.example', role: 'professional', professionalStatus: 'approved',
        businessInfo: { timezone: TZ, country: 'BE' }, companyAvailability: weekAvailability(),
        companyBlockedDates: [{ date: localDay('2026-10-30'), reason: 'Closure', isHoliday: false }],
      },
      {
        _id: michal, name: 'Michal', email: 'michal-r3bm@test.example', role: 'employee', employee: { companyId: String(farouk), isActive: true },
        blockedDates: dayKeysBetween('2026-10-29', '2026-11-05').map((key) => ({ date: localDay(key), reason: 'Away' })),
      },
      {
        _id: mo, name: 'Mo', email: 'mo-r3bm@test.example', role: 'employee', employee: { companyId: String(farouk), isActive: true },
        blockedDates: dayKeysBetween('2026-11-06', '2026-11-15').map((key) => ({ date: localDay(key), reason: 'Away' })),
      },
      { _id: customer, name: 'Ibtissam', email: 'customer-r3bm@test.example', role: 'customer', location: { type: 'Point', coordinates: [4.3, 50.9], country: 'BE' } },
    ]);
    await mongoose.connection.collection('projects').insertOne({
      _id: project, professionalId: farouk, title: 'Round 3b 22c planning', status: 'published',
      resources: [String(farouk), String(michal), String(mo)], minResources: 2, minOverlapPercentage: 70,
      executionDuration: { value: 10, unit: 'days' }, bufferDuration: { value: 2, unit: 'days' }, timeMode: 'days',
      subprojects: [{ name: 'Package', pricing: { type: 'fixed', amount: 1000 }, executionDuration: { value: 10, unit: 'days' }, buffer: { value: 2, unit: 'days' } }],
    });
    await CalendarReservation.createCollection();
    await CalendarReservation.createIndexes();
    await mongoose.connection.createCollection('counters');
  });
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); vi.useRealTimers(); });

  it('booking creation: execution ends on the last planned day (11 Nov), the buffer after it', async () => {
    const res = response();
    await createBooking({ user: { _id: String(customer) }, body: {
      bookingType: 'project', projectId: String(project), selectedSubprojectIndex: 0,
      preferredStartDate: '2026-10-28',
      rfqData: { serviceType: 'Painting', description: 'Round 3b 22c booking' },
    } } as any, res as any, vi.fn());
    expect(res.status).toHaveBeenCalledWith(201);
    const created: any = await Booking.findOne({ 'rfqData.description': 'Round 3b 22c booking' }).lean();
    bookingId = created._id;
    expect(localKey(created.scheduledExecutionEndDate)).toBe('2026-11-11');
    expect(created.scheduledBufferStartDate).toBeTruthy();
    expectExecutionThenBuffer(created);
    expect(localKey(created.scheduledBufferEndDate)! > '2026-11-11').toBe(true);
  });

  it('accepted reschedule to 6 Nov: execution ends on the last re-planned day (19 Nov), the buffer after it', async () => {
    await Booking.updateOne({ _id: bookingId }, { $set: { status: 'booked', quote: { amount: 1000, currency: 'EUR' } } });
    const requested = response();
    await requestBookingReschedule({ params: { bookingId: String(bookingId) }, body: { scheduledStartDate: '2026-11-06', reason: 'Move work' }, user: { _id: String(farouk) } } as any, requested as any);
    expect(requested.json.mock.calls[0]?.[0]).toMatchObject({ success: true });
    const accepted = response();
    await respondToBookingReschedule({ params: { bookingId: String(bookingId) }, body: { action: 'accept' }, user: { _id: String(customer) } } as any, accepted as any);
    expect(accepted.json.mock.calls[0]?.[0]).toMatchObject({ success: true });
    const saved: any = await Booking.findById(bookingId).lean();
    expect(localKey(saved.scheduledStartDate)).toBe('2026-11-06');
    expect(localKey(saved.scheduledExecutionEndDate)).toBe('2026-11-19');
    expect(lastPlanKey(saved.resourcePlan)).toBe('2026-11-19');
    expect(saved.scheduledBufferStartDate).toBeTruthy();
    expectExecutionThenBuffer(saved);
  });

  it('planning save: the execution end follows the last planned day and never includes buffer days', async () => {
    const before: any = await Booking.findById(bookingId).lean();
    const plan = (before.resourcePlan as any[]).map((entry) => ({
      resourceId: String(entry.resourceId),
      days: entry.days.map((d: any) => new Date(d).toISOString().slice(0, 10)),
    }));
    // Move Farouk's last day (19 Nov) to 20 Nov.
    const lead = plan.find((entry) => entry.days.includes('2026-11-19'))!;
    lead.days = [...lead.days.filter((key: string) => key !== '2026-11-19'), '2026-11-20'];
    const res = response();
    await updateBookingPlanning({ params: { bookingId: String(bookingId) }, body: { resourcePlan: plan }, user: { _id: String(farouk) } } as any, res as any);
    expect(res.json.mock.calls[0]?.[0]).toMatchObject({ success: true });
    const saved: any = await Booking.findById(bookingId).lean();
    expect(lastPlanKey(saved.resourcePlan)).toBe('2026-11-20');
    expect(localKey(saved.scheduledExecutionEndDate)).toBe('2026-11-20');
    // The buffer is kept, re-derived after the new last day (it used to be
    // cleared on every save): 2 working days after Fri 20 Nov.
    expect(saved.scheduledBufferStartDate).toBeTruthy();
    expect(saved.scheduledBufferUnit).toBe('days');
    expect(localKey(saved.scheduledBufferStartDate)).toBe('2026-11-21');
    expect(saved.scheduledBufferEndDate.toISOString()).toBe(localTime('2026-11-24', '17:00').toISOString());
    expectExecutionThenBuffer(saved);
    // CodeRabbit (round 4): the calendar is written from the saved buffer
    // window, which starts the day after the last execution day. Without the
    // buffer start the reservation ran from the execution end, blocking the
    // resources for the rest of 20 Nov although only Farouk works that day.
    // Michal is planned up to 16 Nov only; 20 Nov is Farouk's alone.
    const michalRows = await CalendarReservation.find({ sourceType: 'booking', sourceId: bookingId, userId: michal }).lean();
    const onTwentieth = michalRows.filter((row: any) => localKey(row.startAt) === '2026-11-20');
    expect(onTwentieth).toEqual([]);
    const michalBuffer = michalRows.filter((row: any) => new Date(row.startAt) >= saved.scheduledBufferStartDate);
    expect(michalBuffer.length).toBeGreaterThan(0);
  });

  it('planning save: a failed buffer lookup aborts the save instead of dropping the buffer', async () => {
    const before: any = await Booking.findById(bookingId).lean();
    const plan = (before.resourcePlan as any[]).map((entry) => ({
      resourceId: String(entry.resourceId),
      days: entry.days.map((d: any) => new Date(d).toISOString().slice(0, 10)),
    }));
    const lead = plan.find((entry) => entry.days.includes('2026-11-20'))!;
    lead.days = [...lead.days.filter((key: string) => key !== '2026-11-20'), '2026-11-23'];
    const res = response();
    bufferLookup.fail = true;
    try {
      await updateBookingPlanning({ params: { bookingId: String(bookingId) }, body: { resourcePlan: plan }, user: { _id: String(farouk) } } as any, res as any);
    } finally {
      bufferLookup.fail = false;
    }
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json.mock.calls[0]?.[0]).toMatchObject({ success: false, error: { code: 'BUFFER_RECALCULATION_FAILED' } });
    const after: any = await Booking.findById(bookingId).lean();
    expect(after.scheduledExecutionEndDate.toISOString()).toBe(before.scheduledExecutionEndDate.toISOString());
    expect(after.scheduledBufferEndDate.toISOString()).toBe(before.scheduledBufferEndDate.toISOString());
    expect(lastPlanKey(after.resourcePlan)).toBe('2026-11-20');
  });
});

// Hour mode: professional + 2 employees, minimum 2. The professional has no
// stored zone and typed the country in Dutch, as in the client's BK-2026-000129.
describeDb('round 3b #22b x #23c: hour-mode reschedule re-plans in Brussels time', () => {
  const pro = new Types.ObjectId();
  const emp1 = new Types.ObjectId();
  const emp2 = new Types.ObjectId();
  const customer = new Types.ObjectId();
  const project = new Types.ObjectId();
  const bookingId = new Types.ObjectId();

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-20T08:00:00Z'));
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    await mongoose.connect(testUri!, { dbName: `r3b_merged_hours_${process.pid}_${Date.now().toString(36)}`, autoCreate: false, autoIndex: false });
    await mongoose.connection.collection('users').insertMany([
      {
        _id: pro, name: 'Hour Pro', email: 'hour-pro-r3bm@test.example', role: 'professional', professionalStatus: 'approved',
        // The never-written schema default zone, and a Dutch country name.
        businessInfo: { timezone: 'UTC', country: 'België' }, companyAvailability: weekAvailability(),
        // Busy 12:30-13:30 on 26 Oct: cannot attend a 12:00-14:00 window.
        blockedRanges: [{ startDate: localTime('2026-10-26', '12:30'), endDate: localTime('2026-10-26', '13:30'), reason: 'Busy' }],
      },
      { _id: emp1, name: 'Emp One', email: 'emp1-r3bm@test.example', role: 'employee', employee: { companyId: String(pro), isActive: true } },
      { _id: emp2, name: 'Emp Two', email: 'emp2-r3bm@test.example', role: 'employee', employee: { companyId: String(pro), isActive: true } },
      { _id: customer, name: 'Hour Customer', email: 'hour-customer-r3bm@test.example', role: 'customer', location: { type: 'Point', coordinates: [4.3, 50.9], country: 'BE' } },
    ]);
    await mongoose.connection.collection('projects').insertOne({
      _id: project, professionalId: pro, title: 'Round 3b hour reschedule', status: 'published',
      resources: [String(pro), String(emp1), String(emp2)], minResources: 2, minOverlapPercentage: 100,
      executionDuration: { value: 2, unit: 'hours' }, bufferDuration: { value: 1, unit: 'hours' }, timeMode: 'hours',
      subprojects: [{ name: 'Package', pricing: { type: 'fixed', amount: 100 }, executionDuration: { value: 2, unit: 'hours' }, buffer: { value: 1, unit: 'hours' } }],
    });
    // BK-2026-000129 as booked: 26 Oct 14:00-16:00 Brussels (13:00Z), pro + Emp One.
    await mongoose.connection.collection('bookings').insertOne({
      _id: bookingId, bookingNumber: 'R3B-23C', customer, professional: pro, project, bookingType: 'project', status: 'booked',
      selectedSubprojectIndex: 0, location: { type: 'Point', coordinates: [4.3, 50.9] },
      rfqData: { serviceType: 'Painting', description: 'Round 3b 23c reschedule' },
      vatDecision: { action: 'standard_rate', appliedRate: 21, standardRate: 21 }, quote: { amount: 100 },
      assignedTeamMembers: [pro, emp1], resourcePlan: [],
      scheduledStartDate: new Date('2026-10-26T13:00:00Z'), scheduledExecutionEndDate: new Date('2026-10-26T15:00:00Z'),
      scheduledBufferStartDate: new Date('2026-10-26T15:00:00Z'), scheduledBufferEndDate: new Date('2026-10-26T16:00:00Z'),
      scheduledBufferUnit: 'hours', scheduledStartTime: '14:00', scheduledEndTime: '16:00', scheduleTimeZone: TZ,
    });
    await CalendarReservation.createCollection();
    await CalendarReservation.createIndexes();
    await mongoose.connection.createCollection('counters');
    await reserveBookingCalendar((await Booking.findById(bookingId)) as any);
  });
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); vi.useRealTimers(); });

  it('a reschedule to 12:00 on 26 Oct stores 11:00Z, shows 12:00 in Brussels and re-picks free attendees', async () => {
    const requested = response();
    await requestBookingReschedule({
      params: { bookingId: String(bookingId) },
      body: { scheduledStartDate: '2026-10-26', scheduledStartTime: '12:00', reason: 'Earlier' },
      user: { _id: String(pro) },
    } as any, requested as any);
    expect(requested.json.mock.calls[0]?.[0]).toMatchObject({ success: true });
    const pending: any = await Booking.findById(bookingId).lean();
    expect(new Date(pending.rescheduleRequest.proposedSchedule.scheduledStartDate).toISOString()).toBe('2026-10-26T11:00:00.000Z');
    // CodeRabbit round 5: the proposal keeps the zone its start was built in.
    expect(pending.rescheduleRequest.proposedSchedule.scheduleTimeZone).toBe(TZ);

    const accepted = response();
    await respondToBookingReschedule({ params: { bookingId: String(bookingId) }, body: { action: 'accept' }, user: { _id: String(customer) } } as any, accepted as any);
    expect(accepted.json.mock.calls[0]?.[0]).toMatchObject({ success: true });

    const saved: any = await Booking.findById(bookingId).lean();
    expect(saved.scheduledStartDate.toISOString()).toBe('2026-10-26T11:00:00.000Z');
    expect(saved.scheduledExecutionEndDate.toISOString()).toBe('2026-10-26T13:00:00.000Z');
    expect(saved.scheduledBufferEndDate.toISOString()).toBe('2026-10-26T14:00:00.000Z');
    expect(saved.scheduledStartTime).toBe('12:00');
    expect(saved.scheduleTimeZone).toBe(TZ);
    expect(DateTime.fromJSDate(saved.scheduledStartDate).setZone(TZ).toFormat('HH:mm')).toBe('12:00');
    expect(DateTime.fromJSDate(saved.scheduledExecutionEndDate).setZone(TZ).toFormat('HH:mm')).toBe('14:00');
    // Re-planned like a new booking: the busy professional is replaced by the
    // free employees, and no day plan is written for an hour booking.
    expect(saved.assignedTeamMembers.map(String).sort()).toEqual([String(emp1), String(emp2)].sort());
    expect(saved.resourcePlan || []).toEqual([]);
    // The calendars block 12:00 Brussels (11:00Z) for the attendees only.
    const reservations = await CalendarReservation.find({ sourceId: bookingId }).lean();
    expect(reservations.length).toBeGreaterThan(0);
    expect(reservations.map((r: any) => String(r.userId)).sort()).not.toContain(String(pro));
    expect(Math.min(...reservations.map((r: any) => new Date(r.startAt).getTime()))).toBe(Date.parse('2026-10-26T11:00:00Z'));
  });
});
