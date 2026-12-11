import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose, { Types } from 'mongoose';
import http, { type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import {
  ContactsApi,
  EmailCampaignsApi,
  ProcessApi,
  TransactionalEmailsApi,
} from '@getbrevo/brevo';

/**
 * Drives the live (non dry-run) send path through the real Brevo SDK against a
 * local fake Brevo API. Nothing leaves 127.0.0.1: the provider isolation setup
 * still blocks every non-local host.
 */
import MarketingCampaign from '../../models/marketingCampaign';
import MarketingSubscriber from '../../models/marketingSubscriber';
import { normalizeEmail } from '../../utils/marketing/normalizeEmail';
import { refreshCampaignStats, sendMarketingCampaign } from '../../utils/marketing/sendCampaign';

const testUri = process.env.FIXERA_TEST_MONGODB_URI;
const hasDisposableMongo = Boolean(
  testUri && /test/i.test(testUri) && /^mongodb:\/\/(127\.0\.0\.1|localhost)/.test(testUri),
);
const describeDb = hasDisposableMongo ? describe : describe.skip;

type RecordedRequest = { method: string; path: string; body: any };
type Failure = { method?: string; path: RegExp; status: number; body: Record<string, unknown> };

const fake = {
  requests: [] as RecordedRequest[],
  failures: [] as Failure[],
  templateHtml: '<p>Hi {{ contact.FIRSTNAME }},</p><p>Template body</p>',
  campaignStatus: 'draft',
};

let brevoServer: Server;
let brevoBase = '';
const originalFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'MARKETING_CAMPAIGN_DRY_RUN',
  'EMAIL_DEV_NO_SEND',
  'BREVO_API_KEY',
  'FROM_EMAIL',
  'BREVO_SENDER_NAME',
  'BREVO_MARKETING_FOLDER_ID',
  'JWT_SECRET',
];

