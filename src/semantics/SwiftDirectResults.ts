import { booleanSelection, booleanValue } from "../ast/Condition.ts";
import { conditionCodeFact } from "../arch/Instructions.ts";
import {
  type AddrRange,
  BinaryExpr,
  BlockNode,
  CompositeExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  AssignExpression,
  ConstantExpression,
  instructionExprs,
  instructionHasStateBarrier,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  type IROperand,
  IRRegister,
  RegisterExpression,
  TypeInfo,
} from "../ir/IR.ts";
import { swiftParameterParts } from "./SwiftABI.ts";
import type { SwiftSymbolInfo } from "./SwiftDemangler.ts";
import type { SwiftDirectValue } from "./SwiftDirect.ts";

type Values = Map<string, ExprNode>;
const slot = (reg: string) => reg.replace(/^w/, "x").replace(/^v(\d+)$/, "d$1");

export function swiftEntryValues(
  fn: IRFunction,
  info: SwiftSymbolInfo,
): Values {
  const values: Values = new Map();
  const parts = swiftParameterParts(info.params, info.abiParams);
  for (const [prefix, bank] of [["x", parts.gpr], ["d", parts.fpr]] as const) {
    for (const [i, part] of bank.entries()) {
      const reg = prefix + i, type = info.params[part.param];
      if (
        part.parts !== 1 || !/^(?:U?Int(?:64)?|Double)$/.test(type) ||
        !fn.args.some((arg) => arg.ref === reg)
      ) continue;
      values.set(
        reg,
        new VarRefExpr([fn.addr, fn.addr], reg, new TypeInfo(type, 64)),
      );
    }
  }
  return values;
}

