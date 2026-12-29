import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findNames, findPrivateNames, loadPrivateNames, privateNameFinder } from "./name-check.mjs";

const name = ["p", "ond"].join("");
const Name = ["P", "ond"].join("");

test("finds the upstream name inside identifiers, paths and upper case", () => {
  for (const text of [`open${Name}Db()`, `@${name}/schema`, `my.${name}`, name.toUpperCase() + "_HOME", `${name}://save`]) {
    assert.equal(findNames(text).length, 1, text);
  }
});

test("ignores ordinary words that contain the same letters", () => {
  assert.deepEqual(findNames("The server will respond, and the two files correspond. It responded."), []);
});

test("reports the line", () => {
  assert.deepEqual(findNames(`one\ntwo ${name}\nthree`), [{ line: 2, text: `two ${name}` }]);
});

// Invented private names. Each hides inside an ordinary word: tranquillity, implementation.
const findInvented = privateNameFinder(["Quill", "lement"]);

test("finds a private name in any case, inside identifiers, paths and prose", () => {
  for (const text of ["quill", "QUILL_HOME", "openQuillDb()", "@quill/schema", "../quill/TOOLS.md", "Quill's plan", "quillbridge", "see Lement"]) {
    assert.equal(findInvented(text).length, 1, text);
  }
});

test("ignores words that only contain a private name's letters", () => {
  assert.deepEqual(findInvented("tranquillity, the implementation, supplements and equilibrium"), []);
});

test("reports each line with a private name once", () => {
  assert.deepEqual(findInvented("one\nquill and Quill\nthree"), [{ line: 2, text: "quill and Quill" }]);
});

test("a name of several words is found with or without separators, and not inside other words", () => {
  const find = privateNameFinder(["wren-sim"]);
  for (const text of ["wren-sim", "the wrenSim repo", "WREN_SIM=1", "../wren sim/notes"]) assert.equal(find(text).length, 1, text);
  for (const text of ["wrens image", "wren-simulation", "bigwren-sim"]) assert.deepEqual(find(text), [], text);
});

test("names load from a file, one per line, lowercased, without blanks or comments, and none when it's missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "names-"));
  try {
    const file = join(dir, ".private-names");
    writeFileSync(file, "# invented\nQuill\n\n  wren-sim  # a repo\n");
    assert.deepEqual(loadPrivateNames(file), ["quill", "wren-sim"]);
    assert.deepEqual(loadPrivateNames(join(dir, "missing")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("git ignores the private names file, so no commit or export carries it", () => {
  const ignored = readFileSync(new URL("../.gitignore", import.meta.url), "utf8").split("\n").map((line) => line.trim());
  assert.ok(ignored.includes(".private-names"));
});

test("the configured names pass ordinary words found in this repository", () => {
  assert.deepEqual(findPrivateNames("implementation, documentation, containsItem, mockImplementation, deprecated"), []);
});