function respond(res: http.ServerResponse, status: number, body?: unknown) {
  res.statusCode = status;
  if (body === undefined) {
    res.end();
    return;
  }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

function handleFakeBrevo(method: string, path: string, body: any, res: http.ServerResponse) {
  const failure = fake.failures.find(
    (candidate) => (!candidate.method || candidate.method === method) && candidate.path.test(path),
  );
  if (failure) return respond(res, failure.status, failure.body);

  if (method === 'GET' && path.startsWith('/contacts/folders')) {
    return respond(res, 200, { folders: [], count: 0 });
  }
  if (method === 'POST' && path === '/contacts/folders') return respond(res, 201, { id: 7 });
  if (method === 'POST' && path === '/contacts/lists') {
    if (!body?.name || !body?.folderId) {
      return respond(res, 400, { code: 'missing_parameter', message: 'name and folderId are required' });
    }
    return respond(res, 201, { id: 101 });
  }
  if (method === 'GET' && path === '/contacts/attributes') {
    return respond(res, 200, { attributes: [{ name: 'FIRSTNAME', category: 'normal', type: 'text' }] });
  }
  if (method === 'POST' && path.startsWith('/contacts/attributes/normal/')) return respond(res, 201, {});
  if (method === 'GET' && /^\/contacts\/lists\/\d+\/contacts/.test(path)) {
    return respond(res, 200, { contacts: [], count: 0 });
  }
  if (method === 'POST' && path === '/contacts/import') {
    if (!Array.isArray(body?.jsonBody) || !Array.isArray(body?.listIds)) {
      return respond(res, 400, { code: 'missing_parameter', message: 'jsonBody and listIds are required' });
    }
    return respond(res, 202, { processId: 55 });
  }
  if (method === 'GET' && path === '/processes/55') {
    return respond(res, 200, { id: 55, status: 'completed', name: 'import' });
  }
  if (method === 'GET' && path === '/senders') {
    return respond(res, 200, {
      senders: [{ id: 1, name: 'Fixtract', email: 'updates@example.test', active: true }],
    });
  }
  if (method === 'POST' && path === '/emailCampaigns') {
    const contentSources = ['htmlContent', 'htmlUrl', 'templateId'].filter((key) => body?.[key]);
    if (!body?.name || !body?.subject || !body?.sender?.email || !body?.recipients?.listIds?.length) {
      return respond(res, 400, { code: 'missing_parameter', message: 'name, subject, sender and recipients are required' });
    }
    if (body.sender.id && body.sender.email) {
      return respond(res, 400, { code: 'invalid_parameter', message: 'Send either sender id or email' });
    }
    if (contentSources.length !== 1) {
      return respond(res, 400, { code: 'invalid_parameter', message: 'Provide exactly one content source' });
    }
    if (body.htmlContent && String(body.htmlContent).length <= 10) {
      return respond(res, 400, { code: 'invalid_parameter', message: 'htmlContent is too short' });
    }
    if (body.utmCampaign && !/^[A-Za-z0-9 ]+$/.test(body.utmCampaign)) {
      return respond(res, 400, { code: 'invalid_parameter', message: 'utmCampaign is invalid' });
    }
    return respond(res, 201, { id: 900 });
  }
  if (method === 'POST' && path === '/emailCampaigns/900/sendNow') return respond(res, 204);
  if (method === 'GET' && path.startsWith('/emailCampaigns/900')) {
    return respond(res, 200, {
      id: 900,
      status: fake.campaignStatus,
      statistics: {
        globalStats: { sent: 1, delivered: 1, uniqueViews: 1, uniqueClicks: 0, unsubscriptions: 0, softBounces: 0, hardBounces: 0 },
      },
    });
  }
  if (method === 'GET' && /^\/smtp\/templates\/\d+$/.test(path)) {
    return respond(res, 200, { id: 12, isActive: true, htmlContent: fake.templateHtml });
  }
  return respond(res, 404, { code: 'document_not_found', message: `No fake route for ${method} ${path}` });
}

function patchSdkBasePath(api: { prototype: object }) {
  Object.defineProperty(api.prototype, 'basePath', {
    configurable: true,
    get: () => brevoBase,
    set: () => undefined,
  });
}

const seedSubscriber = (email: string) => {
  const normalized = normalizeEmail(email);
  return MarketingSubscriber.create({
    email: normalized,
    emailNormalized: normalized,
    name: 'Subscriber Person',
    role: 'customer',
    region: 'BE',
    locale: 'en',
    interestedServices: ['Plumbing'],
    serviceKeys: ['plumbing'],
    subscribedAt: new Date('2026-01-01T00:00:00.000Z'),
    consentVerifiedAt: new Date('2026-01-01T00:00:00.000Z'),
    unsubscribedAt: null,
    brevoUnsubscribedAt: null,
    unsubscribeToken: new Types.ObjectId().toHexString(),
    source: 'user_sync',
  });
};

const seedCampaign = (content: Record<string, unknown> = {}) =>
  MarketingCampaign.create({
    name: 'December newsletter',
    type: 'newsletter',
    audienceType: 'subscribers',
    status: 'draft',
    content: {
      en: {
        subject: 'News from Fixtract',
        htmlContent: '<p>Our December update for you.</p>',
        ...content,
      },
    },
    audience: { countries: [], interestedServices: [], serviceKeys: [], locales: [], roles: ['customer'] },
    deliveries: [],
  });

const brevoPaths = (method: string, path: RegExp) =>
  fake.requests.filter((request) => request.method === method && path.test(request.path));

beforeAll(async () => {
  if (!hasDisposableMongo) return;
  await mongoose.connect(testUri!, { dbName: 'fixera_campaign_live_send_test' });
  await Promise.all([MarketingCampaign.createIndexes(), MarketingSubscriber.createIndexes()]);

  brevoServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: any = undefined;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = raw;
      }
      const url = new URL(req.url || '/', 'http://fake.brevo');
      fake.requests.push({ method: req.method || 'GET', path: url.pathname, body });
      handleFakeBrevo(req.method || 'GET', url.pathname, body, res);
    });
  });
  await new Promise<void>((resolve) => brevoServer.listen(0, '127.0.0.1', () => resolve()));
  brevoBase = `http://127.0.0.1:${(brevoServer.address() as AddressInfo).port}`;

  for (const api of [ContactsApi, EmailCampaignsApi, ProcessApi, TransactionalEmailsApi]) {
    patchSdkBasePath(api);
  }
  // requestBrevoJson uses fetch with the production host; route it to the fake.
  globalThis.fetch = ((input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const local = url.replace('https://api.brevo.com/v3', brevoBase);
    return originalFetch(local, init);
  }) as typeof fetch;

  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
}, 30000);

