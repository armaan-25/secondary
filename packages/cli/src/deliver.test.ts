import type { SharedEvent } from "@secondary/knowledge";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RouteStore } from "./capture/store";
import { deliver } from "./deliver";
import type { SpaceTarget } from "./space-client";

afterEach(() => vi.unstubAllGlobals());

const ROUTE = "r-000000000001";
const event = (n: number): SharedEvent => ({ v: 1, id: `e-${String(n).padStart(24, "0")}`, route: ROUTE, kind: "link", author: "ana", at: "2026-12-20T16:00:00.000Z", text: "", links: [`https://example.com/${n}`], revision: 0 });

function app(waiting: SharedEvent[], options: { failAcks?: number } = {}) {
  const pending = [...waiting];
  const acks: unknown[] = [];
  let failAcks = options.failAcks ?? 0;
  const synced = vi.fn();
  const api = {
    syncPlan: () => new Set([ROUTE]),
    synced,
    list: () => [],
    pending: () => pending.length ? [{ route: ROUTE, space: "garden", events: [...pending] }] : [],
    failed(route: string, code: string, counts: boolean) { acks.push({ route, failure: { code, counts } }); },
    ack(_route: string, receipts: { id: string; status: string }[]): ReturnType<RouteStore["ack"]> {
      if (failAcks-- > 0) throw new Error("the process quit");
      const result = { delivered: 0, refused: 0, held: false };
      for (const r of receipts) {
        const index = pending.findIndex(e => e.id === r.id);
        if (index < 0) continue;
        if (r.status === "held") {
          result.held = true;
          continue;
        }
        pending.splice(index, 1);
        if (r.status === "refused") result.refused++;
        else result.delivered++;
      }
      return result;
    },
  } as unknown as RouteStore;
  return { api, pending, acks, synced };
}

/** The space server, as one canned behavior. Records each request's path and token. */
function server(answer: (events: SharedEvent[]) => Response) {
  const calls: { path: string; token: string | null }[] = [];
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    calls.push({ path: url.pathname, token: new Headers(init.headers).get("authorization") });
    return answer((JSON.parse(String(init.body)) as { events: SharedEvent[] }).events);
  });
  return calls;
}

const target: SpaceTarget = { url: new URL("http://127.0.0.1:1"), token: "person-token" };
const accept = (status = "accepted") => (events: SharedEvent[]) => Response.json({ status: "active", receipts: events.map((e) => ({ id: e.id, status })) });

describe("deliver", () => {
  it("sends what's waiting with the person's token and settles it when the server answers", async () => {
    const local = app([event(1), event(2)]);
    const calls = server(accept());
    const report = await deliver(local.api, target, () => undefined);
    expect(report).toMatchObject({ delivered: 2, held: 0, refused: 0, failures: [] });
    expect(calls).toEqual([{ path: `/v1/spaces/garden/routes/${ROUTE}/events`, token: "Bearer person-token" }]);
    expect(local.pending).toEqual([]);
    expect(local.synced).toHaveBeenCalledWith(new Set([ROUTE]), new Set(), expect.any(String));
  });

  it("sends again after a lost acknowledgement, and the server's duplicate settles it", async () => {
    const local = app([event(1)], { failAcks: 1 });
    server(accept());
    await expect(deliver(local.api, target, () => undefined)).rejects.toThrow(/the process quit/);
    expect(local.pending).toHaveLength(1);
    expect(local.synced).not.toHaveBeenCalled();
    server(accept("duplicate"));
    expect(await deliver(local.api, target, () => undefined)).toMatchObject({ delivered: 1 });
    expect(local.pending).toEqual([]);
  });

  it("keeps work waiting while consent is missing, and counts only connection failures as tries", async () => {
    const local = app([event(1)]);
    server((events) => Response.json({ status: "waiting_for_consent", receipts: events.map((e) => ({ id: e.id, status: "held", code: "waiting_for_consent" })) }));
    expect(await deliver(local.api, target, () => undefined)).toMatchObject({ delivered: 0, held: 1 });
    expect(local.pending).toHaveLength(1);
    expect(local.synced).toHaveBeenCalledWith(new Set([ROUTE]), new Set([ROUTE]), expect.any(String));

    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    expect(await deliver(local.api, target, () => undefined)).toMatchObject({ failures: [{ route: ROUTE, code: "connection" }] });
    server(() => Response.json({ code: "revoked", message: "This token was revoked." }, { status: 403 }));
    await deliver(local.api, target, () => undefined);
    expect(local.acks.slice(-2)).toEqual([
      { route: ROUTE, failure: { code: "connection", counts: true } },
      { route: ROUTE, failure: { code: "revoked", counts: false } },
    ]);
    expect(local.pending).toHaveLength(1);
  });

  it("keeps pending messages but sends nothing without a server login", async () => {
    const local = app([event(1)]);
    const calls = server(accept());
    const lines: string[] = [];
    expect(await deliver(local.api, null, (line) => lines.push(line))).toMatchObject({ scanned: [], delivered: 0 });
    expect(calls).toEqual([]);
    expect(local.pending).toHaveLength(1);
    expect(lines.join("\n")).toMatch(/secondary join/);
  });
});
