import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const ticket = (id, stage, at) => ({
  id,
  title: "工单 " + id,
  stage,
  updatedAt: at,
});
const question = (id, ask) => ({
  ...ticket(id, "person", "01"),
  action: "answer",
  attention: { id: ask, question: "选哪个版本？" },
});
const end = (id, at, outcome = "completed") => ({
  ...ticket(id, "ended", at),
  ended: { at, outcome },
});

test("one background watcher sends only fresh questions and completed tickets", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "dsh-notifications-"));
  const old = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (old === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = old;
    await rm(home, { recursive: true, force: true });
  });
  const { persist } = await import("../server/connection.ts");
  const { watchNotifications } = await import("../server/notifications.ts");
  await persist({ url: "http://127.0.0.1:3083", cookie: "fixture=notify" });
  let masterId = "one",
    offline = false;
  const data = { person: [question("a", "old")], ended: [end("b", "01")] };
  t.mock.method(globalThis, "fetch", async (input) => {
    const { pathname, searchParams } = new URL(input);
    if (offline) throw Error("offline");
    if (pathname.endsWith("/state"))
      return Response.json({ masterId, paused: false, setup: {}, load: {} });
    assert.equal(pathname, "/orchestrator/api/tickets");
    const rows = data[searchParams.get("state")];
    const offset = Number(searchParams.get("offset"));
    // Exercise pagination even on a small fixture.
    const next = offset + 2;
    return Response.json({
      items: rows.slice(offset, next),
      next_offset: next < rows.length ? next : null,
    });
  });
  const sent = [];
  const watcher = watchNotifications({
    async send(input) {
      sent.push(input);
      return { status: "sent", notificationId: "ok" };
    },
  });
  t.after(watcher.dispose);
  assert.equal(await watcher.refresh(), true);
  data.person.push(
    ...["review", "failed", "blocked", "delivery"].map((action) => ({
      ...ticket(action, "person", "02"),
      action,
    })),
  );
  data.ended.unshift(
    ...["merged", "stopped", "closed", "dropped"].map((outcome) =>
      end(outcome, "02", outcome),
    ),
  );
  await watcher.refresh();
  assert.deepEqual(sent, []);

  data.person[0] = question("a", "next");
  await watcher.refresh();
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /等你回复/);
  assert.match(sent[0].body, /选哪个版本/);
  assert.equal(sent[0].open.screenId, "superagent");
  assert.equal(sent[0].open.params.ticketId, "a");
  data.person[0].updatedAt = "03";
  await watcher.refresh();
  data.person.shift();
  await watcher.refresh();
  data.person.push(question("a", "next"));
  await watcher.refresh();
  assert.equal(sent.length, 1);

  offline = true;
  assert.equal(await watcher.refresh(), false);
  offline = false;
  data.person.pop();
  data.ended.unshift(end("a", "04"));
  await watcher.refresh();
  await watcher.refresh();
  assert.equal(sent.length, 2);
  assert.match(sent[1].title, /已完成/);
  assert.equal(sent[1].open.params.ticketId, "a");
  assert.notEqual(sent[0].key, sent[1].key);

  data.ended.unshift(end("c", "05"), end("d", "05"), end("e", "04"));
  await watcher.refresh();
  await watcher.refresh();
  assert.equal(sent.length, 3);
  assert.match(sent[2].title, /3 个工单已完成/);
  assert.equal(sent[2].open.params.filter, "ended");
  assert.equal(sent[2].open.params.ticketId, undefined);
  masterId = "two";
  data.person.push(question("z", "existing"));
  data.ended.unshift(end("x", "06"));
  await watcher.refresh();
  assert.equal(sent.length, 3);
  data.person.push(question("y", "new"));
  await watcher.refresh();
  assert.equal(sent.length, 4);
  assert.equal(sent[3].open.params.ticketId, "y");
});
