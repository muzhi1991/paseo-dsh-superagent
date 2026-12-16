import { createHash } from "node:crypto";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import { z } from "zod";
import { management, target } from "./connection.ts";
import { WatchPool } from "./live.ts";

const ticketPage = z.object({
  items: z.array(
    z.object({
      id: z.string().min(1),
      title: z.string(),
      stage: z.string(),
      action: z.string().optional(),
      attention: z
        .object({ id: z.string().min(1), question: z.string() })
        .nullish(),
      ended: z.object({ outcome: z.string(), at: z.string() }).nullish(),
      updatedAt: z.string(),
    }),
  ),
  next_offset: z.number().int().nullable(),
});
type Ticket = z.infer<typeof ticketPage>["items"][number];
type Snapshot = { instance: string; person: Ticket[]; ended: Ticket[] };

async function tickets(
  c: Parameters<typeof management>[0],
  state: "person" | "ended",
  signal: AbortSignal,
  since?: string,
) {
  const rows: Ticket[] = [];
  // Seed all historical completions once so later metadata edits stay silent.
  const limit = state === "ended" && since === undefined ? 200 : 20;
  let offset = 0;
  for (;;) {
    const path = `tickets?state=${state}&limit=${limit}&offset=${offset}`;
    const { items, next_offset } = ticketPage.parse(
      await management(c, path, signal),
    );
    rows.push(...items);
    if (next_offset === null || !items.length) break;
    // DSH orders by updatedAt. Include all pages tied at the boundary.
    if (since !== undefined && items.at(-1)!.updatedAt < since) break;
    if (next_offset <= offset) throw Error("工单分页位置无效");
    offset = next_offset;
  }
  return rows;
}

export function watchNotifications(notifications: PluginNotifications) {
  const pool = new WatchPool<Snapshot>();
  const controller = new AbortController();
  let instance: string | undefined;
  let latestUpdate = "";
  const questions = new Map<string, string>();
  const completedAt = new Map<string, string>();

  async function read(signal: AbortSignal) {
    const current = await target(undefined, signal);
    const since = instance === current.instance ? latestUpdate : undefined;
    const [person, ended] = await Promise.all([
      tickets(current.c, "person", signal),
      tickets(current.c, "ended", signal, since),
    ]);
    return { instance: current.instance, person, ended };
  }

  async function send(filter: "person" | "ended", rows: Ticket[]) {
    if (!rows.length) return;
    const waiting = filter === "person";
    const first = rows[0];
    const ids = rows.map((row) => [
      row.id,
      waiting ? row.attention?.id : row.ended?.at,
    ]);
    const key = createHash("sha256")
      .update(JSON.stringify([instance, filter, ids]))
      .digest("hex");
    const single = rows.length === 1;
    const label = waiting ? "等你回复" : "已完成";
    const body =
      single && waiting
        ? [first.title, first.attention?.question].filter(Boolean).join("\n")
        : rows.map((row) => row.title || row.id).join("、");
    try {
      await notifications.send({
        title: `Superagent · ${single ? "工单" : rows.length + " 个工单"}${label}`,
        body,
        key,
        open: {
          type: "screen",
          screenId: "superagent",
          params: { filter, ...(single && { ticketId: first.id }), event: key },
        },
      });
    } catch (error) {
      console.error("Superagent 通知发送失败", error);
    }
  }

  // One watcher per daemon, independent of connected clients and open panels.
  void pool.subscribe(
    "tickets",
    () => read,
    15000,
    controller.signal,
    async (sample) => {
      if (sample.type === "error") return;
      const snapshot = sample.data;
      const initial = instance !== snapshot.instance;
      if (initial) {
        instance = snapshot.instance;
        latestUpdate = "";
        questions.clear();
        completedAt.clear();
      }
      const completed: Ticket[] = [];
      const waiting: Ticket[] = [];
      const endedIds = new Set(snapshot.ended.map((row) => row.id));
      for (const row of snapshot.person) {
        if (
          row.stage !== "person" ||
          row.action !== "answer" ||
          !row.attention ||
          endedIds.has(row.id) ||
          questions.get(row.id) === row.attention.id
        )
          continue;
        questions.set(row.id, row.attention.id);
        waiting.push(row);
      }
      for (const row of snapshot.ended) {
        questions.delete(row.id);
        if (
          row.stage !== "ended" ||
          row.ended?.outcome !== "completed" ||
          row.updatedAt < latestUpdate ||
          completedAt.get(row.id) === row.ended.at
        )
          continue;
        completedAt.set(row.id, row.ended.at);
        if (!initial) completed.push(row);
      }
      const newest = snapshot.ended[0]?.updatedAt;
      if (newest && newest > latestUpdate) latestUpdate = newest;
      if (!initial)
        await Promise.all([send("person", waiting), send("ended", completed)]);
    },
  );
  return {
    refresh: () => pool.refresh(true),
    dispose: () => controller.abort(),
  };
}
