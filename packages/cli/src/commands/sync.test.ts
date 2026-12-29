import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installedCli } from "../config";
import { hookSetup } from "../hooks";
import { describe, expect, it, vi } from "vitest";
import { interval, schedulePlist } from "./sync";

describe("the schedule", () => {
  it("uses the executable wrapper without a shell PATH, and escapes paths in both jobs and hooks", () => {
    const home = mkdtempSync(join(tmpdir(), "sync & demo-"));
    try {
      const wrapper = join(home, "secondary");
      expect(() => installedCli(wrapper)).toThrow(/install-cli/);
      expect(() => installedCli(home)).toThrow();
      writeFileSync(wrapper, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      vi.stubEnv("SECONDARY_CLI_EXECUTABLE", wrapper);
      vi.stubEnv("XDG_STATE_HOME", home);
      vi.stubEnv("SECONDARY_SPACE_TOKEN", "invented-person");
      expect(installedCli()).toBe(wrapper);
      const job = schedulePlist(wrapper, 600, join(home, "A<B"));
      expect(job).toContain("A&lt;B");
      expect(job).toContain("<key>XDG_STATE_HOME</key><string>" + home.replaceAll("&", "&amp;") + "</string>");
      expect(job).not.toContain("invented-person");
      expect(hookSetup("codex")).toContain(`'${wrapper}' context --hook --agent codex`);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reads spans, never more often than every ten minutes", () => {
    expect([interval("1h"), interval("30m"), interval("1m")]).toEqual([3600, 1800, 600]);
    expect(() => interval("daily")).toThrow(/isn't a span/);
  });

  it("runs sync on the interval, logging to a file", () => {
    const plist = schedulePlist("/u/.local/bin/secondary", 3600, "/u/refresh.log");
    expect(plist).toContain("<string>/u/.local/bin/secondary</string><string>sync</string>");
    expect(plist).toContain("<key>StartInterval</key><integer>3600</integer>");
  });
});
