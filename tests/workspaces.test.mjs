import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as flush } from "node:timers/promises";

test("workspace helpers format bytes, select batch scopes, and detect busy state", async () => {
  const {
    formatBytes,
    isBatchActive,
    isWorkspaceItemBusy,
    isWorkspacesViewBusy,
    selectBatchTargets,
    workspaceItemSchema,
  } = await import("../shared/workspaces.ts");

  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(-5), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(2048), "2.0 KB");
  assert.equal(formatBytes(1536 * 1024), "1.5 MB");

  const nowMs = Date.parse("2026-12-04T00:00:00Z");
  const day = 24 * 60 * 60 * 1000;
  const items = [
    { ticketId: "t-recent", updatedAt: new Date(nowMs - 2 * day).toISOString() },
    { ticketId: "t-mid", updatedAt: new Date(nowMs - 5 * day).toISOString() },
    { ticketId: "t-old", updatedAt: new Date(nowMs - 10 * day).toISOString() },
    {
      ticketId: "t-ended-fallback",
      endedAt: new Date(nowMs - 20 * day).toISOString(),
    },
  ];
  assert.deepEqual(
    selectBatchTargets(items, "30", nowMs).map((x) => x.ticketId),
    [],
  );
  assert.deepEqual(
    selectBatchTargets(items, "14", nowMs).map((x) => x.ticketId),
    ["t-ended-fallback"],
  );
  assert.deepEqual(
    selectBatchTargets(items, "7", nowMs).map((x) => x.ticketId),
    ["t-ended-fallback", "t-old"],
  );
  assert.deepEqual(
    selectBatchTargets(items, "3", nowMs).map((x) => x.ticketId),
    ["t-ended-fallback", "t-old", "t-mid"],
  );
  assert.deepEqual(
    selectBatchTargets(items, "all", nowMs).map((x) => x.ticketId),
    ["t-ended-fallback", "t-old", "t-mid", "t-recent"],
  );

  assert.equal(isBatchActive({ status: "running" }), true);
  assert.equal(isBatchActive({ status: "stopping" }), true);
  assert.equal(isBatchActive({ status: "completed" }), false);
  assert.equal(isBatchActive(undefined), false);

  assert.equal(isWorkspaceItemBusy({ state: "reclaiming" }), true);
  assert.equal(isWorkspaceItemBusy({ state: "restoring" }), true);
  assert.equal(
    isWorkspaceItemBusy({ state: "present", refresh: { status: "running" } }),
    true,
  );
  assert.equal(isWorkspaceItemBusy({ state: "present" }), false);
  assert.equal(isWorkspaceItemBusy(undefined), false);

  assert.equal(
    isWorkspacesViewBusy({
      summary: {
        totalTickets: 1,
        presentWorktrees: 1,
        reclaimedWorktrees: 0,
        totalWorktreeBytes: 0,
        totalSnapshots: 0,
        totalSnapshotBytes: 0,
      },
      operations: {
        batch: {
          operationId: "b1",
          status: "running",
          retentionDays: 7,
          done: 0,
          total: 1,
          reclaimed: [],
          skipped: [],
          failed: [],
          freedBytes: 0,
          startedAt: "2026-12-04T00:00:00Z",
        },
      },
      items: [],
    }),
    true,
  );

  // Incomplete ticket detail workspace payload fails Zod cleanly instead of crashing UI.
  assert.equal(
    workspaceItemSchema.safeParse({ ticketId: "t1" }).success,
    false,
  );
});

