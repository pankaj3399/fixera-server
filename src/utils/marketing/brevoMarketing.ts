import {
  ContactsApi,
  ContactsApiApiKeys,
  EmailCampaignsApi,
  EmailCampaignsApiApiKeys,
  CreateList,
  CreateUpdateFolder,
  CreateEmailCampaign,
  CreateEmailCampaignSender,
  CreateEmailCampaignRecipients,
  RequestContactImport,
  RequestContactImportJsonBodyInner,
  ProcessApi,
  ProcessApiApiKeys,
  CreateAttribute,
  RemoveContactFromList,
  UpdateContact,
  TransactionalEmailsApi,
  TransactionalEmailsApiApiKeys,
} from '@getbrevo/brevo';
import { assertTemplateGreetingContract, MarketingContentError } from './renderCampaign';

const FOLDER_NAME = 'Fixtract Campaigns';
const CONTACT_ATTRIBUTES = ['FIRSTNAME', 'REGION', 'LOCALE', 'UNSUB_TOKEN'] as const;
let folderIdPromise: Promise<number> | undefined;
let attributesPromise: Promise<void> | undefined;

function maskEmail(email: string): string {
  const trimmed = email.trim();
  const at = trimmed.indexOf('@');
  if (at <= 0) return '***';
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  const visible = local.slice(0, 1);
  return `${visible}***@${domain}`;
}

function requireApiKey(): string {
  const key = process.env.BREVO_API_KEY?.trim();
  if (!key) throw new Error('BREVO_API_KEY is not configured');
  return key;
}

function createContactsApi(): ContactsApi {
  const api = new ContactsApi();
  api.setApiKey(ContactsApiApiKeys.apiKey, requireApiKey());
  return api;
}

function createCampaignsApi(): EmailCampaignsApi {
  const api = new EmailCampaignsApi();
  api.setApiKey(EmailCampaignsApiApiKeys.apiKey, requireApiKey());
  return api;
}

function createProcessApi(): ProcessApi {
  const api = new ProcessApi();
  api.setApiKey(ProcessApiApiKeys.apiKey, requireApiKey());
  return api;
}

function createTransactionalEmailsApi(): TransactionalEmailsApi {
  const api = new TransactionalEmailsApi();
  api.setApiKey(TransactionalEmailsApiApiKeys.apiKey, requireApiKey());
  return api;
}

/** Brevo's own reason from an SDK (axios) or fetch failure, without secrets. */
function brevoProviderDetails(error: unknown): {
  status?: number;
  providerCode?: string;
  providerMessage?: string;
} {
  const value = error as {
    status?: number | string;
    statusCode?: number | string;
    providerCode?: string;
    providerMessage?: string;
    body?: { code?: unknown; message?: unknown };
    response?: { status?: number | string; data?: { code?: unknown; message?: unknown } };
  };
  const rawStatus = Number(value?.response?.status ?? value?.status ?? value?.statusCode);
  const data = value?.response?.data ?? value?.body;
  const providerMessage =
    typeof value?.providerMessage === 'string'
      ? value.providerMessage
      : typeof data?.message === 'string'
        ? data.message
        : undefined;
  const providerCode =
    typeof value?.providerCode === 'string'
      ? value.providerCode
      : typeof data?.code === 'string'
        ? data.code
        : undefined;
  return {
    ...(Number.isFinite(rawStatus) && rawStatus > 0 ? { status: rawStatus } : {}),
    ...(providerCode ? { providerCode: providerCode.slice(0, 80) } : {}),
    ...(providerMessage ? { providerMessage: providerMessage.replace(/\s+/g, ' ').trim().slice(0, 300) } : {}),
  };
}

function sanitizedBrevoError(error: unknown): {
  status?: number | string;
  code?: string;
  message: string;
  providerCode?: string;
  providerMessage?: string;
} {
  const value = error as {
    status?: number | string;
    code?: string;
    message?: string;
    response?: { status?: number | string };
  };
  const provider = brevoProviderDetails(error);
  return {
    status: value?.response?.status || value?.status,
    code: value?.code,
    message: typeof value?.message === 'string' ? value.message.slice(0, 200) : 'Brevo request failed',
    ...(provider.providerCode ? { providerCode: provider.providerCode } : {}),
    ...(provider.providerMessage ? { providerMessage: provider.providerMessage } : {}),
  };
}

/**
 * A failed Brevo call with the HTTP status and Brevo's own reason. Delivery
 * code turns it into an admin-facing explanation instead of a generic error.
 */
