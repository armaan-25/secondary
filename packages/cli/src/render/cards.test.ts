import { describe, expect, it } from "vitest";
import { clean, fit, wrap } from "./cards";

describe("clean", () => {
  it("keeps escape codes and direction overrides in titles from ever reaching the terminal", () => {
    expect(clean("\x1b]0;pwned\x07Evil\x1b[2J title‮")).toBe("]0;pwned Evil [2J title");
    expect(clean("one\n\ttwo")).toBe("one two");
  });
});

describe("fit and wrap", () => {
  it("pads or cuts to the width", () => {
    expect(fit("abc", 5)).toBe("abc  ");
    expect(fit("abcdef", 4)).toBe("abc…");
  });

  it("breaks at spaces, says each word once, and cuts only the last line", () => {
    expect(wrap("the quick brown fox", 10, 3)).toEqual(["the quick", "brown fox"]);
    expect(wrap("short", 10, 2)).toEqual(["short"]);
    expect(wrap("one two three four five six", 8, 2)).toEqual(["one two", "three f…"]);
  });
});
