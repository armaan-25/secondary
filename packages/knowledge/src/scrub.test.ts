import { describe, expect, it } from "vitest";
import { scrubText, scrubUrl } from "./scrub";

/** One case for each kind of credential the scrub removes. Each value here is invented. */
describe("scrubText", () => {
  it.each([
    ["an OpenAI-style key", "use sk-abcdefghijklmnop1234 here"],
    ["a GitHub token", "token ghp_abcdefghijklmnopqrstuvwxyz0123"],
    ["a fine-grained GitHub token", "github_pat_abcdefghijklmnopqrstuvwxyz"],
    ["an AWS access key", "AKIAABCDEFGHIJKLMNOP"],
    ["a bearer header", "Authorization: Bearer abc.def.ghi"],
    ["an api_key assignment", "api_key=hunter22"],
    ["a password", "password: hunter22"],
    ["a private key", "-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----"],
    ["a client secret", "client_secret=hunter22"],
    ["a user name and password in a link", "clone https://ana:hunter22@example.com/repo first"],
  ])("removes %s", (_name, text) => {
    const out = scrubText(text);
    expect(out).toContain("[REDACTED]");
    expect(out).not.toMatch(/abcdefghijklmnop|hunter22|abc\.def|MIIB|AKIAABCD/);
  });

  it.each(["this spacing is what I want", "see https://example.com?to=ana@example.com and https://example.com/@ana"])("leaves ordinary text alone: %s", (text) => {
    expect(scrubText(text)).toBe(text);
  });
});

describe("scrubUrl", () => {
  it("blanks secret query values and keeps the rest", () => {
    expect(scrubUrl("https://example.com/a?page=2&api_key=abc&X-Amz-Signature=def")).toBe(
      "https://example.com/a?page=2&api_key=%5BREDACTED%5D&X-Amz-Signature=%5BREDACTED%5D",
    );
  });

  it.each(["auth", "apikey", "api-key", "client_secret", "refresh_token", "sig"])("blanks %s, however it's spelled", (name) => {
    expect(scrubUrl(`https://example.com/a?${name}=hunter22&page=2`)).not.toContain("hunter22");
  });

  it("blanks a token in the path or under a name it doesn't know", () => {
    const token = "ghp_abcdefghijklmnopqrstuvwxyz0123";
    expect(scrubUrl(`https://example.com/clone/${token}/files?with=${token}`)).not.toContain(token);
  });
});