export class BrevoRequestError extends Error {
  readonly status?: number;
  readonly providerCode?: string;
  readonly providerMessage?: string;
  readonly operation: string;

  constructor(operation: string, cause: unknown) {
    super(`Brevo ${operation} failed`);
    this.name = 'BrevoRequestError';
    this.operation = operation;
    const details = brevoProviderDetails(cause);
    this.status = details.status;
    this.providerCode = details.providerCode;
    this.providerMessage = details.providerMessage;
  }
}

/** A server setting that blocks live delivery. The message names the setting. */
export class MarketingDeliveryConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MarketingDeliveryConfigError';
  }
}

/** Brevo's import is asynchronous; a slow import is retryable. */
export class BrevoImportPendingError extends Error {
  constructor(readonly processId: number, readonly timeoutMs: number) {
    super(`Brevo contact import ${processId} did not complete within ${timeoutMs}ms`);
    this.name = 'BrevoImportPendingError';
  }
}

function brevoRequestTimeoutMs(): number {
  const configured = Number(process.env.BREVO_REQUEST_TIMEOUT_MS);
  return Number.isFinite(configured)
    ? Math.min(Math.max(Math.floor(configured), 1_000), 120_000)
    : 15_000;
}

async function requestBrevoJson<T>(
  path: string,
  options: { method: 'GET' | 'POST'; body?: Record<string, unknown> },
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), brevoRequestTimeoutMs());
  try {
    const response = await fetch(`https://api.brevo.com/v3${path}`, {
      method: options.method,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'api-key': requireApiKey(),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      signal: controller.signal,
    });
    const raw = await response.text();
    let body: unknown = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      body = { message: raw.slice(0, 200) };
    }
    if (!response.ok) {
      const message =
        body && typeof body === 'object' && 'message' in body && typeof body.message === 'string'
          ? body.message
          : `Brevo request failed with status ${response.status}`;
      const error = new Error(message) as Error & {
        status?: number;
        response?: { status: number; data?: unknown };
      };
      error.status = response.status;
      error.response = { status: response.status, data: body };
      throw error;
    }
    return body as T;
  } finally {
    clearTimeout(timeout);
  }
}

export function isBrevoMarketingConfigured(): boolean {
  return Boolean(process.env.BREVO_API_KEY?.trim());
}

export function isMarketingDryRun(): boolean {
  return process.env.EMAIL_DEV_NO_SEND === 'true' || process.env.MARKETING_CAMPAIGN_DRY_RUN === 'true';
}

export async function sendBrevoTransactionalMarketingEmail(input: {
  to: string;
  subject: string;
  htmlContent: string;
  previewText?: string;
}): Promise<void> {
  if (isMarketingDryRun()) return;
  const fromEmail = process.env.FROM_EMAIL?.trim();
  if (!fromEmail) throw new Error('FROM_EMAIL is required to send a test email');
  try {
    await requestBrevoJson('/smtp/email', {
      method: 'POST',
      body: {
        sender: {
          email: fromEmail,
          name: process.env.BREVO_SENDER_NAME?.trim() || 'Fixtract',
        },
        to: [{ email: input.to }],
        subject: input.subject,
        htmlContent: input.htmlContent,
        ...(input.previewText ? { textContent: input.previewText } : {}),
      },
    });
  } catch (error) {
    console.error('[Brevo] test transactional email failed', sanitizedBrevoError(error));
    throw new Error('Brevo test email failed');
  }
}

async function setBrevoContactBlacklist(
  email: string,
  emailBlacklisted: boolean,
  operationLabel: 'suppression' | 'reactivation',
): Promise<boolean> {
  if (!isBrevoMarketingConfigured() || isMarketingDryRun()) return false;

  const contact = new UpdateContact();
  contact.emailBlacklisted = emailBlacklisted;
  try {
    await createContactsApi().updateContact(email.trim().toLowerCase(), contact);
    return true;
  } catch (error) {
    const details = sanitizedBrevoError(error);
    // No Brevo contact means there is nothing provider-side left to change.
    if (Number(details.status) === 404) return true;
    console.error(`[Brevo] contact ${operationLabel} failed`, {
      email: maskEmail(email),
      ...details,
    });
    throw new Error(`Brevo contact ${operationLabel} failed`);
  }
}

/**
 * GDPR erasure: delete the marketing contact (and its list memberships) from
 * Brevo. 'not_configured' when Brevo is off or in dry-run (nothing synced);
 * a missing contact counts as removed. Throws a sanitized error otherwise.
 */