test("workspace handlers cover upstream 8c32a9d, intermediate 4c70ca8, and new async dev contracts", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-workspaces-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });

  const { persist } = await import("../server/connection.ts");
  const { readWorkspaces, runWorkspaceCommand } = await import(
    "../server/workspaces.ts"
  );

  const origin = "http://127.0.0.1:3083";
  const instance = origin + "#router";
  await persist({ url: origin, cookie: "dsh-auth-test=session" });

  let variant = "upstream"; // "upstream" | "other-404" | "restarting" | "phase1" | "dev"
  let authorized = true;
  let commandStatus = 200;
  const calls = [];

  const phase1View = {
    summary: {
      totalTickets: 1,
      presentWorktrees: 1,
      reclaimedWorktrees: 0,
      totalWorktreeBytes: 2048,
      totalSnapshots: 0,
      totalSnapshotBytes: 0,
    },
    items: [
      {
        ticketId: "t1",
        ticketTitle: "旧工单",
        ticketOpen: false,
        directory: "/w/t1",
        state: "present",
        generation: 2,
        directoryExists: true,
        directoryBytes: 2048,
        blockers: [],
        snapshotBytes: 0,
        snapshotUniqueCopy: false,
        redundantSnapshots: [],
        actions: { reclaim: true, restore: false },
      },
    ],
  };

  const devView = {
    capabilities: {
      batchReclaim: true,
      asyncOperations: true,
      displayText: true,
    },
    summary: {
      ...phase1View.summary,
      autoReclaimMode: "dry-run",
      autoReclaimCandidates: 1,
      lastProbedAt: "2026-12-03T10:00:00Z",
    },
    operations: {
      batch: {
        operationId: "batch-1",
        status: "running",
        retentionDays: 7,
        done: 0,
        total: 1,
        currentTicketId: "t1",
        currentTitle: "旧工单",
        reclaimed: [],
        skipped: [],
        failed: [],
        freedBytes: 0,
        startedAt: "2026-12-04T00:00:00Z",
      },
    },
    items: [
      {
        ...phase1View.items[0],
        updatedAt: "2026-11-22T00:00:00Z",
        display: {
          state: { zh: "磁盘就绪", en: "Present" },
          paseo: { zh: "Paseo 未归档", en: "Paseo unarchived" },
          blockers: [],
        },
        paseo: { bound: true, ownership: "created", archived: false },
        actions: { reclaim: true, restore: false, resetPaseoBinding: true },
      },
    ],
  };

  t.mock.method(globalThis, "fetch", async (input, init) => {
    const u = new URL(input);
    const body = init?.body ? JSON.parse(init.body) : undefined;
    if (u.pathname === "/orchestrator/api/state")
      return Response.json({
        masterId: "router",
        paused: false,
        setup: { machine: { stateDir: home } },
        load: { running: 0, queued: 0, maxWorkers: 3 },
      });
    if (u.pathname === "/api/session/projections")
      return authorized
        ? Response.json({
            rpcId: body.rpcId,
            result: { ok: true, value: { kind: "sequenced" } },
          })
        : new Response(null, { status: 401 });
    calls.push({ u, method: init?.method ?? "GET", body });

    if (u.pathname === "/orchestrator/api/workspaces") {
      if (variant === "upstream")
        return Response.json({ error: "Unknown operation" }, { status: 404 });
      if (variant === "other-404")
        return Response.json({ error: "Ticket not found" }, { status: 404 });
      if (variant === "restarting") return new Response(null, { status: 404 });
      if (variant === "phase1") return Response.json(phase1View);
      return Response.json(devView);
    }
    if (commandStatus !== 200)
      return Response.json(
        { error: "Generation mismatch" },
        { status: commandStatus },
      );
    if (u.pathname === "/orchestrator/api/workspaces/refresh/start")
      return Response.json({
        operationId: "ref-1",
        status: "running",
        ...(u.searchParams.get("ticketId")
          ? { ticketId: u.searchParams.get("ticketId") }
          : {}),
        startedAt: "2026-12-04T00:00:00Z",
      });
    if (u.pathname === "/orchestrator/api/workspaces/refresh")
      return Response.json(phase1View);
    if (u.pathname === "/orchestrator/api/workspaces/reclaim-batch/start")
      return Response.json(devView.operations.batch);
    if (u.pathname === "/orchestrator/api/workspaces/reclaim-batch/stop")
      return Response.json({
        stopping: true,
        batch: { ...devView.operations.batch, status: "stopping" },
      });
    if (u.pathname.endsWith("/paseo/reset"))
      return Response.json({
        ticketId: "t1",
        generation: 3,
        creationGeneration: 4,
        label: "ticket:t1:gen4",
        uncertainRequests: [],
      });
    if (u.pathname.endsWith("/snapshots/delete"))
      return Response.json({ deleted: true, generation: body.generation });
    if (u.pathname.endsWith("/reclaim") || u.pathname.endsWith("/restore"))
      return Response.json({
        operationId: "op-1",
        state: u.pathname.endsWith("/reclaim") ? "reclaiming" : "restoring",
        generation: 3,
      });
    return Response.json({});
  });

  // 1. Upstream JSON 404 ("Unknown operation") -> cleanly detected as unsupported.
  assert.deepEqual(await readWorkspaces(instance), { supported: false });

  // 2. Non-"Unknown operation" 404 and empty restart 404 must surface as errors.
  variant = "other-404";
  await assert.rejects(readWorkspaces(instance), /Ticket not found/);
  variant = "restarting";
  await assert.rejects(readWorkspaces(instance), /HTTP 404/);

  // 3. Intermediate 4c70ca8 (no capabilities, no display, sync refresh).
  variant = "phase1";
  const p1 = await readWorkspaces(instance);
  assert.equal(p1.supported, true);
  assert.equal(p1.data.capabilities, undefined);
  await runWorkspaceCommand({
    instance,
    command: { kind: "refresh", async: false },
  });
  assert.equal(calls.at(-1).u.pathname, "/orchestrator/api/workspaces/refresh");

  // 4. New dev (capabilities + display + async operations + server-side batch start/stop).
  variant = "dev";
  const dv = await readWorkspaces(instance);
  assert.equal(dv.supported, true);
  assert.equal(dv.data.capabilities?.batchReclaim, true);
  assert.equal(dv.data.capabilities?.asyncOperations, true);
  assert.equal(dv.data.items[0].display?.state?.zh, "磁盘就绪");

  const ref = await runWorkspaceCommand({
    instance,
    command: { kind: "refresh", ticketId: "t1", async: true },
  });
  assert.equal(
    calls.at(-1).u.pathname,
    "/orchestrator/api/workspaces/refresh/start",
  );
  assert.equal(calls.at(-1).u.searchParams.get("ticketId"), "t1");
  assert.equal(ref.operationId, "ref-1");

  await assert.rejects(
    runWorkspaceCommand({
      instance,
      command: { kind: "refresh", ticketId: ".." },
    }),
    /无效记录 ID/,
  );

  const started = await runWorkspaceCommand({
    instance,
    command: {
      kind: "batch-start",
      retentionDays: 7,
      targets: [{ ticketId: "t1", expectedGeneration: 2 }],
    },
  });
  assert.equal(
    calls.at(-1).u.pathname,
    "/orchestrator/api/workspaces/reclaim-batch/start",
  );
  assert.deepEqual(calls.at(-1).body, {
    retentionDays: 7,
    targets: [{ ticketId: "t1", expectedGeneration: 2 }],
  });
  assert.equal(started.batch?.operationId, "batch-1");

  const stopped = await runWorkspaceCommand({
    instance,
    command: { kind: "batch-stop", operationId: "batch-1" },
  });
  assert.equal(
    calls.at(-1).u.pathname,
    "/orchestrator/api/workspaces/reclaim-batch/stop",
  );
  assert.equal(stopped.status, "stopping");

  const rec = await runWorkspaceCommand({
    instance,
    command: { kind: "reclaim", id: "t1", expectedGeneration: 2, async: true },
  });
  assert.equal(
    calls.at(-1).u.pathname,
    "/orchestrator/api/tickets/t1/workspace/reclaim",
  );
  assert.deepEqual(calls.at(-1).body, { expectedGeneration: 2, async: true });
  assert.equal(rec.status, "reclaiming");

  await runWorkspaceCommand({
    instance,
    command: { kind: "restore", id: "t1", expectedGeneration: 3, async: true },
  });
  assert.equal(
    calls.at(-1).u.pathname,
    "/orchestrator/api/tickets/t1/workspace/restore",
  );

  await runWorkspaceCommand({
    instance,
    command: {
      kind: "delete-snapshot",
      id: "t1",
      generation: 1,
      expectedGeneration: 3,
    },
  });
  assert.deepEqual(calls.at(-1).body, { generation: 1, expectedGeneration: 3 });

  const reset = await runWorkspaceCommand({
    instance,
    command: { kind: "reset-paseo", id: "t1", expectedGeneration: 3 },
  });
  assert.deepEqual(reset, { creationGeneration: 4 });

  // 5. 409 conflict, uncertain timeout/truncated 2xx receipts, and unauthorized guards.
  commandStatus = 409;
  await assert.rejects(
    runWorkspaceCommand({
      instance,
      command: { kind: "reclaim", id: "t1", expectedGeneration: 1, async: true },
    }),
    /工作区状态冲突：Generation mismatch/,
  );
  commandStatus = 200;

  const beforeAuthFail = calls.length;
  authorized = false;
  await assert.rejects(
    runWorkspaceCommand({
      instance,
      command: { kind: "reclaim", id: "t1", expectedGeneration: 2, async: true },
    }),
    /HTTP 401/,
  );
  assert.equal(calls.length, beforeAuthFail);
  authorized = true;
});

