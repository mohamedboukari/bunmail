import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * CI runs the integration tests in parallel parts (#579). A part that
 * misses files still passes, so nothing would show it: these tests check
 * that the parts together run every file, and that `ci`, the only check
 * branch protection requires, waits for every job.
 */

const workflow: unknown = Bun.YAML.parse(
  readFileSync(join(import.meta.dir, "../../.github/workflows/ci.yml"), "utf8"),
);

/** The value at a path of keys, `undefined` when a key is missing. */
function at(value: unknown, ...keys: string[]): unknown {
  let current = value;
  for (const key of keys) {
    if (typeof current !== "object" || current === null) return undefined;
    current = Object.entries(current).find(([name]) => name === key)?.[1];
  }
  return current;
}

describe("the CI workflow", () => {
  test("the parts are numbered 1 to N, as `--shard=<part>/<number of parts>` needs", () => {
    const parts = at(workflow, "jobs", "integration", "strategy", "matrix", "part");
    if (!Array.isArray(parts)) throw new Error("the integration job has no parts");
    expect(parts).toEqual(parts.map((_, index) => index + 1));
    expect(parts.length).toBeGreaterThan(1);
    /** Another matrix key would multiply the number of jobs the parts divide by. */
    expect(at(workflow, "jobs", "integration", "strategy", "matrix")).toEqual({
      part: parts,
    });
  });

  test("`ci` always runs and needs every job except the changelog check", () => {
    const jobs = Object.keys(at(workflow, "jobs") ?? {});
    const needed = jobs.filter((job) => job !== "ci" && job !== "changelog");
    expect(at(workflow, "jobs", "ci", "needs")).toEqual(needed);
    expect(at(workflow, "jobs", "ci", "if")).toBe("always()");
  });
});

describe("bun test --shard", () => {
  const PARTS = 4;
  const directory = mkdtempSync(join(tmpdir(), "bunmail-shard-"));
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  test("runs every file in exactly one part", async () => {
    /** Not a multiple of the parts, so they cannot all be the same size. */
    const files = Array.from({ length: 10 }, (_, index) => `file-${index}.test.ts`);
    for (const file of files) {
      writeFileSync(
        join(directory, file),
        `import { test } from "bun:test"; test("t", () => {});`,
      );
    }
    const ran = await Promise.all(
      Array.from({ length: PARTS }, async (_, index) => {
        const report = join(directory, `part-${index + 1}.xml`);
        const run = Bun.spawn(
          [
            process.execPath,
            "test",
            `--shard=${index + 1}/${PARTS}`,
            "--reporter=junit",
            `--reporter-outfile=${report}`,
          ],
          { cwd: directory, stdout: "ignore", stderr: "ignore" },
        );
        expect(await run.exited).toBe(0);
        const names = readFileSync(report, "utf8").match(/file-\d+\.test\.ts/g);
        return [...new Set(names)];
      }),
    );
    for (const part of ran) expect(part).not.toBeEmpty();
    expect(ran.flat().toSorted((a, b) => a.localeCompare(b))).toEqual(files);
  });
});
