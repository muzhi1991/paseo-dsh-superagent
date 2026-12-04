import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { refresh } from "../shared/live";
import {
  BATCH_SCOPES,
  MAX_BATCH_TARGETS,
  formatBytes,
  isBatchActive,
  selectBatchTargets,
  workspaceActivityAt,
  workspaceCommand,
  workspacesWatch,
  type BatchScope,
  type WorkspaceBatchOperation,
  type WorkspaceCommand,
  type WorkspaceItem,
  type WorkspaceRefreshOperation,
  type WorkspacesView,
} from "../shared/workspaces";
import { Action, errorText } from "./common";
import { useSnapshot } from "./live";
import { PanelDialog } from "./panel-dialog";
import { str, when } from "./records";
import { Copy, Fold, Link, useSettingsDraft, useSurface } from "./surface";

type Tone = "info" | "success" | "warning" | "danger" | "neutral";
type OpObserver = {
  observedBatchId?: string;
  notifiedBatchId?: string;
  observedRefreshId?: string;
  notifiedRefreshId?: string;
};
const PAGE_SIZE = 20;
const stateTones: Record<string, Tone> = {
  present: "info",
  reclaimed: "success",
  reclaiming: "warning",
  restoring: "warning",
  broken: "danger",
};
const dotTones: Record<string, Tone> = {
  present: "success",
  reclaiming: "warning",
  restoring: "warning",
  broken: "danger",
};
const rowWrap = {
  flexDirection: "row" as const,
  flexWrap: "wrap" as const,
  alignItems: "center" as const,
};

function paseoTone(paseo: NonNullable<WorkspaceItem["paseo"]>): Tone {
  if (paseo.agentMissing || paseo.launchUncertain) return "danger";
  if (paseo.ownership === "adopted") return "warning";
  if (paseo.archived || paseo.agentStatus === "closed") return "neutral";
  if (paseo.agentStatus === "running" || paseo.agentStatus === "initializing")
    return "warning";
  return "info";
}

function toneColor(
  colors: ReturnType<typeof useSurface>["theme"]["colors"],
  tone: Tone,
) {
  return {
    info: colors.accent,
    success: colors.statusSuccess,
    warning: colors.statusWarning,
    danger: colors.statusDanger,
    neutral: colors.foregroundMuted,
  }[tone];
}

function Badge({ label, tone }: { label: string; tone: Tone }) {
  const {
    theme: { colors },
  } = useSurface();
  const color = toneColor(colors, tone);
  return (
    <View
      style={{
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 10,
        borderWidth: 0.5,
        borderColor: tone === "neutral" ? colors.border : color,
        backgroundColor: colors.surface1,
      }}
    >
      <Text style={{ color, fontSize: 11, lineHeight: 15 }}>{label}</Text>
    </View>
  );
}

function SmallButton({
  label,
  icon,
  disabled,
  onPress,
}: {
  label: string;
  icon?: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  const {
    theme: { colors },
    compact,
  } = useSurface();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        minHeight: compact ? 38 : 30,
        paddingHorizontal: 10,
        paddingVertical: 4,
        borderRadius: 7,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        opacity: disabled ? 0.45 : 1,
      }}
    >
      {icon && <Icon name={icon} size={13} color={colors.foregroundMuted} />}
      <Text style={{ color: colors.foreground, fontSize: 12 }}>{label}</Text>
    </Pressable>
  );
}

function Banner({ text, danger = false }: { text: string; danger?: boolean }) {
  const {
    theme: { colors },
  } = useSurface();
  return (
    <View
      style={{
        paddingHorizontal: 9,
        paddingVertical: 6,
        borderRadius: 8,
        backgroundColor: colors.surface1,
        borderWidth: 0.5,
        borderColor: danger ? colors.statusDanger : colors.border,
      }}
    >
      <Text
        selectable
        style={{
          color: danger ? colors.statusDanger : colors.foreground,
          fontSize: 12,
          lineHeight: 18,
        }}
      >
        {text}
      </Text>
    </View>
  );
}

function SectionCard({ children }: { children: ReactNode }) {
  const {
    theme: { colors },
  } = useSurface();
  return (
    <View
      style={{
        marginTop: 14,
        borderWidth: 0.5,
        borderColor: colors.border,
        borderRadius: 12,
        padding: 12,
        gap: 10,
      }}
    >
      {children}
    </View>
  );
}

