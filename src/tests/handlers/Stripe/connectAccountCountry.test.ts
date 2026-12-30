import { beforeEach, describe, expect, it, vi } from 'vitest';

// Address suggestions store the business country in the site language, so
// Stripe account creation must understand more than English names. No Stripe
// call is made: the SDK and the User model are replaced by stubs.
const accountsCreate = vi.hoisted(() => vi.fn());
const findById = vi.hoisted(() => vi.fn());

vi.mock('../../../services/stripe', () => ({
  stripe: { accounts: { create: accountsCreate } },
  STRIPE_CONFIG: { environment: 'test' },
}));
vi.mock('../../../models/user', () => ({ default: { findById } }));

import { createConnectAccount } from '../../../handlers/Stripe/connectAccount';

const createFor = async (country?: string) => {
  findById.mockResolvedValue({
    _id: 'u1',
    role: 'professional',
    email: 'pro@example.test',
    businessInfo: { companyName: 'Acme', country },
    save: vi.fn(async () => undefined),
  });
  const res: any = {};
  res.status = vi.fn(() => res);
  res.json = vi.fn(() => res);
  await createConnectAccount({ user: { _id: 'u1' } } as any, res);
  return res;
};

describe('Stripe account country', () => {
  beforeEach(() => {
    accountsCreate.mockReset();
    accountsCreate.mockResolvedValue({ id: 'acct_test' });
  });

  it.each([
    ['België', 'BE'], ['Belgique', 'BE'], ['Belgium', 'BE'], ['be', 'BE'],
    ['Nederland', 'NL'], ['Pays-Bas', 'NL'], ['Frankrijk', 'FR'], ['Duitsland', 'DE'],
    ['Czech Republic', 'CZ'], ['Malta', 'MT'], ['United Kingdom', 'GB'], ['Switzerland', 'CH'], ['JP', 'JP'],
  ])('creates the account for %s in %s', async (country, code) => {
    const res = await createFor(country);
    expect(accountsCreate).toHaveBeenCalledWith(expect.objectContaining({ country: code }));
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  it.each([undefined, '', 'Atlantis'])('refuses %s instead of guessing a country', async (country) => {
    const res = await createFor(country);
    expect(accountsCreate).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.objectContaining({ code: 'INVALID_COUNTRY' }) }),
    );
  });
});
