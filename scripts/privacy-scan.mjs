// Fails when a file in the repository holds something personal: an email address, a phone number,
// a home folder, a Secondary token or a private name. Values that are invented by definition pass:
// the example domains reserved by RFC 2606 and RFC 6761, and 555 phone numbers. Anything else that
// passes is in ALLOWED, reviewed by hand, with the reason.
import { findPrivateNames, readText, repoFiles } from "./name-check.mjs";

const EXAMPLE_DOMAIN = /(?:^|\.)(?:example\.(?:com|net|org)|example|test|invalid|localhost)$/i;
const FICTIONAL_PHONE = /^1?(?:555\d{4}|555\d{7}|\d{3}555\d{4})$/;

const RULES = [
  {
    kind: "email",
    pattern: /(?<![\w.%+-])[\w.%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
    invented: (value) => EXAMPLE_DOMAIN.test(value.slice(value.lastIndexOf("@") + 1)),
  },
  {
    kind: "phone",
    // A closing bracket before the plus is code, as in (a)+16777216.
    pattern: /(?<![\w.+)\]])(?:\+\d{8,15}|(?:\+?1[-. ])?(?:\(\d{3}\)|\d{3})[-. ]\d{3}[-. ]\d{4})(?![\w.])/g,
    invented: (value) => FICTIONAL_PHONE.test(value.replace(/\D/g, "")),
  },
  { kind: "home folder", pattern: /\/Users\/[^/\s"'`),;:]+/g },
  { kind: "token", pattern: /\b(?:sec_[\w-]{32,}|secondary_[0-9a-f]{32,})/g },
];

/**
 * Reviewed values. A finding passes when its kind and value match an entry, and its file does too
 * when the entry names one.
 */
export const ALLOWED = [
  {
    kind: "home folder",
    value: /^\/Users\/(?:\$\{user\}|a|ana|ben|example|koi|me|meet|now|old|person|someone|someone-with-a-long-name|test|user|x)$/i,
    reason: "placeholder home folders in tests and help text",
  },
  { kind: "home folder", value: "/Users/Shared", reason: "the macOS folder every account shares, not a person's" },
  { kind: "email", value: "desktop@secondary.so", reason: "the browser extension's id, which is shaped like an address but isn't a mailbox" },
];

/** What looks personal in `text`, apart from values invented by definition. */
export function findings(file, text, findNames = findPrivateNames) {
  const found = [];
  text.split("\n").forEach((line, i) => {
    for (const rule of RULES) {
      for (const [value] of line.matchAll(rule.pattern)) {
        if (!rule.invented?.(value)) found.push({ file, line: i + 1, kind: rule.kind, value });
      }
    }
  });
  for (const hit of findNames(text)) found.push({ file, line: hit.line, kind: "private name", value: hit.text });
  return found;
}

/** The entry that allows `finding`, if any. */
export function allowance(finding, allowed = ALLOWED) {
  return allowed.find(
    (entry) =>
      entry.kind === finding.kind &&
      (entry.file === undefined || entry.file === finding.file) &&
      (typeof entry.value === "string" ? entry.value === finding.value : entry.value.test(finding.value)),
  );
}

/** A token is shown only by its start, so the scan never prints a secret it found. */
export function shown(finding) {
  return finding.kind === "token" ? `${finding.value.slice(0, 8)}…` : finding.value.slice(0, 120);
}

if (import.meta.main) {
  const files = repoFiles();
  const used = new Set();
  let problems = 0;
  for (const file of files) {
    const text = readText(file);
    if (text === null) continue;
    for (const finding of findings(file, text)) {
      const entry = allowance(finding);
      if (entry) { used.add(entry); continue; }
      problems++;
      console.error(`${file}:${finding.line}: ${finding.kind}: ${shown(finding)}`);
    }
  }
  for (const entry of ALLOWED) if (!used.has(entry)) console.error(`unused allowance, remove it: ${entry.kind} ${entry.value}`);
  console.log(`privacy scan: ${files.length} files, ${problems} problems`);
  if (problems) process.exitCode = 1;
}