function formatBatchSummary(batch: WorkspaceBatchOperation): string {
  if (batch.status === "failed")
    return `批量回收失败：${batch.error ?? "未知错误"}`;
  const counts = `成功 ${batch.reclaimed.length} 个（净释放约 ${formatBytes(batch.freedBytes)}），跳过 ${batch.skipped.length} 个，失败 ${batch.failed.length} 个。`;
  return batch.status === "stopped"
    ? `已停止批量回收（已完成 ${batch.done}/${batch.total}）：${counts}`
    : `批量回收完成：${counts}`;
}

function needsStateReconcile(message: string) {
  if (message.includes("本次未提交修改")) return false;
  return (
    message.startsWith("工作区状态冲突：") ||
    message.startsWith("结果待确认：") ||
    /timed?\s*out|超时/i.test(message)
  );
}

function useReconcileLock(instance: string) {
  const wake = useRpc(refresh);
  const [state, setState] = useState<"idle" | "syncing" | "failed">("idle");
  const active = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    setState("idle");
  }, [instance]);

  async function reconcile() {
    if (active.current) return false;
    active.current = true;
    if (mounted.current) setState("syncing");
    let ok = false;
    try {
      const results = await Promise.all([
        wake({ domain: "workspaces" }),
        wake({ domain: "panel" }),
      ]);
      ok = results.every(Boolean);
    } catch {
      ok = false;
    } finally {
      if (mounted.current) setState(ok ? "idle" : "failed");
      active.current = false;
    }
    return ok;
  }

  return { state, locked: state !== "idle", reconcile };
}

function ReconcileHint({
  state,
  onRetry,
}: {
  state: "idle" | "syncing" | "failed";
  onRetry: () => void;
}) {
  if (state === "idle") return null;
  if (state === "syncing") return <Copy quiet>正在核实最新状态…</Copy>;
  return (
    <View style={{ ...rowWrap, gap: 6 }}>
      <Copy quiet>状态核实失败，请重试后再操作。</Copy>
      <SmallButton icon="RefreshCw" label="重新核实状态" onPress={onRetry} />
    </View>
  );
}

function useRefreshAction({
  instance,
  asyncOps,
  refreshOp,
  obsKey,
  ticketId,
  onError,
}: {
  instance: string;
  asyncOps: boolean;
  refreshOp?: WorkspaceRefreshOperation;
  obsKey: string;
  ticketId?: string;
  onError: (text: string) => void;
}) {
  const sendCommand = useRpc(workspaceCommand);
  const reconcile = useReconcileLock(instance);
  const [starting, setStarting] = useState(false);
  const lock = useRef(false);
  const [obs, setObs] = useSettingsDraft<OpObserver>(obsKey);
  const active = starting || refreshOp?.status === "running";

  useEffect(() => {
    if (!refreshOp) return;
    if (refreshOp.status === "running") {
      if (obs?.observedRefreshId !== refreshOp.operationId)
        setObs((prev) => ({
          ...(prev ?? {}),
          observedRefreshId: refreshOp.operationId,
        }));
      return;
    }
    if (
      refreshOp.status === "failed" &&
      obs?.observedRefreshId === refreshOp.operationId &&
      obs?.notifiedRefreshId !== refreshOp.operationId
    ) {
      setObs((prev) => ({
        ...(prev ?? {}),
        notifiedRefreshId: refreshOp.operationId,
      }));
      onError(refreshOp.error || "工作区盘点失败");
    }
  }, [
    refreshOp,
    obs?.observedRefreshId,
    obs?.notifiedRefreshId,
    setObs,
    onError,
  ]);

  async function trigger() {
    if (!instance || lock.current || active || reconcile.locked) return;
    lock.current = true;
    setStarting(true);
    onError("");
    let needReconcile = false;
    try {
      const res = await sendCommand({
        instance,
        command: { kind: "refresh", ticketId, async: asyncOps },
      });
      if (res.refresh) {
        const started = res.refresh;
        let shouldNotify = false;
        setObs((prev) => {
          const next: OpObserver = {
            ...(prev ?? {}),
            observedRefreshId: started.operationId,
          };
          if (
            started.status === "failed" &&
            next.notifiedRefreshId !== started.operationId
          ) {
            next.notifiedRefreshId = started.operationId;
            shouldNotify = true;
          }
          return next;
        });
        if (shouldNotify) onError(started.error || "工作区盘点失败");
      }
    } catch (e) {
      const text = errorText(e);
      onError(text);
      needReconcile = needsStateReconcile(text);
    } finally {
      if (needReconcile) {
        const wait = reconcile.reconcile();
        setStarting(false);
        await wait;
      } else {
        setStarting(false);
      }
      lock.current = false;
    }
  }

  return { active, trigger, obs, setObs, reconcile };
}

