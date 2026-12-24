/** A count with its noun: "1 domain", "3 domains". For nouns that take a plain "s". */
export function countOf(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}
