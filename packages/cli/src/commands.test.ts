import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { registerCommands } from "./commands";
import { completionScript } from "./commands/core";
import { choices } from "./commands/init";

describe("guided setup", () => {
  it("asks five questions and keeps explicit opt-outs and source choices untouched by default", async () => {
    const prompts: string[] = [];
    const answers = await choices({}, ["codex"], "saved", "off", async text => {
      prompts.push(text);
      return "";
    });
    expect(prompts).toHaveLength(5);
    expect(prompts[1]).toContain("codex");
    expect(answers).toEqual({ host: "saved", agents: [], context: "off", capture: "skip", sync: "keep", apply: false });
  });

  it("gives flags and prompt answers the same meaning", async () => {
    const answers = ["saved", "claude-code, codex", "off", "ben papers", "30m"];
    const guided = await choices({}, ["claude-code", "codex"], "local", "on", async () => answers.shift()!);
    const scripted = await choices({ host: "saved", agent: ["claude-code", "codex"], context: "off",
      capture: "messages", with: "ben", chat: "papers", sync: "30m" }, [], "local", "on", async () => { throw new Error("unexpected prompt"); });
    expect(scripted).toEqual(guided);
  });
});

function commandPaths(command: Command, parent = ""): string[] {
  return command.commands.flatMap((child) => {
    const path = parent ? `${parent} ${child.name()}` : child.name();
    return [path, ...commandPaths(child, path)];
  });
}

function commandAt(program: Command, path: string): Command {
  return path.split(" ").reduce((parent, name) => {
    const command = parent.commands.find((child) => child.name() === name);
    if (!command) throw new Error(`Missing command ${path}.`);
    return command;
  }, program);
}

describe("registerCommands", () => {
  it("registers the public command hierarchy in order", () => {
    const program = new Command();
    registerCommands(program, "1.2.3");

    expect(commandPaths(program)).toEqual([
      "init",
      "connect",
      "disconnect",
      "capture-tool",
      "status",
      "settings",
      "serve",
      "invite",
      "join",
      "add",
      "search",
      "context",
      "log",
      "sync",
      "browse",
      "mcp",
      "trace",
      "trace inspect",
      "trace import",
      "trace finish",
      "trace watch",
      "trace mcp",
      "trace recall",
      "trace resume",
      "trace decisions",
      "trace review",
      "trace list",
      "trace search",
      "trace view",
      "trace export",
      "trace forget",
      "trace key",
      "trace sync",
      "space",
      "space route",
      "space route chats",
      "space route preview",
      "space route create",
      "space route consent",
      "space route list",
      "space route pause",
      "space route resume",
      "space route stop",
      "space route withdraw",
      "space route unsend",
      "space route status",
      "space route pull",
      "space route deliver",
      "space catchup",
      "space related",
      "space questions",
      "space handoffs",
      "space freshness",
      "space people",
      "space recall",
      "space private",
      "space note",
      "space ask",
      "space handoff",
      "space answer",
      "space reopen",
      "space flag",
      "space promote",
      "space discard",
      "space export",
      "space ingest",
      "space pull",
      "space browser",
      "space browser-host",
      "space import-bookmarks",
      "space import-library",
      "space import-sessions",
      "space list",
      "space rename",
      "space sources",
      "space withdraw",
      "space entries",
      "space show",
      "space decide",
      "space correct",
      "space retire",
      "space resolve",
      "space review",
      "space accept",
      "space reject",
      "space login",
      "space admin",
      "space admin create",
      "space admin person",
      "space admin token",
      "space admin tokens",
      "space admin revoke",
      "doctor",
      "version",
      "completion",
    ]);
  });

  it("preserves command arguments and options", () => {
    const program = new Command();
    registerCommands(program, "1.2.3");

    for (const verb of ["add", "search", "context"]) expect(commandAt(program, verb).options.map((option) => option.flags), verb).toContain("--space <name>");
    expect(commandAt(program, "context").options.map((option) => option.flags)).toEqual(["--space <name>", "--budget <tokens>", "--task <text>", "--agent <name>", "--as <client>", "--explain", "--at <change>", "--hook", "--setup <client>"]);
    expect(commandAt(program, "add").options.map((option) => option.flags)).toEqual(["--space <name>", "--title <title>", "--tag <tag>", "--text-file <path>", "--text-stdin"]);
    expect(commandAt(program, "search").options.map((option) => option.flags)).toEqual(["--space <name>", "--tag <tag>", "--at <change>"]);
    expect(commandAt(program, "log").options.map((option) => option.flags)).toEqual(["--space <name>", "--since <change>", "--limit <n>"]);
    expect(commandAt(program, "serve").options.map((option) => option.flags)).toEqual(["--data <dir>", "--port <n>", "--name <owner name>", "--space <name>", "--cloudflare", "--semantic-spaces <names>"]);
    expect(commandAt(program, "invite").options.map((option) => option.flags)).toEqual(["--copy", "--space <name>"]);
    expect(commandAt(program, "join").options.map((option) => option.flags)).toEqual(["--agent <name>"]);
    expect(commandAt(program, "settings").options.map(option => option.flags)).toEqual([
      "--space <name>", "--from <kind:id>", "--tool <name>", "--save <mode>", "--domain <host>", "--apply",
      "--memory <mode>", "--context <on-or-off>", "--agent <name>", "--project",
    ]);
    expect(program.helpInformation()).not.toContain("capture-tool");
    expect(commandAt(program, "space note").options.map(option => option.flags)).toEqual(["--private"]);
    expect(commandAt(program, "space export").options.map(option => option.flags)).toEqual(["--directory <name>", "--out <file>"]);
    expect(commandAt(program, "space catchup").options.map(option => option.flags)).toEqual(["--since <number>", "--peek", "--limit <number>"]);
    expect(commandAt(program, "sync").options.map((option) => option.flags)).toEqual(["--git <action>", "--route <id>", "--schedule <on-or-off>", "--every <span>"]);
    expect(commandAt(program, "mcp").options.map((option) => option.flags)).toEqual(["--remote [url]", "--agent <name>", "--as <agent>"]);
  });
});

