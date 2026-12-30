import mongoose, { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Notion "Renovation RFQ" 1c (client remark Dec 29): when an accepted intake
 * starts, the professional gets the quotation request. Real notification
 * sender; only the email provider and Firebase are replaced.
 */
const { sendEmail, sendPush, afterResponse } = vi.hoisted(() => ({
  sendPush: vi.fn(),
  sendEmail: vi.fn(async (..._args: any[]) => true),
  afterResponse: [] as Promise<unknown>[],
}));
vi.mock('@vercel/functions', () => ({ waitUntil: (task: Promise<unknown>) => { afterResponse.push(task); } }));
vi.mock('firebase-admin/app', () => ({ getApps: () => [{ name: 'fixtract-fcm' }] }));
vi.mock('firebase-admin/messaging', () => ({ getMessaging: () => ({ sendEachForMulticast: sendPush }) }));
vi.mock('../../utils/emailService', async (original) => ({ ...(await original<object>()), sendNotificationEmail: sendEmail }));

import Booking from '../../models/booking';
import Notification from '../../models/notification';
import { listNotifications } from '../../handlers/User/notificationInbox';
import { getFrontendUrl } from '../../utils/frontendUrl';
import { notify } from '../../utils/notifications/notify';
import { runRenovationIntakeStartSweep } from '../../utils/renovationIntakeStart';

const uri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = uri && /test/i.test(uri) ? describe : describe.skip;
const pro = new Types.ObjectId();
const otherPro = new Types.ObjectId();
const customer = new Types.ObjectId();
const MINUTE = 60 * 1000;
let number = 0;

const intake = async (startsInMs: number, fields: Record<string, unknown> = {}, status = 'accepted') => {
  const startDate = new Date(Date.now() + startsInMs);
  const _id = new Types.ObjectId();
  await Booking.collection.insertOne({
    _id, bookingNumber: `BK-BELL-${++number}`, bookingType: 'project', status: 'rfq', professional: pro, customer,
    intakeSchedule: { startDate, endDate: new Date(startDate.getTime() + 120 * MINUTE), resources: [pro], status }, ...fields,
  } as any);
  return String(_id);
};
const bell = async (userId: Types.ObjectId, role = 'professional', query: Record<string, string> = {}) => {
  const res = { statusCode: 200, body: undefined as any, status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.body = body; return this; } };
  await listNotifications({ user: { _id: userId, role }, query } as any, res as any);
  expect(res.statusCode).toBe(200);
  return (res.body.data.items as any[]).map((item) => [item.eventKey, item.entityId]);
};
const pushAnswer = (...codes: Array<string | null>) => ({ responses: codes.map((code) => (code ? { success: false, error: { code } } : { success: true })) });
const UNREACHABLE = 'messaging/unknown-error'; // What firebase-admin says when the network is down.
const REQUEST = 'professional.renovation_quotation_request';

