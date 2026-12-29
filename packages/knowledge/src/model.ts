// A static embedding model (potion-base-8M, MIT): every token has a fixed vector, and a text's vector
// is the average of its tokens' vectors, scaled to length one. Nothing runs but a lookup and an
// average, so the same text gives the same vector on any Mac. This reads the model's own files: the
// WordPiece tokenizer in tokenizer.json and the vectors in model.safetensors.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export const REVISION = "bf8b056651a2c21b8d2565580b8569da283cab23";
export const SHA256 = {
  "config.json": "2a6ac0e9aaa356a68a5688070db78fc3a464fefe85d2f06a1905ce3718687553",
  "tokenizer.json": "e67e803f624fb4d67dea1c730d06e1067e1b14d830e2c2202569e3ef0f70bb50",
  "model.safetensors": "f65d0f325faadc1e121c319e2faa41170d3fa07d8c89abd48ca5358d9a223de2",
};

const Tokenizer = z.object({
  normalizer: z.object({ lowercase: z.boolean(), strip_accents: z.boolean().nullable(), handle_chinese_chars: z.boolean(), clean_text: z.boolean() }),
  model: z.object({
    type: z.literal("WordPiece"),
    unk_token: z.string(),
    continuing_subword_prefix: z.string(),
    max_input_chars_per_word: z.number().int(),
    vocab: z.record(z.string(), z.number().int()),
  }),
});
const Config = z.object({ normalize: z.boolean().default(true) });
const Header = z.record(z.string(), z.unknown());
const Tensor = z.object({ dtype: z.enum(["F32", "F16"]), shape: z.tuple([z.number().int(), z.number().int()]), data_offsets: z.tuple([z.number().int(), z.number().int()]) });

export interface Model {
  dim: number;
  embed(text: string): Float32Array;
  tokenize(text: string): string[];
}

/** Tokens past this are left out, as the model's own library does. */
const MAX_TOKENS = 512;

function isChinese(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x20000 && code <= 0x2a6df) ||
    (code >= 0x2a700 && code <= 0x2b73f) ||
    (code >= 0x2b740 && code <= 0x2b81f) ||
    (code >= 0x2b820 && code <= 0x2ceaf) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x2f800 && code <= 0x2fa1f)
  );
}

const CONTROL = /[\p{Cc}\p{Cf}]/u;
const WHITESPACE = /[\s\p{Zs}]/u;
const PUNCTUATION = /[\p{P}!-/:-@[-`{-~]/u;
const MARK = /\p{Mn}/gu;

/** What the BERT normalizer does: drop control characters, space out Chinese characters, strip accents, lowercase. */
export function normalize(text: string, settings: z.infer<typeof Tokenizer>["normalizer"]): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (settings.clean_text && (code === 0 || code === 0xfffd || (CONTROL.test(char) && !"\t\n\r".includes(char)))) continue;
    if (settings.clean_text && WHITESPACE.test(char)) out += " ";
    else if (settings.handle_chinese_chars && isChinese(code)) out += ` ${char} `;
    else out += char;
  }
  const strip = settings.strip_accents ?? settings.lowercase;
  if (strip) out = out.normalize("NFD").replace(MARK, "");
  return settings.lowercase ? out.toLowerCase() : out;
}

/** What the BERT pre-tokenizer does: split on spaces, and give every punctuation mark its own piece. */
export function words(text: string): string[] {
  const out: string[] = [];
  let current = "";
  for (const char of text) {
    if (WHITESPACE.test(char)) {
      if (current) out.push(current);
      current = "";
    } else if (PUNCTUATION.test(char)) {
      if (current) out.push(current);
      out.push(char);
      current = "";
    } else current += char;
  }
  if (current) out.push(current);
  return out;
}

export function loadModel(dir: string, verify = false): Model {
  function read(name: keyof typeof SHA256) {
    const bytes = readFileSync(join(dir, name));
    if (verify && createHash("sha256").update(bytes).digest("hex") !== SHA256[name]) throw new Error("Unrecognized model file.");
    return bytes;
  }
  const tokenizer = Tokenizer.parse(JSON.parse(read("tokenizer.json").toString("utf8")));
  const config = Config.parse(JSON.parse(read("config.json").toString("utf8")));
  const file = read("model.safetensors");
  const headerLength = Number(file.readBigUInt64LE(0));
  const header = Header.parse(JSON.parse(file.subarray(8, 8 + headerLength).toString("utf8")));
  const tensor = Tensor.parse(header.embeddings);
  const [rows, dim] = tensor.shape;
  const start = 8 + headerLength + tensor.data_offsets[0];
  const bytes = file.subarray(start, 8 + headerLength + tensor.data_offsets[1]);
  const width = tensor.dtype === "F32" ? 4 : 2;
  if (bytes.length !== rows * dim * width) throw new Error("The model's vectors aren't the size its header says.");
  const vectors = new Float32Array(rows * dim);
  for (let i = 0; i < rows * dim; i++) vectors[i] = width === 4 ? bytes.readFloatLE(i * 4) : halfToFloat(bytes.readUInt16LE(i * 2));
  const { vocab, unk_token: unk, continuing_subword_prefix: prefix, max_input_chars_per_word: longest } = tokenizer.model;

  const pieces = (word: string): string[] => {
    const chars = [...word];
    if (chars.length > longest) return [unk];
    const out: string[] = [];
    for (let start = 0; start < chars.length; ) {
      let end = chars.length;
      let found: string | null = null;
      while (start < end) {
        const piece = `${start > 0 ? prefix : ""}${chars.slice(start, end).join("")}`;
        if (piece in vocab) {
          found = piece;
          break;
        }
        end -= 1;
      }
      if (found === null) return [unk];
      out.push(found);
      start = end;
    }
    return out;
  };

  const tokenize = (text: string) => words(normalize(text, tokenizer.normalizer)).flatMap(pieces);

  return {
    dim,
    tokenize,
    embed(text) {
      const ids = tokenize(text)
        .filter((token) => token !== unk)
        .slice(0, MAX_TOKENS)
        .flatMap((token) => {
          const id = vocab[token];
          return id !== undefined && id < rows ? [id] : [];
        });
      const out = new Float32Array(dim);
      if (!ids.length) return out;
      const sum = new Float64Array(dim);
      for (const id of ids) for (let d = 0; d < dim; d++) sum[d] = (sum[d] ?? 0) + (vectors[id * dim + d] ?? 0);
      let length = 0;
      for (let d = 0; d < dim; d++) {
        const mean = (sum[d] ?? 0) / ids.length;
        out[d] = mean;
        length += mean * mean;
      }
      if (config.normalize) {
        const norm = Math.sqrt(length) + 1e-32;
        for (let d = 0; d < dim; d++) out[d] = (out[d] ?? 0) / norm;
      }
      return out;
    },
  };
}

function halfToFloat(half: number): number {
  const sign = half & 0x8000 ? -1 : 1;
  const exponent = (half >> 10) & 0x1f;
  const fraction = half & 0x3ff;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 31) return fraction ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

export { cosine } from "./cosine";
