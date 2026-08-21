// Pure JNI semantic facts: descriptor lowering, target-sized typedefs, entry
// point prototypes, and indirect JNIEnv/JavaVM dispatch-table decoding.

import {
  isJNIExportName,
  isJNIType,
  jniArgumentConstantName,
  jniConstantName,
  jniDispatchCallAtOffset,
  jniDispatchCallInfo,
  jniDispatchPrototypeAtOffset,
  jniEntryPointPrototype,
  jniNativeMethodPrototype,
  jniNativeRegistrationPrototype,
  jniPrototype,
  jniTypeInfo,
  normalizeJNIName,
  parseJVMMethodDescriptor,
  parseJVMTypeDescriptor,
} from "../src/semantics/JNI.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const descriptor = parseJVMMethodDescriptor(
  "(ZBCSIJFDLjava/lang/String;Ljava/lang/Class;Ljava/lang/Throwable;" +
    "Ljava/util/List;[B[[I[Ljava/lang/Object;)V",
)!;
assert(
  "JVM method descriptors lower primitives, references, and arrays to JNI",
  descriptor.parameterTypes.join(",") ===
      "jboolean,jbyte,jchar,jshort,jint,jlong,jfloat,jdouble," +
        "jstring,jclass,jthrowable,jobject,jbyteArray,jobjectArray,jobjectArray" &&
    descriptor.returnType === "void" &&
    descriptor.parameters.join(",") === descriptor.parameterTypes.join(","),
);
assert(
  "reference return descriptors retain useful JNI subtypes",
  parseJVMMethodDescriptor("()[Ljava/lang/String;")?.returnType ===
      "jobjectArray" &&
    parseJVMMethodDescriptor("()Ljava/lang/String;")?.returnType ===
      "jstring" &&
    parseJVMTypeDescriptor("[D") === "jdoubleArray" &&
    parseJVMTypeDescriptor("Ljava/lang/Object;") === "jobject",
);

for (
  const malformed of [
    "",
    "I",
    "(V)V",
    "([V)V",
    "(I)",
    "(I)VV",
    "(I)Vjunk",
    "(Ljava/lang/String)V",
    "(Ljava.lang.String;)V",
    "(L/foo;)V",
    "(Ljava//lang/String;)V",
    "()Ljava/lang/String",
  ]
) {
  assert(
    `malformed JVM descriptor ${JSON.stringify(malformed)} fails closed`,
    parseJVMMethodDescriptor(malformed) === undefined,
  );
}
assert(
  "JVM array descriptors enforce the VM's 255-dimension limit",
  parseJVMMethodDescriptor(`(${"[".repeat(255)}I)V`) !== undefined &&
    parseJVMMethodDescriptor(`(${"[".repeat(256)}I)V`) === undefined,
);

const native = jniNativeMethodPrototype(
  "hash",
  "(Ljava/lang/String;[BJ)I",
  { parameterNames: ["text", "salt", "seed"] },
)!;
assert(
  "registered instance-native prototypes add env and receiver parameters",
  native.ret === "jint" && native.name === "hash" &&
    native.args.map((argument) => `${argument.type} ${argument.name}`).join(
        ",",
      ) ===
      "JNIEnv * env,jobject thiz,jstring text,jbyteArray salt,jlong seed",
);
const staticNative = jniNativeRegistrationPrototype(
  { name: "create", descriptor: "(I)Ljava/lang/Object;" },
  true,
)!;
assert(
  "registered static-native prototypes use a jclass receiver",
  staticNative.ret === "jobject" &&
    staticNative.args[1].name === "clazz" &&
    staticNative.args[1].type === "jclass" &&
    staticNative.args[2].name === "arg0",
);
assert(
  "native prototype construction rejects malformed descriptors and name drift",
  jniNativeMethodPrototype("broken", "(V)V") === undefined &&
    jniNativeMethodPrototype("broken", "(II)V", {
        parameterNames: ["onlyOne"],
      }) === undefined,
);

for (
  const reference of ["jobject", "jclass", "jstring", "jbyteArray", "jmethodID"]
) {
  const type = jniTypeInfo(reference)!;
  assert(
    `${reference} remains a pointer-like public JNI typedef`,
    type.name === reference && type.isPointer && type.size === 64 &&
      type.underlyingType !== undefined,
  );
}
assert(
  "JNI scalar widths follow the specification",
  jniTypeInfo("jboolean")?.size === 8 &&
    jniTypeInfo("jchar")?.size === 16 &&
    jniTypeInfo("jint")?.size === 32 &&
    jniTypeInfo("jsize")?.size === 32 &&
    jniTypeInfo("jlong")?.size === 64 &&
    jniTypeInfo("jdouble")?.size === 64,
);
const narrowRef = jniTypeInfo("jstring", 32)!;
const narrowEnv = jniTypeInfo("JNIEnv *", 32)!;
const narrowDoublePointer = jniTypeInfo("void **", 32)!;
const narrowConstBytes = jniTypeInfo("const jbyte *", 32)!;
assert(
  "JNI references and explicit pointers follow the target pointer width",
  narrowRef.size === 32 && narrowRef.isPointer &&
    narrowEnv.name === "JNIEnv *" && narrowEnv.size === 32 &&
    narrowDoublePointer.size === 32 &&
    narrowDoublePointer.underlyingType?.size === 32 &&
    narrowConstBytes.name === "const jbyte *" &&
    narrowConstBytes.size === 32 &&
    narrowConstBytes.underlyingType?.size === 8,
);
assert(
  "ellipsis is not treated as a JNI value type",
  jniTypeInfo("...") === undefined,
);
assert(
  "JNI type classification does not claim unrelated framework typedefs",
  isJNIType("JNIEnv *") && isJNIType("const jbyte *") &&
    isJNIType("JNINativeMethod *") && !isJNIType("CFStringRef") &&
    !isJNIType("const char *") && !isJNIType("void *"),
);

