import { beforeEach, describe, expect, it, vi } from 'vitest';

const { find } = vi.hoisted(() => ({ find: vi.fn() }));
vi.mock('../../../models/cmsContent', () => ({
  default: { find },
  CMS_CONTENT_TYPES: ['blog', 'news', 'faq', 'policy', 'landing'],
  FAQ_CATEGORIES: [{ slug: 'general', name: 'General' }],
  FAQ_CATEGORY_SLUGS: ['general'],
}));
vi.mock('../../../models/user', () => ({ default: { find: vi.fn() } }));
vi.mock('../../../config/db', () => ({ default: vi.fn(async () => undefined) }));
vi.mock('../../../utils/cmsPresign', () => ({
  presignCmsDoc: async (doc: unknown) => doc,
  presignCmsDocs: async (docs: unknown[]) => docs,
}));

import { listPublicCmsContent, listPublicFaq } from '../../../handlers/Public/cms';

const doc = (id: string, locale: string, fields: Record<string, unknown>) => ({
  _id: id, type: 'blog', slug: id, locale, status: 'published', tags: [], activeCountries: [], body: '', ...fields,
});
const roof = doc('roof', 'en', { title: 'Roof insulation', body: '<p>Keep the <b>heat</b> inside</p>', relatedServiceSlug: 'roofing', publishedAt: '2026-03-01T10:00:00Z' });
const roofNl = doc('dak', 'nl', { title: 'Dakisolatie', translatedFrom: 'roof', relatedServiceSlug: 'roofing', publishedAt: '2026-03-01T10:00:00Z' });
const paint = doc('paint', 'en', { title: 'Peinture & Rénovation', relatedServiceSlug: 'painting', publishedAt: '2025-12-31T23:30:00Z' });
const hidden = doc('hidden', 'en', { title: 'Secret heat', activeCountries: ['FR'], publishedAt: '2024-01-01T00:00:00Z' });
const draft = doc('draft', 'en', { title: 'Draft heat', status: 'draft', publishedAt: '2023-01-01T00:00:00Z' });

function useDocs(all: any[]) {
  find.mockImplementation((filter: any) => {
    const rows = all.filter((row) =>
      (!filter.type || row.type === filter.type) &&
      (!filter.status || row.status === filter.status) &&
      (!filter.locale || row.locale === filter.locale) &&
      (!filter._id || filter._id.$in.includes(row._id)));
    const query: any = { select: () => query, sort: () => query, lean: async () => rows.map((row) => ({ ...row })) };
    return query;
  });
}
const call = async (handler: any, query: Record<string, string>, type = 'blog') => {
  const res: any = { status: vi.fn(() => res), json: vi.fn(() => res) };
  await handler({ params: { type }, query, get: (name: string) => (name === 'x-fixera-content-country' ? 'BE' : undefined) }, res);
  expect(res.status).toHaveBeenCalledWith(200);
  return res.json.mock.calls[0][0].data;
};
const ids = (data: any) => data.items.map((item: any) => item._id);

describe('public CMS search and filters', () => {
  beforeEach(() => useDocs([roof, roofNl, paint, hidden, draft]));

  it('finds an article by a word from another language and shows the visitor\'s version', async () => {
    const data = await call(listPublicCmsContent, { locale: 'nl', q: 'HEAT' });
    expect(ids(data)).toEqual(['dak']);
    expect(data.pagination.total).toBe(1);
    expect(ids(await call(listPublicCmsContent, { locale: 'en', q: 'dakisolatie' }))).toEqual(['roof']);
  });

  it('ignores accents, needs every word and treats special characters as text', async () => {
    expect(ids(await call(listPublicCmsContent, { q: 'renovation peinture' }))).toEqual(['paint']);
    expect(ids(await call(listPublicCmsContent, { q: 'peinture roof' }))).toEqual([]);
    expect(ids(await call(listPublicCmsContent, { q: '.*' }))).toEqual([]);
    expect(ids(await call(listPublicCmsContent, { q: '<b>' }))).toEqual([]);
  });

  it('puts title matches first and does not match the middle of a word in the text', async () => {
    useDocs([
      doc('blinds', 'en', { title: 'Blinds', body: 'A weatherproof motor', publishedAt: '2026-09-01T00:00:00Z' }),
      doc('walls', 'en', { title: 'Walls', body: 'Below the roof', publishedAt: '2026-08-01T00:00:00Z' }),
      doc('reno', 'en', { title: 'Woningrenovatie', publishedAt: '2026-07-01T00:00:00Z' }),
      roof,
    ]);
    expect(ids(await call(listPublicCmsContent, { q: 'roof' }))).toEqual(['roof', 'walls']);
    expect(ids(await call(listPublicCmsContent, { q: 'renovatie' }))).toEqual(['reno']);
  });

  it('filters by service and by year, and keeps offering every choice', async () => {
    const byService = await call(listPublicCmsContent, { locale: 'nl', serviceSlug: 'roofing' });
    expect(ids(byService)).toEqual(['dak']);
    expect(byService.filters).toEqual({ services: ['painting', 'roofing'], years: [2026, 2025] });
    expect(ids(await call(listPublicCmsContent, { year: '2025' }))).toEqual(['paint']);
    expect(ids(await call(listPublicCmsContent, { year: '2025', serviceSlug: 'roofing' }))).toEqual([]);
  });

  it('searches FAQ questions and answers in any language', async () => {
    useDocs([
      { ...roof, type: 'faq', category: 'general' },
      { ...roofNl, type: 'faq', category: 'general' },
      { ...paint, type: 'faq', category: 'general' },
    ]);
    const data = await call(listPublicFaq, { locale: 'nl', q: 'heat' });
    expect(data.groups.flatMap((group: any) => group.items.map((item: any) => item._id))).toEqual(['dak']);
    expect((await call(listPublicFaq, { q: 'nothing' })).groups).toEqual([]);
  });
});
