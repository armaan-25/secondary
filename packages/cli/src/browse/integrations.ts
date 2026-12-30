import { wrap } from "../render/cards";
import { span, widthOf, type Span } from "../render/spans";
import { type Theme } from "./theme";

export const providers = ["Slack", "Gmail", "Messages"] as const;
export const slackAccess = ["Joined channels", "Public channels", "Private channels", "Direct messages"] as const;
export type Integration = {
  provider?: typeof providers[number];
  access?: typeof slackAccess[number];
  configured?: { Slack: boolean; Gmail: boolean };
  mac?: boolean;
};

const scopes = { "Joined channels": ["channels", "groups"], "Public channels": ["channels"], "Private channels": ["groups"], "Direct messages": ["im"] };
export const fullDiskAccess = "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles";

export function setupPage({ provider = "Slack", access = slackAccess[0], mac }: Integration, existing = false) {
  if (provider === "Messages") return mac ? fullDiskAccess : "https://support.apple.com/en-us/149699";
  if (provider === "Gmail") return existing ? "https://console.cloud.google.com/auth/clients" : "https://console.cloud.google.com/apis/library/gmail.googleapis.com";
  if (existing) return "https://api.slack.com/apps";
  const user = scopes[access].flatMap(prefix => [prefix + ":read", prefix + ":history"]);
  const manifest = {
    display_information: { name: "Secondary", description: "Read selected conversations for your Secondary space." },
    oauth_config: { scopes: { user } },
  };
  return "https://api.slack.com/apps?new_app=1&manifest_json=" + encodeURIComponent(JSON.stringify(manifest));
}

// Two vertical pixels per terminal cell keep the symbols square.
const marks = {
  Slack: [
    "     b    gg    ",
    "    bbb  gggg   ",
    "    bbb  gggg   ",
    "         gggg   ",
    " bbbbbb  gggg gg",
    "bbbbbbb  gggg gg",
    " bbbbbb  ggg  gg",
    "                ",
    "                ",
    "rr  rrr  yyyyyy ",
    "rr rrrr  yyyyyyy",
    "rr rrrr  yyyyyy ",
    "   rrrr         ",
    "   rrrr  yyy    ",
    "   rrrr  yyy    ",
    "    rr    y     ",
  ],
  Gmail: [
    "                ",
    "                ",
    "rr            rr",
    "brrr        rrry",
    "brrrr      rrrry",
    "bbrrrr    rrrryy",
    "bbbrrrr  rrrrggg",
    "bbb rrrrrrrr ggg",
    "bbb  rrrrrr  ggg",
    "bbb   rrrr   ggg",
    "bbb    rr    ggg",
    "bbb          ggg",
    "bbb          ggg",
    " bb          gg ",
    "                ",
    "                ",
  ],
  Messages: [
    "   gggggggggg   ",
    " gggggggggggggg ",
    " gggggwwwwggggg ",
    "ggggwwwwwwwwgggg",
    "gggwwwwwwwwwwggg",
    "ggwwwwwwwwwwwwgg",
    "ggwwwwwwwwwwwwgg",
    "ggwwwwwwwwwwwwgg",
    "ggwwwwwwwwwwwwgg",
    "gggwwwwwwwwwwggg",
    "ggggwwwwwwwwgggg",
    "ggggwwwwwwgggggg",
    "ggggwwgggggggggg",
    " ggwwgggggggggg ",
    " gggggggggggggg ",
    "   gggggggggg   ",
  ],
};
const ink: Record<string, number> = { b: 75, g: 42, r: 203, y: 215, w: 255 };
function logo(row: number, provider: typeof providers[number], theme: Theme): Span[] {
  const top = marks[provider][row * 2]!;
  const bottom = marks[provider][row * 2 + 1]!;
  const result: Span[] = [];
  let last = "";
  for (let i = 0; i < top.length; i++) {
    const a = top[i]!, b = bottom[i]!;
    const pixel = a === " " ? b : a;
    const color = provider === "Slack" && pixel === "r" ? 198 : ink[pixel];
    const glyph = !color ? " " : !theme.base ? pixel === "w" ? " " : "#" : a === " " ? "▄" : b === " " ? "▀" : "█";
    if (last === pixel) result.at(-1)!.text += glyph;
    else result.push(span(glyph, color ? theme.fg(color) : undefined));
    last = pixel;
  }
  return result;
}

export function integrationLines(options: Integration, width: number, height: number, full: boolean, theme: Theme): Span[][] {
  const { provider = "Slack", access = slackAccess[0], mac, configured } = options;
  const lines: Span[][] = [];
  const centered = (row: Span[]) => [span(" ".repeat(Math.max(0, Math.floor((width - widthOf(row)) / 2)))), ...row];
  const say = (text: string, style = theme.dim) => {
    for (const part of wrap(text, Math.max(1, width), Infinity)) lines.push(centered([span(part, style)]));
  };
  const cell = Math.min(25, Math.floor(width / 3));
  const across = (render: (name: typeof providers[number]) => Span[]) => {
    const row = providers.flatMap(name => {
      const content = render(name);
      const pad = Math.max(0, cell - widthOf(content));
      return [span(" ".repeat(Math.floor(pad / 2))), ...content, span(" ".repeat(Math.ceil(pad / 2)))];
    });
    lines.push(centered(row));
  };
  if (height >= (full ? 19 : 13) && width >= 16) {
    for (let i = 0; i < 8; i++) {
      if (cell >= 17) across(name => logo(i, name, theme));
      else lines.push(centered(logo(i, provider, theme)));
    }
    if (height > 22) lines.push([]);
  }
  if (width >= 36) across(name => name === provider && full ? [span("› ", theme.accent), span(name, theme.bold)] : [span(name, full ? theme.dim : theme.bold)]);
  else say(provider, theme.bold);
  lines.push([]);
  if (!full) {
    say("Set up a capture source.");
    say("⏎  Open integrations", theme.accent);
    return lines;
  }
  const status = provider === "Messages" ? mac ? "macOS permission" : "Requires macOS"
    : configured?.[provider] ? "Token set · unverified" : "Token needed";
  if (provider === "Slack") {
    say(access + "  ·  " + status, theme.bold);
    say(access === "Joined channels" ? "Public and private · Read only · No bot" : `${scopes[access][0]}:read   ${scopes[access][0]}:history   ·   No bot`);
    lines.push([]);
    say("⏎  Create Slack app", theme.accent);
    say("Choose a workspace, review the permissions and install.");
    say("OAuth & Permissions → User OAuth Token");
    say("Set SECONDARY_SLACK_USER_TOKEN in your shell.", theme.bold);
  } else if (provider === "Gmail") {
    say("Inbox  ·  " + status, theme.bold);
    lines.push([]);
    say("⏎  Enable Gmail API", theme.accent);
    say("Choose a Google Cloud project, then press a for OAuth clients.");
    say("Authorize a desktop client with gmail.readonly.");
    say("Set SECONDARY_GMAIL_ACCESS_TOKEN in your shell.", theme.bold);
  } else {
    say("Incoming chats  ·  " + status, theme.bold);
    lines.push([]);
    say(mac ? "⏎  Open Full Disk Access" : "⏎  Open Apple’s guide", theme.accent);
    say("On your Mac, allow your terminal and restart it.");
    say("Choose one chat or explicitly select all incoming chats.");
  }
  lines.push([]);
  say("Setup never starts capture. Preview first with space pull.", theme.dim);
  return lines;
}
