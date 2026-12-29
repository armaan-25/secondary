import { describe, expect, it } from "vitest";
import { normalizeTag, normalizeTags, typeTags } from "./tags";

describe("normalizeTag", () => {
  it.each([
    ["  Machine Learning ", "machine-learning"],
    ["ML_ops", "ml-ops"],
    ["a  b__c", "a-b-c"],
    ["2026", "2026"],
    ["x".repeat(40), "x".repeat(40)],
  ])("makes %j into %j", (raw, tag) => {
    expect(normalizeTag(raw)).toBe(tag);
  });

  it.each(["", "   ", "-lead", "c++", "émigré", "x".repeat(41), "tag/sub", "a.b"])("refuses %j", (raw) => {
    expect(normalizeTag(raw)).toBeNull();
  });

  it("drops repeats after normalizing and names the first bad one", () => {
    expect(normalizeTags(["Paper", "paper", " PAPER ", "to read"])).toEqual({ ok: true, tags: ["paper", "to-read"] });
    expect(normalizeTags(["ok", "no!", "also bad?"])).toEqual({ ok: false, invalid: "no!" });
  });
});

describe("typeTags", () => {
  it.each([
    ["https://arxiv.org/abs/2401.00001", ["paper"]],
    ["https://export.arxiv.org/abs/2401.00001", ["paper"]],
    ["https://arxiv.org/pdf/2401.00001.pdf", ["paper", "pdf"]],
    ["https://doi.org/10.1000/xyz", ["paper"]],
    ["https://openreview.net/forum?id=abc", ["paper"]],
    ["https://aclanthology.org/2024.acl-long.1/", ["paper"]],
    ["https://www.biorxiv.org/content/10.1101/1", ["paper"]],
    ["https://www.medrxiv.org/content/10.1101/1", ["paper"]],
    ["https://www.semanticscholar.org/paper/abc", ["paper"]],
    ["https://github.com/example/tool", ["repo"]],
    ["https://github.com/example/tool/blob/main/README.md", ["repo"]],
    ["https://github.com/example", []],
    ["https://gitlab.com/group/project", ["repo"]],
    ["https://x.com/someone/status/123", ["post"]],
    ["https://twitter.com/someone/status/123", ["post"]],
    ["https://x.com/someone", []],
    ["https://bsky.app/profile/someone.example/post/3k", ["post"]],
    ["https://www.youtube.com/watch?v=abc", ["video"]],
    ["https://youtu.be/abc", ["video"]],
    ["https://www.youtube.com/@channel", []],
    ["https://example.com/files/Report.PDF", ["pdf"]],
    ["https://example.com/notpaper.org", []],
    ["https://notarxiv.org/abs/1", []],
  ])("tags %s as %j", (link, tags) => {
    expect(typeTags(new URL(link))).toEqual(tags);
  });
});
