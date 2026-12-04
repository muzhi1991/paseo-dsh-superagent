import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { snapshot } from "./live.ts";

const localized = z.union([
  z.string(),
  z.object({ zh: z.string().optional(), en: z.string().optional() }).passthrough(),
]);

export const workspaceStateSchema = z.enum([
  "absent",
  "present",
  "reclaiming",
  "reclaimed",
  "restoring",
  "broken",
]);

export const workspaceCapabilitiesSchema = z
  .object({
    batchReclaim: z.boolean().optional(),
    asyncOperations: z.boolean().optional(),
    displayText: z.boolean().optional(),
  })
  .passthrough();

export const workspaceBatchOperationSchema = z
  .object({
    operationId: z.string().min(1),
    status: z.enum(["running", "stopping", "completed", "stopped", "failed"]),
    retentionDays: z.number().int().nullable(),
    done: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    currentTitle: z.string().optional(),
    reclaimed: z.array(z.string()),
    skipped: z.array(z.object({ ticketId: z.string(), reason: z.string() })),
    failed: z.array(z.object({ ticketId: z.string(), error: z.string() })),
    freedBytes: z.number(),
    startedAt: z.string(),
    finishedAt: z.string().optional(),
    error: z.string().optional(),
  })
  .passthrough();

export const workspaceRefreshOperationSchema = z
  .object({
    operationId: z.string().min(1),
    status: z.enum(["running", "completed", "failed"]),
    ticketId: z.string().optional(),
    startedAt: z.string(),
    finishedAt: z.string().optional(),
    error: z.string().optional(),
  })
  .passthrough();

export const workspaceItemSchema = z
  .object({
    ticketId: z.string(),
    ticketTitle: z.string(),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
    endedAt: z.string().optional(),
    directory: z.string(),
    managedRepo: z.string().optional(),
    state: z.string(),
    generation: z.number().int().nonnegative(),
    directoryExists: z.boolean(),
    directoryBytes: z.number(),
    blockers: z.array(z.string()),
    branch: z.string().nullable().optional(),
    detached: z.boolean().optional(),
    stagedCount: z.number().optional(),
    unstagedCount: z.number().optional(),
    untrackedCount: z.number().optional(),
    recoveryMode: z.string().optional(),
    snapshotBytes: z.number(),
    snapshotUniqueCopy: z.boolean(),
    redundantSnapshots: z.array(
      z
        .object({
          generation: z.number().int().nonnegative(),
          bundleBytes: z.number(),
        })
        .passthrough(),
    ),
    paseo: z
      .object({
        bound: z.boolean(),
        ownership: z.string().optional(),
        archived: z.boolean().optional(),
        agentStatus: z.string().optional(),
        agentMissing: z.boolean().optional(),
        launchUncertain: z.boolean().optional(),
        uncertainRequests: z.array(z.string()).optional(),
      })
      .passthrough()
      .optional(),
    probedAt: z.string().optional(),
    lastError: z.string().optional(),
    autoReclaimCandidate: z.boolean().optional(),
    capabilities: workspaceCapabilitiesSchema.optional(),
    lastOperation: z
      .object({
        status: z.enum(["running", "completed", "failed"]),
        error: z.string().optional(),
      })
      .passthrough()
      .optional(),
    refresh: workspaceRefreshOperationSchema.optional(),
    display: z
      .object({
        state: localized.optional(),
        recoveryMode: localized.optional(),
        paseo: localized.optional(),
        blockers: z.array(localized).optional(),
      })
      .passthrough()
      .optional(),
    actions: z
      .object({
        reclaim: z.boolean(),
        restore: z.boolean(),
        resetPaseoBinding: z.boolean().optional(),
      })
      .passthrough(),
  })
  .passthrough();

export const workspacesViewSchema = z
  .object({
    capabilities: workspaceCapabilitiesSchema.optional(),
    summary: z
      .object({
        totalTickets: z.number(),
        presentWorktrees: z.number(),
        reclaimedWorktrees: z.number(),
        totalWorktreeBytes: z.number(),
        totalSnapshots: z.number(),
        totalSnapshotBytes: z.number(),
        autoReclaimMode: z.string().optional(),
        autoReclaimCandidates: z.number().optional(),
        lastProbedAt: z.string().optional(),
      })
      .passthrough(),
    operations: z
      .object({
        batch: workspaceBatchOperationSchema.optional(),
        refresh: workspaceRefreshOperationSchema.optional(),
        globalRefresh: workspaceRefreshOperationSchema.optional(),
      })
      .passthrough()
      .optional(),
    items: z.array(workspaceItemSchema),
  })
  .passthrough();

