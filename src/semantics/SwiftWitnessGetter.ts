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
import { swiftEnumGetterBody, swiftEnumReturns } from "./SwiftEnumGetter.ts";
import { swiftLiteralGetterValues } from "./SwiftLiteralGetter.ts";
import { swiftValueWitnessField } from "./SwiftRuntime.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { transparentThunkTarget } from "../analysis/Thunk.ts";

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
  if (opcode === "str x" + index + ", [x8]") {
    if (!width && reg === "x" && (type === "Int" || type === "UInt64")) {
      return type;
    }
    if (type === "Int" && width === "b" && reg === "w") return "UInt8";
  }
  if (reg !== "w" || opcode !== "str" + width + " w" + index + ", [x8]") return;
  if (type === "UInt16" && width === "h") return "UInt16";
  if (type === "Self" && width === "b") return "Self";
}

// An unanalyzed Mach-O stub may have no symbol or function yet. Prove the
// three instructions only load a relocation and branch through it.
function importedCall(r2: Radare2Interface, call: InstructionInfo) {
  const addr = call.jump;
  if (call.mnemonic !== "bl" || !addr) return;
  const ops = r2.getOpsAt?.(addr, 3);
  if (
    !ops || ops.length !== 3 ||
    ops.some((o, i) => o.addr !== addr + 4 * i || o.size !== 4)
  ) return;
  const target = transparentThunkTarget({
    blocks: [{ addr, ops, size: 12, succs: [] }],
  }, ArchModel.fromRadare2(r2));
  if (target && "slot" in target) {
    return r2.getRelocNameAt?.(target.slot)?.replace(/^(?:reloc\.)?_?/, "");
  }
}

// Match a complete balanced frame saving the result pointer across a
// call. The epilogue may return or tail-call a runtime witness.
function savedGetter(
  r2: Radare2Interface,
  at: number,
  count: number,
  end: string,
) {
  const ops = r2.getOpsAt?.(at, count);
  if (
    !ops || ops.length !== count ||
    ops.some((o, i) => o.addr !== at + i * 4 || o.size !== 4)
  ) return;
  if (
    ops[0].opcode !== "stp x20, x19, [sp, -0x20]!" ||
    ops[1].opcode !== "stp x29, x30, [sp, 0x10]" ||
    ops[2].opcode !== "add x29, sp, 0x10" ||
    ops[3].opcode !== "mov x19, x8" ||
    ops.at(-3)?.opcode !== "ldp x29, x30, [sp, 0x10]" ||
    ops.at(-2)?.opcode !== "ldp x20, x19, [sp], 0x20" ||
    ops.at(-1)?.opcode !== end
  ) return;
  return ops.slice(4, -3);
}

function copiesUUID(r2: Radare2Interface, at: number): boolean {
  const body = savedGetter(r2, at, 14, "br x3");
  if (!body) return false;
  const [request, accessor, metadata, table, method, destination, source] =
    body;
  const load = method.opcode?.match(/^ldr x3, \[x8, (0x[\da-f]+|\d+)\]$/);
  return !!load &&
    swiftValueWitnessField(Number(load[1])) === "initializeWithCopy" &&
    request.opcode === "mov x0, 0" && metadata.opcode === "mov x2, x0" &&
    table.opcode === "ldur x8, [x0, -8]" &&
    destination.opcode === "mov x0, x19" &&
    source.opcode === "mov x1, x20" &&
    importedCall(r2, accessor) === "$s10Foundation4UUIDVMa";
}

