/** Longest accepted search text; longer input is cut. */
export const CMS_SEARCH_MAX_LENGTH = 100;

/** Lower-case, accent-free text, so "renovatie" finds "Rénovatie". */
function foldText(value: string): string {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

function plainText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&#39;|&rsquo;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

/** Words to look for; empty when nothing was searched. */
export function cmsSearchTerms(value: unknown): string[] {
  if (typeof value !== "string") return [];
  return [...new Set(foldText(value.slice(0, CMS_SEARCH_MAX_LENGTH)).split(/\s+/).filter(Boolean))];
}

interface SearchableDoc {
  _id: unknown;
  slug?: string;
  title?: string;
  excerpt?: string;
  body?: string;
  tags?: string[];
  translatedFrom?: unknown;
}

function docMatches(doc: SearchableDoc, terms: string[]): boolean {
  const text = foldText(
    [doc.title, doc.excerpt, (doc.tags || []).join(" "), plainText(doc.body || "")].filter(Boolean).join(" ")
  );
  return terms.every((term) => text.includes(term));
}

/**
 * Returns a test for "this article matches the search in at least one language".
 * `corpus` holds every publicly visible language version, so a word typed in
 * English finds an article that is shown in Dutch. Versions belong together
 * through `translatedFrom` or, for older content, a shared slug.
 */
export function cmsSearchMatcher(corpus: SearchableDoc[], terms: string[]): (doc: SearchableDoc) => boolean {
  const families = new Set<string>();
  const slugs = new Set<string>();
  const familyOf = (doc: SearchableDoc) => String(doc.translatedFrom || doc._id);
  for (const doc of corpus) {
    if (!docMatches(doc, terms)) continue;
    families.add(familyOf(doc));
    if (doc.slug) slugs.add(doc.slug);
  }
  return (doc) => families.has(familyOf(doc)) || (!!doc.slug && slugs.has(doc.slug));
}
