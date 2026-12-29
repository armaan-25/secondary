import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { injectionSettings, readSpaceConfig, registerCopy, savedSpaces, savedTarget, selectServer, spaceConfigPath, writeSpaceConfig } from "./space-config";

let dir = "";
let env: NodeJS.ProcessEnv = {};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "space-config-"));
  env = { SECONDARY_CONFIG: join(dir, "app", "cli.json") };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("space.json", () => {
  it("switches between saved logins without moving agents or project copies", async () => {
    const local = "http://127.0.0.1:41730", remote = "https://example.com/studio";
    await writeSpaceConfig({ url: local, token: "invented-local", agents: { codex: "invented-agent" } }, env);
    await writeSpaceConfig({ url: remote, token: "invented-remote" }, env);
    const binding = join(dir, ".secondary.json");
    const target = await savedTarget({ ...env, SECONDARY_SPACE_URL: local });
    await registerCopy(target.url, binding, true, env);
    await registerCopy(target.url, binding, true, env);
    await expect(selectServer({ ...target, token: "invented-other" }, env)).rejects.toThrow(/login changed/);
    await expect(selectServer(target, { ...env, SECONDARY_SPACE_URL: remote })).rejects.toThrow(/environment/);
    expect(await readSpaceConfig(env)).toMatchObject({ url: remote, copies: [], agents: {} });
    await selectServer(target, env);
    expect(await readSpaceConfig(env)).toMatchObject({ url: local, copies: [binding], agents: { codex: "invented-agent" } });
    await registerCopy(target.url, binding, false, env);
    expect((await readSpaceConfig(env)).copies).toEqual([]);
    expect((await readSpaceConfig(env, new URL(remote))).token).toBe("invented-remote");
  });

  it("preserves prompt opt-outs across profile switches without copying them into a login", async () => {
    await injectionSettings({ enabled: false, agent: "codex" }, env);
    await writeSpaceConfig({ url: "https://example.com/a", token: "invented-a" }, env);
    await injectionSettings({ enabled: false }, env);
    await writeSpaceConfig({ url: "https://example.com/b", token: "invented-b" }, env);
    expect(await injectionSettings(undefined, env)).toEqual({ enabled: false, disabledAgents: ["codex"], disabledProjects: [] });
    expect(await readSpaceConfig(env, new URL("https://example.com/a"))).not.toHaveProperty("injection");
    expect((await savedTarget(env)).token).toBe("invented-b");
  });

  it("is replaced whole, readable only by you, with no temporary file left", async () => {
    await writeSpaceConfig({ url: "https://spaces.example.com/", token: "invented-1", spaces: ["garden"], agents: {} }, env);
    await writeSpaceConfig({ url: "https://spaces.example.com/", token: "invented-2", spaces: ["garden", "orchard"], agents: { codex: "invented-agent" } }, env);
    expect(await readSpaceConfig(env)).toEqual({ url: "https://spaces.example.com/", token: "invented-2", spaces: ["garden", "orchard"], agents: { codex: "invented-agent" }, copies: [] });
    expect(statSync(spaceConfigPath(env)).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dir, "app"))).toEqual(["space.json"]);
  });

  it("reads a file from before project bindings, dropping its bound folders", async () => {
    await writeSpaceConfig({ spaces: [], agents: {} }, env);
    writeFileSync(spaceConfigPath(env), JSON.stringify({ url: "https://spaces.example.com/", token: "invented", folders: { "/tmp/project": "garden" } }));
    expect(await readSpaceConfig(env)).toEqual({ url: "https://spaces.example.com/", token: "invented", spaces: [], agents: {}, copies: [] });
  });

  it("keeps both the publisher and agent credentials bound to the saved server path", async () => {
    await writeSpaceConfig({ url: "https://spaces.example.com/team/", token: "invented", agents: { codex: "other" } }, env);
    const changed = { ...env, SECONDARY_SPACE_URL: "https://spaces.example.com/elsewhere" };
    await expect(savedTarget(changed)).rejects.toMatchObject({ code: "other_server" });
    await expect(savedTarget({ ...changed, SECONDARY_SPACE_TOKEN: "explicit" }, "codex")).rejects.toMatchObject({ code: "other_server" });
    expect((await savedTarget({ ...changed, SECONDARY_SPACE_TOKEN: "explicit" })).token).toBe("explicit");
    expect((await savedTarget({ ...env, SECONDARY_SPACE_URL: "https://spaces.example.com/team" }, "codex")).token).toBe("other");
  });

  it("offers its saved spaces only when the token is the saved one", async () => {
    await writeSpaceConfig({ token: "invented", spaces: ["garden"], agents: {} }, env);
    expect(await savedSpaces(env)).toEqual(["garden"]);
    expect(await savedSpaces({ ...env, SECONDARY_SPACE_TOKEN: "someone-elses" })).toEqual([]);
  });
});

it("selects person, agent and folder copies by full server URL across restart", async () => {
  const a = "https://example.com/a";
  const b = "https://example.com/b";
  const home = { HOME: dir };
  expect(spaceConfigPath(home)).toBe(join(dir, ".config", "secondary", "space.json"));
  await writeSpaceConfig({ url: a, token: "ana", agents: { codex: "agent-a" }, copies: ["garden"] }, home);
  await writeSpaceConfig({ url: b, token: "ben", agents: { codex: "agent-b" } }, home);
  const first = { ...home, SECONDARY_SPACE_URL: a + "/" };
  expect((await savedTarget(first)).token).toBe("ana");
  expect((await savedTarget(first, "codex")).token).toBe("agent-a");
  expect((await readSpaceConfig(first)).copies).toEqual(["garden"]);
  expect((await savedTarget(home, "codex")).token).toBe("agent-b");
  expect((await readSpaceConfig(home)).copies).toEqual([]);
});
