// The real space server for the CLI's tests: apps/server's app over a store in a temp folder,
// answered in-process by stubbing `fetch`. The CLI itself never imports the server; only tests do, so
// what they check is the server's own answers, not a copy of the contract. Invented people and links only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { hashToken } from "../../../apps/server/src/access";
import { createApp } from "../../../apps/server/src/api";
import { openStore } from "../../../apps/server/src/sqlite-node";

const ADMIN = "admin-secret-invented-for-cli-tests-0123456789";
const Issued = z.object({ token: z.string() });

export type RealSpace = Awaited<ReturnType<typeof realSpace>>;

/** A server with `spaces`, and a person token for each of `people`, each with every space. The first person owns the server: they may invite. */
export async function realSpace(input: { spaces: string[]; people: string[] }) {
  const dir = mkdtempSync(join(tmpdir(), "space-"));
  const store = openStore(dir);
  const app = createApp(store, { adminHash: hashToken(ADMIN), version: "test" });
  const requests: string[] = [];
  const admin = async (path: string, body: unknown): Promise<unknown> => {
    const response = await app.request(path, { method: "POST", headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`${path} answered ${response.status}`);
    return response.json();
  };
  for (const name of input.spaces) await admin("/admin/spaces", { name });
  const tokens: Record<string, string> = {};
  for (const [i, id] of input.people.entries()) {
    await admin("/admin/people", { id, name: id });
    tokens[id] = Issued.parse(await admin("/admin/tokens", { person: id, spaces: input.spaces, ...(i === 0 ? { owner: true } : {}) })).token;
  }
  return {
    store,
    tokens,
    /** Every request the CLI sent, as `METHOD /path?query`. */
    requests,
    /** `fetch`, answered by the server, as tests stub it in. */
    fetch: async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const request = new Request(url, init);
      const { pathname, search } = new URL(request.url);
      requests.push(`${request.method} ${pathname}${search}`);
      return app.fetch(request);
    },
    close() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