export async function deleteBrevoMarketingContact(email: string): Promise<'removed' | 'not_configured'> {
  if (!isBrevoMarketingConfigured() || isMarketingDryRun()) return 'not_configured';
  const normalized = email.trim().toLowerCase();
  if (!normalized) return 'removed';
  try {
    await createContactsApi().deleteContact(normalized);
    return 'removed';
  } catch (error) {
    const details = sanitizedBrevoError(error);
    if (Number(details.status) === 404) return 'removed';
    console.error('[Brevo] contact deletion failed', { email: maskEmail(normalized), ...details });
    throw new Error('Brevo contact deletion failed');
  }
}

/**
 * Globally suppress a contact in Brevo so an opt-out applies to any Brevo
 * campaign/list, not only future Fixtract audience resolutions.
 * Returns false when delivery is intentionally disabled and should be retried
 * after Brevo is configured.
 */
export async function suppressBrevoMarketingContact(email: string): Promise<boolean> {
  return setBrevoContactBlacklist(email, true, 'suppression');
}

/**
 * Reverse a previous global marketing suppression after the user explicitly
 * opts back in. A missing provider contact is already safe: the next audience
 * import will create it without a blacklist.
 */
export async function restoreBrevoMarketingContact(email: string): Promise<boolean> {
  return setBrevoContactBlacklist(email, false, 'reactivation');
}

export async function listActiveBrevoTemplates(): Promise<
  Array<{ id: number; name: string; subject: string; tag: string; modifiedAt: string }>
> {
  const api = createTransactionalEmailsApi();
  const templates: Array<{
    id: number;
    name: string;
    subject: string;
    tag: string;
    modifiedAt: string;
  }> = [];
  let offset = 0;

  while (offset < 500) {
    const response = await api.getSmtpTemplates(true, 100, offset, 'desc');
    const page = response.body?.templates || [];
    templates.push(
      ...page.map((template) => ({
        id: template.id,
        name: template.name,
        subject: template.subject,
        tag: template.tag,
        modifiedAt: template.modifiedAt,
      })),
    );
    if (page.length < 100) break;
    offset += page.length;
  }

  return templates;
}

export async function assertBrevoMarketingTemplateContract(
  templateId: number,
  locale: 'en' | 'nl' | 'fr' | 'de',
): Promise<void> {
  await getBrevoMarketingTemplateHtml(templateId, locale);
}

export async function getBrevoMarketingTemplateHtml(
  templateId: number,
  locale: 'en' | 'nl' | 'fr' | 'de',
): Promise<string> {
  try {
    const response = await requestBrevoJson<{ htmlContent?: string }>(
      `/smtp/templates/${encodeURIComponent(String(templateId))}`,
      { method: 'GET' },
    );
    const htmlContent = response.htmlContent || '';
    assertTemplateGreetingContract(htmlContent, locale);
    return htmlContent;
  } catch (error) {
    if (error instanceof MarketingContentError) throw error;
    console.error('[Brevo] template contract lookup failed', {
      templateId,
      ...sanitizedBrevoError(error),
    });
    throw new BrevoRequestError(`template ${templateId} lookup`, error);
  }
}

/** Resolve or create the Fixtract marketing folder in Brevo. */
export async function resolveMarketingFolderId(): Promise<number> {
  const configured = Number(process.env.BREVO_MARKETING_FOLDER_ID);
  if (Number.isFinite(configured) && configured > 0) return configured;

  const api = createContactsApi();
  const folders = await api.getFolders(50, 0);
  const existing = (folders.body?.folders || []).find(
    (f: { name?: string; id?: number }) => f.name === FOLDER_NAME,
  );
  if (existing?.id) return existing.id;

  const body = new CreateUpdateFolder();
  body.name = FOLDER_NAME;
  const created = await api.createFolder(body);
  const id = created.body?.id;
  if (!id) throw new Error('Failed to create Brevo marketing folder');
  return id;
}

export async function createCampaignList(name: string): Promise<number> {
  if (!folderIdPromise) {
    folderIdPromise = resolveMarketingFolderId().catch((error) => {
      folderIdPromise = undefined;
      throw error;
    });
  }
  const folderId = await folderIdPromise;
  const api = createContactsApi();
  const list = new CreateList();
  list.name = name.slice(0, 100);
  list.folderId = folderId;
  let created;
  try {
    created = await api.createList(list);
  } catch (error) {
    console.error('[Brevo] createList failed', sanitizedBrevoError(error));
    throw new BrevoRequestError('contact list creation', error);
  }
  const id = created.body?.id;
  if (!id) throw new Error('Failed to create Brevo list');
  return id;
}

