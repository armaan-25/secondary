import assert from "node:assert/strict";
import { test } from "node:test";
import { privateNameFinder } from "./name-check.mjs";
import { ALLOWED, allowance, findings, shown } from "./privacy-scan.mjs";

// Real-looking values are built at run time, so this file never holds one for the scan to find.
const at = (local, domain) => [local, domain].join("@");
const token = "sec_" + "q7Lz_X2-".repeat(6);
const localToken = "secondary_" + "0f9e".repeat(12);
const spaced = "+1 312 " + "867 5309";
const bracketed = "(312) 867" + "-5309";
const international = "+44" + "2079460958";
const home = "/Users/" + "rosalind";

const kinds = (text) => findings("notes.md", text).map((finding) => [finding.kind, finding.value]);

test("finds addresses, phone numbers, home folders and tokens", () => {
  assert.deepEqual(kinds(`write to ${at("rosalind", "mailbox.co")}`), [["email", at("rosalind", "mailbox.co")]]);
  assert.deepEqual(kinds(`call ${spaced} or ${bracketed}`), [["phone", spaced], ["phone", bracketed]]);
  assert.deepEqual(kinds(`imessage;-;${international}`), [["phone", international]]);
  assert.deepEqual(kinds(`cd ${home}/notes`), [["home folder", home]]);
  assert.deepEqual(kinds(`SECONDARY_SPACE_TOKEN=${token}`), [["token", token]]);
  assert.deepEqual(kinds(`SECONDARY_TOKEN=${localToken}`), [["token", localToken]]);
});

test("reports the line of each finding", () => {
  assert.deepEqual(findings("a.ts", `one\ntwo ${at("ro", "mailbox.co")}\nthree`).map((finding) => finding.line), [2]);
});

test("passes values that are invented by definition", () => {
  const text = [
    at("ana", "example.com"), at("ben", "example.org"), "https://" + at("user:pw", "media.example") + "/v.mp4", at("x", "shop.test"),
    "+1555" + "0100", "+1555" + "1234567", "(212) 555" + "-0100", "212-555" + "-0199",
  ].join(" ");
  assert.deepEqual(kinds(text), []);
});

test("ignores code and versions that only look like numbers or addresses", () => {
  const text = "(t[e]<<16)+1677" + "7216*t[3]; @types/node@24.0.0 react@18.2.0 2026-12-25 10.0.0.1 1735084800000 v1.2.3 sec_short @scope/pkg";
  assert.deepEqual(kinds(text), []);
});

test("finds private names through the names check", () => {
  const find = privateNameFinder(["quill"]);
  assert.deepEqual(findings("a.md", "built for Quill", find).map((finding) => finding.kind), ["private name"]);
});

test("an allowance matches the kind and value, and the file when it names one", () => {
  const finding = { file: "a.ts", line: 1, kind: "email", value: at("id", "addon.so") };
  assert.ok(allowance(finding, [{ kind: "email", value: finding.value, reason: "r" }]));
  assert.ok(allowance(finding, [{ kind: "email", value: /addon\.so$/, file: "a.ts", reason: "r" }]));
  assert.equal(allowance(finding, [{ kind: "email", value: finding.value, file: "b.ts", reason: "r" }]), undefined);
  assert.equal(allowance(finding, [{ kind: "phone", value: finding.value, reason: "r" }]), undefined);
});

test("the reviewed list allows placeholder home folders and nothing like a real one", () => {
  const folder = (name) => ({ file: "a.ts", line: 1, kind: "home folder", value: "/Users/" + name });
  for (const name of ["me", "test", "ana", "Shared", "${user}"]) assert.ok(allowance(folder(name)), name);
  for (const name of ["rosalind", "mea", "tester"]) assert.equal(allowance(folder(name)), undefined, name);
  for (const entry of ALLOWED) assert.ok(entry.reason.length > 10, `${entry.kind} needs a reason`);
});

test("shows only the start of a token", () => {
  assert.equal(shown({ kind: "token", value: token }), "sec_q7Lz…");
  assert.equal(shown({ kind: "email", value: "a" }), "a");
});
