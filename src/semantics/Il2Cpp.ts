// src/semantics/Il2Cpp.ts
// Unity IL2CPP metadata conventions shared by the radare2 client and the
// C# idiom recovery.
//
// IL2CPP keeps every managed string literal a method uses in a writable
// `_stringLiteral<SHA1>` slot. On disk the slot holds an encoded metadata
// usage token, `usage << 29 | index << 1 | 1`; the first method touching it
// calls `il2cpp_codegen_initialize_runtime_metadata(&slot)` under a
// per-method `s_Il2CppMethodInitialized` guard, which replaces the token
// with the Il2CppString*. r2unity names the literal at metadata index N
// `str.unity.N`.

/** Il2CppMetadataUsage kind of a string literal. */
const STRING_LITERAL_USAGE = 5;

/** Literal index encoded in a string-literal slot's on-disk token. */
export function il2cppStringLiteralIndex(
  token: bigint | number,
): number | undefined {
  const value = BigInt(token);
  if (value < 0n || value > 0xffffffffn || (value & 1n) === 0n) {
    return undefined;
  }
  if (Number(value >> 29n) !== STRING_LITERAL_USAGE) return undefined;
  return Number((value & 0x1fffffffn) >> 1n);
}

/** Names IL2CPP gives string-literal slots (`obj.__stringLiteral<SHA1>`). */
const STRING_LITERAL_SLOT = /(?:^|[._])_?stringLiteral([0-9A-F]{40})$/;

export function il2cppStringLiteralSlotHash(
  name: string | undefined,
): string | undefined {
  return name ? STRING_LITERAL_SLOT.exec(name)?.[1] : undefined;
}

/**
 * Lazily initialized IL2CPP metadata slots: string literals, type infos,
 * method infos, field infos and type handles.
 */
export function isIl2CppMetadataSlotName(name: string | undefined): boolean {
  return !!name && (
    !!il2cppStringLiteralSlotHash(name) ||
    /_(?:il2cpp_TypeInfo|RuntimeMethod|RuntimeField|RuntimeType)_var$/.test(
      name,
    )
  );
}

/** The runtime-metadata initializer that guards literal and type slots. */
export function isIl2CppMetadataInitializer(name: string | undefined): boolean {
  return !!name && /il2cpp_codegen_initialize_runtime_metadata/.test(name);
}

/**
 * Split an IL2CPP-mangled native method name, `Type_Method_m<SHA1>` (with
 * a generic arity `_1` on the type, `_ctor` for constructors and an
 * optional `_gshared`/`_inline` suffix), into a readable `Type.Method`.
 * The split takes the leading identifier as the type, which is exact for
 * top-level types; nested types fold into the method part.
 */
export function il2cppMethodDisplayName(
  name: string | undefined,
): string | undefined {
  const match = name?.replace(/^(?:sym\.)?(?:imp\.)?/, "").match(
    /^_?([A-Za-z][A-Za-z0-9]*)(?:_\d+)?_(_?[A-Za-z][A-Za-z0-9_]*?)_m[0-9A-F]{40}(?:_gshared|_inline)?$/,
  );
  if (!match) return undefined;
  const method = match[2] === "_ctor" ? "ctor" : match[2].replace(/^_+/, "");
  return `${match[1]}.${method}`;
}

/** Strict UTF-8 decode (the plugin runtime has no TextDecoder). */
export function decodeUtf8(bytes: readonly number[]): string | undefined {
  try {
    return decodeURIComponent(
      bytes.map((byte) => `%${byte.toString(16).padStart(2, "0")}`).join(""),
    );
  } catch {
    return undefined;
  }
}