test("timeout or truncated 2xx command receipts surface explicit uncertain-outcome errors", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-ws-receipt-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });

  const { persist } = await import("../server/connection.ts");
  const { runWorkspaceCommand } = await import("../server/workspaces.ts");

  const origin = "http://127.0.0.1:3083";
  const instance = origin + "#router";
  await persist({ url: origin, cookie: "dsh-auth-test=session" });

  let mode = "timeout"; // "timeout" | "truncated" | "bad-reclaim" | "bad-delete" | "bad-reset" | "slow-auth" | "auth-per-req-timeout" | "slow-total" | "gateway-504" | "gateway-502"
  let postHits = 0;
  const waitSignal = (ms, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(signal.reason ?? new Error("aborted"));
        },
        { once: true },
      );
    });

  t.mock.method(globalThis, "fetch", async (input, init) => {
    const u = new URL(input);
    const body = init?.body ? JSON.parse(init.body) : undefined;
    if (u.pathname === "/orchestrator/api/state") {
      if (mode === "auth-per-req-timeout") {
        const err = new Error("The operation was aborted due to timeout");
        err.name = "TimeoutError";
        throw err;
      }
      if (mode === "slow-auth") await waitSignal(160, init?.signal);
      if (mode === "slow-total") await waitSignal(50, init?.signal);
      return Response.json({
        masterId: "router",
        paused: false,
        setup: { machine: { stateDir: home } },
        load: { running: 0, queued: 0, maxWorkers: 3 },
      });
    }
    if (u.pathname === "/api/session/projections") {
      if (mode === "slow-total") await waitSignal(50, init?.signal);
      return Response.json({
        rpcId: body.rpcId,
        result: { ok: true, value: { kind: "sequenced" } },
      });
    }
    postHits++;
    if (mode === "slow-total") {
      await waitSignal(120, init?.signal);
      return Response.json({ operationId: "op-late", state: "reclaimed", generation: 3 });
    }
    if (mode === "timeout") {
      const err = new Error("The operation was aborted due to timeout");
      err.name = "TimeoutError";
      throw err;
    }
    if (mode === "bad-reclaim") {
      return Response.json({ operationId: "", state: "typo", generation: 3 });
    }
    if (mode === "bad-delete") {
      return Response.json({ deleted: true });
    }
    if (mode === "bad-reset") {
      return Response.json({ creationGeneration: 2 });
    }
    if (mode === "gateway-504") {
      return new Response("<html>504 Gateway Time-out</html>", {
        status: 504,
        headers: { "content-type": "text/html" },
      });
    }
    if (mode === "gateway-502") {
      return new Response("", { status: 502 });
    }
    return new Response("{truncated", {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });

  await assert.rejects(
    runWorkspaceCommand({
      instance,
      command: { kind: "reclaim", id: "t1", expectedGeneration: 2, async: false },
    }),
    /结果待确认：/,
  );

  mode = "truncated";
  await assert.rejects(
    runWorkspaceCommand({
      instance,
      command: {
        kind: "batch-start",
        retentionDays: 7,
        targets: [{ ticketId: "t1", expectedGeneration: 2 }],
      },
    }),
    /结果待确认：/,
  );

  // Semantically invalid 2xx receipts must also fail as uncertain rather than succeeding.
  mode = "bad-reclaim";
  await assert.rejects(
    runWorkspaceCommand({
      instance,
      command: { kind: "reclaim", id: "t1", expectedGeneration: 2, async: false },
    }),
    /结果待确认：/,
  );

  mode = "bad-delete";
  await assert.rejects(
    runWorkspaceCommand({
      instance,
      command: { kind: "delete-snapshot", id: "t1", generation: 1, expectedGeneration: 2 },
    }),
    /结果待确认：/,
  );

  mode = "bad-reset";
  await assert.rejects(
    runWorkspaceCommand({
      instance,
      command: { kind: "reset-paseo", id: "t1", expectedGeneration: 2 },
    }),
    /结果待确认：/,
  );

  // Shared deadline: pre-write timeout (both shared deadline and 20s per-request TimeoutError)
  // aborts BEFORE sending the write POST and reports explicit pre-write refusal.
  const hitsBeforeSlowAuth = postHits;
  mode = "slow-auth";
  await assert.rejects(
    runWorkspaceCommand(
      {
        instance,
        command: { kind: "reclaim", id: "t1", expectedGeneration: 2, async: false },
      },
      { deadlineMs: 80 },
    ),
    /本次未提交修改/,
  );
  assert.equal(postHits, hitsBeforeSlowAuth);

  mode = "auth-per-req-timeout";
  await assert.rejects(
    runWorkspaceCommand({
      instance,
      command: { kind: "reclaim", id: "t1", expectedGeneration: 2, async: false },
    }),
    /本次未提交修改/,
  );
  assert.equal(postHits, hitsBeforeSlowAuth);

  // Gateway 504 / empty 502 after POST must enter uncertain reconciliation.
  mode = "gateway-504";
  await assert.rejects(
    runWorkspaceCommand({
      instance,
      command: { kind: "reclaim", id: "t1", expectedGeneration: 2, async: false },
    }),
    /结果待确认：/,
  );
  mode = "gateway-502";
  await assert.rejects(
    runWorkspaceCommand({
      instance,
      command: { kind: "reclaim", id: "t1", expectedGeneration: 2, async: false },
    }),
    /结果待确认：/,
  );

  // Shared deadline: cumulative time across state + auth + POST (each step individually < deadline)
  // aborts inside the shared budget and returns explicit uncertain outcome before host RPC cutoff.
  mode = "slow-total";
  const startedAt = Date.now();
  await assert.rejects(
    runWorkspaceCommand(
      {
        instance,
        command: { kind: "reclaim", id: "t1", expectedGeneration: 2, async: false },
      },
      { deadlineMs: 140 },
    ),
    /结果待确认：/,
  );
  assert.ok(Date.now() - startedAt < 500);
});

