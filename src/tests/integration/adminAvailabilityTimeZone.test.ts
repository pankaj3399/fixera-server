import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import express from 'express';
import cookieParser from 'cookie-parser';
import type { Server } from 'node:http';

import userRouter from '../../routes/User';
import User from '../../models/user';
import generateToken from '../../utils/functions';

// Round 5, Final Touches Part 4 item 9a: the admin availability time zone.
const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const describeDb = testUri ? describe : describe.skip;

let server: Server;
let baseUrl = '';

describeDb('admin availability time zone (real Mongo)', () => {
  let adminId: mongoose.Types.ObjectId;
  let cookie = '';

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
    await mongoose.connect(testUri!, { dbName: `fixera_test_admin_tz_${Date.now()}` });
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/user', userRouter);
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server did not bind');
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await mongoose.connection.db?.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    await User.deleteMany({});
    const admin = await User.create({
      name: 'Fixtract Admin',
      email: 'admin@example.com',
      phone: '+32470000009',
      password: 'x'.repeat(60),
      role: 'admin',
      adminRole: 'super',
      accountStatus: 'active',
      isEmailVerified: true,
      isPhoneVerified: true,
    });
    adminId = admin._id as mongoose.Types.ObjectId;
    cookie = `auth-token=${generateToken(adminId)}`;
  });

  const get = () => fetch(`${baseUrl}/api/user/admin/availability`, { headers: { cookie } });
  const put = (body: unknown) => fetch(`${baseUrl}/api/user/admin/availability`, {
    method: 'PUT',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const weekdays = {
    monday: { available: true, startTime: '09:00', endTime: '17:00' },
    tuesday: { available: true, startTime: '09:00', endTime: '17:00' },
    wednesday: { available: true, startTime: '09:00', endTime: '17:00' },
    thursday: { available: true, startTime: '09:00', endTime: '17:00' },
    friday: { available: true, startTime: '09:00', endTime: '17:00' },
    saturday: { available: false },
    sunday: { available: false },
  };

  it('reports no saved zone (null, not "UTC") so the page can default to the browser zone', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.timeZone).toBeNull();
  });

  it('persists a changed zone and returns it on the next load', async () => {
    const first = await put({ availability: weekdays, blockedDates: [], blockedRanges: [], timeZone: 'Europe/Brussels' });
    expect(first.status).toBe(200);
    expect((await first.json()).data.timeZone).toBe('Europe/Brussels');

    const changed = await put({ availability: weekdays, blockedDates: [], blockedRanges: [], timeZone: 'America/New_York' });
    expect(changed.status).toBe(200);
    expect((await (await get()).json()).data.timeZone).toBe('America/New_York');
    const stored = await User.findById(adminId).lean();
    expect(stored?.timeZone).toBe('America/New_York');
  });

  it('rejects a non-IANA zone with 400 and keeps the saved one', async () => {
    await put({ availability: weekdays, blockedDates: [], blockedRanges: [], timeZone: 'Europe/Brussels' });
    const bad = await put({ availability: weekdays, blockedDates: [], blockedRanges: [], timeZone: 'UTC+1' });
    expect(bad.status).toBe(400);
    expect((await (await get()).json()).data.timeZone).toBe('Europe/Brussels');
  });

  it('saves even when another field of the admin document fails current validation', async () => {
    // e.g. an older admin record with a value the schema no longer accepts:
    // saving availability must not re-validate unrelated fields.
    await User.collection.updateOne({ _id: adminId }, { $set: { role: 'admin', customerType: 'legacy-type' } });
    const res = await put({ availability: weekdays, blockedDates: [], blockedRanges: [], timeZone: 'Europe/Brussels' });
    expect(res.status).toBe(200);
    expect((await (await get()).json()).data.timeZone).toBe('Europe/Brussels');
  });
});
