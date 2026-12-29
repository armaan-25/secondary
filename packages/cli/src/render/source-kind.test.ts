import { describe, expect, it } from "vitest";
import { sourceKind } from "./source-kind";

describe("sourceKind", () => {
  it.each([
    ["https://github.com/anthropics/claude-code", "GitHub repo"],
    ["https://github.com/anthropics/claude-code/issues/12", "GitHub issue"],
    ["https://github.com/anthropics/claude-code/pull/7", "GitHub pull request"],
    ["https://github.com/anthropics/claude-code/blob/main/README.md", "GitHub code"],
    ["https://github.com/anthropics/claude-code/releases/tag/v1", "GitHub release"],
    ["https://gist.github.com/someone/abc123", "Gist"],
    ["https://www.npmjs.com/package/zod", "npm package"],
    ["https://pypi.org/project/requests/", "PyPI package"],
    ["https://arxiv.org/abs/2401.00001", "arXiv paper"],
    ["https://stackoverflow.com/questions/1/how", "Stack Overflow question"],
    ["https://unix.stackexchange.com/questions/2/x", "Stack Overflow question"],
    ["https://news.ycombinator.com/item?id=1", "Hacker News post"],
    ["https://x.com/someone/status/123", "X post"],
    ["https://www.youtube.com/watch?v=abc", "YouTube video"],
    ["https://docs.python.org/3/library/os.html", "Docs"],
    ["https://requests.readthedocs.io/en/latest/", "Docs"],
    ["https://nextjs.org/docs/app", "Docs"],
  ])("%s is a %s", (url, kind) => {
    expect(sourceKind(url)).toBe(kind);
  });

  it("is none of them for anything else, including what isn't a web link", () => {
    expect(sourceKind("https://github.com/anthropics")).toBeNull();
    expect(sourceKind("https://example.com/blog/post")).toBeNull();
    expect(sourceKind("not a url")).toBeNull();
    expect(sourceKind("file:///docs/x")).toBeNull();
  });
});