function WorkspaceMeta({ item }: { item: WorkspaceItem }) {
  const stateLabel = str(item.display?.state) || item.state;
  const modeLabel = item.recoveryMode
    ? str(item.display?.recoveryMode) || item.recoveryMode
    : undefined;
  const paseoLabel = item.paseo?.bound
    ? str(item.display?.paseo) ||
      (item.paseo.archived ? "Paseo 已归档" : "Paseo 已绑定")
    : undefined;
  const blockers =
    item.display?.blockers?.length === item.blockers.length
      ? item.display.blockers.map(str)
      : item.blockers;
  const activityAt = workspaceActivityAt(item);
  const branch = item.branch ?? (item.detached ? "HEAD (detached)" : "—");
  const errorBanner =
    item.lastError ??
    (item.lastOperation?.status === "failed"
      ? item.lastOperation.error
      : undefined);

  return (
    <View style={{ gap: 4 }}>
      <View style={{ ...rowWrap, gap: 6 }}>
        <Badge label={stateLabel} tone={stateTones[item.state] ?? "neutral"} />
        {item.autoReclaimCandidate && (
          <Badge label="待自动回收" tone="warning" />
        )}
        {item.directoryExists && (
          <Copy quiet>{formatBytes(item.directoryBytes)}</Copy>
        )}
        {!!modeLabel && <Badge label={modeLabel} tone="neutral" />}
        {item.snapshotBytes > 0 && (
          <Copy quiet>{formatBytes(item.snapshotBytes)}</Copy>
        )}
        {item.snapshotUniqueCopy && (
          <Badge label="唯一副本快照" tone="warning" />
        )}
        {item.paseo?.bound && paseoLabel && (
          <Badge label={paseoLabel} tone={paseoTone(item.paseo)} />
        )}
        {!!activityAt && <Copy quiet>{"更新于 " + when(activityAt)}</Copy>}
      </View>
      {!!item.probedAt && item.directoryExists && (
        <Copy quiet>
          {`分支 ${branch} · 暂存 ${item.stagedCount ?? 0} · 修改 ${item.unstagedCount ?? 0} · 未跟踪 ${item.untrackedCount ?? 0}`}
        </Copy>
      )}
      {blockers.length > 0 && (
        <Copy quiet>{"阻断原因：" + blockers.join("；")}</Copy>
      )}
      {!!errorBanner && <Banner text={errorBanner} danger />}
    </View>
  );
}

type ActionSpec = {
  key: string;
  icon: string;
  label: string;
  title: string;
  message: string;
  command: WorkspaceCommand;
};

