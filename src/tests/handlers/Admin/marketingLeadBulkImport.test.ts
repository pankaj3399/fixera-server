import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as XLSX from 'xlsx';

const mocks = vi.hoisted(() => ({ bulkWrite: vi.fn(), find: vi.fn(), create: vi.fn(), suppressed: vi.fn() }));
vi.mock('../../../models/marketingLead', () => ({ default: { bulkWrite: mocks.bulkWrite, find: mocks.find } }));
vi.mock('../../../models/marketingLeadImport', () => ({ default: { create: mocks.create } }));
vi.mock('../../../utils/marketing/suppression', () => ({
  loadSuppressedEmailSet: mocks.suppressed,
  leadSuppressionState: vi.fn(), loadGlobalSuppressionReasons: vi.fn(), loadUnsubscribedSubscriberReasons: vi.fn(),
}));
vi.mock('../../../utils/marketing/serviceCatalog', async (original) => ({
  ...(await original<typeof import('../../../utils/marketing/serviceCatalog')>()),
  loadMarketingServiceOptions: async () => [{ key: 'plumbing', label: 'Plumbing', countries: ['BE'] }],
}));

import { importMarketingLeads } from '../../../handlers/Admin/marketingLeads';

const runImport = async (count: number) => {
  const rows = Array.from({ length: count }, (_, i) => [`p${i}@example.com`, 'BE', 'nl', 'Plumbing']);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Email', 'Country', 'Language', 'Service'], ...rows]), 'L');
  const res: any = { status: vi.fn(() => res), json: vi.fn(() => res) };
  await importMarketingLeads({
    admin: { _id: 'a'.repeat(24) },
    file: { originalname: 'leads.xlsx', buffer: XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) },
  } as any, res);
  return res.json.mock.calls[0][0].data;
};
const allUpserted = (operations: unknown[]) => ({ upsertedIds: Object.fromEntries(operations.map((_, i) => [i, `id${i}`])) });

describe('bulk lead import', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.create.mockImplementation(async (doc: any) => ({ ...doc, _id: 'b'.repeat(24), save: vi.fn() }));
    mocks.suppressed.mockResolvedValue(new Set());
    const query: any = { select: () => query, sort: () => query, lean: async () => [] };
    mocks.find.mockReturnValue(query);
    mocks.bulkWrite.mockImplementation(async (operations: unknown[]) => allUpserted(operations));
  });

  it('writes a large file in batches', async () => {
    const data = await runImport(12_500);
    expect(data.summary).toMatchObject({ totalRows: 12_500, importedRows: 12_500, duplicateRows: 0, failedRows: 0 });
    expect(mocks.bulkWrite).toHaveBeenCalledTimes(13);
    expect(Math.max(...mocks.find.mock.calls.map(([filter]) => filter.emailNormalized.$in.length))).toBe(5000);
  });

  it('counts existing leads as duplicates', async () => {
    mocks.bulkWrite.mockResolvedValue({ upsertedIds: { 1: 'new' } });
    expect((await runImport(3)).summary).toMatchObject({ importedRows: 1, duplicateRows: 2, failedRows: 0 });
  });

  it('keeps the saved rows when some rows fail', async () => {
    mocks.bulkWrite.mockRejectedValue(Object.assign(new Error('bulk'), {
      result: { upsertedIds: { 0: 'new' } },
      writeErrors: [{ index: 1, code: 11000 }, { index: 2, code: 121 }],
    }));
    const data = await runImport(4);
    expect(data.summary).toMatchObject({ importedRows: 1, duplicateRows: 2, failedRows: 1 });
    expect(data.errors).toEqual([{ row: 4, message: 'This row could not be saved. Try again.' }]);
  });

  it('reports every row as failed when the database is unreachable', async () => {
    mocks.bulkWrite.mockRejectedValue(new Error('connection lost'));
    expect((await runImport(3)).summary).toMatchObject({ importedRows: 0, duplicateRows: 0, failedRows: 3 });
  });
});
