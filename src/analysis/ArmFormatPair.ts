import {
  type AddrRange,
  BinaryExpr,
  CastExpr,
  ConstExpr,
  type ExprNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { containsObservableEffect } from "../ast/AstTraversal.ts";
import {
  type IRInstruction,
  IRRegister,
  someRegisterWrite,
  TypeInfo,
} from "../ir/IR.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import {
  formatArguments,
  formatCall,
  FormatSlot,
} from "../semantics/Printf.ts";
import { localRegion } from "./RegisterInputs.ts";

// The AAPCS32 base convention aligns a doubleword to an even register.
// With one or two preceding words it occupies r2:r3, and all later
// arguments start on the stack. Never widen the low word by sign extension.
function join(range: AddrRange, lo: ExprNode, hi: ExprNode, type: string) {
  const convert = (value: ExprNode, to: TypeInfo) => {
    const cast = new CastExpr(range, to, value);
    cast.requiredInC = true;
    return cast;
  };
  const high = new BinaryExpr(
    range,
    BinaryOperator.Shl,
    hi,
    new ConstExpr(range, 32),
  );
  high.integer = integerSemantics(64);
  const pair = new BinaryExpr(
    range,
    BinaryOperator.Or,
    high,
    convert(lo, TypeInfo.integer(32, false)),
  );
  return convert(pair, new TypeInfo(type, 64));
}

export function armFormatPair(
  host: Pick<Radare2Interface, "getOpsAt" | "getByteOrder">,
  insts: IRInstruction[],
  index: number,
  blocks: ReadonlyMap<number, number>,
  target: string,
  args: ExprNode[],
  exact: boolean,
) {
  const call = insts[index];
  const entry = call.callTargetAddr;
  if (
    entry === undefined || call.jump !== entry || call.conditionalCall ||
    call.sampledCallee || call.tailCall || args.length !== 4 ||
    !blocks.has(call.addr)
  ) return;
  const family = formatCall(target);
  if (family?.input || exact) return;
  const format = family?.index ?? 0;
  const literal = args[format];
  if (!(literal instanceof ConstExpr) || typeof literal.value !== "string") {
    return;
  }
  const slots = formatArguments(literal.value);
  if (
    !slots ||
    slots.some((s) =>
      s.slot === FormatSlot.Double || s.slot === FormatSlot.LongDouble
    )
  ) return;
  const wide = slots.filter((s) =>
    /^(?:(?:unsigned )?long long|u?intmax_t)$/.test(s.integerType ?? "")
  );
  if (wide.length !== 1) return;
  const offset = slots.indexOf(wide[0]);
  const first = format + 1 + offset;
  if (
    first > 2 ||
    first === 1 && containsObservableEffect(args[1], () => false, true)
  ) return;
  // A format-looking string alone is not a prototype. For a stripped
  // wrapper require a contiguous incoming register save and a paired load
  // reaching this call without any intervening register redefinition.
  if (!family) {
    if (offset + 1 === slots.length) return;
    const push = host.getOpsAt?.(entry, 1)[0];
    const saved = push?.opex?.operands;
    if (
      push?.addr !== entry || push.type !== "push" ||
      push.cond && push.cond !== "al" || !saved ||
      (saved.length !== 4 && saved.length !== 3) ||
      !saved.every((a, i) =>
        a.type === "reg" && a.value === "r" + (4 - saved.length + i)
      )
    ) return;
    const local = localRegion(insts, index, blocks);
    let loaded = false;
    for (let i = index - 1; i >= 0; --i) {
      const inst = insts[i];
      if (!local(inst) || inst.isCall()) return;
      if (!someRegisterWrite(inst, (name) => name === "r2" || name === "r3")) {
        continue;
      }
      const [a, b] = inst.operands;
      loaded = inst.mnemonic === "ldrd" && !inst.esil?.includes("?{") &&
        (!inst.condCode || inst.condCode === "al") && !inst.unlifted?.length &&
        a instanceof IRRegister && a.name === "r2" &&
        b instanceof IRRegister && b.name === "r3" &&
        someRegisterWrite(inst, (n) => n === "r2") &&
        someRegisterWrite(inst, (n) => n === "r3");
      break;
    }
    if (!loaded) return;
  }
  const order = host.getByteOrder?.();
  if (
    !order || args.slice(2).some((a) =>
      !(a instanceof VarRefExpr ||
        a instanceof ConstExpr &&
          (typeof a.value === "number" || typeof a.value === "bigint"))
    )
  ) return;
  const [lo, hi] = order === "little" ? [args[2], args[3]] : [args[3], args[2]];
  return {
    first,
    value: join([call.addr, call.endAddr], lo, hi, wide[0].integerType!),
    stackWords: slots.length - offset - 1,
  };
}