function WorkspaceActions({
  instance,
  item,
  asyncOps,
  onNotice,
  onError,
}: {
  instance: string;
  item: WorkspaceItem;
  asyncOps: boolean;
  onNotice: (text: string) => void;
  onError: (text: string) => void;
}) {
  const { theme } = useSurface();
  const sendCommand = useRpc(workspaceCommand);
  const reconcile = useReconcileLock(instance);
  const [pending, setPending] = useState<ActionSpec | null>(null);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const mounted = useRef(true);
  const uncertain = item.paseo?.uncertainRequests ?? [];

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const actions: ActionSpec[] = [
    ...(item.actions.reclaim
      ? [
          {
            key: "reclaim",
            icon: "Trash2",
            label: "工作区回收",
            title: "回收工作区目录",
            message: `确认回收“${item.ticketTitle}”的 worktree 目录？未合并提交和未提交改动会先确定性打包校验快照，并同步归档专属 Paseo 工作区。`,
            command: {
              kind: "reclaim" as const,
              id: item.ticketId,
              expectedGeneration: item.generation,
              async: asyncOps,
            },
          },
        ]
      : []),
    ...(item.actions.restore
      ? [
          {
            key: "restore",
            icon: "RotateCcw",
            label: "恢复工作区",
            title: "恢复工作区目录",
            message: `确认立即按当前恢复计划重建“${item.ticketTitle}”的 worktree 目录？`,
            command: {
              kind: "restore" as const,
              id: item.ticketId,
              expectedGeneration: item.generation,
              async: asyncOps,
            },
          },
        ]
      : []),
    ...(item.actions.resetPaseoBinding
      ? [
          {
            key: "reset-paseo",
            icon: "RefreshCw",
            label: "建立接续 Paseo Agent",
            title: "重置并建立接续 Paseo 绑定",
            message:
              uncertain.length > 0
                ? `确认重置“${item.ticketTitle}”的失效 Paseo 绑定？注意：存在 ${uncertain.length} 条未确认回执的请求（${uncertain.join(", ")}），重置后不会自动重发。此操作仅换代绑定标签，下次唤醒该工单时会自动在原 worktree 拉起新一代接续 Agent。`
                : `确认重置“${item.ticketTitle}”的失效 Paseo 绑定？此操作不修改提示词、不立即启动新 Agent，仅换代绑定标签并保留历史去重记录；下次唤醒该工单时会自动在原 worktree 拉起新一代接续 Agent。`,
            command: {
              kind: "reset-paseo" as const,
              id: item.ticketId,
              expectedGeneration: item.generation,
            },
          },
        ]
      : []),
    ...item.redundantSnapshots.map((snap) => ({
      key: `snap-${snap.generation}`,
      icon: "Trash2",
      label: `清理冗余快照 gen-${snap.generation}`,
      title: "清理冗余历史快照",
      message: `确认删除第 ${snap.generation} 代冗余快照（${formatBytes(snap.bundleBytes)}）？当前活跃恢复计划不受影响。`,
      command: {
        kind: "delete-snapshot" as const,
        id: item.ticketId,
        generation: snap.generation,
        expectedGeneration: item.generation,
      },
    })),
  ];

  if (!actions.length) return null;

  async function apply() {
    if (!pending || lock.current) return;
    lock.current = true;
    setBusy(true);
    onError("");
    let needReconcile = false;
    try {
      const res = await sendCommand({ instance, command: pending.command });
      if (
        pending.command.kind === "reset-paseo" &&
        res.creationGeneration !== undefined
      ) {
        onNotice(
          `已切换至第 ${res.creationGeneration} 代接续绑定，下次唤醒工单时自动创建新 Agent。`,
        );
      }
    } catch (e) {
      const text = errorText(e);
      onError(text);
      needReconcile = needsStateReconcile(text);
    } finally {
      if (needReconcile) {
        const wait = reconcile.reconcile();
        if (mounted.current) {
          setPending(null);
          setBusy(false);
        }
        await wait;
      } else if (mounted.current) {
        setPending(null);
        setBusy(false);
      }
      lock.current = false;
    }
  }

  return (
    <>
      <View style={{ ...rowWrap, gap: 6, marginTop: 4 }}>
        {actions.map((act) => (
          <SmallButton
            key={act.key}
            icon={act.icon}
            label={act.label}
            disabled={reconcile.locked}
            onPress={() => setPending(act)}
          />
        ))}
        <ReconcileHint
          state={reconcile.state}
          onRetry={() =>
            void reconcile.reconcile().then((ok) => {
              if (ok) onError("");
            })
          }
        />
      </View>
      {pending && (
        <PanelDialog
          title={pending.title}
          onClose={() => {
            if (!lock.current) setPending(null);
          }}
        >
          <Copy>{pending.message}</Copy>
          <View
            style={{ flexDirection: "row", justifyContent: "flex-end", gap: 6 }}
          >
            <Action
              theme={theme}
              disabled={busy}
              onPress={() => setPending(null)}
            >
              取消
            </Action>
            <Action
              theme={theme}
              selected
              disabled={busy}
              onPress={() => void apply()}
            >
              {busy ? "处理中…" : "确认"}
            </Action>
          </View>
        </PanelDialog>
      )}
    </>
  );
}

