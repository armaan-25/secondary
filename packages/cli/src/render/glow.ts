// The glowing strip at the top of `secondary browse`, after fix-storage's (MIT): one band of dots
// per group (browse draws one per shared space), sized by its share of the whole. Each dot is, for
// good, a dim, bright or white one, and twinkles on its own slow beat; a waiting one pulses. The
// selected band burns brighter and the others fall back. Kitty-protocol terminals get real pixels
// with a halo; every other terminal gets the same pattern in colored characters.
import { deflateSync } from "node:zlib";
import type { Span } from "./spans";

export type Rgb = readonly [number, number, number];

export const WHITE: Rgb = [255, 255, 255];
export const GRAY: Rgb = [160, 160, 160];
/** Blue, green, pink, purple, cyan, yellow, orange, red: one per project, in turn. */
export const PALETTE: readonly Rgb[] = [
  [59, 130, 246],
  [34, 197, 94],
  [236, 72, 153],
  [168, 85, 247],
  [34, 211, 238],
  [234, 179, 8],
  [249, 115, 22],
  [239, 68, 68],
];
export const STRIP_ROWS = 4;
export const LIT = 1.15;
export const DIMMED = 0.6;

export type ColorDepth = "truecolor" | "256";

export function colorDepth(env: NodeJS.ProcessEnv = process.env): ColorDepth {
  if (env.COLORTERM === "truecolor" || env.COLORTERM === "24bit") return "truecolor";
  return ["vscode", "iTerm.app", "WezTerm", "ghostty"].includes(env.TERM_PROGRAM ?? "") || env.KITTY_WINDOW_ID ? "truecolor" : "256";
}

/** A stable number in [0, 1) for a grid position, so each dot keeps its kind and its beat. */
export function noise(a: number, b: number): number {
  let h = Math.imul(a, 73_856_093) ^ Math.imul(b, 19_349_663);
  h = Math.imul(h ^ (h >>> 15), 2_246_822_507);
  h = Math.imul(h ^ (h >>> 13), 3_266_489_909);
  return ((h ^ (h >>> 16)) >>> 0) / 4_294_967_296;
}

/** Which band each column belongs to: shares of the total, every non-empty project at least one column. */
export function bands(counts: number[], columns: number): number[] {
  const total = counts.reduce((sum, n) => sum + n, 0);
  if (!total || columns < 1) return [];
  const exact = counts.map((n) => (n / total) * columns);
  const widths = exact.map((share, i) => ((counts[i] ?? 0) > 0 ? Math.max(1, Math.floor(share)) : 0));
  const byRemainder = exact.map((share, i) => [share - Math.floor(share), i] as const).sort((a, b) => b[0] - a[0]);
  for (let k = 0; widths.reduce((sum, n) => sum + n, 0) < columns; k++) {
    const [, i] = byRemainder[k % byRemainder.length] ?? [0, 0];
    widths[i] = (widths[i] ?? 0) + 1;
  }
  while (widths.reduce((sum, n) => sum + n, 0) > columns) {
    const widest = widths.indexOf(Math.max(...widths));
    widths[widest] = (widths[widest] ?? 1) - 1;
  }
  return widths.flatMap((n, group) => Array.from({ length: n }, () => group));
}

/** What a dot says about its save: saved this week, has a title, or not fetched yet. A shared entry with a proposal waiting pulses. */
export type DotKind = "new" | "titled" | "bare" | "waiting";

export interface Cell {
  group: number;
  /** Index into the group's saves, newest first. */
  save: number;
  kind: DotKind;
}

/**
 * Where each save sits, column by column. When every save fits, each gets its own dot and a
 * project's band is as many columns as its saves need, with faint dots for the room left over.
 * When they don't fit, bands take their share of the width and each dot stands for several saves.
 */
export function stripCells(groups: DotKind[][], columns: number, rows: number): (Cell | null)[] {
  const cells: (Cell | null)[] = Array.from({ length: columns * rows }, () => null);
  const total = groups.reduce((sum, kinds) => sum + kinds.length, 0);
  const needed = groups.reduce((sum, kinds) => sum + Math.ceil(kinds.length / rows), 0);
  if (needed <= columns) {
    let start = 0;
    groups.forEach((kinds, group) => {
      kinds.forEach((kind, save) => {
        cells[(start + Math.floor(save / rows)) * rows + (save % rows)] = { group, save, kind };
      });
      start += Math.ceil(kinds.length / rows);
    });
    return cells;
  }
  if (!total) return cells;
  const band = bands(
    groups.map((kinds) => kinds.length),
    columns,
  );
  const seen = groups.map(() => 0);
  const size = groups.map((_, group) => band.filter((g) => g === group).length * rows);
  band.forEach((group, column) => {
    const kinds = groups[group] ?? [];
    for (let row = 0; row < rows; row++) {
      const k = seen[group] ?? 0;
      seen[group] = k + 1;
      const save = Math.min(kinds.length - 1, Math.floor((k * kinds.length) / Math.max(1, size[group] ?? 1)));
      cells[column * rows + row] = { group, save, kind: kinds[save] ?? "bare" };
    }
  });
  return cells;
}