export type BrevoContactInput = {
  email: string;
  attributes?: Record<string, string | number | boolean>;
};

async function ensureMarketingContactAttributes(): Promise<void> {
  if (!attributesPromise) {
    attributesPromise = (async () => {
      const api = createContactsApi();
      const current = await api.getAttributes();
      const names = new Set((current.body?.attributes || []).map((attribute) => attribute.name));
      for (const name of CONTACT_ATTRIBUTES) {
        if (names.has(name)) continue;
        const attribute = new CreateAttribute();
        attribute.type = CreateAttribute.TypeEnum.Text;
        try {
          await api.createAttribute('normal', name, attribute);
        } catch (error) {
          // Another cold start may have created it after our initial read.
          const refreshed = await api.getAttributes();
          const nowExists = (refreshed.body?.attributes || []).some(
            (candidate) => candidate.name === name,
          );
          if (!nowExists) throw error;
        }
      }
    })().catch((error) => {
      attributesPromise = undefined;
      throw error;
    });
  }
  return attributesPromise;
}

async function waitForImport(processId: number): Promise<void> {
  const api = createProcessApi();
  const timeout = Math.min(
    Math.max(Number(process.env.BREVO_IMPORT_TIMEOUT_MS) || 60_000, 5_000),
    120_000,
  );
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const processState = await api.getProcess(processId);
    if (String(processState.body?.status) === 'completed') return;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new BrevoImportPendingError(processId, timeout);
}

/** Upsert contacts into a list and wait until Brevo has finished the asynchronous import. */
export async function syncContactsToList(
  listId: number,
  contacts: BrevoContactInput[],
): Promise<{ imported: number }> {
  if (contacts.length === 0) return { imported: 0 };

  await ensureMarketingContactAttributes();
  const api = createContactsApi();
  const targetEmails = new Set(contacts.map((contact) => contact.email.trim().toLowerCase()));
  const staleEmails: string[] = [];
  const pageSize = 500;
  let offset = 0;
  while (true) {
    const page = await api.getContactsFromList(listId, undefined, pageSize, offset, 'asc');
    const current = page.body?.contacts || [];
    for (const contact of current) {
      const email = contact.email?.trim().toLowerCase();
      if (email && !targetEmails.has(email)) staleEmails.push(email);
    }
    offset += current.length;
    if (current.length < pageSize || offset >= (page.body?.count || 0)) break;
  }

  // Brevo imports add list membership. Remove stale recipients first so retries
  // use the current consent/audience snapshot instead of an additive old list.
  for (let i = 0; i < staleEmails.length; i += 150) {
    const removal = new RemoveContactFromList();
    removal.emails = staleEmails.slice(i, i + 150);
    await api.removeContactFromList(listId, removal);
  }

  const chunkSize = 5000;
  let imported = 0;
  for (let i = 0; i < contacts.length; i += chunkSize) {
    const slice = contacts.slice(i, i + chunkSize);
    const req = new RequestContactImport();
    req.listIds = [listId];
    req.updateExistingContacts = true;
    req.jsonBody = slice.map((c) => {
      const row = new RequestContactImportJsonBodyInner();
      row.email = c.email;
      if (c.attributes) row.attributes = c.attributes;
      return row;
    });
    try {
      const result = await api.importContacts(req);
      await waitForImport(result.body.processId);
    } catch (error) {
      console.error('[Brevo] contact import failed', {
        listId,
        contacts: slice.length,
        sample: maskEmail(slice[0]?.email || ''),
        ...sanitizedBrevoError(error),
      });
      if (error instanceof BrevoImportPendingError) throw error;
      throw new BrevoRequestError('contact import', error);
    }
    imported += slice.length;
  }
  return { imported };
}

export type CreateBrevoCampaignInput = {
  name: string;
  subject: string;
  htmlContent: string;
  previewText?: string;
  listId: number;
  templateId?: number;
  scheduledAt?: Date | null;
  utmCampaign?: string;
  replyTo?: string;
  footer?: string;
};