// The wrapper can pass either a one-byte enum tag or a String field.
// In both cases the helper must supply both words of the stored result.
function stringCallGetter(
  fn: FunctionNode,
  r2: Radare2Interface,
  at: number,
  owner: string,
  member: string,
  type: TypeInfo,
) {
  const ops = savedGetter(r2, at, 10, "ret");
  if (!ops || ops[2].opcode !== "stp x0, x1, [x19]") return;
  const [load, callOp] = ops;
  if (load.opcode === "ldrb w0, [x20]") {
    if (callOp.mnemonic !== "bl" || callOp.type !== "call" || !callOp.jump) {
      return;
    }
    const cases = swiftEnumCases(r2.getClassFacts?.() ?? [], owner);
    if (!cases || cases.length < 2) return;
    return swiftEnumGetterBody(
      fn,
      type,
      cases,
      callOp.jump,
      r2,
      "stringHelper",
    );
  }
  if (load.opcode !== "ldp x0, x1, [x20]") return;
  const method = swiftSymbolInfo(importedCall(r2, callOp));
  const name = method?.path.at(-1);
  if (
    !method || method.owner !== "Swift.String" || method.kind !== "function" ||
    method.params.length || method.isAsync || method.throws ||
    method.isStatic ||
    method.wrappers.length || method.result !== "String" || !name ||
    !/^[a-zA-Z_]\w*$/.test(name)
  ) return;
  const fact = r2.getClassFacts?.().find((f) => f.name === owner);
  const field = fact?.fields[0];
  if (
    fact?.swiftKind !== "struct" || field?.type !== "Swift.String" ||
    (field.offset ?? 0) !== 0 || !/^[a-zA-Z_]\w*$/.test(field.name) ||
    field.name === member
  ) return;
  const range = fn.addrRange;
  const input = new MemberAccessExpr(
    range,
    new VarRefExpr(range, "self"),
    field.name,
    type,
  );
  const call = new CallExpr(range, name, [], type);
  call.callee = new MemberAccessExpr(range, input, name);
  call.targetAddr = callOp.jump;
  return new ReturnNode(range, call);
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
      if (!/vgTW(?:Tm)?$/.test(alias)) return false;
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
  const source =
    type === "UUID" && ops[0].mnemonic === "stp" && copiesUUID(r2, ops[0].addr)
      ? "UUID"
      : copySource(ops, type, r2);
  const identity = source === "Self";
  const result = new TypeInfo(
    identity ? "T" : type,
    identity
      ? 8
      : type === "String"
      ? 128
      : type === "UUID"
      ? 0
      : type === "UInt16"
      ? 16
      : 64,
  );
  const owner = witnesses[0].owner;
  const member = witnesses.some((w) => w.member === "rawValue.getter")
    ? "rawValue"
    : "id";
  // A single reflected struct can name a verified copy directly. Emitting
  // self.id inside id would recurse when the protocol uses a stored property.
  const layout = witnesses.length === 1 && source === type && type !== "Self"
    ? r2.getClassFacts?.().find((f) =>
      f.name === owner && f.swiftKind === "struct"
    )
    : undefined;
  const field = layout?.fields[0];
  const direct = field?.offset === 0 && field.type === "Swift." + type &&
    field.name !== member && /^[a-zA-Z_]\w*$/.test(field.name);
  if (!source || direct) {
    if (
      (!direct && type !== "String" && type !== "CGFloat") ||
      witnesses.some((w) => w.owner !== owner)
    ) return false;
    let body;
    if (direct) {
      const range = fn.addrRange;
      body = new ReturnNode(
        range,
        new MemberAccessExpr(
          range,
          new VarRefExpr(range, "self"),
          field.name,
          result,
        ),
      );
    } else if (
      type === "String" && ops[0].mnemonic === "stp" && witnesses.length === 1
    ) {
      body = stringCallGetter(fn, r2, ops[0].addr, owner, member, result);
    } else if (
      type === "String" && ops[0].mnemonic === "sub" && witnesses.length === 1
    ) {
      const cases = swiftEnumCases(r2.getClassFacts?.() ?? [], owner);
      if (!cases) return false;
      const values = swiftLiteralGetterValues(
        r2,
        ops[0].addr,
        cases.length,
        importedCall,
      );
      if (values) body = swiftEnumReturns(fn, result, cases, values);
    } else if (/^(?:ldrb|mov|adrp)$/.test(ops[0].mnemonic ?? "")) {
      const cases = swiftEnumCases(r2.getClassFacts?.() ?? [], owner);
      if (cases) body = swiftEnumGetterBody(fn, result, cases, ops[0].addr, r2);
    }
    if (!body) return false;
    fn.name = fn.signature.name = owner + "." + member;
    fn.receiver = { name: "self", storage: "x20", owner };
    fn.signature.memberOf = owner;
    fn.signature.returnType = result;
    fn.signature.returnTypeSource = "swift-mangled";
    fn.signature.parameters = [];
    fn.swiftProperty = member;
    fn.body.statements = [body];
    return true;
  }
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