/** How a dot looks: white and glowing when new, bright with a title, dim before it's fetched. */
export function dotAt(column: number, row: number, base: Rgb, level: number, time: number, moving: boolean, kind: DotKind): { color: Rgb; alpha: number; glow: number } {
  const phase = noise(row + 101, column + 17);
  const twinkle = moving ? 0.72 + 0.28 * Math.sin(time * (0.8 + phase * 2.6) + phase * 40) : 0.86;
  if (kind === "bare") return { color: base, alpha: 0.45 * twinkle * level, glow: 0 };
  if (kind === "titled") return { color: base, alpha: Math.min(1, 0.95 * twinkle * level), glow: 0 };
  if (kind === "waiting") {
    const pulse = moving ? 0.6 + 0.4 * Math.sin(time * 5 + phase * 6) : 0.86;
    return { color: base, alpha: Math.min(1, pulse * level), glow: 0.2 * pulse * Math.min(1, level) };
  }
  /** New saves glow in their project's own color, lightened, so every band keeps its color. */
  const light: Rgb = [0, 1, 2].map((i) => Math.round((base[i] ?? 0) + (255 - (base[i] ?? 0)) * 0.35)) as unknown as Rgb;
  return { color: light, alpha: Math.min(1, 0.95 * twinkle * level), glow: 0.22 * twinkle * Math.min(1, level) };
}

const over = (color: Rgb, alpha: number): Rgb => [Math.round(color[0] * alpha), Math.round(color[1] * alpha), Math.round(color[2] * alpha)];

/** The nearest of the 256 xterm colors, for terminals without 24-bit color. */
export function xterm256(rgb: Rgb): number {
  const level = (v: number) => (v < 48 ? 0 : v < 115 ? 1 : Math.min(5, Math.floor((v - 35) / 40)));
  const [r, g, b] = rgb.map(level) as [number, number, number];
  const cube = 16 + 36 * r + 6 * g + b;
  const gray = Math.round((rgb[0] + rgb[1] + rgb[2]) / 3);
  const step = (v: number) => (v === 0 ? 0 : 55 + v * 40);
  const cubeError = Math.abs(step(r) - rgb[0]) + Math.abs(step(g) - rgb[1]) + Math.abs(step(b) - rgb[2]);
  const grayCode = gray < 8 ? 16 : gray > 238 ? 231 : 232 + Math.round((gray - 8) / 10);
  const grayValue = grayCode === 16 ? 0 : grayCode === 231 ? 255 : 8 + (grayCode - 232) * 10;
  return Math.abs(grayValue - rgb[0]) + Math.abs(grayValue - rgb[1]) + Math.abs(grayValue - rgb[2]) < cubeError ? grayCode : cube;
}

const BACKGROUND = "\x1b[48;5;16m";

/** A foreground color, and a tinted background for a hovered band where the terminal has 24-bit color. */
function ink(rgb: Rgb, depth: ColorDepth, color: boolean, wash?: Rgb): (text: string) => string {
  if (!color) return (text) => text;
  const on = depth === "truecolor" ? `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m` : `\x1b[38;5;${xterm256(rgb)}m`;
  const tint = wash && depth === "truecolor" ? `\x1b[48;2;${wash[0]};${wash[1]};${wash[2]}m` : "";
  return (text) => `${tint}${on}${text}\x1b[38;5;252m${tint ? BACKGROUND : ""}`;
}

export interface StripInput {
  colors: Rgb[];
  /** Each project's saves, newest first, as what their dots say. */
  groups: DotKind[][];
  levels: number[];
  time: number;
  moving: boolean;
  /** The band under the mouse, which gets a tinted wash. */
  hover?: number | null;
  /** A color for single dots, by band and dot, in place of their band's color: a shared space colors each by its author. */
  tints?: (Rgb | undefined)[][];
}

/** The color a dot is drawn in: its own tint, or its band's color. */
const baseOf = (input: StripInput, cell: Cell): Rgb => input.tints?.[cell.group]?.[cell.save] ?? input.colors[cell.group] ?? GRAY;

const FREE: Rgb = [34, 34, 34];