export const workspacesSnapshotSchema = z.discriminatedUnion("supported", [
  z.object({ supported: z.literal(false) }),
  z.object({ supported: z.literal(true), data: workspacesViewSchema }),
]);

export type WorkspaceItem = z.infer<typeof workspaceItemSchema>;
export type WorkspacesView = z.infer<typeof workspacesViewSchema>;
export type WorkspacesSnapshot = z.infer<typeof workspacesSnapshotSchema>;
export type WorkspaceBatchOperation = z.infer<
  typeof workspaceBatchOperationSchema
>;
export type WorkspaceRefreshOperation = z.infer<
  typeof workspaceRefreshOperationSchema
>;

export const workspacesWatch = defineSubscription({
  name: "supervision.workspaces.watch",
  input: z.object({ instance: z.string(), poll: z.boolean() }),
  event: snapshot(workspacesSnapshotSchema),
});

export const MAX_BATCH_TARGETS = 500;

export const workspaceCommandSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("refresh"),
    ticketId: z.string().min(1).max(512).optional(),
    async: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("batch-start"),
    retentionDays: z.number().int().min(1).max(3650).nullable(),
    targets: z
      .array(
        z.object({
          ticketId: z.string().min(1).max(512),
          expectedGeneration: z.number().int().nonnegative(),
        }),
      )
      .min(1)
      .max(MAX_BATCH_TARGETS),
  }),
  z.object({
    kind: z.literal("batch-stop"),
    operationId: z.string().min(1).max(200).optional(),
  }),
  z.object({
    kind: z.enum(["reclaim", "restore"]),
    id: z.string().min(1).max(512),
    expectedGeneration: z.number().int().nonnegative(),
    async: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("delete-snapshot"),
    id: z.string().min(1).max(512),
    generation: z.number().int().nonnegative(),
    expectedGeneration: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal("reset-paseo"),
    id: z.string().min(1).max(512),
    expectedGeneration: z.number().int().nonnegative(),
  }),
]);
export type WorkspaceCommand = z.infer<typeof workspaceCommandSchema>;

export const workspaceCommand = defineRpc({
  name: "supervision.workspaces.command",
  input: z.object({ instance: z.string(), command: workspaceCommandSchema }),
  output: z.object({
    operationId: z.string().optional(),
    status: z.string().optional(),
    creationGeneration: z.number().int().nonnegative().optional(),
    batch: workspaceBatchOperationSchema.optional(),
    refresh: workspaceRefreshOperationSchema.optional(),
  }),
});

export type BatchScope = "30" | "14" | "7" | "3" | "all";
export const BATCH_SCOPES: Record<BatchScope, string> = {
  "30": "保留最近 30 天",
  "14": "保留最近 14 天",
  "7": "保留最近 7 天",
  "3": "保留最近 3 天",
  all: "全部可回收",
};
const DAY_MS = 24 * 60 * 60 * 1000;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes,
    idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${idx === 0 ? value : value.toFixed(1)} ${units[idx]}`;
}

export function workspaceActivityAt(
  item: Pick<WorkspaceItem, "updatedAt" | "endedAt" | "createdAt">,
) {
  return item.updatedAt ?? item.endedAt ?? item.createdAt;
}

export function selectBatchTargets<
  T extends Pick<WorkspaceItem, "updatedAt" | "endedAt" | "createdAt">,
>(reclaimable: T[], scope: BatchScope, nowMs = Date.now()): T[] {
  const filtered =
    scope === "all"
      ? reclaimable
      : reclaimable.filter((item) => {
          const atMs = Date.parse(workspaceActivityAt(item) ?? "");
          return Number.isFinite(atMs) && nowMs - atMs >= Number(scope) * DAY_MS;
        });
  return [...filtered].sort(
    (a, b) =>
      (Date.parse(workspaceActivityAt(a) ?? "") || 0) -
      (Date.parse(workspaceActivityAt(b) ?? "") || 0),
  );
}

export function isBatchActive(
  batch: Pick<WorkspaceBatchOperation, "status"> | undefined,
) {
  return batch?.status === "running" || batch?.status === "stopping";
}

export function isWorkspaceItemBusy(
  item: { state?: unknown; refresh?: { status?: unknown } | null } | null | undefined,
) {
  return Boolean(
    item &&
      typeof item === "object" &&
      (item.state === "reclaiming" ||
        item.state === "restoring" ||
        item.refresh?.status === "running"),
  );
}

export function isWorkspacesViewBusy(view?: WorkspacesView) {
  return Boolean(
    view &&
      (isBatchActive(view.operations?.batch) ||
        view.operations?.refresh?.status === "running" ||
        view.operations?.globalRefresh?.status === "running" ||
        view.items.some((item) => isWorkspaceItemBusy(item))),
  );
}
