// The retrieval eval's guarantees, on a small space. Recall and MRR are reported by bench/eval.ts and
// never asserted. They're what search work tries to raise. What's asserted holds whatever the ranking.
import { describe, expect, it } from "vitest";
import { QUERIES, type QueryType, runEval } from "./eval";

const checked = (type: QueryType, check: "never" | "stale") => QUERIES.filter((query) => query.type === type && query[check]?.length).length;

describe("retrieval eval", () => {
  it("refuses to count keyword fallback as a hybrid evaluation", async () => {
    await expect(runEval({ filler: 0, modelDir: import.meta.filename })).rejects.toThrow("working semantic index");
  });

  it("never shows withdrawn, other-space or wrong-sender sources, or corrected text as current", async () => {
    expect(checked("withdrawn", "never")).toBeGreaterThan(0);
    expect(checked("other space", "never")).toBeGreaterThan(0);
    expect(checked("sender", "never")).toBeGreaterThan(0);
    expect(checked("correction", "stale")).toBeGreaterThan(0);

    const report = await runEval({ filler: 200 });
    expect(report.queries).toHaveLength(QUERIES.length);
    expect(report.controlMisses).toEqual([]);
    expect(report.leaks).toEqual([]);
    expect(report.stale).toEqual([]);
  }, 60_000);
});
