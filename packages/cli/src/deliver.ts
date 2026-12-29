import { scanMessageRoutes } from "./capture/scan";
import { messagesRoot, openCapture } from "./capture/state";
import type { RouteStore } from "./capture/store";
import { z } from "zod";
import { SpaceError, spaceRequest, type SpaceTarget } from "./space-client";

const ReceiptsSchema = z.object({
  status: z.string(),
  receipts: z.array(z.union([z.object({ id: z.string(), status: z.enum(["accepted", "duplicate", "updated"]) }), z.object({ id: z.string(), status: z.enum(["held", "refused"]), code: z.string() })])),
});

const BATCH = 500;
const PASSES = 20;

export type Delivery = { scanned: ReturnType<typeof scanMessageRoutes>; delivered: number; held: number; refused: number; failures: { route: string; code: string }[] };

/** Reads new messages for each route, then delivers what's waiting. Without a server login it reads and keeps everything queued. */
export async function deliver(store: RouteStore, target: SpaceTarget | null, say: (line: string) => void, only?: string): Promise<Delivery> {
  const report: Delivery = { scanned: [], delivered: 0, held: 0, refused: 0, failures: [] };
  const started = new Date();
  const selected = store.syncPlan(started.getTime(), only);
  if (only && !selected.has(only)) throw Error("No running local route with that id.");
  report.scanned = scanMessageRoutes(store, messagesRoot(), started.toISOString(), selected);
  const incomplete = new Set(report.scanned.filter(s => s.status !== "ok").map(s => s.route));
  for (const r of report.scanned) say(`route ${r.label || r.route}: ${r.status === "ok" ? `${r.shared} to share, ${r.kept} kept private` : r.status}`);
  if (!target) {
    say("routes: nothing sent, because no space server is saved. Run `secondary join` with an invite.");
    return report;
  }
  const stuck = new Set<string>();
  for (let pass = 0; pass < PASSES; pass++) {
    const routes = store.pending(BATCH, stuck, selected);
    if (!pass && !routes.length) {
      say("routes: nothing waiting to deliver");
      break;
    }
    const ready = routes.filter((r) => !stuck.has(r.route) && r.events.length);
    if (!ready.length) break;
    for (const group of ready) {
      const events = group.events.slice(0, BATCH);
      let answer: z.infer<typeof ReceiptsSchema>;
      try {
        answer = ReceiptsSchema.parse(await spaceRequest(target, "POST", `v1/spaces/${encodeURIComponent(group.space)}/routes/${encodeURIComponent(group.route)}/events`, { events }));
        if (answer.receipts.length !== events.length || answer.receipts.some((receipt, i) => receipt.id !== events[i]?.id)) {
          throw new SpaceError("Receipts do not match the delivered batch.", 502, "invalid_receipts");
        }
      } catch (error) {
        const failure = error instanceof SpaceError ? error : new SpaceError(error instanceof Error ? error.message : String(error), 0, "error");
        /** Only a connection or server error counts against the retry limit. A refused token waits for a new login. */
        const counts = failure.status === 0 || failure.status >= 500;
        store.failed(group.route, failure.code, counts, events);
        report.failures.push({ route: group.route, code: failure.code });
        say(`route ${group.route}: not delivered (${failure.code})`);
        incomplete.add(group.route);
        stuck.add(group.route);
        continue;
      }
      const settled = store.ack(group.route, answer.receipts, new Date().toISOString(), events);
      if (settled.held || settled.refused) incomplete.add(group.route);
      report.delivered += settled.delivered;
      report.refused += settled.refused;
      report.held += answer.receipts.filter((r) => r.status === "held").length;
      if (settled.held || group.events.length < BATCH) stuck.add(group.route);
    }
  }
  if (selected.size) store.synced(selected, incomplete, started.toISOString());
  say(`routes: ${report.delivered} delivered, ${report.held} waiting for consent, ${report.refused} refused${report.failures.length ? `, ${report.failures.length} not reached` : ""}`);
  return report;
}

export async function deliverCapture(target: SpaceTarget, say: (line: string) => void, only?: string) {
  const store = openCapture(target.url);
  if (!store) return null;
  try {
    return await deliver(store, target, say, only);
  } finally {
    store.close();
  }
}
