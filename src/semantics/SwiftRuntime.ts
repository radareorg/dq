// Swift runtime-call facts shared by analysis and AST cleanup. These names
// describe compiler/runtime plumbing, not Swift source syntax or rendering.

import {
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprNode,
  GotoNode,
  LabelNode,
  LoopNode,
  MemExpr,
  TupleAssignmentNode,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  childStatementLists,
  localFacts,
  storeAddressExpression,
  variableWrite,
  walkAst,
} from "../ast/AstTraversal.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import {
  arcOperandRegister,
  normalizeRuntimeSymbolName,
} from "./RuntimeSymbol.ts";

export {
  normalizeRuntimeSymbolName as normalizeSwiftRuntimeName,
} from "./RuntimeSymbol.ts";

export type SwiftRuntimeCallCategory =
  | "reference-counting"
  | "exclusivity"
  | "metadata";

export interface SwiftRuntimeCallInfo {
  name: string;
  category: SwiftRuntimeCallCategory;
  /** Safe to elide only when the call result is not consumed. */
  standaloneNoise: boolean;
}

const CALLS: Readonly<Record<string, SwiftRuntimeCallInfo>> = Object.freeze({
  swift_retain: runtimeCall("swift_retain", "reference-counting"),
  swift_release: runtimeCall("swift_release", "reference-counting"),
  swift_bridgeObjectRetain: runtimeCall(
    "swift_bridgeObjectRetain",
    "reference-counting",
  ),
  swift_bridgeObjectRelease: runtimeCall(
    "swift_bridgeObjectRelease",
    "reference-counting",
  ),
  swift_unknownObjectRetain: runtimeCall(
    "swift_unknownObjectRetain",
    "reference-counting",
  ),
  swift_unknownObjectRelease: runtimeCall(
    "swift_unknownObjectRelease",
    "reference-counting",
  ),
  swift_beginAccess: runtimeCall("swift_beginAccess", "exclusivity"),
  swift_endAccess: runtimeCall("swift_endAccess", "exclusivity"),
  swift_instantiateConcreteTypeFromMangledName: runtimeCall(
    "swift_instantiateConcreteTypeFromMangledName",
    "metadata",
  ),
  swift_getWitnessTable: runtimeCall("swift_getWitnessTable", "metadata"),
  swift_getGenericMetadata: runtimeCall("swift_getGenericMetadata", "metadata"),
});

function runtimeCall(
  name: string,
  category: SwiftRuntimeCallCategory,
): SwiftRuntimeCallInfo {
  return Object.freeze({ name, category, standaloneNoise: true });
}

export function swiftRuntimeCallInfo(
  name: string,
): SwiftRuntimeCallInfo | undefined {
  const normalized = normalizeRuntimeSymbolName(name);
  if (normalized.startsWith("swift_") && arcOperandRegister(normalized)) {
    return runtimeCall(normalized, "reference-counting");
  }
  return CALLS[normalized];
}

/** True for compiler-inserted Swift calls that are noise when standalone. */
export function isSwiftRuntimeNoiseCall(name: string): boolean {
  return swiftRuntimeCallInfo(name)?.standaloneNoise === true;
}

/**
 * Value witness table fields by byte offset on 64-bit targets: the table
 * sits one word before a type's metadata and its function entries copy,
 * move and destroy values of that type.
 */
const VALUE_WITNESS_FIELDS_64: Readonly<Record<number, string>> = Object
  .freeze({
    0: "initializeBufferWithCopyOfBuffer",
    8: "destroy",
    16: "initializeWithCopy",
    24: "assignWithCopy",
    32: "initializeWithTake",
    40: "assignWithTake",
    48: "getEnumTagSinglePayload",
    56: "storeEnumTagSinglePayload",
    64: "size",
    72: "stride",
    80: "flags",
    84: "extraInhabitantCount",
    88: "getEnumTag",
    96: "destructiveProjectEnumData",
    104: "destructiveInjectEnumTag",
  });

/** Name of the value witness at `offset`, or undefined. */
export function swiftValueWitnessField(
  offset: number,
  pointerBits = 64,
): string | undefined {
  return pointerBits === 64 ? VALUE_WITNESS_FIELDS_64[offset] : undefined;
}

/** Type named by a demangled metadata accessor call target. */
export function swiftMetadataAccessorType(
  callee: string,
): string | undefined {
  const m = callee.replace(/^(?:sym\.(?:imp\.)?|imp\.)/, "").match(
    /^(.+)\.metadataAccessor$/,
  );
  if (!m) return undefined;
  const parts = m[1].split(".");
  // Drop the module: `Foundation.Calendar` reads as `Calendar`.
  return parts.length > 1 ? parts.slice(1).join(".") : parts[0];
}

