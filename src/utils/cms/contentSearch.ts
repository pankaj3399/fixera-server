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

/** True when `term` begins a word of `text`: "roof" finds "roofing", not "weatherproof". */
function startsWord(text: string, term: string): boolean {
  for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + 1)) {
    if (at === 0 || !/[\p{L}\p{N}]/u.test(text[at - 1])) return true;
  }
  return false;
}

/**
 * 0 when a word is missing, otherwise the rank of the weakest word: 3 for the
 * start of a word in the title, 2 for a tag or inside a title word (Dutch
 * compounds: "renovatie" in "woningrenovatie"), 1 for the summary or text.
 */
function docScore(doc: SearchableDoc, terms: string[]): number {
  const title = foldText(doc.title || "");
  const tags = foldText((doc.tags || []).join(" "));
  const text = foldText(`${doc.excerpt || ""} ${plainText(doc.body || "")}`);
  return Math.min(
    ...terms.map((term) => {
      if (startsWord(title, term)) return 3;
      if (title.includes(term) || startsWord(tags, term)) return 2;
      return startsWord(text, term) ? 1 : 0;
    })
  );
}

/**
 * Returns the search score of an article: the best score of its language
 * versions, 0 when none matches. `corpus` holds every publicly visible version,
 * so a word typed in English finds an article that is shown in Dutch. Versions
 * belong together through `translatedFrom` or, for older content, a shared slug.
 */
export function cmsSearchScorer(corpus: SearchableDoc[], terms: string[]): (doc: SearchableDoc) => number {
  const families = new Map<string, number>();
  const slugs = new Map<string, number>();
  const familyOf = (doc: SearchableDoc) => String(doc.translatedFrom || doc._id);
  const keepBest = (scores: Map<string, number>, key: string, score: number) =>
    scores.set(key, Math.max(score, scores.get(key) ?? 0));
  for (const doc of corpus) {
    const score = docScore(doc, terms);
    if (score === 0) continue;
    keepBest(families, familyOf(doc), score);
    if (doc.slug) keepBest(slugs, doc.slug, score);
  }
  return (doc) => Math.max(families.get(familyOf(doc)) ?? 0, (doc.slug && slugs.get(doc.slug)) || 0);
}
