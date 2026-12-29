// Removes credentials from chat text and links before anything is stored: API keys and access
// tokens by their known prefixes, passwords in a link's user part, values after labels such as
// "Authorization: Bearer" or "password=", query values whose names mean a secret, and private keys.
const MARK = "[REDACTED]";

/** Names of query values that hold a secret, in the spellings services use: apikey, api_key and API-Key are one name. */
const SECRET_NAME = "(?:x[-_](?:amz|goog)[-_])?(?:signature|sig|credential|security[-_]?token)|(?:(?:access|auth|refresh|id|session)[-_]?)?token|(?:(?:api|access|private)[-_]?)?key|(?:(?:client|app)[-_]?)?secret|password|passwd|pwd|passcode|auth";
const SECRET_PARAM = new RegExp(`^(?:${SECRET_NAME})$`, "i");

const TOKENS = /\b(?:sk-[a-zA-Z0-9_-]{12,}|gh[pousr]_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|AKIA[A-Z0-9]{16})\b/gi;

const TEXT_PATTERNS = [
  TOKENS,
  /(\bhttps?:\/\/)[^\s/?#]+(?=@)/gi,
  /(?:authorization\s*:\s*bearer|api[_-]?key\s*[:=]|client[_-]?secret\s*[:=]|access[_-]?token\s*[:=]|password\s*[:=]|passcode\s*:)\s*["']?[^\s"']+/gi,
  new RegExp(`([?&](?:${SECRET_NAME})=)[^&#\\s]+`, "gi"),
  /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g,
];

export function scrubText(text: string): string {
  let out = text;
  for (const pattern of TEXT_PATTERNS) {
    out = out.replace(pattern, (match, prefix?: string) => (typeof prefix === "string" && match.startsWith(prefix) ? `${prefix}${MARK}` : MARK));
  }
  return out;
}

export function scrubUrl(raw: string): string {
  const url = new URL(raw);
  for (const key of [...url.searchParams.keys()]) {
    if (SECRET_PARAM.test(key)) url.searchParams.set(key, MARK);
  }
  /** A known kind of token is blanked wherever it is, such as in the path of a clone link. */
  return new URL(url.href.replace(TOKENS, MARK)).href;
}
