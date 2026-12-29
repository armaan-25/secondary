// Fails when the upstream project's name appears outside its credits, or a private name appears
// anywhere. Both match a name, not its letters: "respond" and "documentation" pass, and an
// identifier with the name in it does not.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const NAME = new RegExp(`(?<!res|corres)${["p", "ond"].join("")}`, "i");
const CREDITS = new Set(["NOTICE"]);

// Private project and people names live in .private-names at the repository's root, one per line.
// Git ignores that file, so no commit and no export carries them. A clone without it checks none.
// The export points SECONDARY_PRIVATE_NAMES_FILE at the source repository's list.
export const PRIVATE_NAMES_FILE = process.env.SECONDARY_PRIVATE_NAMES_FILE || fileURLToPath(new URL("../.private-names", import.meta.url));

/** The names in `file`, lowercased, skipping blank lines and # comments. None when the file is missing. */
export function loadPrivateNames(file = PRIVATE_NAMES_FILE) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").map((line) => line.replace(/#.*/, "").trim().toLowerCase()).filter(Boolean);
}

// The parts of a word: "openXyzDb" is open, Xyz and Db; "XYZ_HOME" is XYZ and HOME.
const WORD_PART = /\p{Lu}+(?=\p{Lu}\p{Ll})|\p{Lu}?\p{Ll}+|\p{Lu}+/gu;
const ONE_WORD = /^[\p{L}\p{N}]+$/u;
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Returns a finder for `names`. A one-word name matches a word part that starts with it, so
 * "openQuillDb" is found and "tranquillity" isn't. A name of several words, such as "wren-sim",
 * matches those words with up to two separators between them: wren-sim, wrenSim, WREN_SIM.
 */
export function privateNameFinder(names) {
  const lower = names.map((name) => name.toLowerCase());
  const words = lower.filter((name) => ONE_WORD.test(name));
  const phrases = lower
    .filter((name) => !ONE_WORD.test(name))
    .map((name) => name.split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(escape).join("[^\\p{L}\\p{N}\\n]{0,2}"))
    .map((body) => new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, "iu"));
  const inLine = (line) =>
    phrases.some((phrase) => phrase.test(line)) ||
    (line.match(WORD_PART) ?? []).some((part) => {
      const piece = part.toLowerCase();
      return words.some((word) => piece.startsWith(word));
    });
  return (text) => text.split("\n").flatMap((line, i) => (inLine(line) ? [{ line: i + 1, text: line.trim() }] : []));
}

export const PRIVATE_NAMES = loadPrivateNames();
export const findPrivateNames = privateNameFinder(PRIVATE_NAMES);

export function findNames(text) {
  return text.split("\n").flatMap((line, i) => (NAME.test(line) ? [{ line: i + 1, text: line.trim() }] : []));
}

/** Every file git tracks or would add, so a new file is checked before its first commit. */
export function repoFiles() {
  return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter((file) => file && existsSync(file));
}

/** The file as text, or null when it holds a NUL byte and so is binary. */
export function readText(file) {
  const bytes = readFileSync(file);
  return bytes.includes(0) ? null : bytes.toString("utf8");
}

if (import.meta.main) {
  const files = repoFiles();
  let found = 0;
  const report = (where, text) => { found++; console.error(`${where}: ${text.slice(0, 120)}`); };
  for (const file of files) {
    if (NAME.test(file)) report(file, "name in path");
    if (findPrivateNames(file).length) report(file, "private name in path");
    const text = readText(file);
    if (text === null) continue;
    if (!CREDITS.has(file)) for (const hit of findNames(text)) report(`${file}:${hit.line}`, hit.text);
    for (const hit of findPrivateNames(text)) report(`${file}:${hit.line}`, hit.text);
  }
  console.log(`name check: ${files.length} files, ${found} problems`);
  console.log(PRIVATE_NAMES.length ? `private names: ${PRIVATE_NAMES.length} from .private-names` : "private names: none checked, .private-names is missing");
  if (found) process.exitCode = 1;
}
