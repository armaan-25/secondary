import { describe, expect, it } from "vitest";
import { xterm256 } from "../render/glow";
import { paint } from "../render/spans";
import { imageSize } from "../render/terminal-images";
import { fileMark, logoRows } from "./file-icons";
import { setupPage, slackAccess, fullDiskAccess } from "./integrations";
import { configuredProviders } from "../capture/native";
import { hostingMenu, initial, type State } from "./model";
import { sourceBadge } from "./preview";
import { agent, garden, launch, NOW, press, tokens } from "./test-spaces";
import { AUTHOR_COLORS, authorTag, screenStyle } from "./theme";
import { frame, keyBar } from "./view";

const plain = screenStyle(false);
const SCREEN = { width: 170, height: 45 };
const start = () => initial("ana", [garden, launch]);
const access = (people: number) => ({ people, projects: false, owner: true, memory: "balanced" });
const mixedSpaces = () => initial("ana", [{ ...garden, browse: access(2) }, { ...launch, browse: access(1) }]);
const draw = (state: State, screen = SCREEN) => frame(state, screen, plain, NOW);
const visibleRows = (screen: string) => screen.split("\r\n").filter(row => row.trim());
const inEntries = () => press(start(), "return", "j", "j").state;
const inLog = () => press(start(), ",", ...Array.from({ length: 4 }, () => "j"), "l").state;
const ESCAPES = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b_[^\x1b]*\x1b\\/g;

const inPalette = (color: number) => [16, 79, 111, 215].includes(color) || color >= 232 && color <= 255;