/** The strip in characters: a dot every other column, each painted by `dotAt`. */
export function glowText(input: StripInput, width: number, depth: ColorDepth, color: boolean): Span[][] {
  const columns = Math.max(1, Math.floor((width + 1) / 2));
  const cells = stripCells(input.groups, columns, STRIP_ROWS);
  const washOf = (cell: Cell | null | undefined): Rgb | undefined =>
    cell && input.hover === cell.group ? over(input.colors[cell.group] ?? GRAY, 0.16) : undefined;
  return Array.from({ length: STRIP_ROWS }, (_, row) =>
    Array.from({ length: columns }, (_, column): Span[] => {
      const cell = cells[column * STRIP_ROWS + row];
      const wash = washOf(cell);
      const dot: Span = !cell
        ? { text: "·", paint: ink(FREE, depth, color) }
        : (() => {
            const look = dotAt(column, row, baseOf(input, cell), input.levels[cell.group] ?? DIMMED, input.time, input.moving, cell.kind);
            return { text: "•", paint: ink(over(look.color, Math.min(1, look.alpha + look.glow)), depth, color, wash) };
          })();
      if (!column) return [dot];
      const before = cells[(column - 1) * STRIP_ROWS + row];
      const gapWash = wash && before && before.group === cell?.group ? wash : undefined;
      return [{ text: " ", ...(gapWash ? { paint: ink(FREE, depth, color, gapWash) } : {}) }, dot];
    }).flat(),
  );
}

/** Pixels per dot: Kitty scales the image into the strip's cells, so this only sets the detail. */
const CELL = 8;
const PIXEL_ROWS = STRIP_ROWS * 2;

/** The strip as RGBA pixels: a faint wash behind each band, round dots, and halos on the white ones. */
export function glowPixels(input: StripInput, cells: number): { rgba: Uint8Array; width: number; height: number } {
  const width = cells * CELL;
  const height = PIXEL_ROWS * CELL;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
  const blend = (x: number, y: number, color: Rgb, alpha: number) => {
    if (alpha <= 0.004 || x < 0 || y < 0 || x >= width || y >= height) return;
    const i = (y * width + x) * 4;
    const a = Math.min(1, alpha);
    for (let k = 0; k < 3; k++) rgba[i + k] = Math.round((rgba[i + k] ?? 0) + ((color[k] ?? 0) - (rgba[i + k] ?? 0)) * a);
  };
  const grid = stripCells(input.groups, cells, PIXEL_ROWS);
  for (let column = 0; column < cells; column++) {
    const group = grid.slice(column * PIXEL_ROWS, (column + 1) * PIXEL_ROWS).find((cell) => cell)?.group;
    if (group === undefined) continue;
    const wash = (input.hover === group ? 0.16 : 0.07) * (input.levels[group] ?? DIMMED);
    for (let y = 0; y < height; y++) for (let x = column * CELL; x < (column + 1) * CELL; x++) blend(x, y, input.colors[group] ?? GRAY, wash);
  }
  const radius = CELL * 0.24;
  for (let column = 0; column < cells; column++) {
    for (let row = 0; row < PIXEL_ROWS; row++) {
      const cell = grid[column * PIXEL_ROWS + row];
      const look = cell
        ? dotAt(column, row, baseOf(input, cell), input.levels[cell.group] ?? DIMMED, input.time, input.moving, cell.kind)
        : { color: WHITE, alpha: 0.05, glow: 0 };
      const cx = column * CELL + CELL / 2;
      const cy = row * CELL + CELL / 2;
      const reach = look.glow > 0 ? Math.ceil(radius * 3.2) : Math.ceil(radius + 1);
      for (let y = Math.floor(cy - reach); y <= cy + reach; y++) {
        for (let x = Math.floor(cx - reach); x <= cx + reach; x++) {
          const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
          let a = Math.min(1, Math.max(0, radius + 0.5 - d)) * look.alpha;
          if (look.glow > 0) a += look.glow * Math.exp(-((d / (radius * 1.6)) ** 2)) * (1 - a);
          blend(x, y, look.color, a);
        }
      }
    }
  }
  return { rgba, width, height };
}

/** Sends raw RGBA to Kitty, compressed, as image `id`. Sending the same id again replaces it in place. */
export function kittyRaw(image: { rgba: Uint8Array; width: number; height: number }, box: { cols: number; rows: number }, id: number): string {
  const data = deflateSync(image.rgba).toString("base64");
  const chunks = data.match(/.{1,4096}/g) ?? [];
  return chunks
    .map((chunk, i) => {
      const more = i < chunks.length - 1 ? 1 : 0;
      const keys = i === 0 ? `a=T,f=32,o=z,s=${image.width},v=${image.height},i=${id},p=1,c=${box.cols},r=${box.rows},C=1,q=2,m=${more}` : `m=${more}`;
      return `\x1b_G${keys};${chunk}\x1b\\`;
    })
    .join("");
}

/** Eases each band toward lit or dimmed, so moving the selection fades instead of jumping. */
export function easeLevels(levels: number[], selected: number, count: number, dt: number): number[] {
  const step = Math.min(1, dt * 12);
  return Array.from({ length: count }, (_, i) => {
    const target = i === selected ? LIT : DIMMED;
    const current = levels[i] ?? target;
    const next = current + (target - current) * step;
    return Math.abs(target - next) < 0.01 ? target : next;
  });
}
