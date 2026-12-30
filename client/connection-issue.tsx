import { useState } from "react";
import { Modal, Text, View } from "react-native";
import { Action, errorText, type Theme } from "./common";
import { ConnectionSettings } from "./settings";
import { MobileFrame } from "./mobile-frame";

export function loginRequired(error: Error | null) {
  return !!error?.message.includes("HTTP 401");
}

export function ConnectionIssue({
  theme,
  error,
  retry,
}: {
  theme: Theme;
  error: Error;
  retry: () => Promise<unknown>;
}) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const expired = loginRequired(error);
  const { colors } = theme;
  const close = () => setEditing(false);
  async function reconnect() {
    setBusy(true);
    setFailure("");
    try {
      if ((await retry()) === false)
        setFailure("重试后仍未连接，请检查连接设置。");
    } catch (e) {
      setFailure(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <View
      style={{
        padding: 14,
        gap: 8,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
      }}
    >
      <Text
        accessibilityRole="alert"
        accessibilityLiveRegion="assertive"
        style={{ fontSize: 16, fontWeight: "600", color: colors.statusWarning }}
      >
        {expired ? "DSH 登录已失效（HTTP 401）" : "无法连接 DSH 实例"}
      </Text>
      <Text
        selectable
        style={{ color: colors.foreground, fontSize: 14, lineHeight: 21 }}
      >
        {expired
          ? "请用 DSH 最近一次启动时的 Web 登录令牌重新登录。验证成功后，页面会自动恢复。"
          : error.message === "fetch failed"
            ? "请确认 DSH Web 服务正在运行，并检查连接设置中的实例地址。"
            : error.message}
      </Text>
      {!!failure && (
        <Text style={{ color: colors.statusDanger }}>{failure}</Text>
      )}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        <Action theme={theme} selected onPress={() => setEditing(true)}>
          {expired ? "更新登录令牌" : "连接设置"}
        </Action>
        <Action theme={theme} disabled={busy} onPress={reconnect}>
          {busy ? "正在重试…" : "重新连接"}
        </Action>
      </View>
      {editing && (
        <Modal visible presentationStyle="fullScreen" onRequestClose={close}>
          <MobileFrame backgroundColor={colors.surface0}>
            <View style={{ alignItems: "flex-start" }}>
              <Action theme={theme} onPress={close}>
                ‹ 返回
              </Action>
            </View>
            <ConnectionSettings
              theme={theme}
              requireToken={expired}
              onSaved={close}
            />
          </MobileFrame>
        </Modal>
      )}
    </View>
  );
}