describe("directories and the preview", () => {
  it("shows the shared name and keeps the short ID visible in settings", () => {
    const title = "Paper club";
    const state = initial("ana", [{ ...garden, browse: { ...access(2), title } }]);
    expect(draw(state)).toContain(title);
    const settings = press(state, ",").state;
    expect(draw(settings)).toContain("n rename");
    expect(draw(settings)).toMatch(/Space ID\s+garden/);
    expect(draw(press(settings, "s").state)).toContain(title);
    expect(draw(press(settings, "n").state)).toContain("rename for everyone");
    const member = initial("ben", [{ ...garden, browse: { ...access(2), owner: false, title } }]);
    expect(draw(press(member, ",").state)).not.toContain("n rename");
  });

  it("centers the silver 2nd mark and the directory list only on home", () => {
    const size = { width: 120, height: 30 };
    const state = mixedSpaces();
    const lines = draw(state, size).split("\r\n");
    const logo = lines.filter(line => line.includes("██"));
    expect(logo).toHaveLength(8);
    const left = Math.min(...logo.map(line => line.search(/\S/)));
    const right = size.width - Math.max(...logo.map(line => line.trimEnd().length));
    expect(Math.abs(left - right)).toBeLessThanOrEqual(1);
    const stem = logo.map(line => line.trimEnd().length - (line.trimEnd().endsWith("▌") ? 0.5 : 0));
    expect(stem).toEqual(stem.map((_, i) => stem[0]! - i / 2));
    expect(logo[1]).not.toContain("██▀▀██▀▀██▀▀██");
    expect(logo[7]!.indexOf("█████████████▀")).toBe(left);
    expect(logo[0]!.lastIndexOf("▄") - logo[7]!.indexOf("█████████████▀")).toBe(15);
    expect(lines.join("")).not.toMatch(/[\u2801-\u28ff✦]/);
    const selection = lines.find(line => line.includes("› garden"))!;
    expect(selection.indexOf("›") - 1).toBe(size.width - selection.length);
    expect(lines).toHaveLength(size.height);
    const color = frame(state, size, screenStyle(true), NOW);
    expect(color).toContain("\x1b[38;5;255m");
    expect(color).toContain("\x1b[48;5;253m");
    expect(color.replace(ESCAPES, "")).toEqual(lines.join("\r\n"));
    const list = draw(press(state, "return").state, size);
    expect(list.split("\r\n")[0]).toContain("secondary / garden");
    expect(list).not.toContain("█████████████▀");
    expect(list).toContain(logoRows("Link", plain).map(paint)[1]!);
    expect(draw(press(start(), "end", "return").state, size)).not.toContain("██");
  });

  it("keeps a single wordmark as access changes, with no guess for older servers", () => {
    const state = mixedSpaces();
    const shared = draw(state);
    expect(shared).toContain("Signed in as ana   ·   Space garden   ·   2 people have access");
    const letters = (screen: string) => screen.split("\r\n").filter(line => line.includes("██"));
    const personal = draw(press(state, "j").state);
    expect(personal).toContain("Signed in as ana   ·   Space launch   ·   Only you have access");
    expect(letters(personal)).toEqual(letters(shared));
    const legacy = draw(start());
    expect(legacy).toContain("Signed in as ana   ·   Space garden");
    expect(legacy).not.toMatch(/have access|██▀▀██▀▀██▀▀██|████  ██  ██  ████/);
    expect(letters(legacy)).toEqual(letters(shared));
    const narrow = { width: 36, height: 16 };
    expect(draw(state, narrow)).toContain("@ana · garden · 2 people");
    expect(draw(press(state, "j").state, narrow)).toContain("@ana · launch · Private");
    expect(draw(initial("ana", [{ ...garden, name: "garden".repeat(8), browse: access(3) }]), narrow)).toContain("… · 3 people");
  });

  it("uses compact lettering when space is tight and prioritizes the selected directory", () => {
    const compact = draw(mixedSpaces(), { width: 36, height: 16 });
    expect(compact).toContain("██████  ██  ██ ▀██▀██");
    expect(compact).not.toContain("▄█████▄");
    expect(compact.split("\r\n").filter(line => line.includes("██"))).toHaveLength(4);
    expect(compact).not.toContain("██▀▀██▀▀██▀▀██");
    const small = draw(start(), { width: 30, height: 8 });
    expect(small).toContain("2nd");
    expect(small).toContain("› garden");
    expect(small).toContain("Settings");
    const spaces = Array.from({ length: 40 }, (_, i) => ({ ...launch, name: `project-${i}` }));
    const many = draw(press(initial("ana", spaces), "end").state, { width: 80, height: 24 });
    expect(many).toContain("project-39");
    expect(many).toContain("› Settings");
    expect(many).not.toContain("██");
  });

  it("lists a directory's contents with symbols and attribution without quoting a note on home", () => {
    const state = initial("ana", [garden, { ...launch, entries: garden.entries }]);
    const home = draw(state);
    expect(home).toMatch(/↗ +Soil guide +ana/);
    expect(home).toMatch(/↗ +Compost basics +ben/);
    expect(home).not.toContain("the clearest soil testing guide");
    expect(draw(press(state, "return").state)).toContain("the clearest soil testing guide");
    const next = press(state, "j").state;
    expect(draw(next)).toMatch(/✓ +Test the soil and add compost before planting +ben/);
    expect(draw(next)).not.toContain("Soil guide");
    expect(draw(press(next, "j").state)).not.toContain("Test the soil");
    expect(draw(state, { width: 80, height: 24 })).toContain("Soil guide");
    expect(draw(state, { width: 60, height: 24 })).not.toContain("Soil guide");
    expect(draw(press(start(), "j").state)).toContain("No items yet.");
  });

  it.each([
    ["https://arxiv.org/abs/2601.00001", "▤", "arXiv paper"],
    ["https://example.com/read.PDF?view=1#chapter", "▤", "PDF"],
    ["https://github.com/ana/garden", "<>", "GitHub repo"],
    ["https://github.com/ana/garden/pull/5", "⇄", "GitHub pull request"],
    ["https://github.com/ana/garden.js", "<>", "GitHub repo"],
    ["https://gist.github.com/ana/123", "<>", "Gist"],
    ["https://www.npmjs.com/package/garden.js", "□", "npm package"],
    ["https://github.com/ana/garden/blob/main/soil.py", "<>", "GitHub code"],
    ["https://example.com/src/soil.TS?raw=1#L4", "<>", "Code"],
    ["https://example.com/soil%2Epy", "<>", "Code"],
    ["https://example.com/soil?name=soil.js", "↗", "Link"],
    ["https://docs.example.com/soil", "§", "Docs"],
    ["https://developers.example.com/soil", "§", "Docs"],
    ["https://example.com/photo.png", "◩", "Image"],
    ["https://youtu.be/soil", "▶", "YouTube video"],
    ["https://example.com/soil?q=.pdf", "↗", "Link"],
  ])("shows the symbol for %s throughout Browse without changing the destination", (url, symbol, type) => {
    const source = { ...garden.sources[0]!, url };
    const state = initial("ana", [{ ...garden, sources: [source] }]);
    expect(draw(state)).toContain(`${symbol.padEnd(3)}Soil guide`);
    const list = press(state, "l").state;
    expect(draw(list)).toContain(`${symbol.padEnd(3)}› Soil guide`);
    expect(draw(list)).toContain(`${symbol}  ${type}`);
    expect(draw(press(list, "/", '"soil"', "return").state)).toContain(`${symbol.padEnd(3)}› Soil guide`);
    const quick = draw(press(list, "space").state);
    expect(quick).toContain(`${symbol}  ${type}`);
    expect(quick).toContain(url);
    expect(press(list, "return").effect).toEqual({ type: "open", url });
  });

  it("respects internal discussion types and falls back to the same type tags as folder copies", () => {
    const source = { ...garden.sources[0]!, tags: ["paper"] };
    expect(sourceBadge(source)).toEqual(["▤", "Paper"]);
    expect(sourceBadge({ ...source, discussion: "question" })).toEqual(["?", "Question"]);
    expect(sourceBadge({ ...source, discussion: "handoff" })).toEqual(["→", "Handoff"]);
  });

  it("uses code filenames and tags for opaque links while preserving discussion types", () => {
    const source = { ...garden.sources[0]!, url: "https://example.com/download" };
    expect(sourceBadge({ ...source, title: "garden.rs" })).toEqual(["<>", "Code"]);
    expect(sourceBadge({ ...source, tags: ["code"] })).toEqual(["<>", "Code"]);
    expect(sourceBadge({ ...source, tags: ["code"], discussion: "question" })).toEqual(["?", "Question"]);
    expect(sourceBadge({ ...source, url: "https://example.com/soil.json" })).toEqual(["{}", "Data"]);
    expect(sourceBadge({ ...source, url: "https://example.com/download?name=soil.ts", title: "https://example.com/download?name=soil.ts" })).toEqual(["↗", "Link"]);
  });

  it.each([
    ["https://example.com/plots.XLSX?view=1#soil", "Excel workbook"],
    ["https://example.com/plots%2Exls", "Excel workbook"],
    ["https://example.com/garden.doc", "Word document"],
    ["https://example.com/garden.docx", "Word document"],
    ["https://example.com/garden.pptx", "PowerPoint presentation"],
    ["https://docs.google.com/spreadsheets/d/ana", "Google Sheets"],
    ["https://docs.google.com/document/d/ben", "Google Docs"],
    ["https://docs.google.com/presentation/d/cy", "Google Slides"],
    ["https://example.com/plots.csv", "Spreadsheet"],
    ["https://example.com/garden.zip", "Archive"],
    ["https://example.com/track.mp3", "Audio"],
    ["https://example.com/garden.md", "Markdown"],
    ["https://example.com/download?ref=.docx", "Link"],
    ["https://docs.google.com.example.com/spreadsheets/d/ana", "Docs"],
  ])("identifies %s by file or app without inspecting its contents", (url, label) => {
    expect(sourceBadge({ ...garden.sources[0]!, url })[1]).toBe(label);
  });

  it("renders inline files as two-cell PNGs, with color and plain text fallbacks", () => {
    const color = screenStyle(true);
    const seen = new Set<string>();
    const files = [
      ["X", "Excel workbook"], ["W", "Word document"], ["P", "PowerPoint presentation"],
      ["▤", "PDF"], ["↗", "Link"], ["<>", "Code"], ["✓", "Decision"],
    ] as const;
    for (const [symbol, label] of files) {
      const mark = (protocol: "kitty" | "iterm" | null) => paint([fileMark(symbol, label, color, protocol)]);
      const kitty = mark("kitty");
      const iterm = mark("iterm");
      expect(kitty).toContain("c=2,r=1,C=1");
      expect(iterm).toContain("width=2;height=1");
      const png = kitty.split(";")[1]!.split("\x1b")[0]!;
      expect(imageSize(Buffer.from(png, "base64"))).toEqual({ width: 20, height: 20 });
      expect(iterm).toContain(png);
      seen.add(png);
      const simple = paint([fileMark(symbol, label, plain, "kitty")]);
      expect(mark(null).replace(ESCAPES, "")).toBe(simple);
      expect(simple).toHaveLength(3);
      expect(logoRows(label, plain)).toHaveLength(8);
      expect(logoRows(label, plain).map(paint)).toEqual(logoRows(label, color).map(row => paint(row).replace(ESCAPES, "")));
    }
    expect(seen.size).toBe(files.length);
    expect(logoRows("Docs", plain)).toEqual(logoRows("Link", plain));
    expect(logoRows("GitHub code", plain)).toEqual(logoRows("Code", plain));
    expect(logoRows("Code", plain)).not.toEqual(logoRows("Link", plain));
  });

  it("centers both panes independently, with a stable list when the artwork changes", () => {
    const source = { ...garden.sources[0]!, url: "https://example.com/plots.xlsx", title: "Plots.xlsx" };
    const state = initial("ana", [{ ...garden, sources: [source, garden.sources[1]!] }]);
    const list = press(state, "l").state;
    const plainRows = (s: State, width: number) => draw(s, { width, height: 37 }).split("\r\n");
    for (const width of [80, 101, 170]) {
      const rows = plainRows(list, width);
      const other = plainRows(press(list, "j").state, width);
      const at = (lines: string[]) => lines.findIndex(line => line.includes("Plots.xlsx") && line.indexOf("Plots.xlsx") < line.indexOf("│"));
      expect(at(rows)).toBeGreaterThan(0);
      expect(at(rows)).toBe(at(other));
      expect(rows.some(line => line.includes("██"))).toBe(true);
      for (const page of [state, list, press(state, ",").state, press(state, "w").state]) {
        const split = plainRows(page, width).filter(line => line.includes("│"));
        expect(split.length).toBeGreaterThan(0);
        for (const row of split) expect(Math.abs(row.indexOf("│") - (width - 1) / 2)).toBeLessThanOrEqual(1);
      }
      expect(rows.join("\n")).toContain("Excel workbook");
      expect(rows.join("\n")).toContain("the clearest soil testing guide");
    }
    const short = draw(list, { width: 80, height: 16 });
    expect(short).not.toContain("██");
    expect(short).toContain("Excel workbook");
    expect(press(list, "return").effect).toEqual({ type: "open", url: source.url });
  });

  it("counts current items changed since a visit without counting a withdrawn record or an unaccepted proposal", () => {
    const state = start();
    const home = draw({ ...state, seen: { garden: 0 } });
    expect(home).toMatch(/› garden +\+2 +1 waiting +4/);
    expect(home).toContain("u updates*");
    expect(draw({ ...state, seen: { garden: 9 } })).toMatch(/› garden +\+1 +1 waiting/);
    expect(draw({ ...state, seen: { garden: 11 } })).not.toContain("updates*");
    expect(keyBar(state)).toContain("e export Markdown");
  });

  it("keeps private, shared and confirmation prompts distinct with the end of long drafts in view", () => {
    const source = press(start(), "return").state;
    const size = { width: 24, height: 10 };
    for (const [key, label] of [["p", "Private"], ["n", "Shared"]] as const) {
      const draft = press(source, key, '"A long observation about drainage"').state;
      const footer = draw(draft, size).split("\r\n").at(-1);
      expect(footer).toContain(label);
      expect(footer).toContain("drainage█");
    }
    const ask = { kind: "team" as const, action: "promote" as const, space: "garden", confirm: "n-test", draft: "ye" };
    expect(draw({ ...source, ask }, size)).toContain("Share garden? yes ye█");
  });

  it("gives empty pages one centered message and a next step without a vacant detail pane", () => {
    const routes = press(initial("ana", [{ ...garden, routes: [] }]), ",", "m", "j", "j", "j", "j", "j", "l").state;
    const questions = press(start(), "o").state;
    const empty = { ...questions, panel: { ...questions.panel!, result: { rows: [] } } };
    for (const size of [{ width: 104, height: 25 }, { width: 32, height: 14 }]) {
      const folder = draw(routes, size);
      expect(folder).toContain("No capture routes");
      expect(folder).not.toMatch(/│|↑↓ select/);
      const screen = draw(empty, size);
      expect(screen).toContain("No open questions");
      expect(screen).toContain("Q to ask one");
      expect(screen.split("\r\n")).toHaveLength(size.height);
    }
  });

  it("centers the folder as one outline and keeps the action when the icon cannot fit", () => {
    const empty = press(start(), "j", "return").state;
    for (const width of [35, 104, 171]) {
      const rows = draw(empty, { width, height: 24 }).split("\r\n").map(row => row.trimEnd());
      const pad = " ".repeat(Math.floor((width - 14) / 2));
      const top = rows.indexOf(pad + "┏━━━━┓");
      expect(top).toBeGreaterThan(0);
      expect(rows.slice(top + 1, top + 5)).toEqual([
        pad + "┃    ┗━━━━━━━┓",
        pad + "┃            ┃",
        pad + "┃            ┃",
        pad + "┗━━━━━━━━━━━━┛",
      ]);
    }
    const short = draw(empty, { width: 35, height: 9 });
    expect(short).not.toContain("┏");
    expect(short).toContain("Press a to add a link.");
  });

  it("renders a report with attributed detail and paged text on narrow screens", () => {
    const state = press(start(), "u").state;
    const row = { ref: "s-000000000001", by: "ben", label: "annotated", detail: "Drainage ".repeat(30) + "end" };
    const opened = { ...state, panel: { ...state.panel!, result: { rows: [row] } } };
    expect(draw(opened)).toContain("Catch up");
    expect(draw(opened)).toContain("annotated  ·  ben");
    const size = { width: 22, height: 9 };
    expect(draw(press(opened, "pagedown").state, size)).not.toEqual(draw(opened, size));
    expect(draw(press(opened, "escape").state)).not.toContain("Drainage");
  });

  it("keeps home navigation to directories, review counts and Settings", () => {
    const screen = draw(start());
    expect(screen).toMatch(/› garden +1 waiting +4/);
    expect(screen).toMatch(/launch +0/);
    expect(screen).toContain("Settings");
    expect(screen).not.toMatch(/Sources|Entries|Tags|Log|tokens|•|Information|Shared spaces/);
    expect(screen).toContain("↑↓ navigate  ⏎ open  / search");
    expect(draw(press(start(), "end", "return", "m").state)).toMatch(/Review +1 waiting · 2 total/);
  });

  it("puts metadata and context beside the selected title at 80 columns", () => {
    const source = { ...garden.sources[0]!, project: "Research", route: garden.routes[0]!.id,
      exchange: [
        { id: "1", author: "ben", kind: "link" as const, text: "Soil guide" },
        { id: "2", author: "ben", kind: "explanation" as const, text: "Use this for spring.", replyTo: "1" },
      ] };
    const state = initial("ana", [{ ...garden, sources: [source], browse: { people: 2, projects: true, owner: false, memory: "balanced" } }]);
    const home = draw(state);
    expect(home).toMatch(/› Research +2/);
    expect(home).toMatch(/Unsorted +1 waiting +1/);
    expect(keyBar(state)).not.toContain("invite");
    const screen = draw(press(state, "return").state, { width: 80, height: 24 });
    expect(screen).toContain("secondary / Research");
    expect(screen).toContain("garden · shared");
    expect(screen).toMatch(/↗ +› Soil guide +│/);
    expect(screen).toMatch(/│ +Soil guide/);
    expect(screen).toContain("Sent by ben");
    expect(screen).toMatch(/Added by +ana/);
    expect(screen).toMatch(/Channel +messages/);
    expect(screen).toContain("Use this for spring.");
    expect(screen).toMatch(/Cited by +1 entry/);
    expect(screen).not.toContain("https://");
    expect(draw(press(state, "return", "space").state)).toContain(source.url);
  });

  it("shows an independent browser save alongside the original contributor once", () => {
    const source = { ...garden.sources[0]!, project: "Research", saves: ["ana", "ben"].map(id => ({
      by: { kind: "person" as const, id }, via: "browser", at: garden.sources[0]!.at,
    })) };
    const screen = draw(press(initial("ana", [{ ...garden, sources: [source] }]), "return").state, { width: 106, height: 34 });
    expect(screen).toMatch(/Added by +ana/);
    expect(screen).toMatch(/Also saved by +ben/);
    expect(screen).toMatch(/Via +browser/);
  });

  it("credits a saver’s own note once and avoids repeating the host and open directory", () => {
    const source = { ...garden.sources[0]!, project: "Research", title: "example.com/soil-guide" };
    const home = initial("ana", [{ ...garden, sources: [source] }]);
    const list = press(home, "l").state;
    for (const state of [list, press(list, "space").state, press(home, ",", "j", "l").state]) {
      const screen = draw(state);
      expect(screen.match(/\bana\b/g)).toHaveLength(1);
      expect(screen).toContain("the clearest soil testing guide");
      expect(screen).not.toContain("Link  ·  example.com");
      expect(screen.match(/Research/g)).toHaveLength(1);
      expect(screen).toContain("Added by  ana");
    }
    const search = press(list, "/", '"soil"', "return", "space").state;
    expect(draw(search)).toMatch(/Project +Research/);
    expect(draw(search)).toContain(source.url);
  });

  it("combines matching sender credits but distinguishes people, agents and reporting channels", () => {
    const source = { ...garden.sources[0]!, exchange: [
      { id: "a1", kind: "link" as const, author: "ana", text: garden.sources[0]!.url },
      { id: "a2", kind: "explanation" as const, author: "ana", text: "Keep the method" },
    ] };
    const view = (notes: typeof source.notes) => draw(press(initial("ana", [{ ...garden, sources: [{ ...source, notes }] }]), "l").state);
    const one = view(source.notes);
    expect(one.match(/\bana\b/g)).toHaveLength(1);
    expect(one).toContain("Sent and saved by ana");
    expect(one).toContain("Keep the method");
    const distinct = view([
      { ...source.notes[0]!, by: { kind: "agent", name: "helper", for: "ana" }, reportedVia: "fieldlog" },
      { ...source.notes[0]!, by: { kind: "agent", name: "helper", for: "ben" } },
    ]);
    expect(distinct).toContain("helper for ana via fieldlog");
    expect(distinct).toContain("helper for ben");
  });

  it("has no desktop status or Library row", () => {
    const screen = draw(initial("ana", [garden], null));
    expect(screen).not.toMatch(/your library/);
    expect(screen).not.toMatch(/no app/);
  });

  it("shows an entry's history, newest first, with who and when, and its citations by title", () => {
    const screen = draw(inEntries());
    expect(screen).toMatch(/secondary \/ garden/);
    expect(screen).toMatch(/Decision · v2 · contested/);
    const v2 = screen.search(/v2\s+ben\s+Dec 2\s+correct/);
    const v1 = screen.search(/v1\s+ana\s+Dec 2\s+record/);
    expect(v2).toBeGreaterThan(0);
    expect(v1).toBeGreaterThan(v2);
    expect(screen).toMatch(/cites: Soil guide/);
    expect(screen).not.toContain("Latest");
    expect(draw(press(inEntries(), "space").state)).toMatch(/Latest\s+ben · /);
  });

  it("draws the decision bubble above the record when history and citations still fit", () => {
    const bubble = logoRows("Decision", plain).map(paint);
    const screen = draw(inEntries(), { width: 100, height: 24 });
    expect(screen).toContain(bubble[3]);
    expect(screen).toMatch(/Decision · v2 · contested[\s\S]*History[\s\S]*cites: Soil guide/);
    const short = draw(inEntries(), { width: 100, height: 14 });
    expect(short).not.toContain(bubble[3]);
    expect(short).toContain("Test the soil and add compost before planting");
    expect(short).toContain("cites: Soil guide");
    expect(draw(press(inEntries(), "j").state)).not.toContain(bubble[3]);
  });

  it("shows every version's words and rejected proposals in Quick Look", () => {
    const screen = draw(press(inEntries(), "space").state);
    expect(screen).toMatch(/Test the soil before planting/);
    expect(screen).toMatch(/Rejected[\s\S]*Skip the soil test \(we test first\)/);
    expect(screen).toMatch(/←→ previous and next/);
  });

  it("names the reporting channel and distinguishes an unconfirmed inference from an ordinary proposal", () => {
    const note = { by: agent, at: new Date(NOW).toISOString(), text: "First bloom", reportedVia: "fieldlog" };
    const source = { ...garden.sources[0]!, notes: [note] };
    const review = garden.review.map(item => item.type === "proposal" ? {
      ...item, proposal: { ...item.proposal, inference: true as const, evidence: [{ saveId: source.id }] },
    } : item);
    const state = initial("ana", [{ ...garden, sources: [source], review }], null);
    expect(draw(press(state, "l").state)).toContain("bens-agent for ben via fieldlog");
    const inbox = (s: State) => draw(press(s, "w").state);
    expect(inbox(state)).toContain("Unconfirmed inference · lesson");
    expect(inbox(start())).toContain("A proposed lesson");
  });

  it("keeps the distinguishing part of long agent links in narrow rows and preserves supplied titles", () => {
    const sources = ["Cache-Control", "ETag", "Other"].map((part, index) => {
      const path = "developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/" + part;
      const title = index === 2 ? "A handwritten title that should remain intact even when it is clipped" : path;
      return { ...garden.sources[0]!, id: String(index), title, url: "https://" + path, addedBy: agent };
    });
    const home = initial("ana", [{ ...launch, sources }]);
    for (const path of [[], ["return"], [",", "j", "return"]]) {
      const screen = draw(press(home, ...path).state, { width: 114, height: 34 });
      expect(screen).toContain("Cache-Control  ·  developer");
      expect(screen).toContain("ETag  ·  developer");
      expect(screen).toContain("A handwritten title");
    }
    expect(draw(press(home, "return", "space").state)).toContain(sources[0]!.url);
  });

  it("keeps one row per URL, shows senders quietly, and pages through every exchange on narrow screens", () => {
    const at = new Date(NOW).toISOString();
    const exchange = [
      { id: "a1", kind: "link" as const, author: "ana", submittedBy: "ana", at, text: "original" },
      { id: "a2", kind: "reply" as const, author: "cy", submittedBy: "ana", at, replyTo: "a1", text: "first reply" },
      { id: "b1", kind: "link" as const, author: "ben", submittedBy: "ana", at, text: "same URL again" },
      { id: "b2", kind: "explanation" as const, author: "ben", submittedBy: "ana", at, replyTo: "b1", text: "long note ".repeat(60) + "last word" },
    ];
    const shared = { ...garden, sources: [{ ...garden.sources[0]!, exchange }, garden.sources[1]!] };
    const list = press(initial("ana", [shared], null), "l").state;
    expect(draw(list)).toContain("Sent by ana, ben · 2 sends");
    expect(draw(press(list, "/", '"from:ben"', "return").state)).toContain("Soil guide");
    expect(draw(press(list, "/", '"from:cy"', "return").state)).not.toContain("Soil guide");
    expect(draw(press(list, "/", '"from:be"', "return").state)).not.toContain("Soil guide");
    expect(draw(list)).not.toContain("first reply");
    expect(draw(list).match(/› Soil guide/g)).toHaveLength(1);
    const look = press(list, "space").state;
    expect(draw(look)).toContain("cy · reply");
    expect(draw(look)).toContain("a2 → a1");
    expect(draw(look)).toContain("ben · sent link");
    expect(draw(look)).toContain("imported by ana");
    expect(draw(look)).toContain("b2 → b1");
    const narrow = { width: 30, height: 12 };
    const pages = Number(draw(look, narrow).match(/1\/(\d+) PgUp/)?.[1]);
    expect(pages).toBeGreaterThan(1);
    let current = look;
    let whole = "";
    for (let i = 0; i < pages; i++) {
      const lines = draw(current, narrow).split("\r\n");
      expect(lines).toHaveLength(narrow.height);
      for (const line of lines) expect([...line].length).toBeLessThanOrEqual(narrow.width);
      whole += lines.slice(0, -1).join(" ");
      current = press(current, "pagedown").state;
    }
    expect(whole).toMatch(/last\s+word/);
    expect(draw(press(look, "pagedown", "pageup").state, narrow)).toBe(draw(look, narrow));
    expect(draw(press(look, "pagedown", "right").state)).toContain("Compost basics");
    expect(press(look, "space").state.look).toBe(false);
  });

  it("does not use the agent, owner or importer as an unknown sender", () => {
    const exchange = [{ kind: "link" as const, id: "unknown-link", text: "no attribution", submittedBy: "ana" }];
    const shared = { ...garden, sources: [{ ...garden.sources[0]!, addedBy: { kind: "agent" as const, name: "helper", for: "ben" }, exchange }] };
    const screen = draw(press(initial("ana", [shared], null), "l", "space").state);
    expect(screen).toContain("Sent by unknown");
    expect(screen).toContain("unknown · sent link · time unknown · imported by ana");
    expect(screen).toContain("helper for ben");
    expect(screen).not.toMatch(/Sent by (ana|ben|helper)/);
  });

  it("shows a single focused choice and gives keyboard help its own page", () => {
    for (const size of [{ width: 80, height: 20 }, { width: 120, height: 30 }]) {
      const menu = press(start(), "d").state;
      const screen = frame(menu, size, screenStyle(true), NOW);
      expect(screen.match(/\x1b\[48;5;253m/g)).toHaveLength(1);
      expect(draw(menu, size)).toContain("Record type");
      expect(draw(menu, size)).not.toContain("› garden");
      const help = draw(press(start(), "l", "?").state, size);
      expect(help).toContain("Keyboard shortcuts");
      expect(help).toContain("P my notes");
      expect(help).toContain("F report link");
    }
  });

  it("shows the cite checklist while recording", () => {
    const screen = draw(press(start(), "d", "return", '"Mulch the beds"', "return", "space").state);
    expect(screen).toMatch(/› \[x\] Soil guide/);
    expect(screen).toMatch(/\[ \] Compost basics/);
    expect(screen).toMatch(/cite sources for “Mulch the beds”: 1 chosen/);
  });

  it("puts a refusal in the path bar", () => {
    const screen = draw({ ...inEntries(), status: " stale_base: Entry k-000000000001 is at version 3 now, not 2." });
    expect(visibleRows(screen).at(-1)).toMatch(/^ +stale_base: Entry k-000000000001 is at version 3 now, not 2\./);
  });
});

describe("the key bar shows only keys that work here", () => {
  const bar = (state: State) => keyBar(state);
  it("on a space", () => {
    expect(bar(start())).toMatch(/a add {2}d record {2}i invite/);
    expect(bar(start())).not.toMatch(/correct|retire|resolve|y\/n review|share/);
  });
  it("on a source", () => {
    expect(bar(press(start(), "l").state)).toMatch(/⏎ open link {2}a add {2}d record .*x withdraw {2}t tag/);
  });
  it("on an entry and on an objection", () => {
    expect(bar(inEntries())).toMatch(/c correct {2}x retire {2}\/ search/);
    expect(bar(inEntries())).not.toMatch(/resolve/);
    expect(bar(press(inEntries(), "j").state)).toMatch(/x retire {2}v resolve/);
  });
  it("on a waiting proposal", () => {
    expect(bar(press(start(), "w").state)).toMatch(/y\/n review/);
  });
});

describe("colors", () => {
  const color = screenStyle(true);
  const code = (role: keyof typeof AUTHOR_COLORS) => `\x1b[38;5;${xterm256(AUTHOR_COLORS[role])}m`;

  it("takes every author's color from the one table", () => {
    expect(paint([authorTag({ kind: "person", id: "ana" }, "ana", color)])).toBe(`${code("you")}ana\x1b[38;5;252m`);
    expect(paint([authorTag({ kind: "person", id: "ben" }, "ana", color)])).toBe(`${code("person")}ben\x1b[38;5;252m`);
    expect(paint([authorTag({ kind: "agent", name: "bens-agent", for: "ben" }, "ana", color)])).toBe(`${code("agent")}bens-agent for ben\x1b[38;5;252m`);
    expect(frame(inEntries(), SCREEN, color, NOW)).toContain(`${code("person")}ben`);
  });

  it("keeps attribution, shared access and waiting work distinct", () => {
    const state = initial("ana", [{ ...launch, browse: access(1) }, { ...garden, browse: access(2) }]);
    const home = frame(state, SCREEN, color, NOW);
    expect(home).toContain(`${code("you")}ana`);
    expect(home).toContain("\x1b[38;5;215m1 waiting");
    const shared = frame(press(state, "j").state, SCREEN, color, NOW);
    expect(shared).toContain(`${code("you")}ana`);
    expect(shared).toContain(`${code("person")}  ben`);
    expect(shared).toContain(`${code("person")}2 people have access`);
    expect(shared.replace(ESCAPES, "")).toBe(draw(press(state, "j").state));
  });

  it("draws one silver selection on every list and keeps the plain cursor without color", () => {
    const settings = initial("ana", [garden, launch], tokens);
    const paths = [["return"], [","], [",", "j"], [",", "m", "end", "l"], ["w"], ["l", "/", '"soil"', "return"]];
    for (const state of [start(), inLog(), ...paths.map(path => press(settings, ...path).state)]) {
      const ansi = frame(state, SCREEN, color, NOW);
      expect(ansi.match(/\x1b\[48;5;253m/g)).toHaveLength(1);
      expect(ansi.replace(ESCAPES, "")).toBe(draw(state));
      expect(draw(state)).toContain("›");
    }
    expect(draw(press(start(), "l").state)).toContain("› Soil guide");
  });

  it("gives every report a distinct symbol with the same palette, page position and readable details", () => {
    const symbols = { catchup: "↻", questions: "?", handoffs: "→", freshness: "◷", recall: "⌕", related: "↔", private: "✎", people: "@" };
    for (const type of Object.keys(symbols) as (keyof typeof symbols)[]) {
      const panel = { request: { type }, space: "garden", index: 0, page: 0,
        result: { rows: [{ ref: "s-000000000001", label: "note", by: "ana", detail: "Check drainage" }] } };
      const state = { ...start(), panel };
      const screen = frame(state, SCREEN, color, NOW);
      expect(screen.match(/\x1b\[48;5;253m/g)).toHaveLength(1);
      expect(screen.replace(ESCAPES, "")).toBe(draw(state));
      expect([...screen.matchAll(/\x1b\[[34]8;5;(\d+)m/g)].every(([, n]) => inPalette(Number(n)))).toBe(true);
      expect(draw(state)).toContain(symbols[type] + "  garden");
      expect(draw(state)).toMatch(/garden.*1 \/ 1/);
      expect(draw(state)).toContain("Reference  ─");
      expect(draw(state)).toContain("Check drainage");
    }
  });
});

describe("fitting the screen", () => {
  const states = (): State[] => [
    start(),
    mixedSpaces(),
    press(mixedSpaces(), "j").state,
    press(start(), "u").state,
    press(start(), "l", "p").state,
    press(start(), "l").state,
    press(start(), "/", '"soil"', "return", "?").state,
    press(start(), "end", "return").state,
    inEntries(),
    press(inEntries(), "space").state,
    press(start(), "w").state,
    press(start(), "d", "return", '"x"', "return").state,
    { ...inEntries(), status: ` ${"a very long refusal ".repeat(20)}` },
    inLog(),
    press(inLog(), "space").state,
    press(start(), "l", "t", '"worms compost"').state,
    press(start(), "i", '"Ben"').state,
    initial("ana", [garden, launch], null, { space: "garden", folder: "docs/a-folder-with-a-long-name/garden", copied: 7 }),
    press(start(), ",", "j", "j", "l", "m").state,
    press(mixedSpaces(), ",", "t").state,
    press(mixedSpaces(), ",", "s").state,
    press(mixedSpaces(), ",", "c", "tab").state,
    press(mixedSpaces(), ",", "c", "return").state,
    press(start(), ",", "m", "j", "j", "j", "j", "j", "l").state,
    press(initial("ana", [garden, launch], tokens), ",", "m", "end", "l", "j", "x").state,
  ];

  it("uses spare rows to bring both bars in on tall screens, including reports, prompts and Quick Look", () => {
    const team = press(mixedSpaces(), ",", "m", "t").state;
    const paths = [["l"], ["l", "space"], [",", "c", "return"], [",", "s"], ["u"], ["d"], ["i"]];
    for (const state of [start(), team, ...paths.map(path => press(start(), ...path).state)]) {
      const compact = draw(state, { width: 210, height: 30 });
      const tall = draw(state, { width: 210, height: 70 }).split("\r\n");
      expect(tall).toHaveLength(70);
      expect(tall.slice(0, 20).every(row => row === "")).toBe(true);
      expect(tall.slice(-20).every(row => row === "")).toBe(true);
      expect(tall.slice(20, 50).join("\r\n")).toBe(compact);
    }
    const lines = draw(team, { width: 210, height: 70 }).split("\r\n");
    expect(lines[20]).toContain("Settings / Team members");
    expect(lines[21]).toBe(" ".repeat(48) + "─".repeat(114));
    expect(lines[49]).toContain("i invite");
    expect(lines[49]!.length).toBe(48 + 114);
  });

  it("expands the centered frame for a longer Quick Look without paging away the last detail", () => {
    const detail = press(inEntries(), "space").state;
    const rows = draw(detail, { width: 210, height: 70 }).split("\r\n");
    const top = rows.findIndex(row => row.includes("Quick Look"));
    const bottom = rows.findIndex(row => row.includes("space close"));
    expect(top).toBeGreaterThan(0);
    expect(top).toBeLessThan(20);
    expect(rows.length - 1 - bottom).toBe(top);
    expect(rows.join("\n")).toMatch(/Citations +1/);
    expect(rows[bottom]).not.toContain("PgUp/PgDn");
  });

  it("preserves all available list rows when a tall screen is full", () => {
    const sources = Array.from({ length: 90 }, (_, i) => ({ ...garden.sources[0]!, id: String(i), title: `Paper ${i}` }));
    const list = press(initial("ana", [{ ...garden, sources, entries: [] }]), "l", "end").state;
    const rows = draw(list, { width: 170, height: 70 }).split("\r\n");
    expect(rows[0]).toContain("secondary / garden");
    expect(rows.filter(row => row.includes("│"))).toHaveLength(66);
    expect(rows.at(-2)).toContain("› Paper 89");
    expect(rows.at(-1)).toContain("? keys");
  });

  it("never draws a line wider than the screen, in any size, with or without color", () => {
    for (const theme of [plain, screenStyle(true)]) {
      for (const screen of [{ width: 170, height: 45 }, { width: 91, height: 20 }, { width: 80, height: 24 }, { width: 30, height: 12 }, { width: 15, height: 2 }]) {
        for (const state of states()) {
          const output = frame(state, screen, theme, NOW);
          for (const [, shade] of output.matchAll(/\x1b\[[34]8;5;(\d+)m/g)) {
            expect(inPalette(Number(shade))).toBe(true);
          }
          const lines = output.split("\r\n");
          expect(lines.length).toBeLessThanOrEqual(screen.height);
          for (const line of lines) expect([...line.replace(ESCAPES, "")].length).toBeLessThanOrEqual(screen.width);
        }
      }
    }
  });
});

describe("Settings and connection guides", () => {
  it("opens the global integrations page, keeps provider selection separate from space selection and exits without starting capture", () => {
    const state = { ...start(), integration: { mac: true, configured: configuredProviders({ SECONDARY_SLACK_USER_TOKEN: "invented-reader" }) } };
    const row = press(state, ",", "c", "down").state;
    expect(row.cursor).toEqual({ at: "integrations", space: 0 });
    expect(draw(row)).toContain("Integrations");
    const opened = press(row, "return");
    expect(opened.effect).toBeNull();
    expect(opened.state.look).toBe(true);
    expect(draw(opened.state)).toContain("Token set · unverified");
    expect(draw(opened.state)).not.toContain("invented-reader");
    const slack = press(state, ",", "I").state;
    expect(press(slack, "return").effect).toEqual({ type: "setupIntegration", action: "open" });
    expect(press(slack, "a").effect).toEqual({ type: "setupIntegration", action: "existing" });
    expect(press(slack, "c").effect).toEqual({ type: "setupIntegration", action: "copy" });
    const gmail = press(slack, "tab").state;
    expect(gmail.cursor).toEqual(row.cursor);
    expect(setupPage(gmail.integration!)).toContain("apis/library/gmail.googleapis.com");
    expect(setupPage(gmail.integration!, true)).toContain("auth/clients");
    const messages = press(gmail, "right").state;
    expect(setupPage(messages.integration!)).toBe(fullDiskAccess);
    expect(press(messages, "a").effect).toBeNull();
    expect(press(messages, "escape").state.look).toBe(false);
    expect(press(messages, "escape", "escape").state.cursor.at).toBe("space");
    expect(press(messages, "right").state.integration?.provider).toBe("Slack");
    expect(press(slack, "escape", "return").effect).toBeNull();
  });

  it("requests only the selected Slack user read scopes and no bot", () => {
    let state = press(start(), ",", "I").state;
    const expected = [["channels", "groups"], ["channels"], ["groups"], ["im"]];
    for (const [index, option] of slackAccess.entries()) {
      const url = new URL(setupPage(state.integration ?? {}));
      expect(url.origin + url.pathname).toBe("https://api.slack.com/apps");
      expect(url.searchParams.get("new_app")).toBe("1");
      expect(JSON.parse(url.searchParams.get("manifest_json")!)).toEqual({
        display_information: { name: "Secondary", description: expect.any(String) },
        oauth_config: { scopes: { user: expected[index]!.flatMap(prefix => [prefix + ":read", prefix + ":history"]) } },
      });
      expect(draw(state)).toContain(option);
      state = press(state, "s").state;
    }
    expect(state.integration?.access).toBe(slackAccess[0]);
  });

  it("keeps the ASCII symbols and setup action on one standard screen and fits narrow terminals", () => {
    for (const keys of [[], ["tab"], ["left"]]) {
      const state = press(start(), ",", "I", ...keys).state;
      const plainPage = draw(state, { width: 80, height: 24 });
      expect(plainPage).toMatch(/###.*###.*###/);
      expect(plainPage).toMatch(/Slack.*Gmail.*Messages/);
      expect(plainPage).not.toContain("PgUp");
      for (const [width, height] of [[80, 24], [55, 18], [35, 11], [17, 3]] as const) {
        const rows = frame(state, { width, height }, screenStyle(true), NOW).replace(ESCAPES, "").split("\r\n");
        expect(rows).toHaveLength(height);
        expect(rows.every(row => [...row].length <= width)).toBe(true);
      }
    }
  });

  const setup = (owner = true) => ({
    ...initial("ana", [{ ...garden, browse: { ...access(2), members: ["ana", "cy"], owner } }], tokens),
    server: { address: "http://127.0.0.1:47421", local: true, serving: true },
  });
  it("centers the whole header across lists, settings, reports and full details", () => {
    const home = setup();
    const paths = [["l"], ["l", "space"], ["u"], [","], [",", "t"], [",", "c"], [",", "s", "l"], [",", "m", "end", "l"]];
    for (const width of [53, 80, 117, 170]) for (const path of paths) {
      const screen = draw(press(home, ...path).state, { width, height: 25 });
      const title = screen.split("\r\n")[0]!;
      expect(title.trim()).not.toBe("");
      expect(Math.abs(title.search(/\S/) - (width - [...title.trimEnd()].length))).toBeLessThanOrEqual(2);
    }
  });

  it("explains the highlighted tool and shows the first record only after opening", () => {
    const state = press(setup(), ",", "j").state;
    expect(draw(state)).toContain("Open sources");
    expect(draw(state)).not.toContain("Soil guide");
    expect(draw(press(state, "return").state)).toContain("Soil guide");
    expect(press(state, "return", "t").state.ask?.kind).toBe("tags");
  });

  it("uses current members, keeps contributor names out of the roster and limits invite controls to owners", () => {
    const team = press(setup(), ",", "t").state;
    const screen = draw(team);
    expect(screen).toMatch(/ana +you · owner/);
    expect(screen).toMatch(/cy +can read/);
    expect(press(team, "e").state.ask).toBeNull();
    expect(screen).not.toContain("ben");
    expect(screen).toContain("HTTPS");
    const ask = press(team, "return", "i");
    expect(ask.state.ask).toMatchObject({ kind: "invite", space: "garden" });
    expect(ask.effect).toBeNull();
    const member = press(setup(false), ",", "t").state;
    expect(draw(member)).not.toContain("i invite");
    expect(press(member, "i").state.ask).toBeNull();
    expect(draw(press(mixedSpaces(), ",", "t").state)).toContain("does not list member names");
  });

  it("shows actual readers and cycles spaces without moving any data", () => {
    const state = { ...setup(), spaces: [...setup().spaces, launch] };
    expect(draw(press(state, ",").state)).toMatch(/Can read +ana, cy/);
    expect(press(state, ",", "t", "tab")).toMatchObject({ state: { cursor: { at: "team", space: 1 } }, effect: null });
    expect(press(mixedSpaces(), "tab").state.cursor).toEqual({ at: "directory", index: 1 });
    const add = press(mixedSpaces(), "a", '"https://example.com/soil"', "return", "tab");
    expect(draw(add.state)).toContain("launch · private · Title");
    expect(press(add.state, "return", "return", "return").effect).toMatchObject({ type: "addSource", space: "launch", source: { url: "https://example.com/soil" } });
  });

  it("keeps one set of global tools below all spaces and invites to the selected one", () => {
    const settings = press(mixedSpaces(), ",").state;
    const screen = draw(settings);
    expect(screen).toMatch(/Space settings[\s\S]*garden[\s\S]*Team members[\s\S]*launch[\s\S]*Global settings[\s\S]*Connect an agent[\s\S]*Server settings/);
    expect(screen.match(/Global settings/g)).toHaveLength(1);
    const server = press(settings, "tab", "s").state;
    expect(press(server, "t", "i").state.ask).toMatchObject({ kind: "invite", space: "launch" });
  });

  it("keeps invite codes out of the frame and sends copy keys to the current invite only", () => {
    const team = press(setup(), ",", "t").state;
    const invite = { name: "Ben", space: "garden", local: true, expiresAt: new Date(NOW + 86400000).toISOString(),
      join: "secondary join https://example.com#inv_demo", install: "install --join https://example.com#inv_demo" };
    const ready = { ...team, invite };
    const screen = draw(ready, { width: 48, height: 18 });
    expect(screen).toContain("Invite Ben");
    expect(screen).toContain("This computer only");
    expect(screen).not.toContain("inv_demo");
    expect(press(ready, "c").effect).toEqual({ type: "copyInvite", command: "install" });
    expect(press(ready, "j").effect).toEqual({ type: "copyInvite", command: "join" });
    expect(press(ready, "i").effect).toBeNull();
    expect(draw({ ...ready, invite: { ...invite, manual: invite.join } })).toContain(invite.join);
    expect(press(ready, "escape").state).toEqual(team);
  });

  it("confirms a default or server switch and edits the selected project's copy separately", () => {
    const state = { ...setup(), server: { ...setup().server, alternatives: ["https://example.com/a", "https://example.com/b"] } };
    const server = press(state, ",", "s").state;
    expect(draw(server)).toContain("Use garden in this project");
    expect(press(server, "b", "return").effect).toBeNull();
    expect(press(server, "b", '"yes"', "return").effect).toEqual({ type: "project", space: "garden" });
    expect(press(server, "v", '"yes"', "tab", "return").effect).toBeNull();
    expect(press(server, "v", "tab", '"yes"', "return").effect).toEqual({ type: "server", address: "https://example.com/b" });
    const bound = { ...server, project: { space: "garden", folder: "kb", copied: 11 } };
    expect(draw(bound)).toMatch(/Local copy +kb/);
    expect(press(bound, "f", '"my notes"', "return").effect).toEqual({ type: "project", space: "garden", folder: "my notes" });
    expect(press(bound, "f", "-", "return").effect).toEqual({ type: "project", space: "garden", folder: null });
  });

  it("opens Hosting from Server settings and never deploys on an empty confirmation", () => {
    const server = press(setup(), ",", "s").state;
    expect(draw(server)).toContain("S hosting");
    const menu = press(server, "S").state;
    expect(draw(menu)).toContain("Local server   ·   running");
    expect(press(menu, "escape").state.cursor).toEqual(server.cursor);
    expect(press(menu, "return").state.hosting).toBeUndefined();
    expect(press(menu, "j", "return").effect).toEqual({ type: "prepareHost", host: "cloudflare" });
    const cloud = { ...menu, hosting: { ...hostingMenu(), host: "cloudflare" as const, step: "name" as const } };
    const review = press(cloud, '"Ana"', "return", '"garden"', "return").state;
    expect(draw(review)).toContain("secondary-spaces");
    expect(press(review, "return").effect).toBeNull();
    expect(press(review, '"yes"', "return").effect).toBeNull();
    expect(press(review, "escape").state.hosting?.step).toBe("choose");
    expect(press(review, '"deploy"', "return").effect).toEqual({ type: "launch", host: "cloudflare", name: "Ana", space: "garden" });
  });

  it("supports first launch without a login and validates the local space before starting", () => {
    const menu = { ...initial("", []), hosting: hostingMenu() };
    expect(press(menu, "escape").effect).toEqual({ type: "quit" });
    expect(press(menu, "return").effect).toEqual({ type: "prepareHost", host: "local" });
    const name = { ...menu, hosting: { ...menu.hosting, step: "name" as const } };
    const space = press(name, '"Ben"', "return").state;
    expect(press(space, '"bad space"', "return").state.hosting?.step).toBe("space");
    expect(press(space, "return", "return").effect).toEqual({ type: "launch", host: "local", name: "Ben", space: "main" });
    for (const width of [28, 80, 170]) {
      const lines = draw(menu, { width, height: 24 }).split("\r\n");
      expect(lines).toHaveLength(24);
      expect(lines.every(line => line.length <= width)).toBe(true);
    }
  });

  it("changes agent instructions with Tab without installing or issuing anything", () => {
    const connect = press(setup(), ",", "c").state;
    expect(draw(connect)).toMatch(/secondary status[\s\S]*secondary connect codex[\s\S]*secondary connect codex --apply/);
    expect(draw(connect)).not.toContain("connect claude-code");
    const next = press(connect, "tab", "return");
    expect(next.effect).toBeNull();
    expect(draw(next.state)).toContain("secondary connect claude-code --apply");
    expect(draw(press(next.state, "tab").state)).toContain("secondary connect codex --apply");
    expect(press(next.state, "escape").state.cursor.at).toBe("connect");
  });

  it("shows local controls only inside serve and carries the selected space into the instructions", () => {
    const local = draw(press(setup(), ",", "s").state);
    expect(local).toContain("http://127.0.0.1:47421");
    expect(local).toContain("Server controls");
    expect(local).not.toContain("In another terminal");
    expect(draw(press(setup(), ",", "s", "return").state)).toContain("secondary settings --space garden");
    const remote = { ...setup(false), server: { address: "https://example.com/space", local: false, serving: false } };
    const screen = draw(press(remote, ",", "s").state);
    expect(screen).toContain("https://example.com/space");
    expect(screen).not.toMatch(/Server controls|--memory|Ctrl-C/);
  });

  it("keeps all active channels visible when the server preview is narrow", () => {
    const state = setup();
    const routes = ["messages", "slack-export", "agent-chat", "email"].map(channel => ({
      ...garden.routes[0]!, channel, publisher: "ana", status: "active" as const, local: "on" as const,
    }));
    const shared = { ...state.spaces[0]!, routes };
    const server = press({ ...state, spaces: [shared] }, ",", "s").state;
    const screen = draw(server, { width: 108, height: 30 });
    expect(screen).toMatch(/Your routes +messages, slack-export,[\s\S]*agent-chat, email/);
  });
});

describe("tags, routes and tokens on screen", () => {
  it("shows a space's Tags and Routes folders, and your tokens after the spaces", () => {
    const main = press(initial("ana", [garden, launch], tokens), "end", "return").state;
    expect(draw(main)).toMatch(/Sources[\s\S]*Tags[\s\S]*Trash[\s\S]*Log[\s\S]*Team members[\s\S]*Connect an agent[\s\S]*Server settings/);
    expect(draw(main)).not.toMatch(/Capture routes|Agent access & tokens|› Entries/);
    const screen = draw(press(main, "m").state);
    expect(screen).toMatch(/Tags\s+2/);
    expect(screen).toMatch(/Capture routes +1 waiting +│/);
    expect(screen).toMatch(/Review +1 waiting · 2 total/);
    expect(screen).toMatch(/Agent access & tokens\s+2/);
  });

  it("offers m on a tag, y on a route waiting for you, and x on a working token", () => {
    expect(keyBar(press(start(), ",", "j", "j", "l").state)).toMatch(/m rename/);
    const route = press(start(), ",", "m", "j", "j", "j", "j", "j", "l").state;
    expect(keyBar(route)).toMatch(/y consent/);
    expect(draw(route)).toMatch(/garden chat\s+ben and ana[\s\S]*needs your consent/);
    const token = press(initial("ana", [garden, launch], tokens), ",", "m", "end", "l", "j").state;
    expect(keyBar(token)).toMatch(/x revoke/);
    expect(draw(token)).toMatch(/Settings \/ Your tokens/);
  });
});

describe("what v1 added, on screen", () => {
  it("shows a Log folder with its latest change, and each change with who and what, never a withdrawn source's words", () => {
    expect(draw(press(start(), ",").state)).toMatch(/Log\s+latest 11/);
    const screen = draw(inLog());
    expect(screen).toMatch(/› +11 +Test the soil/);
    expect(screen).toMatch(/ben +saved entry/);
    expect(screen).toMatch(/7 +withdrawn source[^\r]*ben +removed source/);
    expect(screen).toMatch(/5 +[^\r]*bens-agent for ben +saved entry/);
    expect(screen).toMatch(/8 +a message[^\r]*the server +saved message/);
    expect(screen).toMatch(/Change 11/);
    expect(screen).toMatch(/The log names what changed and who changed it, never what it says/);
  });

  it("offers t on a source, i on a space, s and x on a route you're in, and ⏎ on a change", () => {
    expect(keyBar(press(start(), "l").state)).toMatch(/t tag/);
    expect(keyBar(inEntries())).not.toMatch(/i invite|t tag/);
    expect(keyBar(press(start(), ",", "m", "j", "j", "j", "j", "j", "l").state)).toMatch(/y consent {2}s stop {2}x withdraw/);
    expect(keyBar(inLog())).toMatch(/⏎ show it/);
    expect(keyBar(press(inLog(), "j", "j").state)).not.toMatch(/⏎ show it/);
  });

  it("asks for tags and for whom to invite in the path bar", () => {
    expect(visibleRows(draw(press(start(), "l", "t").state)).at(-1)).toMatch(/^ +tags on “Soil guide”, separated by spaces: soil█/);
    expect(visibleRows(draw(press(start(), "i", '"Ben"').state)).at(-1)).toMatch(/^ +invite to garden, their name: Ben█/);
    expect(visibleRows(draw(press(start(), "a", '"https://example.com/x"', "return", "return", "return").state)).at(-1)).toMatch(/^ +garden · Tags \(space separated\)  █.*tab space/);
  });

  it("marks this project's space and says how far its folder copy has caught up", () => {
    const project = { space: "garden", folder: "docs/garden", copied: 7 };
    const screen = draw(press(initial("ana", [garden, launch], null, project), ",").state);
    expect(screen).toMatch(/› garden {2}here/);
    for (const size of [{ width: 132, height: 34 }, { width: 100, height: 30 }]) expect(draw(initial("ana", [garden, launch], null, project), size)).toMatch(/garden {2}here +1 waiting/);
    expect(screen).toMatch(/Folder copy +docs\/garden, up to change 7 of 11/);
    expect(screen).toMatch(/Run `secondary sync` to bring it up to date/);
    expect(screen).toMatch(/Latest change +11, by ben/);
    expect(draw(press(initial("ana", [garden], null, { ...project, copied: 11 }), ",").state)).toMatch(/Folder copy +docs\/garden, up to date/);
    expect(draw(press(initial("ana", [garden], null, { ...project, copied: null }), ",").state)).toMatch(/Folder copy +docs\/garden, not written yet/);
    expect(draw(press(initial("ana", [garden], null, { ...project, folder: null, copied: null }), ",").state)).toMatch(/This project +bound here, no folder copy/);
    expect(draw(initial("ana", [garden, launch]))).not.toMatch(/garden {2}here|This project|Folder copy/);
  });

  it("shows the path above the list and keeps status messages whole ahead of shortcuts", () => {
    const onSource = press(start(), "l").state;
    expect(visibleRows(draw(onSource))[0]).toMatch(/secondary \/ garden/);
    expect(visibleRows(draw(onSource)).at(-1)).toContain("? keys");
    expect(draw(onSource)).not.toContain("x withdraw");
    expect(draw(press(onSource, "?").state)).toContain("x withdraw");
    const line = `secondary join https://spaces.example.org#inv_${"a".repeat(43)}`;
    const told = visibleRows(draw({ ...onSource, status: ` ${line}. Send it to Ben.` }, { width: 132, height: 40 })).at(-1);
    expect(told).toContain(`${line}. Send it to Ben.`);
    expect(told).toMatch(/Send it to Ben\. {2,}↑↓ select/);
    const long = visibleRows(draw({ ...onSource, status: ` ${"x".repeat(80)}` }, { width: 132, height: 40 })).at(-1) ?? "";
    expect(long).toMatch(/x {2,}↑↓ select {2}⏎ open {2}space preview {2}\/ search$/);
  });
});
