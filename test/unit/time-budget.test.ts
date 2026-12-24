import { describe, test, expect } from "bun:test";
import { withinBudget } from "../time-budget.ts";

/** A clock on which the runs take `durations`, one after the other. */
function clock(durations: number[]): { now: () => number; runs: () => number } {
  let time = 0;
  let reads = 0;
  return {
    now: () => {
      /** Every second reading ends a run. */
      if (reads % 2 === 1) time += durations[(reads - 1) / 2] ?? 0;
      reads += 1;
      return time;
    },
    runs: () => reads / 2,
  };
}

/** The message `run` fails with, or "passed". */
async function failure(run: Promise<unknown>): Promise<string> {
  try {
    await run;
    return "passed";
  } catch (err) {
    return err instanceof Error ? err.message : "not an Error";
  }
}

describe("withinBudget (#542)", () => {
  test("a run inside the budget passes at once, with its result", async () => {
    const { now, runs } = clock([99]);
    expect(await withinBudget(100, () => "result", now)).toBe("result");
    expect(runs()).toBe(1);
  });

  test("one slow moment is tried again", async () => {
    const { now, runs } = clock([250, 130, 9]);
    expect(await withinBudget(100, () => "result", now)).toBe("result");
    expect(runs()).toBe(3);
  });

  test("slow on every try fails and names the times", async () => {
    const { now, runs } = clock([150, 140, 100, 1]);
    expect(await failure(withinBudget(100, () => null, now))).toContain(
      "Over the time budget of 100 ms: took 150, 140, 100 ms",
    );
    expect(runs()).toBe(3);
  });

  test("far over the budget fails without another try", async () => {
    const { now, runs } = clock([301, 1]);
    expect(await failure(withinBudget(100, () => null, now))).toContain("took 301 ms");
    expect(runs()).toBe(1);
  });

  test("async work is measured until it settles", async () => {
    expect(await failure(withinBudget(5, () => Bun.sleep(30)))).toContain(
      "Over the time budget",
    );
    expect(await withinBudget(5_000, () => Promise.resolve(7))).toBe(7);
  });

  test("an error of the run is not tried again", async () => {
    let runs = 0;
    const failing = (): never => {
      runs += 1;
      throw new Error("wrong result");
    };
    expect(await failure(withinBudget(100, failing))).toContain("wrong result");
    expect(runs).toBe(1);
  });
});