function BatchProgressCard({
  instance,
  batch,
  onError,
}: {
  instance: string;
  batch: WorkspaceBatchOperation;
  onError: (text: string) => void;
}) {
  const {
    theme: { colors },
  } = useSurface();
  const sendCommand = useRpc(workspaceCommand);
  const reconcile = useReconcileLock(instance);
  const [stoppingClick, setStoppingClick] = useState(false);
  const pct =
    batch.total > 0 ? Math.round((batch.done / batch.total) * 100) : 0;
  const stopping =
    batch.status === "stopping" || stoppingClick || reconcile.locked;

  async function stopRemaining() {
    if (stopping) return;
    setStoppingClick(true);
    onError("");
    let needReconcile = false;
    try {
      await sendCommand({
        instance,
        command: { kind: "batch-stop", operationId: batch.operationId },
      });
    } catch (e) {
      const text = errorText(e);
      onError(text);
      needReconcile = needsStateReconcile(text);
    } finally {
      if (needReconcile) {
        const wait = reconcile.reconcile();
        setStoppingClick(false);
        await wait;
      } else {
        setStoppingClick(false);
      }
    }
  }

  return (
    <View
      style={{
        padding: 10,
        borderRadius: 10,
        borderWidth: 0.5,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        gap: 8,
      }}
    >
      <View style={{ ...rowWrap, justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View
            style={{
              width: 7,
              height: 7,
              borderRadius: 4,
              backgroundColor: colors.statusWarning,
            }}
          />
          <Copy bold>{`正在回收（${batch.done} / ${batch.total}）`}</Copy>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: 12,
              fontVariant: ["tabular-nums"],
            }}
          >
            {`${pct}%`}
          </Text>
          <SmallButton
            label="停止后续"
            disabled={stopping}
            onPress={() => void stopRemaining()}
          />
        </View>
      </View>
      <View
        accessibilityRole="progressbar"
        accessibilityLabel="批量回收进度"
        accessibilityValue={{ min: 0, max: batch.total, now: batch.done }}
        style={{
          height: 6,
          borderRadius: 3,
          backgroundColor: colors.surface2,
          overflow: "hidden",
        }}
      >
        <View
          style={{
            width: `${pct}%`,
            height: "100%",
            backgroundColor: colors.accent,
          }}
        />
      </View>
      {(stopping || !!batch.currentTitle) && (
        <Text
          numberOfLines={2}
          style={{ color: colors.foreground, fontSize: 12 }}
        >
          {stopping
            ? batch.currentTitle
              ? `正在等待当前工单完成后停止：${batch.currentTitle}`
              : "正在等待当前工单完成后停止…"
            : `当前：${batch.currentTitle}`}
        </Text>
      )}
      <Copy quiet>
        {`成功 ${batch.reclaimed.length} · 跳过 ${batch.skipped.length} · 失败 ${batch.failed.length} · 已释放 ${formatBytes(batch.freedBytes)}`}
      </Copy>
      <ReconcileHint
        state={reconcile.state}
        onRetry={() =>
          void reconcile.reconcile().then((ok) => {
            if (ok) onError("");
          })
        }
      />
    </View>
  );
}

