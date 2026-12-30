import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { buildSync } from "esbuild";
import React, { act } from "react";
import { create } from "react-test-renderer";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const require = createRequire(import.meta.url);
const { QueryClient, QueryClientProvider } = require("@tanstack/react-query");
const bundle = buildSync({
  entryPoints: ["index.client.tsx"],
  bundle: true,
  packages: "external",
  platform: "node",
  jsx: "automatic",
  write: false,
}).outputFiles[0].text;

async function render(t, width) {
  const events = new Map(),
    calls = [];
  let Screen;
  const client = {
    addScreen({ Component }) {
      Screen = Component;
    },
    addSettingsScreen() {},
    addSidebarHeaderItem() {},
    subscribe({ name }, input, receive) {
      events.set(name, receive);
      if (name === "connection.watch")
        receive({
          type: "snapshot",
          data: { url: "http://127.0.0.1:3083", authenticated: true },
        });
      return Object.assign(() => events.delete(name), {
        ready: Promise.resolve(),
      });
    },
  };
  const mocks = {
    "react-native": {
      Platform: { OS: "web" },
      StyleSheet: {},
      useWindowDimensions: () => ({ width }),
      ...Object.fromEntries(
        "Text View ScrollView TextInput Modal Pressable SafeAreaView KeyboardAvoidingView ActivityIndicator"
          .split(" ")
          .map((k) => [k, k]),
      ),
    },
    "@getpaseo/plugin/client/ui": { Icon: "Icon" },
    "@getpaseo/plugin/client": {
      useRpc:
        ({ name }) =>
        async (input) => {
          calls.push([name, input]);
          if (name === "connection.verify")
            return { saved: input.token === "valid", detail: "验证结果" };
          return false;
        },
    },
  };
  const mod = { exports: {} };
  new Function("module", "require", bundle)(
    mod,
    (id) => mocks[id] ?? require(id),
  );
  mod.exports.default(client);
  const cache = new QueryClient();
  let root;
  await act(async () => {
    root = create(
      React.createElement(
        QueryClientProvider,
        { client: cache },
        React.createElement(Screen, {
          host: { id: "local" },
          params: {},
          layout: { compact: width < 680, platform: "web" },
          theme: {
            colors: {
              surface0: width < 680 ? "#111" : "#fff",
              foreground: width < 680 ? "#eee" : "#222",
            },
          },
        }),
      ),
    );
  });
  t.after(async () => {
    await act(async () => root.unmount());
    cache.clear();
  });
  const text = () =>
    root.root
      .findAllByType("Text")
      .map((n) => n.children.join(""))
      .join("|");
  const button = (label) =>
    root.root
      .findAllByType("Pressable")
      .find((n) =>
        n.findAllByType("Text").some((c) => c.children.join("") === label),
      );
  const click = async (label) => {
    const node = button(label);
    assert.ok(node && !node.props.disabled, label);
    await act(async () => node.props.onPress());
  };
  const emit = async (name, event) => act(async () => events.get(name)(event));
  return { root, text, click, button, emit, calls };
}

const expired = { type: "error", message: "登录凭据可能已过期（HTTP 401）。" };
const target = { type: "snapshot", data: "http://127.0.0.1:3083#router" };

for (const width of [1080, 375]) {
  test(
    "expired DSH login leads to recovery and restores panel navigation at width " +
      width,
    async (t) => {
      const { root, text, click, button, emit, calls } = await render(t, width);
      await emit("connection.watch-target", expired);
      assert.match(text(), /DSH 登录已失效/);
      assert.doesNotMatch(text(), /正在加载中|主 Session|概览/);
      await click("重新连接");
      assert.deepEqual(calls.at(-1), [
        "superagent.refresh",
        { domain: "instance" },
      ]);
      assert.match(text(), /重试后仍未连接/);
      await click("更新登录令牌");
      const frame = root.root
        .findByProps({ testID: "superagent-safe-area" })
        .findByType("View");
      await act(async () =>
        frame.props.onLayout({
          nativeEvent: { layout: { x: 0, y: 0, width } },
        }),
      );
      assert.ok(button("验证并保存").props.disabled);
      const input = root.root.findByProps({
        accessibilityLabel: "DSH Web 登录令牌",
      });
      assert.ok(input.props.secureTextEntry);
      await act(async () => input.props.onChangeText("valid"));
      await click("验证并保存");
      assert.equal(calls.at(-1)[1].save, true);
      assert.equal(root.root.findAllByType("Modal").length, 0);
      await emit("connection.watch-target", target);
      assert.doesNotMatch(text(), /登录已失效/);
      await click("执行");
      assert.equal(button("执行").props.accessibilityState.selected, true);
      await emit("supervision.watch", expired);
      assert.match(text(), /更新登录令牌/);
      await click("重新连接");
      assert.deepEqual(calls.at(-1), [
        "superagent.refresh",
        { domain: "panel" },
      ]);
    },
  );
}

test("silent target subscriptions time out, reconnect and ignore obsolete timers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { text, emit } = await render(t, 1080);
  await act(async () => t.mock.timers.tick(25000));
  assert.match(text(), /超时.*自动重试/);
  await act(async () => t.mock.timers.tick(1000));
  await emit("connection.watch-target", target);
  await act(async () => t.mock.timers.tick(30000));
  assert.match(text(), /主 Session/);
  assert.doesNotMatch(text(), /超时|登录已失效/);
});

test("a Router re-login on the same instance preserves the unsent draft", async (t) => {
  const { root, emit, click, text, calls } = await render(t, 1080);
  await emit("connection.watch-target", target);
  await click("主 Session ↗");
  const snapshot = {
    type: "snapshot",
    data: {
      instance: target.data,
      events: [],
      busy: false,
      title: "Router",
      model: "test",
      effort: "",
      stats: { turns: 0, steps: 0, tokens: 0, speed: 0 },
    },
  };
  await emit("router.watch", snapshot);
  const draft = () => root.root.findByProps({ placeholder: "发送消息…" });
  await act(async () => draft().props.onChangeText("尚未发送"));
  await emit("router.watch", expired);
  assert.match(text(), /登录已失效/);
  await click("重新连接");
  assert.deepEqual(calls.at(-1), ["superagent.refresh", { domain: "router" }]);
  await emit("connection.watch-target", target);
  await emit("router.watch", snapshot);
  assert.doesNotMatch(text(), /登录已失效/);
  assert.equal(draft().props.value, "尚未发送");
});
