import { describe, expect, it } from "vitest";
import { drawImage, fitCells, imageProtocol, imageSize } from "./terminal-images";

function png(width: number, height: number, extra = 0): Uint8Array {
  const bytes = new Uint8Array(33 + extra);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

describe("imageProtocol", () => {
  it("uses Kitty's protocol in Kitty and Ghostty, and iTerm2's in iTerm2 and WezTerm", () => {
    expect(imageProtocol({ TERM_PROGRAM: "ghostty" }, true)).toBe("kitty");
    expect(imageProtocol({ KITTY_WINDOW_ID: "1" }, true)).toBe("kitty");
    expect(imageProtocol({ TERM_PROGRAM: "iTerm.app" }, true)).toBe("iterm");
    expect(imageProtocol({ TERM_PROGRAM: "WezTerm" }, true)).toBe("iterm");
  });

  it("draws nothing in Terminal.app, in VS Code unless asked, or when not writing to a terminal", () => {
    expect(imageProtocol({ TERM_PROGRAM: "Apple_Terminal" }, true)).toBeNull();
    expect(imageProtocol({ TERM_PROGRAM: "vscode" }, true)).toBeNull();
    expect(imageProtocol({ TERM_PROGRAM: "ghostty" }, false)).toBeNull();
  });

  it("follows SECONDARY_IMAGES over detection", () => {
    expect(imageProtocol({ TERM_PROGRAM: "vscode", SECONDARY_IMAGES: "iterm" }, true)).toBe("iterm");
    expect(imageProtocol({ TERM_PROGRAM: "ghostty", SECONDARY_IMAGES: "off" }, true)).toBeNull();
  });
});

describe("drawImage", () => {
  it("sends a PNG to Kitty in chunks of at most 4096 characters, the last one closing the image", () => {
    const escape = drawImage("kitty", { bytes: png(400, 200, 6_000), type: "image/png" }, { cols: 30, rows: 8 }) ?? "";
    const chunks = escape.split("\x1b\\").filter(Boolean);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]).toMatch(/^\x1b_Ga=T,f=100,c=30,r=8,C=1,q=2,m=1;/);
    expect(chunks.at(-1)).toMatch(/^\x1b_Gm=0;/);
    for (const chunk of chunks) expect(chunk.split(";")[1]?.length ?? 0).toBeLessThanOrEqual(4096);
  });

  it("leaves Kitty out for images that aren't PNG, and gives iTerm2 any image with its box", () => {
    const jpeg = { bytes: new Uint8Array([0xff, 0xd8, 0xff]), type: "image/jpeg" };
    expect(drawImage("kitty", jpeg, { cols: 30, rows: 8 })).toBeNull();
    expect(drawImage("iterm", jpeg, { cols: 30, rows: 8 })).toBe("\x1b]1337;File=inline=1;size=3;width=30;height=8;preserveAspectRatio=1:/9j/\x07");
  });
});

describe("sizes", () => {
  it("reads a PNG's size from its header", () => {
    expect(imageSize(png(640, 480))).toEqual({ width: 640, height: 480 });
    expect(imageSize(new Uint8Array([1, 2, 3]))).toBeNull();
  });

  it("reads a WebP's size from each of its three headers, as sharp writes them", () => {
    const webp = (base64: string) => new Uint8Array(Buffer.from(base64, "base64"));
    expect(imageSize(webp("UklGRpYFAABXRUJQVlA4IIoFAACwpACdASqwBHYC"))).toEqual({ width: 1200, height: 630 });
    expect(imageSize(webp("UklGRkQAAABXRUJQVlA4TDcAAAAvr0SdAAfQmc7U"))).toEqual({ width: 1200, height: 630 });
    expect(imageSize(webp("UklGRrIAAABXRUJQVlA4WAoAAAAQAAAAQAEAegAA"))).toEqual({ width: 321, height: 123 });
  });

  it("keeps the image's shape inside the box, counting a cell as twice as tall as it is wide", () => {
    expect(fitCells({ width: 400, height: 200 }, { cols: 30, rows: 8 })).toEqual({ cols: 30, rows: 8 });
    expect(fitCells({ width: 800, height: 200 }, { cols: 30, rows: 8 })).toEqual({ cols: 30, rows: 4 });
    expect(fitCells({ width: 200, height: 800 }, { cols: 30, rows: 8 })).toEqual({ cols: 4, rows: 8 });
  });
});
