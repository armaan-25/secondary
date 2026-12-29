import { clean } from "./render/cards";

type Key = { name: string; text?: string; ctrl?: boolean };

export function typedText(key: Key): string | null {
  if (key.ctrl || !key.text) return null;
  return key.text === " " || clean(key.text) === key.text ? key.text : null;
}
