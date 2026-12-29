import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { bands, colorDepth, DIMMED, type DotKind, dotAt, easeLevels, glowPixels, glowText, kittyRaw, LIT, noise, PALETTE, stripCells, WHITE, xterm256 } from "./glow";
import { paint, plainText } from "./spans";

const BLUE = PALETTE[0] ?? WHITE;
const GREEN = PALETTE[1] ?? WHITE;

describe("where saves sit", () => {
  it("gives every save its own dot when they fit, a band per project, and leaves the rest free", () => {
    const cells = stripCells([["new", "titled", "bare", "titled", "bare"], ["titled"]], 4, 4);
    expect(cells.slice(0, 4)).toEqual([
      { group: 0, save: 0, kind: "new" },
      { group: 0, save: 1, kind: "titled" },
      { group: 0, save: 2, kind: "bare" },
      { group: 0, save: 3, kind: "titled" },
    ]);
    expect(cells.slice(4, 8)).toEqual([{ group: 0, save: 4, kind: "bare" }, null, null, null]);
    expect(cells.slice(8, 12)).toEqual([{ group: 1, save: 0, kind: "titled" }, null, null, null]);
    expect(cells.slice(12)).toEqual([null, null, null, null]);
  });

  it("shares the width out when there are more saves than dots, each dot standing for several", () => {
    const many: DotKind[] = Array.from({ length: 40 }, () => "titled");
    const cells = stripCells([many, ["new"]], 4, 2);
    expect(cells.every(Boolean)).toBe(true);
    expect(cells.filter((cell) => cell?.group === 1)).toHaveLength(2);
    expect(new Set(cells.filter((cell) => cell?.group === 0).map((cell) => cell?.save)).size).toBe(6);
  });

  it("bands columns in proportion, at least one each, filling the width exactly", () => {
    expect(bands([6, 3, 1], 10)).toEqual([0, 0, 0, 0, 0, 0, 1, 1, 1, 2]);
    expect(bands([0, 0], 5)).toEqual([]);
  });
});

describe("what a dot says", () => {
  it("is its project's color lightened and glowing when new, bright with a title, dim before it's fetched", () => {
    const at = (kind: DotKind) => dotAt(3, 1, BLUE, 1, 0, false, kind);
    expect(at("new").color).not.toEqual(WHITE);
    expect(at("new").color.every((value, i) => value >= (BLUE[i] ?? 0))).toBe(true);
    expect(at("new").glow).toBeGreaterThan(0);
    expect(at("titled")).toMatchObject({ color: BLUE, glow: 0 });
    expect(at("titled").alpha).toBeGreaterThan(at("bare").alpha * 1.8);
  });

  it("keeps each dot's beat, and twinkles over time only when moving", () => {
    expect(noise(3, 7)).toBe(noise(3, 7));
    expect(dotAt(4, 1, BLUE, 1, 0, false, "titled")).toEqual(dotAt(4, 1, BLUE, 1, 9, false, "titled"));
    const at = (time: number) => dotAt(4, 1, BLUE, 1, time, true, "titled").alpha;
    expect(new Set([0, 0.7, 1.4, 2.1].map(at)).size).toBeGreaterThan(1);
  });
});

describe("drawing", () => {
  const input = (levels: number[], hover: number | null = null) => ({
    colors: [BLUE, GREEN],
    groups: [["titled", "titled"], ["bare"]] as DotKind[][],
    levels,
    time: 0,
    moving: false,
    hover,
  });

  it("draws a dot per save every other column, with faint dots for the free room", () => {
    const rows = glowText(input([LIT, DIMMED]), 9, "truecolor", true);
    expect(plainText(rows[0] ?? [])).toBe("• • · · ·");
    expect(plainText(rows[1] ?? [])).toBe("• · · · ·");
    expect(paint(rows[0] ?? [])).toMatch(/^\x1b\[38;2;\d+;\d+;\d+m•/);
    expect(paint(glowText(input([LIT, DIMMED]), 9, "256", true)[0] ?? [])).toMatch(/^\x1b\[38;5;\d+m•/);
  });

  it("washes the hovered band in its own tint, where the terminal has 24-bit color", () => {
    expect(paint(glowText(input([LIT, DIMMED], 0), 9, "truecolor", true).flat())).toContain("\x1b[48;2;");
    expect(paint(glowText(input([LIT, DIMMED]), 9, "truecolor", true).flat())).not.toContain("\x1b[48;2;");
    expect(paint(glowText(input([LIT, DIMMED], 0), 9, "256", true).flat())).not.toContain("\x1b[48;2;");
  });

  it("lights the selected band's pixels and dims the rest", () => {
    const sum = (levels: number[]) => {
      const { rgba, width, height } = glowPixels(input(levels), 20);
      let total = 0;
      for (let y = 0; y < height; y++) for (let x = 0; x < 8; x++) total += (rgba[(y * width + x) * 4] ?? 0) + (rgba[(y * width + x) * 4 + 2] ?? 0);
      return total;
    };
    expect(sum([LIT, DIMMED])).toBeGreaterThan(sum([DIMMED, LIT]) * 1.5);
  });

  it("sends Kitty compressed RGBA under one id, so each frame replaces the last", () => {
    const image = glowPixels(input([LIT, DIMMED]), 20);
    const escape = kittyRaw(image, { cols: 20, rows: 4 }, 7);
    expect(escape.startsWith(`\x1b_Ga=T,f=32,o=z,s=${image.width},v=${image.height},i=7,p=1,c=20,r=4,C=1,q=2,`)).toBe(true);
    const data = escape.split("\x1b\\").filter(Boolean).map((chunk) => chunk.slice(chunk.indexOf(";") + 1)).join("");
    expect(inflateSync(Buffer.from(data, "base64")).length).toBe(image.width * image.height * 4);
  });
});

describe("motion and color", () => {
  it("eases the lit band up and the others down, settling exactly", () => {
    let levels = easeLevels([], 0, 2, 0);
    expect(levels).toEqual([LIT, DIMMED]);
    levels = easeLevels(levels, 1, 2, 0.05);
    expect(levels[0]).toBeLessThan(LIT);
    expect(levels[1]).toBeGreaterThan(DIMMED);
    for (let i = 0; i < 20; i++) levels = easeLevels(levels, 1, 2, 0.1);
    expect(levels).toEqual([DIMMED, LIT]);
  });

  it("finds 24-bit color from the terminal, and the nearest of 256 colors otherwise", () => {
    expect(colorDepth({ COLORTERM: "truecolor" })).toBe("truecolor");
    expect(colorDepth({ TERM_PROGRAM: "vscode" })).toBe("truecolor");
    expect(colorDepth({ TERM_PROGRAM: "Apple_Terminal" })).toBe("256");
    expect(xterm256([0, 0, 0])).toBe(16);
    expect(xterm256([255, 255, 255])).toBe(231);
    expect(xterm256([0, 135, 255])).toBe(33);
  });
});
