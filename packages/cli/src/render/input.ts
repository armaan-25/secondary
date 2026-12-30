// Terminal input as keys and mouse events. Node's keypress reader doesn't understand mouse
// reports, so this reads both: SGR mouse reports (ESC [ < button ; x ; y M or m), arrows, paging
// and plain keys. Anything else that starts like an escape sequence is skipped whole.

export type InputEvent =
  | { type: "key"; name: string; text?: string; ctrl?: boolean }
  | { type: "mouse"; action: "move" | "down" | "up" | "wheelUp" | "wheelDown"; x: number; y: number };

const SEQUENCES: ReadonlyArray<readonly [string, string]> = [
  ["\x1b[A", "up"],
  ["\x1b[B", "down"],
  ["\x1b[C", "right"],
  ["\x1b[D", "left"],
  ["\x1bOA", "up"],
  ["\x1bOB", "down"],
  ["\x1bOC", "right"],
  ["\x1bOD", "left"],
  ["\x1b[5~", "pageup"],
  ["\x1b[6~", "pagedown"],
  ["\x1b[H", "home"],
  ["\x1b[F", "end"],
];

const MOUSE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;
const OTHER_CSI = /^\x1b\[[0-9;?<>=]*[ -/]*[@-~]/;

function mouseAction(button: number, final: string): Extract<InputEvent, { type: "mouse" }>["action"] {
  if (button & 64) return button & 1 ? "wheelDown" : "wheelUp";
  if (button & 32) return "move";
  return final === "m" ? "up" : "down";
}

export function parseInput(data: string, editing = false): InputEvent[] {
  const events: InputEvent[] = [];
  let i = 0;
  while (i < data.length) {
    const rest = data.slice(i);
    const mouse = MOUSE.exec(rest);
    if (mouse) {
      const [whole, button = "0", x = "0", y = "0", final = "M"] = mouse;
      events.push({ type: "mouse", action: mouseAction(Number(button), final), x: Number(x), y: Number(y) });
      i += whole.length;
      continue;
    }
    const known = SEQUENCES.find(([sequence]) => rest.startsWith(sequence));
    if (known) {
      events.push({ type: "key", name: known[1] });
      i += known[0].length;
      continue;
    }
    const other = OTHER_CSI.exec(rest);
    if (other) {
      if (editing && other[0] === "\x1b[3~") events.push({ type: "key", name: "delete" });
      i += other[0].length;
      continue;
    }
    const char = String.fromCodePoint(rest.codePointAt(0) ?? 0);
    i += char.length;
    if (char === "\x1b") events.push({ type: "key", name: "escape" });
    else if (char === "\r" || char === "\n") events.push({ type: "key", name: "return" });
    else if (char === "\x7f" || char === "\b") events.push({ type: "key", name: "backspace" });
    else if (char === "\x03") events.push({ type: "key", name: "c", ctrl: true });
    else if (char === "\t") events.push({ type: "key", name: "tab" });
    else if (editing && char >= "\x01" && char <= "\x1a") events.push({ type: "key", name: String.fromCharCode(char.charCodeAt(0) + 96), ctrl: true });
    else if (char === " ") events.push({ type: "key", name: "space", text: " " });
    else if (char >= " ") events.push({ type: "key", name: char, text: char });
  }
  return events;
}