export async function createBrevoCampaign(
  input: CreateBrevoCampaignInput,
): Promise<{ campaignId: number }> {
  const api = createCampaignsApi();
  const fromEmail = process.env.FROM_EMAIL?.trim();
  if (!fromEmail) throw new Error('FROM_EMAIL is required to send Brevo campaigns');

  const sender = new CreateEmailCampaignSender();
  sender.email = fromEmail;
  sender.name = process.env.BREVO_SENDER_NAME?.trim() || 'Fixtract';

  const recipients = new CreateEmailCampaignRecipients();
  recipients.listIds = [input.listId];

  const campaign = new CreateEmailCampaign();
  campaign.name = input.name.slice(0, 128);
  campaign.subject = input.subject;
  campaign.sender = sender;
  campaign.recipients = recipients;
  campaign.replyTo = input.replyTo || fromEmail;
  if (input.previewText) campaign.previewText = input.previewText;
  if (input.utmCampaign) {
    const utmCampaign = input.utmCampaign
      .replace(/[^a-zA-Z0-9 ]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (utmCampaign) campaign.utmCampaign = utmCampaign;
  }
  // Inline HTML is already rendered with the application footer. Passing a
  // Brevo footer as well would append it a second time. Template-backed
  // campaigns rely on Brevo to append the footer remotely.
  if (input.footer && !/data-fixera-marketing-footer\s*=\s*["']true["']/i.test(input.htmlContent)) {
    campaign.footer = input.footer;
  }
  if (input.templateId && Number.isFinite(input.templateId)) {
    campaign.templateId = input.templateId;
  } else {
    campaign.htmlContent = input.htmlContent;
  }
  if (input.scheduledAt && input.scheduledAt.getTime() > Date.now() + 60_000) {
    campaign.scheduledAt = input.scheduledAt.toISOString();
  }

  let created;
  try {
    created = await api.createEmailCampaign(campaign);
  } catch (error) {
    console.error('[Brevo] createEmailCampaign failed', sanitizedBrevoError(error));
    throw new BrevoRequestError('campaign creation', error);
  }
  const campaignId = created.body?.id;
  if (!campaignId) throw new Error('Brevo createEmailCampaign returned no id');

  return { campaignId };
}

/**
 * @getbrevo/brevo 3.0.1 sends the numeric campaign id as the request body of
 * sendEmailCampaignNow and getEmailCampaign. axios refuses a number body
 * ("Data after transformation must be a string, an ArrayBuffer, a Buffer, or
 * a Stream") before any request leaves the server, so these calls go through
 * the plain JSON client instead of the SDK.
 */
async function getBrevoEmailCampaign(campaignId: number): Promise<{
  status?: unknown;
  statistics?: {
    globalStats?: {
      sent?: number;
      delivered?: number;
      uniqueViews?: number;
      uniqueClicks?: number;
      unsubscriptions?: number;
      softBounces?: number;
      hardBounces?: number;
    };
  };
}> {
  return requestBrevoJson(
    `/emailCampaigns/${encodeURIComponent(String(campaignId))}?statistics=globalStats`,
    { method: 'GET' },
  );
}

export async function sendBrevoCampaignNow(campaignId: number): Promise<void> {
  try {
    await requestBrevoJson(`/emailCampaigns/${encodeURIComponent(String(campaignId))}/sendNow`, {
      method: 'POST',
    });
  } catch (error) {
    const current = await getBrevoEmailCampaign(campaignId).catch(() => null);
    if (['sent', 'queued', 'in_process'].includes(String(current?.status))) return;
    console.error('[Brevo] sendEmailCampaignNow failed', {
      campaignId,
      ...sanitizedBrevoError(error),
    });
    throw new BrevoRequestError('campaign send', error);
  }
}

export async function fetchBrevoCampaignStats(campaignId: number): Promise<{
  sent: number;
  delivered: number;
  uniqueViews: number;
  uniqueClicks: number;
  unsubscriptions: number;
  softBounces: number;
  hardBounces: number;
  status?: string;
}> {
  const body = await getBrevoEmailCampaign(campaignId);
  const global = body?.statistics?.globalStats;
  return {
    sent: global?.sent ?? 0,
    delivered: global?.delivered ?? 0,
    uniqueViews: global?.uniqueViews ?? 0,
    uniqueClicks: global?.uniqueClicks ?? 0,
    unsubscriptions: global?.unsubscriptions ?? 0,
    softBounces: global?.softBounces ?? 0,
    hardBounces: global?.hardBounces ?? 0,
    status: body?.status != null ? String(body.status) : undefined,
  };
}

/**
 * Live delivery preflight. Brevo only sends campaigns from a sender that is
 * registered and verified in the account, so check FROM_EMAIL before any list,
 * contact import or campaign draft is created.
 */
export async function assertBrevoMarketingSender(): Promise<void> {
  const fromEmail = process.env.FROM_EMAIL?.trim();
  if (!fromEmail) {
    throw new MarketingDeliveryConfigError(
      'FROM_EMAIL is not set on the server. Set it to a sender address that is verified in Brevo, then send again.',
    );
  }
  let senders: Array<{ email?: unknown; active?: unknown }>;
  try {
    const response = await requestBrevoJson<{ senders?: Array<{ email?: unknown; active?: unknown }> }>(
      '/senders',
      { method: 'GET' },
    );
    senders = Array.isArray(response.senders) ? response.senders : [];
  } catch (error) {
    console.error('[Brevo] sender lookup failed', sanitizedBrevoError(error));
    throw new BrevoRequestError('sender lookup', error);
  }
  const wanted = fromEmail.toLowerCase();
  const sender = senders.find(
    (candidate) => typeof candidate.email === 'string' && candidate.email.trim().toLowerCase() === wanted,
  );
  if (!sender) {
    throw new MarketingDeliveryConfigError(
      `FROM_EMAIL ${fromEmail} is not a verified sender in Brevo. Add and verify it in Brevo under Senders, domains and dedicated IPs, or set FROM_EMAIL to a sender that is already verified there.`,
    );
  }
  if (sender.active === false) {
    throw new MarketingDeliveryConfigError(
      `FROM_EMAIL ${fromEmail} is registered in Brevo but not yet verified (inactive). Confirm the verification email Brevo sent to that address, then send again.`,
    );
  }
}

const UNRECOGNISED_IP_RE = /unrecogni[sz]ed IP address\s+([0-9a-f.:]+)/i;

function providerReason(message: string | undefined): string {
  if (!message) return '';
  return message
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/[\s.:,;]+$/, '')
    .trim()
    .slice(0, 200);
}

/**
 * Admin-facing explanation for a failed live campaign send. It names the
 * Brevo setting or server variable to fix and never contains a key or a stack.
 * Returns undefined for failures that have no safe, specific explanation.
 */
export function describeMarketingDeliveryFailure(error: unknown): string | undefined {
  if (error instanceof MarketingContentError || error instanceof MarketingDeliveryConfigError) {
    return error.message;
  }
  if (error instanceof BrevoImportPendingError) {
    return 'Brevo is still importing the contacts for this campaign. Send it again in a few minutes; the imported contacts are kept.';
  }
  const details =
    error instanceof BrevoRequestError
      ? { status: error.status, providerCode: error.providerCode, providerMessage: error.providerMessage }
      : brevoProviderDetails(error);
  const operation = error instanceof BrevoRequestError ? error.operation : 'request';
  if (!details.status) {
    if (error instanceof BrevoRequestError) {
      return `Brevo could not be reached during the ${operation}. Try again in a few minutes.`;
    }
    return undefined;
  }
  const reason = providerReason(details.providerMessage);
  if (details.status === 401) {
    const ip = UNRECOGNISED_IP_RE.exec(details.providerMessage || '')?.[1]?.replace(/[.:]+$/, '');
    if (ip) {
      return `Brevo blocked this server's IP address ${ip}. In Brevo, open Security > Authorised IPs and either add this address or deactivate IP blocking, because the server's address changes between requests.`;
    }
    return `Brevo did not accept the BREVO_API_KEY set on the server${reason ? ` (${reason})` : ''}. Create a new key in Brevo and update BREVO_API_KEY.`;
  }
  if (details.status === 400 && /sender/i.test(details.providerMessage || '')) {
    const fromEmail = process.env.FROM_EMAIL?.trim() || 'address';
    return `Brevo rejected the sender FROM_EMAIL ${fromEmail}${reason ? ` (${reason})` : ''}. Verify this address as a sender in Brevo.`;
  }
  if (details.status === 402) {
    return `Brevo refused the ${operation}: ${reason || 'the account has no sending credits left'}. Check the Brevo plan and credits.`;
  }
  if (details.status === 403) {
    return `Brevo refused the ${operation}: ${reason || 'permission denied'}. Check that the Brevo account is activated for email campaigns.`;
  }
  if (details.status === 404 && /^template /.test(operation)) {
    return `The Brevo ${operation.replace(/ lookup$/, '')} was not found. Choose an active template in the campaign.`;
  }
  return `Brevo rejected the ${operation} with status ${details.status}${reason ? `: ${reason}` : ''}.`;
}
