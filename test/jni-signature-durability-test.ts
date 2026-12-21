// JNI descriptors remain authoritative even when later r2 variable recovery
// has degraded afsj, and static Java exports retain only real trailing args.

export {};

const responses = new Map<string, string>();
const commandCounts = new Map<string, number>();
(globalThis as any).r2 = {
  cmd(command: string) {
    const key = command.trim();
    commandCounts.set(key, (commandCounts.get(key) ?? 0) + 1);
    return responses.get(key) ?? "";
  },
};

responses.set(
  "k anal/jni/*",
  [
    "tables=1",
    "table.0.addr=0x27c8",
    "table.0.count=6",
    "table.0.method.0.record=0x27c8",
    "table.0.method.0.function=0x1764",
    "table.0.method.0.name=overloaded",
    "table.0.method.0.descriptor=([ILjava/lang/String;)Ljava/lang/Object;",
    "table.0.method.0.analysis_name=jni.overloaded.fd920b56",
    "table.0.method.0.receiver_type=jobject",
    "table.0.method.1.record=0x27e0",
    "table.0.method.1.function=0x176c",
    "table.0.method.1.name=plain",
    "table.0.method.1.descriptor=()V",
    "table.0.method.2.record=0x2810",
    "table.0.method.2.function=0x7bf4",
    "table.0.method.2.name=rsnScriptSetVarF",
    "table.0.method.2.descriptor=(JJIFZ)V",
    "table.0.method.2.analysis_name=sym.nScriptSetVarF__JNIEnv___jobject__long__long__int__float__unsigned_char_",
    "table.0.method.3.record=0x2828",
    "table.0.method.3.function=0x8100",
    "table.0.method.3.name=staticLike",
    "table.0.method.3.descriptor=(I)V",
    "table.0.method.3.analysis_name=jni.staticLike.12345678",
    "table.0.method.3.receiver_type=jobject|jclass",
    "table.0.method.4.record=0x2840",
    "table.0.method.4.function=0x8200",
    "table.0.method.4.name=floatResult",
    "table.0.method.4.descriptor=()F",
    "table.0.method.4.analysis_name=jni.floatResult.87654321",
    "table.0.method.5.record=0x2858",
    "table.0.method.5.function=0x89f4",
    "table.0.method.5.name=manyArgs",
    "table.0.method.5.descriptor=(IIIIIIIIII)V",
    "table.0.method.5.analysis_name=jni.manyArgs.abcdef01",
  ].join("\n"),
);
responses.set(
  "afsj @ 0x1764",
  JSON.stringify({
    name: "jni.overloaded.fd920b56",
    ret: "jobject",
    args: [{ name: "arg1", type: "jstring", cc: "x0" }],
  }),
);
responses.set(
  "afsj @ 0x5fc",
  JSON.stringify({
    name: "sym.Java_JNIFoo_apiTest",
    ret: "void *",
    args: [
      { name: "arg1", type: "char *", cc: "x0" },
      { name: "arg2", type: "int64_t", cc: "x1" },
      { name: "arg3", type: "int64_t", cc: "x2" },
    ],
  }),
);
responses.set(
  "afsj @ 0x100",
  JSON.stringify({ name: "sym.JNI_OnLoad", ret: "void", args: [] }),
);
responses.set(
  "afsj @ 0x7bf4",
  JSON.stringify({
    name: "jni.rsnScriptSetVarF.4226eca7",
    ret: "void",
    args: [{ name: "arg4", type: "jfloat", cc: "x5" }],
  }),
);
responses.set(
  "afsj @ 0x8100",
  JSON.stringify({
    name: "jni.staticLike.12345678",
    ret: "void",
    args: [
      { name: "env", type: "JNIEnv *", cc: "x0" },
      { name: "clazz", type: "jclass", cc: "x1" },
      { name: "value", type: "jint", cc: "x2" },
    ],
  }),
);
responses.set(
  "afsj @ 0x8200",
  JSON.stringify({
    name: "jni.floatResult.87654321",
    ret: "void",
    args: [],
  }),
);
responses.set(
  "afsj @ 0x600",
  JSON.stringify({
    name: "sym.Java_helper",
    ret: "int",
    args: [{ name: "value", type: "int", cc: "x0" }],
  }),
);
responses.set(
  "afsj @ 0x604",
  JSON.stringify({
    name: "sym.Java_pkg_Class_staticMethod",
    ret: "jint",
    args: [
      { name: "env", type: "JNIEnv *", cc: "x0" },
      { name: "clazz", type: "jclass", cc: "x1" },
      { name: "value", type: "jint", cc: "x2" },
    ],
  }),
);
responses.set(
  "afsj @ 0x89f4",
  JSON.stringify({
    name: "jni.manyArgs.abcdef01",
    ret: "void",
    args: [
      "x0",
      "x1",
      "x2",
      "x3",
      "x4",
      "x5",
      "x6",
      "x7",
      "x0",
      "x1",
      "zf",
      "nf",
    ].map((cc, index) => ({
      name: `arg${index}`,
      type: "int64_t",
      cc,
    })),
  }),
);
for (
  const addr of [
    0x1764,
    0x5fc,
    0x100,
    0x7bf4,
    0x8100,
    0x8200,
    0x89f4,
    0x600,
    0x604,
  ]
) {
  responses.set(
    `afcrj @ 0x${addr.toString(16)}`,
    JSON.stringify({
      ret: "x0",
      args: ["x0", "x1", "x2", "x3", "x4", "x5", "x6", "x7"],
    }),
  );
}
responses.set("ij", JSON.stringify({ bin: { lang: "jni", bits: 64 } }));

