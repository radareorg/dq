// Java/Dalvik source-level type and method-descriptor helpers.
//
// DEX metadata uses JVM descriptors (`I`, `Ljava/lang/String;`, `[I`) while
// the rest of Reflow carries C-flavoured machine types.  The Java backend
// accepts both and lowers them to legal Java source spellings.

import { type TypeInput, typeName, typeShape } from "../types/CTypeParser.ts";
import {
  AssignmentNode,
  AstKind,
  AstNode,
  CallExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { variableWrite } from "../ast/AstTraversal.ts";
import { cSourceType } from "./CSourceTypes.ts";
import {
  parseJVMDescriptorList,
  parseJVMMethod,
  parseJVMType,
} from "./JVMDescriptors.ts";

const JAVA_PRIMITIVES: Readonly<Record<string, string>> = {
  V: "void",
  Z: "boolean",
  B: "byte",
  C: "char",
  S: "short",
  I: "int",
  J: "long",
  F: "float",
  D: "double",
};

export interface JavaMethodDescriptor {
  owner: string;
  name: string;
  parameterDescriptors: string[];
  parameterSlots: number[];
  slotCount: number;
  parameterTypes: string[];
  returnDescriptor: string;
  returnType: string;
}

export interface JVMAllocationWrite {
  name: string;
  statement: AssignmentNode | VariableDeclNode;
  allocation: CallExpr;
}

export interface JVMConstructorCall {
  call: CallExpr;
  method: JavaMethodDescriptor;
}

/** Parse a concatenated JVM descriptor list, rejecting partial input. */
export function parseJavaDescriptorList(text: string): string[] | undefined {
  return parseJVMDescriptorList(text, { allowVoid: true })?.map((type) =>
    type.descriptor
  );
}

/** Parse `Lpkg/Type.method.name(Args)Ret` as emitted by DEX metadata. */
export function parseJavaMethodDescriptor(
  raw: string | undefined,
): JavaMethodDescriptor | undefined {
  if (!raw) return undefined;
  let text = raw.trim();
  text = text.replace(/^(?:sym\.)?(?:imp\.)?/, "");
  const marker = text.lastIndexOf(".method.");
  if (marker < 1) return undefined;
  const open = text.indexOf("(", marker + 8);
  if (open < 0) return undefined;

  const ownerDescriptor = text.slice(0, marker);
  const name = text.slice(marker + 8, open);
  const method = parseJVMMethod(text.slice(open), { allowVoid: true });
  if (!name || !method) return undefined;

  const parameterDescriptors = method.parameters.map((type) => type.descriptor);
  const returnDescriptor = method.result.descriptor;
  let slotCount = 0;
  const parameterSlots = method.parameters.map((type) => {
    const start = slotCount;
    slotCount += type.parameterUnits;
    return start;
  });
  return {
    owner: javaSourceType(
      ownerDescriptor.endsWith(";") ? ownerDescriptor : `${ownerDescriptor};`,
    ),
    name,
    parameterDescriptors,
    parameterSlots,
    slotCount,
    parameterTypes: parameterDescriptors.map(javaSourceType),
    returnDescriptor,
    returnType: javaSourceType(returnDescriptor),
  };
}

/** Map DEX parameter slots to logical parameters, skipping wide high words. */
export function jvmFunctionLayout(fn: FunctionNode, rawMethod = fn.name) {
  const method = parseJavaMethodDescriptor(rawMethod);
  const isStatic = fn.signature.jvmStatic ?? hasMethodFlag(fn.name, "static");
  const isClassInit = method?.name === "<clinit>" ||
    /\.method\._clinit_/.test(fn.name);
  const isConstructor = !isClassInit &&
    (method?.name === "<init>" || hasMethodFlag(fn.name, "constructor"));
  const machineParams = [...fn.signature.parameters ?? []];
  let receiverRegister: string | undefined;
  if (method && !isStatic && !isClassInit && machineParams.length > 0) {
    receiverRegister = machineParams.shift()!.name;
  }
  const parameterRegisters = fn.signature.jvmStatic !== undefined
    ? machineParams.map((p) => p.name)
    : (method?.parameterSlots ?? machineParams.map((_, i) => i))
      .map((slot, index) => machineParams[slot]?.name || `arg${index}`);
  return {
    method,
    isStatic,
    isClassInit,
    isConstructor,
    machineParams,
    receiverRegister,
    parameterRegisters,
  };
}

export function isStaticCall(
  call: CallExpr,
  method: JavaMethodDescriptor,
): boolean {
  const kind = String(call.callKind || "").toLowerCase();
  return kind
    ? kind.includes("static")
    : call.args.length === method.parameterTypes.length;
}

/** Only Dalvik supplies register words. JVM stack calls already carry values. */
export function dalvikArguments<T>(
  words: T[],
  method: JavaMethodDescriptor,
  isStatic: boolean,
): T[] {
  const offset = isStatic ? 0 : 1;
  if (
    words.length !== method.slotCount + offset ||
    method.slotCount === method.parameterSlots.length
  ) return words;
  return [
    ...words.slice(0, offset),
    ...method.parameterSlots.map((slot) => words[slot + offset]),
  ];
}

export function logicalArgs(
  call: CallExpr,
  method: JavaMethodDescriptor,
  isStatic = isStaticCall(call, method),
): { receiver?: ExprNode; args: ExprNode[] } {
  return method.name === "<init>" || !isStatic
    ? { receiver: call.args[0], args: call.args.slice(1) }
    : { args: call.args };
}

/** Non-array allocation assigned to a plain variable or declaration. */
export function jvmAllocationWrite(
  node: AstNode,
): JVMAllocationWrite | undefined {
  const write = variableWrite(node);
  if (write?.value?.kind !== AstKind.Call) return undefined;
  const allocation = write.value as CallExpr;
  if (!allocation.allocationType || allocation.allocationType.startsWith("[")) {
    return undefined;
  }
  return {
    name: write.name,
    statement: node as AssignmentNode | VariableDeclNode,
    allocation,
  };
}

export function jvmConstructorCall(
  node: AstNode,
): JVMConstructorCall | undefined {
  if (node.kind !== AstKind.ExprStmt) return undefined;
  const call = (node as ExprStmtNode).expr as ExprNode;
  if (call.kind !== AstKind.Call) return undefined;
  const invocation = call as CallExpr;
  const method = parseJavaMethodDescriptor(invocation.func);
  return method?.name === "<init>" ? { call: invocation, method } : undefined;
}

/** One block's split DEX new-instance / invoke-direct instructions.
 * Flush unmatched allocations on register reuse and at the end of the block. */
export class JvmAllocations {
  private pending = new Map<string, JVMAllocationWrite>();

  constructor(
    private emit: (
      write: JVMAllocationWrite,
      init?: JVMConstructorCall,
    ) => void,
  ) {}

  consume(stmt: AstNode): boolean {
    const write = jvmAllocationWrite(stmt);
    if (write) {
      this.finish(write.name);
      if (write.allocation.constructed || write.allocation.arrayLiteral) {
        return false;
      }
      this.pending.set(write.name, write);
      return true;
    }
    const overwrite = variableWrite(stmt);
    if (overwrite) this.finish(overwrite.name);
    const init = jvmConstructorCall(stmt);
    const receiver = init?.call.args[0];
    return receiver instanceof VarRefExpr && this.finish(receiver.name, init);
  }

  private finish(name: string, init?: JVMConstructorCall): boolean {
    const write = this.pending.get(name);
    if (!write) return false;
    this.pending.delete(name);
    this.emit(write, init);
    return true;
  }

  flush(): void {
    for (const name of this.pending.keys()) this.finish(name);
  }
}

export function hasMethodFlag(name: string, flag: string): boolean {
  return new RegExp(`(?:^|\\.)${flag}(?:\\.|$)`).test(name);
}

export function methodOwnerFromFlag(raw: string): string {
  const marker = raw.lastIndexOf(".method.");
  if (marker < 0) return "Decompiled";
  const owner = raw.slice(0, marker).split(".").pop() || "Decompiled";
  return owner.replace(/^L/, "").replace(/_/g, ".");
}

export function methodNameFromFlag(raw: string): string {
  const marker = raw.lastIndexOf(".method.");
  if (marker < 0) return raw.replace(/^(?:sym\.)?(?:imp\.)?/, "");
  let name = raw.slice(marker + 8);
  const descriptor = name.search(/_(?:[ZBCSIJFDV]|L[A-Za-z0-9_$])/);
  if (descriptor >= 0) name = name.slice(0, descriptor);
  return name.replace(/_+$/, "");
}

/** Lower a JVM descriptor or recovered C type to a legal Java type. */
export function javaSourceType(name?: TypeInput): string {
  let text = typeName(name);
  if (!text) return "Object";

  const descriptor = parseJVMType(text, { allowVoid: true });
  if (descriptor) {
    const base = descriptor.internalName
      ? javaQualifiedName(descriptor.internalName.replace(/\//g, "."))
      : JAVA_PRIMITIVES[descriptor.tag];
    return base + "[]".repeat(descriptor.dimensions);
  }

  const cType = typeShape(name)!;
  if (cType.arraySuffix) return `${javaSourceType(cType.rawBase)}[]`;
  text = cType.unqualifiedBase;
  if (cType.pointerDepth > 0) {
    if (text === "char" && cType.pointerDepth === 1) return "String";
    return "Object";
  }

  const scalar = cSourceType(text, "java");
  if (scalar) return scalar;
  if (/^[A-Za-z_$][A-Za-z0-9_$.]*(?:\[\])*$/u.test(text)) return text;
  return "Object";
}

const JAVA_KEYWORDS = new Set([
  "abstract",
  "assert",
  "boolean",
  "break",
  "byte",
  "case",
  "catch",
  "char",
  "class",
  "const",
  "continue",
  "default",
  "do",
  "double",
  "else",
  "enum",
  "extends",
  "final",
  "finally",
  "float",
  "for",
  "goto",
  "if",
  "implements",
  "import",
  "instanceof",
  "int",
  "interface",
  "long",
  "native",
  "new",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "short",
  "static",
  "strictfp",
  "super",
  "switch",
  "synchronized",
  "this",
  "throw",
  "throws",
  "transient",
  "try",
  "void",
  "volatile",
  "while",
  "true",
  "false",
  "null",
  "_",
]);

/** Sanitize one source identifier and avoid Java's reserved words. */
export function javaIdentifier(raw: string | undefined): string {
  let result = String(raw || "unnamed").replace(/[^A-Za-z0-9_$]/g, "_");
  if (!/^[A-Za-z_$]/.test(result)) result = `_${result}`;
  if (JAVA_KEYWORDS.has(result)) result += "_";
  return result || "unnamed";
}

/** Sanitize each component of a dotted Java class/member name. */
export function javaQualifiedName(raw: string): string {
  return raw
    .replace(/\//g, ".")
    .split(".")
    .filter(Boolean)
    .map(javaIdentifier)
    .join(".") || "Object";
}

export function javaSimpleClassName(qualified: string): string {
  const leaf = qualified.split(".").pop() || qualified;
  return javaIdentifier(leaf);
}
