import { useState } from "react";
import { TextInput, View } from "react-native";
import { Copy, Link, useSurface } from "./surface";

type Credential = { id: string; token: string };
type SecureRandom = { getRandomValues?: (bytes: Uint8Array) => unknown };

// The browser exposes Web Crypto; native Paseo links ExpoCrypto on iOS and Android.
function generateToken() {
  const runtime = globalThis as {
    crypto?: SecureRandom;
    expo?: { modules?: { ExpoCrypto?: SecureRandom } };
  };
  const bytes = new Uint8Array(32);
  if (runtime.crypto?.getRandomValues) runtime.crypto.getRandomValues(bytes);
  else if (runtime.expo?.modules?.ExpoCrypto?.getRandomValues)
    runtime.expo.modules.ExpoCrypto.getRandomValues(bytes);
  else throw Error("当前客户端无法生成安全 Token，请手动填写。");
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function CredentialsField({
  value,
  change,
}: {
  value: Credential[] | undefined;
  change: (next: Credential[]) => void;
}) {
  const {
    theme: { colors },
  } = useSurface();
  const [visible, show] = useState(false);
  const [error, setError] = useState("");
  if (
    value != null &&
    (!Array.isArray(value) ||
      !value.every(
        (row) =>
          row && typeof row.id === "string" && typeof row.token === "string",
      ))
  ) {
    return <Copy quiet>当前实例的凭据格式无法编辑。</Copy>;
  }
  const rows = value ?? [];
  const update = (i: number, patch: Partial<Credential>) =>
    change(
      rows.map((row, index) => (index === i ? { ...row, ...patch } : row)),
    );
  function generate(index?: number) {
    let token = "";
    try {
      token = generateToken();
      setError("");
    } catch {
      setError("当前客户端无法生成安全 Token，请手动填写。");
    }
    if (index === undefined)
      change([...rows, { id: "", token }]);
    else if (token) update(index, { token });
  }
  const input = {
    minHeight: 36,
    padding: 7,
    borderWidth: 1,
    borderRadius: 7,
    borderColor: colors.border,
    color: colors.foreground,
  };
  return (
    <View style={{ gap: 7 }}>
      <Copy quiet>保存后生效。删除或更换 Token 会断开使用旧凭据的连接。</Copy>
      {!!rows.length && (
        <Link onPress={() => show(!visible)}>
          {visible ? "隐藏 Token" : "显示 Token"}
        </Link>
      )}
      {rows.map((row, i) => (
        <View
          key={i}
          style={{
            gap: 4,
            paddingVertical: 6,
            borderTopWidth: 0.5,
            borderColor: colors.border,
          }}
        >
          <Copy>客户端身份</Copy>
          <TextInput
            accessibilityLabel="客户端身份"
            style={input}
            autoCapitalize="none"
            autoCorrect={false}
            value={row.id}
            onChangeText={(id) => update(i, { id })}
          />
          <Copy>Token</Copy>
          <TextInput
            accessibilityLabel="Token"
            style={input}
            secureTextEntry={!visible}
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect={false}
            value={row.token}
            onChangeText={(token) => update(i, { token })}
          />
          <Link onPress={() => generate(i)}>生成新 Token</Link>
          <Link onPress={() => change(rows.filter((_, index) => index !== i))}>
            删除客户端
          </Link>
        </View>
      ))}
      <Link onPress={() => generate()}>添加客户端</Link>
      {!!error && <Copy quiet>{error}</Copy>}
    </View>
  );
}
