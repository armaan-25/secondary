import { describe, expect, it } from "vitest";
import { parseInput } from "./input";

describe("parseInput", () => {
  it("reads arrows, paging and the keys browse uses", () => {
    expect(parseInput("\x1b[A\x1b[B\x1b[C\x1b[D\x1bOA\x1b[5~\x1b[6~").map((e) => (e.type === "key" ? e.name : e.type))).toEqual([
      "up",
      "down",
      "right",
      "left",
      "up",
      "pageup",
      "pagedown",
    ]);
    expect(parseInput("\r\x7f\x1b \x03q/")).toEqual([
      { type: "key", name: "return" },
      { type: "key", name: "backspace" },
      { type: "key", name: "escape" },
      { type: "key", name: "space", text: " " },
      { type: "key", name: "c", ctrl: true },
      { type: "key", name: "q", text: "q" },
      { type: "key", name: "/", text: "/" },
    ]);
  });

  it("reads SGR mouse reports: moving, pressing, releasing and the wheel", () => {
    expect(parseInput("\x1b[<35;12;5M\x1b[<0;12;5M\x1b[<0;12;5m\x1b[<64;3;9M\x1b[<65;3;9M")).toEqual([
      { type: "mouse", action: "move", x: 12, y: 5 },
      { type: "mouse", action: "down", x: 12, y: 5 },
      { type: "mouse", action: "up", x: 12, y: 5 },
      { type: "mouse", action: "wheelUp", x: 3, y: 9 },
      { type: "mouse", action: "wheelDown", x: 3, y: 9 },
    ]);
  });

  it("skips sequences it doesn't know, whole, and keeps letters beyond ASCII", () => {
    expect(parseInput("\x1b[?2026;2$y\x1b[1;5Pé")).toEqual([{ type: "key", name: "é", text: "é" }]);
  });
});
