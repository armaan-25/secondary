// The project binding: a `.secondary.json` committed in a project folder that names the space server
// and the space for everything below it, and optionally a folder for a read-only Markdown copy.
// Tokens never go in it; they stay in space.json. Because anyone can commit one, the server it names
// is only checked against the server the token is for, never connected to.
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { SpaceError, serverUrl, type SpaceTarget } from "./space-client";

export const BINDING_FILE = ".secondary.json";

const BindingSchema = z.object({ server: z.string().min(1), space: z.string().min(1), folder: z.string().optional() });
export type Binding = z.output<typeof BindingSchema> & { file: string };

/** A folder that can't hold the file, or can't be read, is passed over like one without it. */
const absent = (error: unknown) => error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR", "EACCES"].includes(String(error.code));

function json(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** The nearest binding in `dir` or a folder above it. A file there that isn't a binding is an error, never skipped. */
export async function findBinding(dir: string): Promise<Binding | null> {
  for (let at = resolve(dir); ; at = dirname(at)) {
    const file = join(at, BINDING_FILE);
    const raw = await readFile(file, "utf8").catch((error: unknown) => {
      if (absent(error)) return null;
      throw error;
    });
    if (raw !== null) {
      const parsed = BindingSchema.safeParse(json(raw));
      if (!parsed.success) throw new SpaceError(`${file} isn't a binding. It's JSON with "server" and "space".`, 0, "bad_binding");
      return { ...parsed.data, file };
    }
    if (dirname(at) === at) return null;
  }
}

const base = (url: URL) => `${url.origin}${url.pathname.replace(/\/+$/, "")}`;

/** The binding's space, if it names the server `target` sends the token to. */
export function boundSpace(binding: Binding, target: SpaceTarget): string {
  const named = serverUrl(binding.server);
  if (base(named) !== base(target.url)) throw new SpaceError(`${binding.file} names ${named.origin}, but your token is for ${target.url.origin}. Join that server, or name a space with --space.`, 0, "other_server");
  return binding.space;
}

/**
 * The space a verb works on: `--space`, then the nearest binding above `cwd`, then `only` when it
 * holds exactly one space (the spaces saved with the person's token).
 */
export async function resolveSpace(input: { flag?: string | undefined; cwd: string; target: SpaceTarget; only: readonly string[] }): Promise<string> {
  if (input.flag) return input.flag;
  const binding = await findBinding(input.cwd);
  if (binding) return boundSpace(binding, input.target);
  const [one, ...more] = input.only;
  if (one !== undefined && more.length === 0) return one;
  const choices = input.only.length ? ` Your token can use ${input.only.join(", ")}.` : "";
  throw new SpaceError(`Which space? Name it with --space, or add a ${BINDING_FILE} to this project.${choices}`, 0, "no_space");
}
