import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

const { connect, chatEnabled, channels, bookings } = vi.hoisted(() => ({
  connect: vi.fn(async () => undefined),
  chatEnabled: vi.fn(async () => false),
  channels: vi.fn(),
  bookings: vi.fn(async () => []),
}));

vi.mock('../../../config/db', () => ({ default: connect }));
vi.mock('../../../utils/support/settings', () => ({
  isSupportChatEnabled: chatEnabled,
  supportChannelsForRole: channels,
}));
vi.mock('../../../utils/support/bookings', () => ({ listSupportBookingOptions: bookings }));
const { ticketExists, legacyExists } = vi.hoisted(() => ({
  ticketExists: vi.fn(async () => null as unknown),
  legacyExists: vi.fn(async () => null as unknown),
}));
vi.mock('../../../models/supportTicket', () => ({ default: { exists: ticketExists } }));
vi.mock('../../../models/meetingRequest', () => ({ default: { exists: legacyExists } }));

import { getSupportCapabilities } from '../../../handlers/Support/config';

const mockRes = () => {
  const res = {
    statusCode: 200,
    body: undefined as any,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res as Response & { statusCode: number; body: any };
};

describe('support capabilities for manual meeting links', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    channels.mockReturnValue({ tickets: true, meetings: true, chat: false });
  });

  it('advertises meeting booking as available in manual-link mode', async () => {
    const res = mockRes();
    await getSupportCapabilities(
      {
        user: { _id: 'p1', role: 'professional', name: 'Piet', email: 'piet@example.com' },
      } as unknown as Request,
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.data).toMatchObject({
      role: 'professional',
      canPlanMeeting: true,
      meetingProviderAvailable: true,
      meetingBookingAvailable: true,
      meetingLinkMode: 'manual',
      meetingLinkSuppliedByAdmin: true,
      meetingConfirmationRequiresLink: true,
      meetingDurationMinutes: 30,
    });
  });

  it('keeps meetings unavailable to customers while leaving the manual-link flags truthful', async () => {
    const res = mockRes();
    await getSupportCapabilities(
      {
        user: { _id: 'c1', role: 'customer', name: 'Jan', email: 'jan@example.com' },
      } as unknown as Request,
      res,
    );
    expect(res.body.data).toMatchObject({
      role: 'customer',
      canPlanMeeting: false,
      meetingBookingAvailable: true,
      meetingLinkMode: 'manual',
    });
  });

  it('hides the professional-only reasons from customers (round 5 S-2)', async () => {
    const res = mockRes();
    await getSupportCapabilities(
      { user: { _id: 'c1', role: 'customer' } } as unknown as Request,
      res,
    );
    const ids = res.body.data.reasons.map((reason: { id: string }) => reason.id);
    expect(ids).not.toContain('project_creation');
    expect(ids).not.toContain('customer');
    expect(ids).not.toContain('availability_service_area');
    expect(ids).toContain('booking');
    expect(ids).toContain('other');
    expect(res.body.data.ticketReasons).toEqual(ids);
  });

  it('keeps every reason for professionals', async () => {
    const res = mockRes();
    await getSupportCapabilities(
      { user: { _id: 'p1', role: 'professional' } } as unknown as Request,
      res,
    );
    expect(res.body.data.reasons).toHaveLength(13);
    expect(res.body.data.ticketReasons).toContain('availability_service_area');
  });

  it('gives a plain customer no meeting tab (round 5 S-1)', async () => {
    const res = mockRes();
    await getSupportCapabilities({ user: { _id: 'c1', role: 'customer' } } as unknown as Request, res);
    expect(res.body.data).toMatchObject({ canPlanMeeting: false, hasMeetingHistory: false });
    expect(ticketExists).toHaveBeenCalledWith({ userId: 'c1', kind: 'meeting' });
  });

  it('keeps meeting history for a former professional who owns meetings', async () => {
    ticketExists.mockResolvedValueOnce({ _id: 'm1' });
    const res = mockRes();
    await getSupportCapabilities({ user: { _id: 'c1', role: 'customer' } } as unknown as Request, res);
    expect(res.body.data).toMatchObject({ canPlanMeeting: false, hasMeetingHistory: true });
  });
});