function BatchReclaimControl({
  instance,
  reclaimable,
  batchActive,
  onStarted,
  onError,
}: {
  instance: string;
  reclaimable: WorkspaceItem[];
  batchActive: boolean;
  onStarted: (batch: WorkspaceBatchOperation) => void;
  onError: (text: string) => void;
}) {
  const { theme, compact } = useSurface();
  const { colors } = theme;
  const sendCommand = useRpc(workspaceCommand);
  const reconcile = useReconcileLock(instance);
  const [open, setOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const lock = useRef(false);
  const [savedScope, setSavedScope] = useSettingsDraft<BatchScope>(
    "ui:workspaces-batch-scope",
  );
  const scope: BatchScope = savedScope ?? "7";
  const matched = selectBatchTargets(reclaimable, scope);
  const targets = matched.slice(0, MAX_BATCH_TARGETS);
  const truncated = matched.length > MAX_BATCH_TARGETS;
  const batchBytes = targets.reduce((sum, item) => sum + item.directoryBytes, 0);
  const kept = reclaimable.length - matched.length;

  if (reclaimable.length === 0 && !open && !reconcile.locked) return null;

  async function startBatch() {
    if (lock.current || !targets.length || batchActive || reconcile.locked)
      return;
    lock.current = true;
    setStarting(true);
    onError("");
    let needReconcile = false;
    try {
      const res = await sendCommand({
        instance,
        command: {
          kind: "batch-start",
          retentionDays: scope === "all" ? null : Number(scope),
          targets: targets.map((item) => ({
            ticketId: item.ticketId,
            expectedGeneration: item.generation,
          })),
        },
      });
      if (res.batch) onStarted(res.batch);
      setOpen(false);
    } catch (e) {
      const text = errorText(e);
      onError(text);
      setOpen(false);
      needReconcile = needsStateReconcile(text);
    } finally {
      if (needReconcile) {
        const wait = reconcile.reconcile();
        setStarting(false);
        await wait;
      } else {
        setStarting(false);
      }
      lock.current = false;
    }
  }

  const preview = truncated
    ? `当前范围共 ${matched.length} 个可回收工作区，单次最多提交最旧的 ${MAX_BATCH_TARGETS} 个（预计释放 ${formatBytes(batchBytes)}），其余 ${matched.length - MAX_BATCH_TARGETS} 个可在完成后再次批量回收。执行时服务端会再次复核更新时间与代数，变化项将自动跳过。`
    : scope === "all"
      ? `确认串行回收当前 ${targets.length} 个符合条件的已结束工作区（预计释放 ${formatBytes(batchBytes)}）？未合并提交与本地改动会先打包校验快照，并同步归档专属 Paseo 工作区。`
      : targets.length > 0
        ? `将串行回收 ${targets.length} 个工作区（预计释放 ${formatBytes(batchBytes)}），保留最近 ${scope} 天内更新的 ${kept} 个工作区。执行时服务端会再次复核更新时间与代数，变化项将自动跳过。`
        : `当前范围内没有可回收的工作区（已保留最近 ${scope} 天内更新的 ${kept} 个工作区）。`;

  return (
    <>
      {reclaimable.length > 0 && (
        <SmallButton
          icon="Trash2"
          label={`批量回收（${targets.length} 个 · ${formatBytes(batchBytes)}）`}
          disabled={batchActive || reconcile.locked}
          onPress={() => setOpen(true)}
        />
      )}
      <ReconcileHint
        state={reconcile.state}
        onRetry={() =>
          void reconcile.reconcile().then((ok) => {
            if (ok) onError("");
          })
        }
      />
      {open && (
        <PanelDialog
          title="批量回收可回收工作区"
          onClose={() => {
            if (!lock.current) setOpen(false);
          }}
        >
          <View style={{ gap: 10 }}>
            <Copy quiet>回收范围（按最后更新时间）</Copy>
            <View style={{ ...rowWrap, gap: 6 }}>
              {(Object.entries(BATCH_SCOPES) as [BatchScope, string][]).map(
                ([key, label]) => {
                  const active = scope === key;
                  return (
                    <Pressable
                      key={key}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => setSavedScope(key)}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 5,
                        minHeight: compact ? 34 : 28,
                        justifyContent: "center",
                        borderRadius: 14,
                        borderWidth: 1,
                        borderColor: active ? colors.border : "transparent",
                        backgroundColor: active
                          ? colors.surface2
                          : colors.surface1,
                      }}
                    >
                      <Text
                        style={{
                          color: active
                            ? colors.foreground
                            : colors.foregroundMuted,
                          fontSize: 12,
                        }}
                      >
                        {label}
                      </Text>
                    </Pressable>
                  );
                },
              )}
            </View>
            <Copy quiet>{preview}</Copy>
            <View
              style={{ flexDirection: "row", justifyContent: "flex-end", gap: 6 }}
            >
              <Action
                theme={theme}
                disabled={starting}
                onPress={() => setOpen(false)}
              >
                取消
              </Action>
              <Action
                theme={theme}
                selected
                disabled={
                  starting ||
                  batchActive ||
                  reconcile.locked ||
                  targets.length === 0
                }
                onPress={() => void startBatch()}
              >
                {starting ? "启动中…" : "确认"}
              </Action>
            </View>
          </View>
        </PanelDialog>
      )}
    </>
  );
}