const requiredEnvOffsets: Array<[number, string]> = [
  [0x20, "GetVersion"],
  [0x30, "FindClass"],
  [0x538, "NewStringUTF"],
  [0x548, "GetStringUTFChars"],
  [0x550, "ReleaseStringUTFChars"],
  [0x6b8, "RegisterNatives"],
  [0x730, "GetDirectBufferAddress"],
];
for (const [offset, member] of requiredEnvOffsets) {
  const call = jniDispatchCallAtOffset("JNIEnv", offset, 64)!;
  assert(
    `JNIEnv table offset 0x${offset.toString(16)} resolves to ${member}`,
    call.member === member && call.name === `JNIEnv.${member}` &&
      call.byteOffset === offset,
  );
}
const getEnv = jniDispatchCallAtOffset("JavaVM", 0x30, 64)!;
assert(
  "interface kind disambiguates equal JNIEnv and JavaVM offsets",
  getEnv.name === "JavaVM.GetEnv" && getEnv.slot === 6 &&
    jniDispatchCallAtOffset("JNIEnv", 0x30, 64)?.name === "JNIEnv.FindClass",
);
assert(
  "variadic, va_list, and jvalue call families remain distinct",
  jniDispatchCallAtOffset("JNIEnv", 34 * 8)?.member ===
      "CallObjectMethod" &&
    jniDispatchCallAtOffset("JNIEnv", 35 * 8)?.member ===
      "CallObjectMethodV" &&
    jniDispatchCallAtOffset("JNIEnv", 36 * 8)?.member ===
      "CallObjectMethodA" &&
    jniDispatchCallAtOffset("JNIEnv", 50 * 8)?.name ===
      "JNIEnv.CallIntMethodV" &&
    jniDispatchCallAtOffset("JNIEnv", 62 * 8)?.name ===
      "JNIEnv.CallVoidMethodV" &&
    jniDispatchCallInfo("JNIEnv.CallObjectMethod")?.variadic === true &&
    jniDispatchCallInfo("JNIEnv.CallObjectMethodV")?.variadic !== true,
);
assert(
  "dispatch slots scale to a 32-bit target",
  jniDispatchCallAtOffset("JNIEnv", 0x29c, 32)?.name ===
      "JNIEnv.NewStringUTF" &&
    jniDispatchCallAtOffset("JavaVM", 0x18, 32)?.name === "JavaVM.GetEnv" &&
    jniDispatchCallAtOffset("JNIEnv", 0x538, 32) === undefined,
);
assert(
  "misaligned and unknown dispatch offsets fail closed",
  jniDispatchCallAtOffset("JNIEnv", 0x31, 64) === undefined &&
    jniDispatchCallAtOffset("NotJNI", 0x30, 64) === undefined &&
    jniDispatchCallAtOffset("JNIEnv", 0xdead, 64) === undefined,
);

const utfChars = jniDispatchPrototypeAtOffset("JNIEnv", 0x548)!;
assert(
  "dispatch prototypes carry canonical target names and exact JNI types",
  utfChars.name === "JNIEnv.GetStringUTFChars" &&
    utfChars.ret === "const char *" && utfChars.args.length === 3 &&
    utfChars.args[0].type === "JNIEnv *" &&
    utfChars.args[1].type === "jstring" &&
    utfChars.args[2].type === "jboolean *",
);
utfChars.args[0].type = "changed";
assert(
  "dispatch prototype results do not expose mutable catalog storage",
  jniPrototype("JNIEnv.GetStringUTFChars")?.args[0].type === "JNIEnv *",
);
assert(
  "catalog constants use the declaring argument's semantic domain",
  jniArgumentConstantName("JavaVM.GetEnv", 2, 0x00010006) ===
      "JNI_VERSION_1_6" &&
    jniArgumentConstantName("JNIEnv.ReleaseByteArrayElements", 3, 2) ===
      "JNI_ABORT" &&
    jniArgumentConstantName("JNIEnv.ReleaseByteArrayElements", 3, 0) ===
      undefined &&
    jniConstantName("status", -2) === "JNI_EDETACHED" &&
    jniConstantName("boolean", 1) === "JNI_TRUE",
);

const onLoad = jniEntryPointPrototype("sym.imp._JNI_OnLoad")!;
assert(
  "JNI lifecycle imports normalize to exact entry-point prototypes",
  normalizeJNIName("reloc._JNI_OnLoad") === "JNI_OnLoad" &&
    onLoad.name === "JNI_OnLoad" && onLoad.ret === "jint" &&
    onLoad.args.map((argument) => argument.type).join(",") ===
      "JavaVM *,void *" &&
    jniPrototype("JNI_OnUnload")?.ret === "void",
);
assert(
  "Java native exports are identified without inventing a full prototype",
  isJNIExportName("sym._Java_com_example_Native_hash") &&
    isJNIExportName("Java_com_example_Native_hash__Ljava_lang_String_2") &&
    !isJNIExportName("Java_helper") &&
    jniEntryPointPrototype("Java_com_example_Native_hash") === undefined,
);
assert(
  "unknown JNI calls have no invented prototype",
  jniDispatchCallInfo("JNIEnv.DoesNotExist") === undefined &&
    jniPrototype("JNI_DoesNotExist") === undefined,
);