describe("help", () => {
  it("lists only the release surface at the top, with capture scripts under `space`", () => {
    const program = new Command("secondary");
    registerCommands(program, "1.2.3");
    const visible = (command: Command) => program.createHelp().visibleCommands(command).map((sub) => sub.name()).filter((name) => name !== "help");
    expect(visible(program)).toEqual(["init", "connect", "disconnect", "status", "settings", "serve", "invite", "join", "add", "search", "sync", "browse", "mcp", "trace"]);
    expect(program.commands.map((command) => command.name())).toEqual(expect.arrayContaining(["space", "doctor", "version", "completion"]));
    for (const command of program.commands.filter((c) => visible(program).includes(c.name()))) expect(command.description(), command.name()).not.toBe("");
    expect(commandPaths(program)).not.toContain("library");
  });

  it("has no upstream commands that were never turned on, and no old names", () => {
    const program = new Command("secondary");
    registerCommands(program, "1.2.3");
    const paths = commandPaths(program);
    for (const gone of ["download", "folders", "tags", "accounts", "downloads", "conversions", "duplicates", "views", "stats", "import", "export", "batch", "jobs", "agent", "trash", "schema", "operations", "refresh", "schedule", "route", "space add", "space search", "space context", "space bind", "space unbind", "space hooks", "space share", "library verify", "library saves trash"]) expect(paths, gone).not.toContain(gone);
  });

});

describe("completionScript", () => {
  const commands = "init connect disconnect status settings serve invite join add search context log sync browse mcp trace";

  it("returns fish completions", () => {
    expect(completionScript("fish")).toBe(
      `complete -c secondary -f -a '${commands}'`,
    );
  });

  it("returns bash completions", () => {
    expect(completionScript("bash")).toBe(`complete -W '${commands}' secondary`);
  });

  it("returns zsh completions for other shells", () => {
    expect(completionScript("zsh")).toBe(
      `#compdef secondary\n_arguments '1:command:(${commands})'`,
    );
  });
});