function WorkspacesBody({
  instance,
  data,
  liveError,
  onRetry,
}: {
  instance: string;
  data: WorkspacesView;
  liveError: Error | null;
  onRetry: () => void;
}) {
  const {
    go,
    theme: { colors },
  } = useSurface();
  const [notice, setNotice] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const [shown, setShown] = useState(PAGE_SIZE);
  const summary = data.summary;
  const batch = data.operations?.batch;
  const batchActive = isBatchActive(batch);
  const asyncOps = data.capabilities?.asyncOperations === true;
  const reclaimable = data.items.filter((item) => item.actions.reclaim);
  const refreshCtl = useRefreshAction({
    instance,
    asyncOps,
    refreshOp:
      data.operations?.globalRefresh ??
      (data.operations?.refresh && !data.operations.refresh.ticketId
        ? data.operations.refresh
        : undefined),
    obsKey: "ui:workspaces-obs",
    onError: setErrorMsg,
  });

  useEffect(() => {
    if (!batch) return;
    if (isBatchActive(batch)) {
      if (refreshCtl.obs?.observedBatchId !== batch.operationId) {
        refreshCtl.setObs((prev) => ({
          ...(prev ?? {}),
          observedBatchId: batch.operationId,
        }));
      }
    } else if (
      refreshCtl.obs?.observedBatchId === batch.operationId &&
      refreshCtl.obs?.notifiedBatchId !== batch.operationId
    ) {
      refreshCtl.setObs((prev) => ({
        ...(prev ?? {}),
        notifiedBatchId: batch.operationId,
      }));
      const text = formatBatchSummary(batch);
      if (batch.status === "failed") setErrorMsg(text);
      else setNotice(text);
    }
  }, [
    batch,
    refreshCtl.obs?.observedBatchId,
    refreshCtl.obs?.notifiedBatchId,
    refreshCtl.setObs,
  ]);

  function handleBatchStarted(started: WorkspaceBatchOperation) {
    let shouldNotify = false;
    refreshCtl.setObs((prev) => {
      const next: OpObserver = {
        ...(prev ?? {}),
        observedBatchId: started.operationId,
      };
      if (
        !isBatchActive(started) &&
        next.notifiedBatchId !== started.operationId
      ) {
        next.notifiedBatchId = started.operationId;
        shouldNotify = true;
      }
      return next;
    });
    if (shouldNotify) {
      const text = formatBatchSummary(started);
      if (started.status === "failed") setErrorMsg(text);
      else setNotice(text);
    }
  }

  return (
    <View style={{ gap: 10 }}>
      <View style={{ ...rowWrap, gap: 8 }}>
        <Copy quiet>
          {`目录 ${summary.presentWorktrees} 个（${formatBytes(summary.totalWorktreeBytes)}） · 快照 ${summary.totalSnapshots} 份（${formatBytes(summary.totalSnapshotBytes)}）`}
        </Copy>
        {summary.autoReclaimMode === "dry-run" && (
          <Badge
            label={`自动回收：预览模式（候选 ${summary.autoReclaimCandidates ?? 0} 个）`}
            tone="warning"
          />
        )}
        {summary.autoReclaimMode === "auto" && (
          <Badge
            label={`自动回收：已开启（候选 ${summary.autoReclaimCandidates ?? 0} 个）`}
            tone="info"
          />
        )}
        {!!summary.lastProbedAt && (
          <Copy quiet>{"上次盘点 · " + when(summary.lastProbedAt)}</Copy>
        )}
      </View>
      <View style={{ ...rowWrap, gap: 8 }}>
        <SmallButton
          icon="RefreshCw"
          label={refreshCtl.active ? "盘点中…" : "刷新盘点"}
          disabled={refreshCtl.active || refreshCtl.reconcile.locked}
          onPress={() => void refreshCtl.trigger()}
        />
        <ReconcileHint
          state={refreshCtl.reconcile.state}
          onRetry={() =>
            void refreshCtl.reconcile.reconcile().then((ok) => {
              if (ok) setErrorMsg("");
            })
          }
        />
        {data.capabilities?.batchReclaim === true && (
          <BatchReclaimControl
            instance={instance}
            reclaimable={reclaimable}
            batchActive={batchActive}
            onStarted={handleBatchStarted}
            onError={setErrorMsg}
          />
        )}
      </View>
      {batchActive && batch && (
        <BatchProgressCard
          instance={instance}
          batch={batch}
          onError={setErrorMsg}
        />
      )}
      {!summary.lastProbedAt && (
        <Copy quiet>尚未盘点；点击“刷新盘点”读取磁盘与 Git 状态。</Copy>
      )}
      {!!notice && <Banner text={notice} />}
      {(!!errorMsg || !!liveError) && (
        <View style={{ gap: 6 }}>
          <Banner text={errorMsg || errorText(liveError)} danger />
          {!!liveError && <Link onPress={onRetry}>重新读取工作区</Link>}
        </View>
      )}
      {data.items.length ? (
        <View style={{ gap: 2 }}>
          {data.items.slice(0, shown).map((item) => (
            <View
              key={item.ticketId}
              style={{
                flexDirection: "row",
                alignItems: "flex-start",
                gap: 8,
                paddingVertical: 9,
                borderTopWidth: 0.5,
                borderColor: colors.surface2,
              }}
            >
              <View
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: 4,
                  marginTop: 7,
                  backgroundColor: toneColor(
                    colors,
                    dotTones[item.state] ?? "neutral",
                  ),
                }}
              />
              <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => go({ page: "工单", id: item.ticketId })}
                >
                  <Text
                    numberOfLines={2}
                    style={{
                      color: colors.foreground,
                      fontSize: 14,
                      fontWeight: "500",
                    }}
                  >
                    {item.ticketTitle}
                  </Text>
                </Pressable>
                <WorkspaceMeta item={item} />
                <WorkspaceActions
                  instance={instance}
                  item={item}
                  asyncOps={asyncOps}
                  onNotice={setNotice}
                  onError={setErrorMsg}
                />
              </View>
            </View>
          ))}
          {data.items.length > shown && (
            <Link onPress={() => setShown((n) => n + PAGE_SIZE)}>
              {`显示更多（剩余 ${data.items.length - shown} 个）`}
            </Link>
          )}
        </View>
      ) : (
        <Copy quiet>暂无。</Copy>
      )}
    </View>
  );
}