test("collapsed poll:false subscription does not periodically retry after failure, while manual refresh awaits fresh GET", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-ws-collapsed-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });

  const { persist } = await import("../server/connection.ts");
  const { registerUpdates } = await import("../server/updates.ts");
  const { instanceWatch } = await import("../shared/live.ts");
  const { workspacesWatch } = await import("../shared/workspaces.ts");

  const origin = "http://127.0.0.1:3083";
  const instance = origin + "#router";
  await persist({ url: origin, cookie: "dsh-auth-test=session" });

  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1 });
  let reads = 0;
  let stateReads = 0;
  let fail = true;
  let failState = false;
  let releaseRefreshRead;
  let refreshReadStarted;
  const refreshReadGate = new Promise((r) => {
    refreshReadStarted = r;
  });

  t.mock.method(globalThis, "fetch", async (input) => {
    const u = new URL(input);
    if (u.pathname === "/orchestrator/api/state") {
      stateReads++;
      if (failState) return new Response(null, { status: 503 });
      return Response.json({
        masterId: "router",
        paused: false,
        setup: { machine: { stateDir: home } },
        load: { running: 0, queued: 0, maxWorkers: 3 },
      });
    }
    if (u.pathname === "/orchestrator/api/workspaces") {
      reads++;
      if (fail) return new Response(null, { status: 404 });
      refreshReadStarted();
      await new Promise((r) => {
        releaseRefreshRead = r;
      });
      return Response.json({
        summary: {
          totalTickets: 1,
          presentWorktrees: 1,
          reclaimedWorktrees: 0,
          totalWorktreeBytes: 0,
          totalSnapshots: 0,
          totalSnapshotBytes: 0,
        },
        items: [],
      });
    }
    return Response.json({});
  });

  const handlers = new Map();
  const updates = registerUpdates({
    handle(contract, fn) {
      handlers.set(contract.name, fn);
    },
  });
  t.after(updates.dispose);

  const events = [];
  const ctrl = new AbortController();
  const sub = handlers.get(workspacesWatch.name)(
    { instance, poll: false },
    {
      signal: ctrl.signal,
      push: async (e) => {
        events.push(e);
      },
    },
  );
  for (let i = 0; i < 20 && events.length === 0; i++) await flush();
  assert.equal(reads, 1);
  assert.equal(events[0].type, "error");

  // Advance timers 60s: collapsed probe must NOT periodically retry on its own.
  t.mock.timers.tick(60000);
  await flush();
  assert.equal(reads, 1);

  // Manual refresh while GET still fails MUST return false (do not unlock stale state!).
  const failedRefresh = await handlers.get("superagent.refresh")({
    domain: "workspaces",
  });
  assert.equal(failedRefresh, false);
  assert.equal(reads, 2);

  // Manual refresh awaits the actual fresh GET and returns true once a snapshot succeeds.
  fail = false;
  let refreshResult;
  const refreshPromise = handlers
    .get("superagent.refresh")({ domain: "workspaces" })
    .then((ok) => {
      refreshResult = ok;
    });
  await refreshReadGate;
  await flush();
  assert.equal(refreshResult, undefined);
  releaseRefreshRead();
  await refreshPromise;
  assert.equal(refreshResult, true);
  assert.equal(reads, 3);
  assert.equal(events.at(-1).type, "snapshot");

  ctrl.abort();
  await sub;

  // instanceWatch (Infinity with default retryOnError=true) STILL retries with backoff after failure!
  failState = true;
  const instReadsBefore = stateReads;
  const instEvents = [];
  const instCtrl = new AbortController();
  const instSub = handlers.get(instanceWatch.name)(
    {},
    {
      signal: instCtrl.signal,
      push: async (e) => {
        instEvents.push(e);
      },
    },
  );
  for (let i = 0; i < 20 && instEvents.length === 0; i++) await flush();
  assert.equal(instEvents[0].type, "error");
  assert.equal(stateReads, instReadsBefore + 1);

  failState = false;
  t.mock.timers.tick(5000);
  for (let i = 0; i < 20 && instEvents.length < 2; i++) await flush();
  assert.equal(stateReads, instReadsBefore + 2);
  assert.deepEqual(instEvents.at(-1), { type: "snapshot", data: instance });

  instCtrl.abort();
  await instSub;
});