// Track full-width copies, including the bit-preserving fmov between banks.
// A comparison is sampled before a select overwrites either input.
export function transferSwiftRegisters(
  values: Values,
  instructions: IRInstruction[],
): boolean {
  let compare:
    | { left: ExprNode; right: ExprNode; range: AddrRange }
    | undefined;
  const tests = new Map<string, BinaryExpr>();
  for (const inst of instructions) {
    if (
      inst.unlifted?.length || instructionHasStateBarrier(inst) ||
      inst.sourceStatement || inst.isCall() || inst.isJump() ||
      instructionExprs(inst).some((e) =>
        !(e instanceof AssignExpression && e.dst instanceof RegisterExpression)
      )
    ) return false;
    const range: AddrRange = [inst.addr, inst.endAddr];
    const read = (op: IROperand | undefined) => {
      if (op instanceof IRConstant) return new ConstExpr(range, op.value);
      if (!(op instanceof IRRegister)) return;
      if (/^[wx]zr$/.test(op.name)) return new ConstExpr(range, 0);
      if (!/^[xdv]\d+$/.test(op.name)) return;
      return values.get(slot(op.name));
    };
    const [dest, a, b] = inst.operands;
    if (!(dest instanceof IRRegister)) return false;
    const mnemonic = inst.mnemonic;
    if (mnemonic === "cmp") {
      const left = read(dest), right = read(a);
      if (
        !left || !right || inst.operands.length !== 2 ||
        [left, right].some((v) => v.typeInfo?.name?.toLowerCase() === "double")
      ) return false;
      compare = { left, right, range };
      tests.clear();
      continue;
    }
    if (!/^[xwdv]\d+$/.test(dest.name)) return false;
    let value: ExprNode | undefined;
    if (mnemonic === "mov" || mnemonic === "fmov") {
      if (inst.operands.length !== 2) return false;
      if (
        dest.name.startsWith("v") &&
        (!(a instanceof IRRegister) ||
          !instructionExprs(inst).some((e) =>
            e instanceof AssignExpression &&
            e.dst instanceof RegisterExpression &&
            e.dst.register.name === dest.name + "l" &&
            e.src instanceof RegisterExpression &&
            e.src.register.name === a.name + "l"
          ))
      ) return false;
      value = read(a);
      if (dest.name.startsWith("w")) {
        if (
          !(value instanceof ConstExpr) || typeof value.value === "string" ||
          typeof value.value === "number" && !Number.isSafeInteger(value.value)
        ) return false;
        value = new ConstExpr(
          range,
          Number(BigInt.asUintN(32, BigInt(value.value))),
        );
      }
      if (
        mnemonic === "fmov" && a instanceof IRConstant &&
        value instanceof ConstExpr
      ) {
        value = new ConstExpr(range, value.value, TypeInfo.float(64));
      }
    } else if (mnemonic === "movk") {
      // The immediate is only one halfword. Use the complete folded
      // register definition, never the isolated immediate.
      const def = inst.expr;
      if (
        !dest.name.startsWith("x") || !values.has(dest.name) ||
        !(def instanceof AssignExpression &&
          def.dst instanceof RegisterExpression &&
          def.dst.register.name === dest.name &&
          def.src instanceof ConstantExpression &&
          def.src.constant.size === 64)
      ) return false;
      value = new ConstExpr(range, def.src.constant.value);
    } else if (
      mnemonic === "csel" || mnemonic === "cset" || mnemonic === "fcsel"
    ) {
      if (mnemonic === "csel" && !dest.name.startsWith("x")) return false;
      if (mnemonic === "fcsel" && !dest.name.startsWith("d")) return false;
      const code = inst.condCode ?? "";
      const fact = conditionCodeFact(code);
      if (!compare || !fact || fact.kind === "sign") return false;
      const { left, right } = compare;
      const type = left.typeInfo?.name ?? "";
      if (
        fact.kind === "signed" && !/^Int(64)?$/.test(type) ||
        fact.kind === "unsigned" && !/^UInt(64)?$/.test(type) ||
        right.typeInfo && right.typeInfo.name !== type ||
        fact.kind === "unsigned" && right instanceof ConstExpr &&
          Number(right.value) < 0
      ) return false;
      const test = tests.get(code) ??
        new BinaryExpr(compare.range, fact.op, left, right);
      tests.set(code, test);
      const yes = mnemonic === "cset" ? new ConstExpr(range, 1) : read(a);
      const no = mnemonic === "cset" ? new ConstExpr(range, 0) : read(b);
      if (!yes || !no) return false;
      value = new ConditionalExpr(range, test, yes, no);
    } else return false;
    if (!value) return false;
    values.set(slot(dest.name), value);
  }
  return true;
}

// A constant in an optional payload register holds bits, even when the
// source type is Double. Only an immediate fmov already has a numeric value.
export function swiftDirectScalar(
  value: ExprNode | undefined,
  type: string,
): ExprNode | undefined {
  if (!value) return;
  if (!(value instanceof ConstExpr)) {
    return value.typeInfo?.name === type ? value : undefined;
  }
  if (typeof value.value === "string") return;
  if (value.typeInfo?.name?.toLowerCase() === "double") {
    return type === "Double" && Number.isFinite(value.value)
      ? value
      : undefined;
  }
  if (typeof value.value === "number" && !Number.isSafeInteger(value.value)) {
    return;
  }
  const bits = BigInt(value.value);
  if (type !== "Double") {
    const n = type.startsWith("U")
      ? BigInt.asUintN(64, bits)
      : BigInt.asIntN(64, bits);
    return new ConstExpr(value.addrRange, n, new TypeInfo(type, 64));
  }
  const view = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, bits);
  const n = view.getFloat64(0);
  return Number.isFinite(n)
    ? new ConstExpr(value.addrRange, n, TypeInfo.float(64))
    : undefined;
}