export function WorkspacesSection({ instance }: { instance: string }) {
  const {
    visible,
    theme: { colors },
  } = useSurface();
  const wake = useRpc(refresh);
  const [savedOpen, setSavedOpen] =
    useSettingsDraft<boolean>("ui:workspaces-open");
  const open = savedOpen === true;
  // Single subscription owned here, gated on panel visibility (!chat) so hidden mobile tabs stop pulling.
  const sub = useSnapshot(
    workspacesWatch,
    { instance, poll: open },
    visible && !!instance,
  );
  const cached = useRef<{ instance: string; data: WorkspacesView } | null>(
    null,
  );
  if (sub.data?.supported === true) {
    cached.current = { instance, data: sub.data.data };
  } else if (sub.data?.supported === false) {
    cached.current = null;
    return null;
  }

  const data = sub.data?.supported
    ? sub.data.data
    : cached.current?.instance === instance
      ? cached.current.data
      : undefined;

  if (!data && !sub.error) return null;

  const retry = () => void sub.retry(() => wake({ domain: "workspaces" }));

  if (!data && sub.error) {
    return (
      <SectionCard>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="Inbox" size={14} color={colors.foregroundMuted} />
          <Copy bold>工作区与快照存储</Copy>
        </View>
        <Banner text={errorText(sub.error)} danger />
        <Link onPress={retry}>重新读取</Link>
      </SectionCard>
    );
  }

  const { presentWorktrees, totalSnapshots } = data!.summary;
  const batchActive = isBatchActive(data!.operations?.batch);

  return (
    <SectionCard>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setSavedOpen(!open)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View style={{ ...rowWrap, gap: 6, flex: 1 }}>
          <Icon name="Inbox" size={14} color={colors.foregroundMuted} />
          <Copy bold>工作区与快照存储</Copy>
          {!open && (
            <Copy quiet>{`目录 ${presentWorktrees} · 快照 ${totalSnapshots}`}</Copy>
          )}
          {!open && batchActive && <Badge label="批量回收中" tone="warning" />}
        </View>
        <Icon
          name={open ? "ChevronDown" : "ChevronRight"}
          size={15}
          color={colors.foregroundMuted}
        />
      </Pressable>
      {open && (
        <WorkspacesBody
          instance={instance}
          data={data!}
          liveError={sub.error}
          onRetry={retry}
        />
      )}
    </SectionCard>
  );
}

export function TicketWorkspaceDetails({
  workspace,
}: {
  workspace: WorkspaceItem;
}) {
  const { instance } = useSurface();
  const [notice, setNotice] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const asyncOps = workspace.capabilities?.asyncOperations === true;
  const refreshCtl = useRefreshAction({
    instance: instance ?? "",
    asyncOps,
    refreshOp: workspace.refresh,
    obsKey: "ui:workspaces-obs:" + workspace.ticketId,
    ticketId: workspace.ticketId,
    onError: setErrorMsg,
  });

  if (!instance) return null;

  return (
    <Fold
      label={`工作区与快照存储 · ${str(workspace.display?.state) || workspace.state}`}
    >
      <View style={{ gap: 8, paddingVertical: 4 }}>
        <WorkspaceMeta item={workspace} />
        <View style={{ gap: 3 }}>
          <Copy quiet>{"执行目录：" + workspace.directory}</Copy>
          {!!workspace.managedRepo && (
            <Copy quiet>{"仓库：" + workspace.managedRepo}</Copy>
          )}
          {!!workspace.probedAt && (
            <Copy quiet>{"上次盘点：" + when(workspace.probedAt)}</Copy>
          )}
        </View>
        {!!notice && <Banner text={notice} />}
        {!!errorMsg && <Banner text={errorMsg} danger />}
        <View style={{ ...rowWrap, gap: 6 }}>
          <SmallButton
            icon="RefreshCw"
            label={refreshCtl.active ? "盘点中…" : "刷新盘点"}
            disabled={refreshCtl.active || refreshCtl.reconcile.locked}
            onPress={() => void refreshCtl.trigger()}
          />
          <ReconcileHint
            state={refreshCtl.reconcile.state}
            onRetry={() =>
              void refreshCtl.reconcile.reconcile().then((ok) => {
                if (ok) setErrorMsg("");
              })
            }
          />
        </View>
        <WorkspaceActions
          instance={instance}
          item={workspace}
          asyncOps={asyncOps}
          onNotice={setNotice}
          onError={setErrorMsg}
        />
      </View>
    </Fold>
  );
}
