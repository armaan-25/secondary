// Inline images for the terminal client. Kitty's graphics protocol (Kitty, Ghostty) takes PNG;
// iTerm2's (iTerm2, WezTerm, VS Code with terminal.integrated.enableImages) takes any image type.

export type ImageProtocol = "kitty" | "iterm";

export interface Image {
  bytes: Uint8Array;
  type: string;
}

export interface Cells {
  cols: number;
  rows: number;
}

/** SECONDARY_IMAGES=kitty|iterm|off overrides detection, for terminals that don't say what they are. */
export function imageProtocol(env: NodeJS.ProcessEnv = process.env, isTTY = Boolean(process.stdout.isTTY)): ImageProtocol | null {
  const forced = env.SECONDARY_IMAGES;
  if (forced === "off") return null;
  if (forced === "kitty" || forced === "iterm") return forced;
  if (!isTTY) return null;
  if (env.KITTY_WINDOW_ID || env.TERM === "xterm-kitty" || env.TERM_PROGRAM === "ghostty" || env.GHOSTTY_RESOURCES_DIR) return "kitty";
  if (env.TERM_PROGRAM === "iTerm.app" || env.TERM_PROGRAM === "WezTerm") return "iterm";
  return null;
}

/** Width and height from a PNG's or WebP's header, or null for anything else. */
export function imageSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 30) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (at: number, length: number) => String.fromCharCode(...bytes.subarray(at, at + length));
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (signature.every((byte, i) => bytes[i] === byte)) return { width: view.getUint32(16), height: view.getUint32(20) };
  if (text(0, 4) !== "RIFF" || text(8, 4) !== "WEBP") return null;
  const chunk = text(12, 4);
  const u24 = (at: number) => (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8) | ((bytes[at + 2] ?? 0) << 16);
  if (chunk === "VP8X") return { width: u24(24) + 1, height: u24(27) + 1 };
  if (chunk === "VP8 ") return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
  if (chunk === "VP8L") {
    const bits = view.getUint32(21, true);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return null;
}

/** The largest box of cells inside `max` with the image's shape. A cell is about twice as tall as it is wide. */
export function fitCells(size: { width: number; height: number }, max: Cells): Cells {
  const ratio = size.height / Math.max(size.width, 1) / 2;
  const rows = Math.max(1, Math.round(max.cols * ratio));
  if (rows <= max.rows) return { cols: max.cols, rows };
  return { cols: Math.max(1, Math.round(max.rows / ratio)), rows: max.rows };
}

/** The escape that draws `image` at the cursor inside `box`, or null when this protocol can't show it. */
export function drawImage(protocol: ImageProtocol, image: Image, box: Cells): string | null {
  const data = Buffer.from(image.bytes).toString("base64");
  if (protocol === "iterm") {
    return `\x1b]1337;File=inline=1;size=${image.bytes.length};width=${box.cols};height=${box.rows};preserveAspectRatio=1:${data}\x07`;
  }
  const size = image.type === "image/png" ? imageSize(image.bytes) : null;
  if (!size) return null;
  const cells = fitCells(size, box);
  const chunks = data.match(/.{1,4096}/g) ?? [];
  return chunks
    .map((chunk, i) => {
      const more = i < chunks.length - 1 ? 1 : 0;
      /** C=1 keeps the cursor still and q=2 silences replies, so the escape never disturbs the text around it. */
      const keys = i === 0 ? `a=T,f=100,c=${cells.cols},r=${cells.rows},C=1,q=2,m=${more}` : `m=${more}`;
      return `\x1b_G${keys};${chunk}\x1b\\`;
    })
    .join("");
}

/** Removes every Kitty image on screen. Other terminals clear images along with the text under them. */
export const CLEAR_KITTY_IMAGES = "\x1b_Ga=d,d=A,q=2\x1b\\";