const { Radare2Client } = await import("../src/r2/Radare2Client.ts");

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const client = new Radare2Client();
const fact = client.getJNINativeMethodFact(0x1764);
assert(
  "JNI method fact parses table and descriptor metadata",
  fact?.tableAddr === 0x27c8 && fact.recordAddr === 0x27c8 &&
    fact.functionAddr === 0x1764 &&
    fact.descriptor === "([ILjava/lang/String;)Ljava/lang/Object;",
);
assert(
  "unknown native address has no descriptor fact",
  client.getJNINativeMethodFact(0x9999) === undefined,
);

function signatureAt(address: number) {
  const signature = client.getFunctionSignature(address);
  if (!signature?.args) {
    throw Error("Missing JNI signature at " + address.toString(16));
  }
  return { ...signature, args: signature.args };
}

const dynamic = signatureAt(0x1764);
assert(
  "descriptor repairs a degraded dynamic native signature",
  dynamic.ret === "jobject" && dynamic.argc === 4 &&
    dynamic.args.map((arg) => arg.name).join(",") ===
      "env,receiver,arg0,arg1" &&
    dynamic.args.map((arg) => arg.type).join(",") ===
      "JNIEnv *,jobject,jintArray,jstring",
);
assert(
  "descriptor arguments follow ABI register order",
  dynamic.args.map((arg) => arg.cc).join(",") === "x0,x1,x2,x3",
);
assert(
  "descriptor-backed signatures are marked as exact",
  dynamic.reflowExactSignature === true,
);

const exported = signatureAt(0x5fc);
assert(
  "Java export replaces bogus x0/x1 recovery without shifting x2",
  exported.ret === null && exported.args.length === 3 &&
    exported.args.map((arg) => `${arg.name}@${arg.cc}`).join(",") ===
      "env@x0,receiver@x1,arg3@x2",
);
assert(
  "descriptorless Java exports keep observed trailing arguments extensible",
  exported.reflowExactSignature !== true,
);

const onLoad = signatureAt(0x100);
assert(
  "JNI_OnLoad receives its exact lifecycle prototype",
  onLoad.ret === "jint" &&
    onLoad.args.map((arg) => `${arg.type}@${arg.cc}`).join(",") ===
      "JavaVM *@x0,void *@x1",
);

const mixed = signatureAt(0x7bf4);
assert(
  "AArch64 JNI signatures use independent GPR and FP argument banks",
  mixed.ret === "void" && mixed.reflowExactSignature === true &&
    mixed.args.map((arg) => `${arg.type}@${arg.cc}`).join(",") ===
      "JNIEnv *@x0,jobject@x1,jlong@x2,jlong@x3,jint@x4,jfloat@s0,jboolean@x5",
);

const knownStatic = signatureAt(0x8100);
assert(
  "an existing exact jclass receiver and meaningful names survive overlay",
  knownStatic.args.map((arg) => `${arg.type} ${arg.name}`).join(",") ===
    "JNIEnv * env,jclass clazz,jint value",
);

const floatResult = signatureAt(0x8200);
assert(
  "AArch64 JNI floating returns override the generic x0 return slot",
  floatResult.ret === "jfloat" && floatResult.reflowReturnRegister === "s0",
);

const spilled = signatureAt(0x89f4);
assert(
  "exact AArch64 signatures do not reuse bogus cc fields after x7",
  spilled.args.slice(0, 8).map((arg) => arg.cc).join(",") ===
      "x0,x1,x2,x3,x4,x5,x6,x7" &&
    spilled.args.slice(8).every((arg) => arg.cc === undefined),
);

const javaHelper = signatureAt(0x600);
assert(
  "ordinary Java_-prefixed helpers are not synthesized as JNI exports",
  javaHelper.args.length === 1 && javaHelper.args[0].name === "value" &&
    javaHelper.reflowExactSignature !== true,
);

const exportedStatic = signatureAt(0x604);
assert(
  "descriptorless Java exports preserve an exact static receiver",
  exportedStatic.args[1].type === "jclass" &&
    exportedStatic.args[1].name === "clazz",
);

signatureAt(0x1764);
client.getJNINativeMethodFact(0x176c);
assert(
  "JNI namespace and function signatures are cached",
  commandCounts.get("k anal/jni/*") === 1 &&
    commandCounts.get("afsj @ 0x1764") === 1,
);

assert(
  "native implementation symbols retain the Java declaration in the display name",
  signatureAt(0x7bf4).reflowDisplayName ===
    "jni.rsnScriptSetVarF.7bf4",
);
assert(
  "existing JNI analysis names remain stable",
  dynamic.reflowDisplayName === "jni.overloaded.fd920b56",
);
