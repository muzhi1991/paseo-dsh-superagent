import type { RpcInput } from "@getpaseo/plugin";
import { z } from "zod";
import {
  workspaceBatchOperationSchema,
  workspaceRefreshOperationSchema,
  workspaceStateSchema,
  workspacesViewSchema,
  type workspaceCommand,
} from "../shared/workspaces.ts";
import { DshRefusal, request, target } from "./connection.ts";
import { authorizedTarget, segment } from "./supervision.ts";

// Keep the entire serial write RPC (state + Router auth + write POST) strictly
// below Paseo host's 30s RPC timeout so uncertain outcomes return cleanly.
const WRITE_DEADLINE_MS = 24_000;
const PRE_WRITE_TIMEOUT =
  "操作前连接校验超时，本次未提交修改，请稍后重试。";
const UNCERTAIN_TIMEOUT =
  "结果待确认：请求超时或连接中断，服务端可能仍在执行该操作，正在刷新工作区状态以核实结果。";
const UNCERTAIN_RECEIPT =
  "结果待确认：操作已提交但回执异常，正在刷新工作区状态以核实结果。";

function isTimeoutError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "TimeoutError" ||
      error.name === "AbortError" ||
      /timed?\s*out|abort/i.test(error.message))
  );
}

const mutationReceiptSchema = z.object({
  operationId: z.string().min(1),
  state: workspaceStateSchema,
  generation: z.number().int().nonnegative(),
});
const deleteSnapshotReceiptSchema = z.object({
  deleted: z.literal(true),
  generation: z.number().int().nonnegative(),
});
const resetPaseoReceiptSchema = z.object({
  ticketId: z.string().min(1),
  generation: z.number().int().nonnegative(),
  creationGeneration: z.number().int().nonnegative(),
  label: z.string().min(1),
  uncertainRequests: z.array(z.string()),
});
const batchStopReceiptSchema = z.object({
  stopping: z.boolean(),
  batch: workspaceBatchOperationSchema.optional(),
});

export async function readWorkspaces(instance: string, signal?: AbortSignal) {
  const { c } = await target(instance, signal);
  const res = await request(c, "/orchestrator/api/workspaces", {
    signal,
    headers: { "x-orchestrator-request": "1" },
  });
  if (res.status === 404) {
    const problem = (await res.json().catch(() => null)) as {
      error?: unknown;
    } | null;
    // Upstream dsh-superagent-prototype returns JSON 404 ("Unknown operation") for unmounted routes;
    // empty 404 during restart or other errors must surface instead of hiding the feature.
    if (problem?.error === "Unknown operation") {
      return { supported: false as const };
    }
    throw Error(
      typeof problem?.error === "string"
        ? problem.error
        : "Superagent 管理接口返回 HTTP 404",
    );
  }
  if (!res.ok) throw Error("Superagent 管理接口返回 HTTP " + res.status);
  return {
    supported: true as const,
    data: workspacesViewSchema.parse(await res.json()),
  };
}