afterAll(async () => {
  globalThis.fetch = originalFetch;
  if (!hasDisposableMongo) return;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await new Promise<void>((resolve) => brevoServer.close(() => resolve()));
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

beforeEach(async () => {
  if (!hasDisposableMongo) return;
  fake.requests = [];
  fake.failures = [];
  fake.templateHtml = '<p>Hi {{ contact.FIRSTNAME }},</p><p>Template body</p>';
  fake.campaignStatus = 'draft';
  process.env.MARKETING_CAMPAIGN_DRY_RUN = 'false';
  process.env.EMAIL_DEV_NO_SEND = 'false';
  process.env.BREVO_API_KEY = 'xkeysib-test-only';
  process.env.FROM_EMAIL = 'updates@example.test';
  process.env.BREVO_SENDER_NAME = 'Fixtract';
  process.env.JWT_SECRET = 'test-live-send-secret';
  delete process.env.BREVO_MARKETING_FOLDER_ID;
  await Promise.all(
    Object.values(mongoose.connection.collections).map((collection) => collection.deleteMany({})),
  );
});

afterEach(() => {
  process.env.MARKETING_CAMPAIGN_DRY_RUN = 'true';
  process.env.EMAIL_DEV_NO_SEND = 'true';
});

describeDb('live campaign send through the Brevo SDK (local fake Brevo)', () => {
  it('sends an inline campaign end to end with the request shapes Brevo requires', async () => {
    await seedSubscriber('reader@example.test');
    const campaign = await seedCampaign();

    const result = await sendMarketingCampaign(String(campaign._id), { forceNow: true });

    expect(result).toMatchObject({ ok: true });
    const stored = await MarketingCampaign.findById(campaign._id).lean();
    expect(stored?.status).toBe('sent');
    expect(stored?.deliveries).toEqual([
      expect.objectContaining({ locale: 'en', brevoListId: 101, brevoCampaignId: 900, brevoStatus: 'sent', recipientCount: 1 }),
    ]);
    const [created] = brevoPaths('POST', /^\/emailCampaigns$/);
    expect(created.body).toMatchObject({
      sender: { email: 'updates@example.test', name: 'Fixtract' },
      recipients: { listIds: [101] },
      subject: 'News from Fixtract',
    });
    expect(created.body.templateId).toBeUndefined();
    expect(created.body.htmlContent).toContain('{{ contact.UNSUB_TOKEN }}');
    const [imported] = brevoPaths('POST', /^\/contacts\/import$/);
    expect(imported.body.jsonBody).toEqual([
      expect.objectContaining({ email: 'reader@example.test' }),
    ]);
    expect(brevoPaths('POST', /^\/emailCampaigns\/900\/sendNow$/)).toHaveLength(1);
  });

  it('refreshes Brevo statistics for a sent campaign', async () => {
    await seedSubscriber('reader@example.test');
    const campaign = await seedCampaign();
    await sendMarketingCampaign(String(campaign._id), { forceNow: true });
    fake.campaignStatus = 'sent';

    const refreshed = await refreshCampaignStats(String(campaign._id));

    expect(refreshed?.deliveries[0]?.stats).toMatchObject({ sent: 1, delivered: 1, uniqueViews: 1 });
    expect(refreshed?.deliveries[0]?.error).toBeUndefined();
    expect(brevoPaths('GET', /^\/emailCampaigns\/900$/).length).toBeGreaterThan(0);
  });

  it('tells the admin to authorise the server IP when Brevo blocks an unknown IP address', async () => {
    await seedSubscriber('reader@example.test');
    const campaign = await seedCampaign();
    fake.failures.push({
      path: /.*/,
      status: 401,
      body: {
        code: 'unauthorized',
        message:
          'We have detected you are using an unrecognised IP address 203.0.113.9. If you performed this action make sure to add the new IP address in this link: https://app.brevo.com/security/authorised_ips',
      },
    });

    const result = await sendMarketingCampaign(String(campaign._id), { forceNow: true });

    expect(result.ok).toBe(false);
    const stored = await MarketingCampaign.findById(campaign._id).lean();
    expect(stored?.status).toBe('failed');
    expect(stored?.lastError).toMatch(/Authorised IPs/i);
    expect(stored?.lastError).toMatch(/203\.0\.113\.9/);
    expect(result).toMatchObject({ error: stored?.lastError });
  });

  it('names the invalid key setting when Brevo rejects the key itself', async () => {
    await seedSubscriber('reader@example.test');
    const campaign = await seedCampaign();
    fake.failures.push({ path: /.*/, status: 401, body: { code: 'unauthorized', message: 'Key not found' } });

    const result = await sendMarketingCampaign(String(campaign._id), { forceNow: true });

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ error: expect.stringMatching(/BREVO_API_KEY/) });
  });

  it('names FROM_EMAIL when Brevo rejects the sender, before any list is created', async () => {
    await seedSubscriber('reader@example.test');
    const campaign = await seedCampaign();
    fake.failures.push({
      method: 'GET',
      path: /^\/senders$/,
      status: 200,
      body: { senders: [{ id: 3, name: 'Other', email: 'other@example.test', active: true }] },
    });

    const result = await sendMarketingCampaign(String(campaign._id), { forceNow: true });

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({
      error: expect.stringMatching(/updates@example\.test.*not a verified sender/i),
    });
    expect(brevoPaths('POST', /^\/contacts\/lists$/)).toHaveLength(0);
  });

  it('reports an inactive sender with the setting to fix', async () => {
    await seedSubscriber('reader@example.test');
    const campaign = await seedCampaign();
    fake.failures.push({
      method: 'GET',
      path: /^\/senders$/,
      status: 200,
      body: { senders: [{ id: 1, name: 'Fixtract', email: 'Updates@Example.test', active: false }] },
    });

    const result = await sendMarketingCampaign(String(campaign._id), { forceNow: true });

    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/not yet verified|inactive/i) });
    expect(brevoPaths('POST', /^\/contacts\/lists$/)).toHaveLength(0);
  });

  it('fails fast without FROM_EMAIL and never imports contacts', async () => {
    await seedSubscriber('reader@example.test');
    const campaign = await seedCampaign();
    delete process.env.FROM_EMAIL;

    const result = await sendMarketingCampaign(String(campaign._id), { forceNow: true });

    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/FROM_EMAIL/) });
    expect(fake.requests.filter((request) => request.method === 'POST')).toHaveLength(0);
  });

  it('shows the template greeting rule instead of a generic failure', async () => {
    await seedSubscriber('reader@example.test');
    const campaign = await seedCampaign({ brevoTemplateId: 12 });
    fake.templateHtml = '<h1>December</h1><p>No greeting here</p>';

    const result = await sendMarketingCampaign(String(campaign._id), { forceNow: true });

    expect(result).toMatchObject({
      ok: false,
      error: expect.stringMatching(/must begin with a localized en greeting/),
    });
  });

  it('passes the reason Brevo gives for any other rejected request', async () => {
    await seedSubscriber('reader@example.test');
    const campaign = await seedCampaign();
    fake.failures.push({
      method: 'POST',
      path: /^\/emailCampaigns\/900\/sendNow$/,
      status: 402,
      body: { code: 'not_enough_credits', message: "You don't have enough credit to send your campaign. Please update your plan" },
    });

    const result = await sendMarketingCampaign(String(campaign._id), { forceNow: true });

    expect(result).toMatchObject({
      ok: false,
      error: expect.stringMatching(/enough credit/),
    });
  });
});
