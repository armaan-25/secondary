// The space server on Cloudflare Workers. Every request goes to one Durable Object, which holds the
// store in its SQLite database and serves the same app as the Node server, /mcp included. ADMIN_TOKEN
// is a Worker secret; only its hash is kept. Cloudflare's edge sets CF-Connecting-IP to the caller's
// address and replaces any value the caller sent, so the limits on failed sign-ins key on it.
import type { DurableObjectNamespace, DurableObjectState, Request as WorkerRequest, Response as WorkerResponse } from "@cloudflare/workers-types/index";
import manifest from "../package.json" with { type: "json" };
import { hashToken } from "./access";
import { createApp } from "./api";
import { type EmbeddingBinding, HostedIndex } from "./hosted";
import { projects } from "./projects";
import { durableDriver } from "./sqlite-durable";
import { makeStore } from "./store";

type Env = { SPACE: DurableObjectNamespace; ADMIN_TOKEN?: string; SECONDARY_SPACE_PROJECTS?: string; AI?: EmbeddingBinding; SECONDARY_AI_SPACES?: string };
type App = ReturnType<typeof createApp>;

export class SpaceServer {
  private app: App | undefined;

  private hosted?: HostedIndex;

  constructor(private ctx: DurableObjectState, env: Env) {
    /** Creating tables and moving the layout finish before the object takes its first request. */
    void ctx.blockConcurrencyWhile(async () => {
      const adminToken = env.ADMIN_TOKEN ?? "";
      if (adminToken.length < 24) return;
      const rules = env.SECONDARY_SPACE_PROJECTS ? projects(env.SECONDARY_SPACE_PROJECTS) : undefined;
      const db = durableDriver(ctx.storage);
      this.hosted = new HostedIndex(db, env.AI, env.SECONDARY_AI_SPACES);
      this.app = createApp(makeStore(db, { projects: rules, hosted: this.hosted }), { adminHash: hashToken(adminToken), version: manifest.version, clientAddress: (c) => c.req.header("cf-connecting-ip") });
    });
  }

  private async schedule() {
    if (!this.hosted?.changed) return;
    this.hosted.changed = false;
    const next = this.hosted.nextAlarm();
    if (!Number.isFinite(next)) return;
    try {
      const scheduled = await this.ctx.storage.getAlarm();
      if (scheduled === null || scheduled > next) await this.ctx.storage.setAlarm(next);
    } catch {
      this.hosted.changed = true;
    }
  }

  async alarm() {
    if (!this.hosted) return;
    await this.hosted.pump();
    this.hosted.changed = true;
    await this.schedule();
  }

  async fetch(request: Request): Promise<Response> {
    if (!this.app) return Response.json({ ok: false, code: "not_configured", message: "Set the ADMIN_TOKEN secret to at least 24 characters, then try again." }, { status: 503 });
    const response = await this.app.fetch(request);
    await this.schedule();
    return response;
  }
}

/** The Worker in front only forwards. Its Request and Response are the platform's own types; the object hands the same request to Hono. */
export default {
  fetch(request: WorkerRequest, env: Env): Promise<WorkerResponse> {
    return env.SPACE.get(env.SPACE.idFromName("spaces")).fetch(request);
  },
};
