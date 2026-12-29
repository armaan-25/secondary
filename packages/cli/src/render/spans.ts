// Text made of styled pieces, measured by its characters, not its escape codes. The terminal
// client lays out columns with these so colors never throw off a width.

export type Paint = (text: string) => string;

export interface Span {
  text: string;
  paint?: Paint;
}

export const span = (text: string, paint?: Paint): Span => (paint ? { text, paint } : { text });

export function plainText(spans: Span[]): string {
  return spans.map((piece) => piece.text).join("");
}

export function widthOf(spans: Span[]): number {
  return [...plainText(spans)].length;
}

export function paint(spans: Span[]): string {
  return spans.map((piece) => (piece.paint ? piece.paint(piece.text) : piece.text)).join("");
}

/** Exactly `width` characters: cut with an ellipsis, or padded with spaces. */
export function fitSpans(spans: Span[], width: number): Span[] {
  const out: Span[] = [];
  let room = Math.max(0, width);
  for (const piece of spans) {
    if (room === 0) break;
    const chars = [...piece.text];
    if (chars.length <= room) {
      out.push(piece);
      room -= chars.length;
      continue;
    }
    out.push({ ...piece, text: `${chars.slice(0, Math.max(0, room - 1)).join("")}…` });
    room = 0;
  }
  if (room > 0) out.push({ text: " ".repeat(room) });
  return out;
}

/** `left`, then `right` against the right edge. The left side gives way when both don't fit. */
export function justify(left: Span[], right: Span[], width: number): Span[] {
  const rightWidth = widthOf(right);
  if (!rightWidth) return fitSpans(left, width);
  if (rightWidth >= width) return fitSpans(right, width);
  return [...fitSpans(left, width - rightWidth - 1), { text: " " }, ...right];
}
