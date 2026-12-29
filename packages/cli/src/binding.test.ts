import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundSpace, findBinding } from "./binding";
import { serverUrl } from "./space-client";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "binding-unit-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the project binding", () => {
  it("is the nearest .secondary.json above a folder", async () => {
    writeFileSync(join(dir, ".secondary.json"), JSON.stringify({ server: "https://spaces.example.com", space: "garden" }));
    mkdirSync(join(dir, "inner", "deeper"), { recursive: true });
    writeFileSync(join(dir, "inner", ".secondary.json"), JSON.stringify({ server: "https://spaces.example.com", space: "orchard", folder: "docs/space" }));
    expect(await findBinding(join(dir, "inner", "deeper"))).toMatchObject({ space: "orchard", folder: "docs/space" });
    expect(await findBinding(dir)).toMatchObject({ space: "garden" });
  });

  it("refuses a file that isn't a binding instead of looking further up", async () => {
    writeFileSync(join(dir, ".secondary.json"), JSON.stringify({ space: "garden", token: "never-here" }));
    await expect(findBinding(dir)).rejects.toMatchObject({ code: "bad_binding" });
    writeFileSync(join(dir, ".secondary.json"), "{ not json");
    await expect(findBinding(dir)).rejects.toMatchObject({ code: "bad_binding" });
  });

  it("matches the token's server whatever the trailing slash, and only that server", () => {
    const binding = { server: "https://spaces.example.com/team/", space: "garden", file: "/p/.secondary.json" };
    expect(boundSpace(binding, { url: serverUrl("https://spaces.example.com/team"), token: "invented" })).toBe("garden");
    expect(() => boundSpace(binding, { url: serverUrl("https://spaces.example.com"), token: "invented" })).toThrow(/names https:\/\/spaces.example.com/);
    expect(() => boundSpace({ ...binding, server: "http://spaces.example.com" }, { url: serverUrl("https://spaces.example.com"), token: "invented" })).toThrow(/https/);
  });
});
