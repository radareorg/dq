import {
  CallExpr,
  type ExprNode,
  type FunctionNode,
  MemberAccessExpr,
  ReturnNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { type IRFunction, TypeInfo } from "../ir/IR.ts";
import type {
  InstructionInfo,
  Radare2Interface,
} from "../r2/RadareInterface.ts";
import { swiftSymbolInfo } from "./SwiftDemangler.ts";
import { swiftEnumCases } from "./SwiftLayout.ts";
import { liftSwiftEnumGetter } from "./SwiftEnumGetter.ts";

// Merged implementations can have another single-instruction wrapper in
// front of the actual getter. Never skip register shuffles, calls or tests.
function getterBody(r2: Radare2Interface, address: number) {
  const seen = new Set<number>();
  while (seen.size < 5 && !seen.has(address)) {
    seen.add(address);
    const ops = r2.getOpsAt?.(address, 3);
    if (
      !ops?.length ||
      ops.some((op, i) => op.size !== 4 || op.addr !== address + 4 * i)
    ) return;
    if (ops[0].mnemonic !== "b") return ops;
    const target = ops[0].jump;
    if (ops[0].type !== "jmp" || !target || target % 4) return;
    address = target;
  }
}

// Verify the whole register transfer through the store. A String copy
// retains its second word after both words are already in the result.
function copySource(
  ops: InstructionInfo[],
  type: string,
  r2: Radare2Interface,
) {
  if (ops.length !== 3) return;
  const [load, store, end] = ops;
  if (type === "String") {
    const pair = load.opcode?.match(/^ldp (x\d+), x0, \[x20\]$/);
    if (
      pair && pair[1] !== "x0" && pair[1] !== "x8" &&
      store.opcode === "stp " + pair[1] + ", x0, [x8]" &&
      end.mnemonic === "b" && end.type === "jmp" && end.jump &&
      /^(?:sym\.imp\.|imp\.)_?swift_bridgeObjectRetain$/.test(
        r2.getNameAt?.(end.jump) ?? "",
      )
    ) {
      return "String";
    }
    return;
  }
  if (end.opcode !== "ret") return;
  const match = load.opcode?.match(/^ldr([bh]?) ([wx])(\d+), \[x20\]$/);
  if (!match || match[3] === "8") return;
  const [, width, reg, index] = match;
  const opcode = store.opcode;
  if (type === "Int" && opcode === "str x" + index + ", [x8]") {
    if (!width && reg === "x") return "Int";
    if (width === "b" && reg === "w") return "UInt8";
  }
  if (reg !== "w" || opcode !== "str" + width + " w" + index + ", [x8]") return;
  if (type === "UInt16" && width === "h") return "UInt16";
  if (type === "Self" && width === "b") return "Self";
}

/** Lift complete ARM64 getter bodies only after proving the indirect result. */
export function recoverSwiftWitnessGetter(
  fn: FunctionNode,
  ir: IRFunction,
  r2: Radare2Interface,
): boolean {
  const cc = ir.callingConvention;
  if (
    cc?.name !== "swift" || cc.self !== "x20" || cc.ret !== "x0" ||
    ir.basicBlocks.size !== 1 || ir.attributes.variadic ||
    ir.attributes.interrupt ||
    ir.summary?.doesNotReturn || ir.isAsync || ir.exceptionHandlers.length ||
    ir.args.some((a) => a.ref !== "x20" || a.name !== "self")
  ) return false;
  const aliases = r2.getMangledNames?.(ir.addr) ?? [];
  if (aliases.length) {
    for (const alias of aliases) {
      if (!alias.endsWith("vgTW")) return false;
      const symbol = swiftSymbolInfo(alias);
      if (
        symbol?.kind !== "getter" ||
        (symbol.result !== "A.ID" && symbol.result !== "A.RawValue")
      ) return false;
    }
  } else if (!fn.swiftWitnesses?.length) return false;
  const signature = r2.getFunctionSignature?.(ir.addr);
  if (
    signature?.reflowExactSignature || signature?.reflowNativeSourceSignature ||
    signature?.reflowReturnRegister || signature?.reflowDisplayName ||
    signature?.ret ||
    signature?.return || signature?.args?.length || signature?.argc
  ) return false;
  const witnesses = r2.getSwiftWitnesses?.(ir.addr);
  const type = witnesses?.[0]?.associatedResult;
  if (
    !witnesses || !type ||
    witnesses.some((w) =>
      w.associatedResult !== type || w.requirement.kind !== "getter" ||
      w.requirement.isStatic || w.requirement.params.length ||
      !(w.requirement.owner === "Swift.Identifiable" &&
          w.member === "id.getter" ||
        w.requirement.owner === "Swift.RawRepresentable" &&
          w.member === "rawValue.getter")
    )
  ) return false;

  const ops = getterBody(r2, ir.addr);
  if (!ops) return false;
  const source = copySource(ops, type, r2);
  if (!source) {
    const owner = witnesses[0].owner;
    if (
      (type !== "String" && type !== "CGFloat") ||
      witnesses.some((w) => w.owner !== owner) ||
      !/^(?:ldrb|mov|adrp)$/.test(ops[0].mnemonic ?? "")
    ) return false;
    const cases = swiftEnumCases(r2.getClassFacts?.() ?? [], owner);
    if (!cases) return false;
    const member = witnesses.some((w) => w.member === "rawValue.getter")
      ? "rawValue"
      : "id";
    return liftSwiftEnumGetter(fn, owner, member, type, cases, ops[0].addr, r2);
  }
  const identity = source === "Self";
  if (identity) {
    const facts = r2.getClassFacts?.() ?? [];
    if (
      !witnesses.every((w) => (swiftEnumCases(facts, w.owner)?.length ?? 0) > 1)
    ) return false;
  }
  // With several conformers no member name or struct layout is unique.
  // Describe just the stored value. The generic identity is valid when
  // every associated type is its own receiver and the tag is copied whole.
  const range = fn.addrRange;
  const input = new TypeInfo(
    identity ? "T" : "UnsafePointer<" + source + ">",
    identity ? 8 : 64,
  );
  const result = new TypeInfo(
    identity ? "T" : type,
    identity ? 8 : type === "String" ? 128 : type === "UInt16" ? 16 : 64,
  );
  const value = new VarRefExpr(range, "value", input);
  let expr: ExprNode = identity
    ? value
    : new MemberAccessExpr(range, value, "pointee");
  if (type !== source) expr = new CallExpr(range, type, [expr], result);
  const sig = fn.signature;
  sig.parameters = [{ name: "value", type: input, storage: "x20" }];
  sig.returnType = result;
  sig.returnTypeSource = "swift-mangled";
  sig.memberOf = undefined;
  if (identity) sig.swiftTypeParameters = ["T"];
  fn.name = sig.name = "func_" + ir.addr.toString(16);
  fn.receiver = undefined;
  fn.body.statements = [new ReturnNode(range, expr)];
  return true;
}