export async function runWorkspaceCommand(
  { instance, command }: RpcInput<typeof workspaceCommand>,
  options?: { deadlineMs?: number },
) {
  const deadline = AbortSignal.timeout(
    options?.deadlineMs ?? WRITE_DEADLINE_MS,
  );
  let c: Awaited<ReturnType<typeof authorizedTarget>>["c"];
  try {
    ({ c } = await authorizedTarget(instance, deadline));
  } catch (error) {
    if (deadline.aborted || isTimeoutError(error))
      throw Error(PRE_WRITE_TIMEOUT);
    throw error;
  }
  let path: string;
  let body: Record<string, unknown> | undefined;
  switch (command.kind) {
    case "refresh": {
      if (command.ticketId !== undefined) segment(command.ticketId);
      const query = command.ticketId
        ? "?" + new URLSearchParams({ ticketId: command.ticketId }).toString()
        : "";
      path =
        (command.async !== false
          ? "workspaces/refresh/start"
          : "workspaces/refresh") + query;
      break;
    }
    case "batch-start":
      path = "workspaces/reclaim-batch/start";
      body = {
        retentionDays: command.retentionDays,
        targets: command.targets,
      };
      break;
    case "batch-stop":
      path = "workspaces/reclaim-batch/stop";
      body = command.operationId ? { operationId: command.operationId } : {};
      break;
    case "reclaim":
    case "restore":
      path = `tickets/${segment(command.id)}/workspace/${command.kind}`;
      body = {
        expectedGeneration: command.expectedGeneration,
        ...(command.async ? { async: true } : {}),
      };
      break;
    case "delete-snapshot":
      path = `tickets/${segment(command.id)}/workspace/snapshots/delete`;
      body = {
        generation: command.generation,
        expectedGeneration: command.expectedGeneration,
      };
      break;
    case "reset-paseo":
      path = `tickets/${segment(command.id)}/workspace/paseo/reset`;
      body = { expectedGeneration: command.expectedGeneration };
      break;
  }

  let res: Response;
  try {
    res = await request(c, "/orchestrator/api/" + path, {
      method: "POST",
      signal: deadline,
      headers: {
        "x-orchestrator-request": "1",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (error) {
    if (error instanceof DshRefusal) throw error;
    throw Error(UNCERTAIN_TIMEOUT);
  }

  if (!res.ok) {
    if (res.status === 504 || res.status === 408)
      throw Error(UNCERTAIN_TIMEOUT);
    const problem = (await res.json().catch(() => null)) as {
      error?: string;
    } | null;
    if (res.status === 502 && !problem?.error) throw Error(UNCERTAIN_TIMEOUT);
    if (res.status === 409)
      throw Error(
        "工作区状态冲突：" + (problem?.error || "请稍后刷新重试。"),
      );
    throw Error(problem?.error || "工作区操作失败，HTTP " + res.status);
  }

  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    throw Error(deadline.aborted ? UNCERTAIN_TIMEOUT : UNCERTAIN_RECEIPT);
  }

  switch (command.kind) {
    case "refresh": {
      if (command.async === false) {
        if (!workspacesViewSchema.safeParse(raw).success)
          throw Error(UNCERTAIN_RECEIPT);
        return {};
      }
      const parsed = workspaceRefreshOperationSchema.safeParse(raw);
      if (!parsed.success) throw Error(UNCERTAIN_RECEIPT);
      return {
        operationId: parsed.data.operationId,
        status: parsed.data.status,
        refresh: parsed.data,
      };
    }
    case "batch-start": {
      const parsed = workspaceBatchOperationSchema.safeParse(raw);
      if (!parsed.success) throw Error(UNCERTAIN_RECEIPT);
      return {
        operationId: parsed.data.operationId,
        status: parsed.data.status,
        batch: parsed.data,
      };
    }
    case "batch-stop": {
      const parsed = batchStopReceiptSchema.safeParse(raw);
      if (!parsed.success) throw Error(UNCERTAIN_RECEIPT);
      return {
        operationId: parsed.data.batch?.operationId,
        status:
          parsed.data.batch?.status ??
          (parsed.data.stopping ? "stopping" : undefined),
        batch: parsed.data.batch,
      };
    }
    case "reclaim":
    case "restore": {
      const parsed = mutationReceiptSchema.safeParse(raw);
      if (!parsed.success) throw Error(UNCERTAIN_RECEIPT);
      return { operationId: parsed.data.operationId, status: parsed.data.state };
    }
    case "reset-paseo": {
      const parsed = resetPaseoReceiptSchema.safeParse(raw);
      if (!parsed.success) throw Error(UNCERTAIN_RECEIPT);
      return { creationGeneration: parsed.data.creationGeneration };
    }
    case "delete-snapshot": {
      const parsed = deleteSnapshotReceiptSchema.safeParse(raw);
      if (!parsed.success) throw Error(UNCERTAIN_RECEIPT);
      return {};
    }
  }
}
