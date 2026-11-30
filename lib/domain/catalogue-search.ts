/**
 * Bounded lexical extraction, currently used only by the disposable commerce
 * experiment. This is not an AI model, an authorization boundary, or an
 * availability guarantee.
 */
const STOP = new Set([
  "a", "an", "and", "are", "can", "could", "do", "for", "have", "i", "is", "me", "my", "need",
  "please", "show", "some", "the", "want", "what", "which", "with", "you", "your",
]);

export function catalogueSearchTerms(query: string): string[] {
  const words = query.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const terms = words.filter((word) => word.length > 1 && !STOP.has(word)).map((word) => {
    if (word.length > 4 && word.endsWith("es")) return word.slice(0, -2);
    if (word.length > 3 && word.endsWith("s")) return word.slice(0, -1);
    return word;
  });
  return [...new Set(terms)].slice(0, 6);
}