export function assembleSwiftValue(
  layout: SwiftDirectValue,
  values: Values,
  range: AddrRange,
): ExprNode | undefined {
  const nil = new VarRefExpr(range, "nil");
  const tag = layout.tag ? values.get(layout.tag) : new ConstExpr(range, 0);
  if (!tag || tag.typeInfo?.name === "double") return;
  const absent = booleanValue(tag);
  if (absent) return nil;
  const selection = booleanSelection(tag);
  if (!selection && absent !== false) return;
  const fields: CompositeExpr["fields"] = [];
  for (const field of layout.fields) {
    let value = values.get(field.register);
    if (
      selection && value instanceof ConditionalExpr &&
      value.condition === selection.condition
    ) {
      value = selection.negated ? value.whenTrue : value.whenFalse;
    }
    if (value instanceof ConditionalExpr) {
      const yes = swiftDirectScalar(value.whenTrue, field.type);
      const no = swiftDirectScalar(value.whenFalse, field.type);
      if (!yes || !no) return;
      value = new ConditionalExpr(value.addrRange, value.condition, yes, no);
    } else value = swiftDirectScalar(value, field.type);
    if (!value) return;
    fields.push({ name: field.name, value });
  }
  const payload = fields.length === 1 ? fields[0].value : new CompositeExpr(
    range,
    new TypeInfo(layout.payload, fields.length * 64),
    fields,
  );
  if (!selection) return payload;
  return selection.negated
    ? new ConditionalExpr(range, selection.condition, payload, nil)
    : new ConditionalExpr(range, selection.condition, nil, payload);
}

// Only replace a complete, side-effect-free construction. Do not mix a
// partially recovered value with the scalar return scan.
export function recoverSwiftDirectResult(
  fn: IRFunction,
  info: SwiftSymbolInfo,
  layout: SwiftDirectValue,
  readBody?: (addr: number) => IRInstruction[],
): boolean {
  if (
    fn.basicBlocks.size !== 1 || info.kind !== "function" || info.throws ||
    info.isAsync || info.wrappers.length
  ) return false;
  const instructions = fn.basicBlocks.get(fn.addr)?.instructions;
  const exit = instructions?.at(-1);
  if (!instructions || !exit || exit.sourceReturn || exit.unlifted?.length) {
    return false;
  }
  const values = swiftEntryValues(fn, info);
  let setup = instructions.slice(0, -1);
  if (!exit.isReturn()) {
    // Swift can merge implementations whose source types differ. Interpret
    // only a direct, register-only leaf with the wrapper's own ABI layout.
    const target = fn.summary?.forwardTarget?.address;
    if (
      !readBody || setup.length || exit.mnemonic !== "b" ||
      exit.opcode !== IROpcode.Jmp ||
      target === undefined || fn.summary?.variadic || target === fn.addr ||
      exit.jump !== target || fn.attributes.variadic ||
      fn.attributes.interrupt || fn.summary?.doesNotReturn || fn.receiver
    ) return false;
    const body = readBody(target);
    const end = body.findIndex((i) => i.isReturn());
    if (
      end < 0 || body[end].mnemonic !== "ret" || body[end].operands.length ||
      body.slice(0, end + 1).some((i, n) =>
        i.addr !== target + n * 4 || i.endAddr !== i.addr + 4 ||
        i.opex?.operands?.some((o) => o.shift) ||
        !/^(?:cmp|csel|cset|fcsel|mov|fmov|ret)$/.test(i.mnemonic ?? "")
      )
    ) return false;
    setup = body.slice(0, end);
  }
  if (!transferSwiftRegisters(values, setup)) return false;
  const result = assembleSwiftValue(layout, values, [fn.addr, exit.endAddr]);
  if (!result) return false;
  if (!exit.isReturn()) {
    const ret = new IRInstruction(exit.addr, exit.endAddr, IROpcode.Ret, []);
    ret.sourceReturn = result;
    instructions[0] = ret;
    return true;
  }
  exit.sourceReturn = result;
  for (const inst of setup) {
    inst.sourceStatement = new BlockNode([inst.addr, inst.endAddr]);
  }
  return true;
}
