/** How often a run over its budget is tried in total. */
const MAX_TRIES = 3;

/** A run this many times over its budget is a regression, not a slow moment. */
const HOPELESS_FACTOR = 3;

/**
 * Runs `run` and fails unless it finishes inside `budgetMs` at least once
 * in three tries (#542). Returns what the passing run returned.
 *
 * A CI runner now and then takes 50 times longer than usual for a moment
 * (a regular expression that is not compiled yet, a busy neighbour), so a
 * single measurement fails tests at random. Super-linear parsing is slow on
 * every try, and far enough over the budget to stop after the first one.
 *
 * `run` must give the same result every time. Build large inputs outside
 * it, so only the code under test is measured. An error it throws is the
 * test's failure at once, never a reason to try again.
 */
export async function withinBudget<T>(
  budgetMs: number,
  run: () => T,
  now: () => number = () => performance.now(),
): Promise<Awaited<T>> {
  const tries: number[] = [];
  while (tries.length < MAX_TRIES) {
    const start = now();
    const result = await run();
    const elapsed = now() - start;
    if (elapsed < budgetMs) return result;
    tries.push(Math.round(elapsed));
    if (elapsed > budgetMs * HOPELESS_FACTOR) break;
  }
  throw new Error(`Over the time budget of ${budgetMs} ms: took ${tries.join(", ")} ms`);
}