test("workspacesWatch shares one daemon reader, invalidates stale in-flight reads on write, and aborts on unsubscribe", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-ws-watch-"));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });

  const { persist } = await import("../server/connection.ts");
  const { registerUpdates } = await import("../server/updates.ts");
  const { workspacesWatch } = await import("../shared/workspaces.ts");

  const origin = "http://127.0.0.1:3083";
  const instance = origin + "#router";
  await persist({ url: origin, cookie: "dsh-auth-test=session" });

  let reads = 0;
  let releaseSecondRead;
  let secondReadStarted;
  const secondReadGate = new Promise((r) => {
    secondReadStarted = r;
  });
  let abortedSignals = 0;

  t.mock.method(globalThis, "fetch", async (input, init) => {
    const u = new URL(input);
    if (u.pathname === "/orchestrator/api/state")
      return Response.json({
        masterId: "router",
        paused: false,
        setup: { machine: { stateDir: home } },
        load: { running: 0, queued: 0, maxWorkers: 3 },
      });
    if (u.pathname === "/orchestrator/api/workspaces") {
      reads++;
      const seq = reads;
      init?.signal?.addEventListener("abort", () => {
        abortedSignals++;
      });
      if (seq === 2) {
        secondReadStarted();
        await new Promise((r) => {
          releaseSecondRead = r;
        });
      }
      return Response.json({
        capabilities: {
          batchReclaim: true,
          asyncOperations: true,
          displayText: true,
        },
        summary: {
          totalTickets: seq,
          presentWorktrees: seq,
          reclaimedWorktrees: 0,
          totalWorktreeBytes: 0,
          totalSnapshots: 0,
          totalSnapshotBytes: 0,
        },
        items: [],
      });
    }
    return Response.json({});
  });

  const handlers = new Map();
  const updates = registerUpdates({
    handle(contract, fn) {
      handlers.set(contract.name, fn);
    },
  });
  t.after(updates.dispose);

  const watchHandler = handlers.get(workspacesWatch.name);
  const eventsA = [];
  const eventsB = [];
  const ctrlA = new AbortController();
  const ctrlB = new AbortController();

  const subA = watchHandler(
    { instance, poll: false },
    {
      signal: ctrlA.signal,
      push: async (e) => {
        eventsA.push(e);
      },
    },
  );
  const subB = watchHandler(
    { instance, poll: true },
    {
      signal: ctrlB.signal,
      push: async (e) => {
        eventsB.push(e);
      },
    },
  );

  for (let i = 0; i < 20 && eventsB.length === 0; i++) await flush();
  // Both subscribers share the exact same single initial GET!
  assert.equal(reads, 1);
  assert.equal(eventsA[0].data.data.summary.totalTickets, 1);
  assert.equal(eventsB[0].data.data.summary.totalTickets, 1);

  // Trigger a refresh (read #2 hangs in-flight), then execute a write while read #2 is still in flight.
  // WatchPool must discard stale read #2 and immediately issue read #3!
  const refreshHandler = handlers.get("superagent.refresh");
  refreshHandler({ domain: "workspaces" });
  await secondReadGate;
  await updates.write("workspaces", async () => "ok");
  releaseSecondRead();

  for (let i = 0; i < 30 && eventsB.at(-1).data.data.summary.totalTickets !== 3; i++)
    await flush();
  assert.equal(reads, 3);
  assert.equal(eventsB.at(-1).data.data.summary.totalTickets, 3);
  assert.ok(
    !eventsB.some((e) => e.data?.data?.summary?.totalTickets === 2),
    "stale in-flight read #2 must never overwrite fresh post-write read #3",
  );

  // Unsubscribing all clients cancels the WatchPool AbortController.
  ctrlA.abort();
  ctrlB.abort();
  await Promise.all([subA, subB]);
  assert.ok(abortedSignals >= 1);
});