describeDb('Quotation request in the bell when the intake starts', () => {
  beforeAll(async () => {
    await mongoose.connect(uri!, { dbName: `intake_bell_test_${process.pid}_${Date.now().toString(36)}` });
    await Notification.init();
    await mongoose.connection.collection('users').insertMany([
      { _id: pro, name: 'Reno Pro', username: 'bellpro', email: 'bell-pro@test.example', role: 'professional' },
      { _id: otherPro, name: 'Other Pro', username: 'bellother', email: 'bell-other@test.example', role: 'professional' },
      { _id: customer, name: 'Reno Customer', email: 'bell-customer@test.example', role: 'customer' },
    ]);
  });
  afterAll(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
  beforeEach(async () => {
    sendEmail.mockReset().mockResolvedValue(true);
    sendPush.mockReset().mockResolvedValue(pushAnswer(null));
    await Promise.all([Booking.deleteMany({}), Notification.deleteMany({}), phones('phone')]);
  });
  afterEach(() => { vi.restoreAllMocks(); });
  const phones = (...tokens: string[]) => mongoose.connection.collection('users')
    .updateOne({ _id: pro }, { $set: { fcmTokens: tokens.map((token) => ({ token, origin: getFrontendUrl() })) } });

  /** Email and push follow the response. */
  const delivered = () => Promise.all(afterResponse.splice(0));

  it('is in every list when tabs and the scheduled check load at the same time, and sent once', async () => {
    const id = await intake(-1000);
    const [, ...lists] = await Promise.all([runRenovationIntakeStartSweep(), bell(pro), bell(pro), bell(pro)]);
    expect(lists).toEqual([[[REQUEST, id]], [[REQUEST, id]], [[REQUEST, id]]]);
    await delivered();
    expect(await bell(pro)).toEqual([[REQUEST, id]]);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendPush).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0][0]).toMatchObject({ to: 'bell-pro@test.example', title: 'Quotation request' });
  });

  const sweepAfter = (minutes: number, start = Date.now()) => runRenovationIntakeStartSweep(new Date(start + minutes * MINUTE));

  it('is sent once, by a later check, when storing it fails', async () => {
    const id = await intake(-1000);
    vi.spyOn(Notification, 'findOneAndUpdate').mockRejectedValueOnce(new Error('database hiccup'));
    expect(await runRenovationIntakeStartSweep()).toMatchObject({ checked: 1, notified: 0, errors: [expect.stringContaining(id)] });
    expect((await sweepAfter(0.5)).checked).toBe(0);
    expect(sendEmail).not.toHaveBeenCalled();
    expect((await sweepAfter(2)).notified).toBe(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendPush).toHaveBeenCalledTimes(1);
    expect(await bell(pro)).toEqual([[REQUEST, id]]);
  });

  it.each([
    ['email', sendEmail, false, true, sendPush],
    ['push', sendPush, pushAnswer(UNREACHABLE), pushAnswer(null), sendEmail],
  ])('repeats a refused %s with growing waits, and never the other one', async (_name, channel, refused, accepted, other) => {
    const id = await intake(-1000);
    const start = Date.now();
    channel.mockResolvedValue(refused);
    expect(await sweepAfter(0, start)).toMatchObject({ checked: 1, notified: 0, errors: [expect.stringContaining(id)] });
    expect((await sweepAfter(0.5, start)).checked).toBe(0);
    expect((await sweepAfter(90, start)).errors).toHaveLength(1);
    expect((await sweepAfter(120, start)).checked).toBe(0);
    channel.mockResolvedValue(accepted);
    expect((await sweepAfter(200, start)).notified).toBe(1);
    expect((await sweepAfter(9999, start)).checked).toBe(0);
    expect(channel).toHaveBeenCalledTimes(3);
    expect(other).toHaveBeenCalledTimes(1);
    expect(await bell(pro)).toEqual([[REQUEST, id]]);
  });

  it('is not emailed again when the database fails right after the email went out', async () => {
    await intake(-1000);
    vi.spyOn(Notification, 'updateOne').mockRejectedValueOnce(new Error('hiccup')).mockRejectedValueOnce(new Error('hiccup'));
    await runRenovationIntakeStartSweep();
    await sweepAfter(10);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('is pushed later when the sender stopped halfway while a second one looked', async () => {
    await intake(-1000);
    let stop: (error: Error) => void = () => undefined;
    sendPush.mockImplementationOnce(() => new Promise((_, reject) => { stop = reject; }));
    const first = runRenovationIntakeStartSweep();
    await vi.waitFor(() => expect(sendPush).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    expect((await runRenovationIntakeStartSweep()).notified).toBe(0);
    await Notification.updateMany({}, { $set: { pushClaimedAt: new Date(Date.now() - 6 * MINUTE) } });
    expect((await sweepAfter(6)).notified).toBe(1);
    expect(sendPush).toHaveBeenCalledTimes(2);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    stop(new Error('stopped'));
    await first;
  });

  it.each(['bell', 'check'])('is neither shown nor sent when it is answered while the %s loads', async (loader) => {
    const id = await intake(-1000);
    const find = Booking.find.bind(Booking) as any;
    vi.spyOn(Booking, 'find').mockImplementationOnce(((...args: any[]) => {
      const query = find(...args);
      const exec = query.exec.bind(query);
      query.exec = async () => {
        const due = await exec();
        await Booking.updateOne({ _id: id }, { $set: { status: 'cancelled' } });
        return due;
      };
      return query;
    }) as any);
    if (loader === 'check') await runRenovationIntakeStartSweep();
    expect(await bell(pro)).toEqual([]);
    await delivered();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(sendPush).not.toHaveBeenCalled();
  });

  it('sends nothing for intakes that have not started, are unanswered or cancelled, or whose request is closed', async () => {
    await intake(5 * MINUTE);
    await intake(-1000, {}, 'requested');
    await intake(-1000, {}, 'cancelled');
    await intake(-1000, { status: 'cancelled' });
    expect(await bell(pro)).toEqual([]);
    expect((await runRenovationIntakeStartSweep()).checked).toBe(0);
  });

  it("another professional's bell neither shows nor sends it, nor does the customer's", async () => {
    const id = await intake(-1000);
    expect(await bell(otherPro)).toEqual([]);
    expect(await bell(customer, 'customer')).toEqual([]);
    expect(await Notification.countDocuments({})).toBe(0);
    expect(await bell(pro)).toEqual([[REQUEST, id]]);
    await delivered();
    expect(await bell(otherPro)).toEqual([]);
    expect(await bell(customer, 'customer')).toEqual([]);
  });

  it("no bell waits for an email, its own or another professional's", async () => {
    const id = await intake(-1000);
    const otherId = await intake(-1000, { professional: otherPro });
    const release: Array<(sent: boolean) => void> = [];
    sendEmail.mockImplementation(() => new Promise<boolean>((resolve) => { release.push(resolve); }));
    const sweep = runRenovationIntakeStartSweep();
    expect(await bell(otherPro)).toEqual([[REQUEST, otherId]]);
    expect(await bell(pro)).toEqual([[REQUEST, id]]);
    await vi.waitFor(() => expect(release).toHaveLength(2), { timeout: 10_000 });
    expect(sendPush).toHaveBeenCalledTimes(1); // Nor does the push; the other professional has no phone.
    release.forEach((resolve) => resolve(true));
    await sweep;
    await delivered();
  });

  describe('the shared sender', () => {
    const payment = (idempotencyKey = `payment:${new Types.ObjectId()}`) => notify({
      userId: String(pro), subjectUserId: String(customer), eventKey: REQUEST, idempotencyKey, delivery: { strict: true },
    });

    it('one reached phone is enough, and a phone that is gone is forgotten', async () => {
      await phones('gone', 'busy', 'phone');
      sendPush.mockResolvedValue(pushAnswer('messaging/registration-token-not-registered', UNREACHABLE, null));
      expect(await payment()).toMatchObject({ pushOutcome: 'sent' });
      const user = await mongoose.connection.collection('users').findOne({ _id: pro });
      expect(user?.fcmTokens.map(({ token }: any) => token)).toEqual(['busy', 'phone']);
      await phones();
      expect(await payment()).toMatchObject({ pushOutcome: 'not_eligible' });
    });

    it('a customer who cannot be emailed or pushed holds up a payment only once', async () => {
      sendEmail.mockResolvedValue(false);
      sendPush.mockResolvedValue(pushAnswer(UNREACHABLE));
      const idempotencyKey = `payment:${new Types.ObjectId()}`;
      await expect(payment(idempotencyKey)).rejects.toThrow();
      await expect(payment(idempotencyKey)).resolves.toMatchObject({ emailOutcome: 'failed' });
    });

    it('a payment still hears that forgetting a phone failed', async () => {
      const users = mongoose.model('User');
      vi.spyOn(users, 'findByIdAndUpdate').mockRejectedValueOnce(new Error('hiccup'));
      sendPush.mockResolvedValue(pushAnswer('messaging/registration-token-not-registered'));
      await expect(payment()).rejects.toThrow('hiccup');
    });
  });
});