/**
 * Type named by a metadata demangling-cache symbol, as radare2 spells it
 * (`demangling_cache_variable_for_type_metadata_for_Foundation.Date_`) or as
 * the Swift demangler names it (`Foundation.Date.demanglingCache`).
 */
export function swiftMetadataCacheType(name: string): string | undefined {
  const bare = name.replace(/^(?:sym\.(?:imp\.)?|reloc\.|obj\.)/, "");
  const type = bare.match(/type_metadata_for_(.+?)_*$/)?.[1] ??
    bare.match(/^(.+)\.demanglingCache$/)?.[1];
  if (!type || /[\s(]/.test(type)) return undefined;
  const parts = type.split(".");
  return parts.length > 1 ? parts.slice(1).join(".") : parts[0];
}

export function swiftMetadataCallType(call: CallExpr) {
  if (call.callee) return;
  const accessor = swiftMetadataAccessorType(call.func);
  if (accessor) return accessor;
  if (!call.func.includes("instantiateConcreteTypeFromMangledName")) return;
  let cache = call.args[0];
  if (cache instanceof UnaryExpr && cache.op === UnaryOperator.AddressOf) {
    cache = cache.operand;
  }
  if (cache instanceof VarRefExpr) return swiftMetadataCacheType(cache.name);
}

type RuntimeValue =
  | { kind: "metadata" | "table"; type: string }
  | { kind: "field" | "function"; type: string; field: string; base?: string };

/** Resolve witness loads in the incoming environment. A branch may kill
 * a binding at a join, and loop writes also invalidate it on entry. */
export function swiftRuntimeValues(body: BlockNode, pointerBits: number) {
  const facts = new Map<AstNode, RuntimeValue>();
  if (pointerBits !== 64) return facts;
  function scan(list: AstNode[], env: Map<string, RuntimeValue>) {
    const get = (node: AstNode) =>
      node instanceof VarRefExpr ? env.get(node.name) : facts.get(node);
    const visit = (node: AstNode) => {
      if (node instanceof CallExpr && !node.callee) {
        const type = swiftMetadataCallType(node);
        const fn = env.get(node.func);
        if (type) facts.set(node, { kind: "metadata", type });
        else if (fn?.kind === "function") facts.set(node, fn);
        return;
      }
      if (
        !(node instanceof MemExpr || node instanceof UnaryExpr) ||
        (node instanceof MemExpr && node.hardwareRegister)
      ) return;
      let base = storeAddressExpression(node);
      if (!base) return;
      let offset = 0;
      if (base instanceof BinaryExpr) {
        if (
          !(base.right instanceof ConstExpr) ||
          typeof base.right.value === "string" ||
          (base.op !== BinaryOperator.Add && base.op !== BinaryOperator.Sub)
        ) return;
        offset = Number(base.right.value) *
          (base.op === BinaryOperator.Sub ? -1 : 1);
        base = base.left;
      }
      const source = get(base);
      if (source?.kind === "metadata" && offset === -8) {
        facts.set(node, { kind: "table", type: source.type });
      }
      if (source?.kind === "table") {
        const field = swiftValueWitnessField(offset);
        if (field) {
          facts.set(node, {
            kind: offset < 64 || offset >= 88 ? "function" : "field",
            type: source.type,
            field,
            base: base instanceof VarRefExpr ? base.name : undefined,
          });
        }
      }
    };
    for (const stmt of list) {
      if (stmt instanceof LabelNode || stmt instanceof GotoNode) env.clear();
      const children = childStatementLists(stmt);
      const writes = children.length || stmt instanceof TupleAssignmentNode
        ? localFacts(stmt)
        : undefined;
      const kill = (name: string) => env.delete(name);
      const invalidate = () => {
        writes?.assigned.forEach(kill);
        writes?.declarations.forEach((_, name) => kill(name));
      };
      if (stmt instanceof LoopNode) invalidate();
      walkAst(stmt, visit, "post", "statement");
      for (const child of children) scan(child, new Map(env));
      invalidate();
      const write = variableWrite(stmt);
      if (!write) continue;
      const value = write.value && get(write.value);
      if (value) env.set(write.name, value);
      else env.delete(write.name);
    }
  }
  scan(body.statements, new Map());
  return facts;
}
