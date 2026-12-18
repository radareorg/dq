import { conditionCodeToOperator } from "../arch/Instructions.ts";
import {
  type AddrRange,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  type ExprNode,
  type FunctionNode,
  IfNode,
  ReturnNode,
  type SwiftCasePattern,
  SwitchCase,
  SwitchNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { variableReadNames } from "../ast/AstTraversal.ts";
import { invertCondition } from "../ast/Condition.ts";
import {
  instructionHasStateBarrier,
  type IRBasicBlock,
  IRConstant,
  type IRFunction,
  type IRInstruction,
  IROpcode,
  IRRegister,
  TypeInfo,
} from "../ir/IR.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import type { CPlusPlusClassFact } from "./CPlusPlusTypes.ts";
import type { SwiftSymbolInfo } from "./SwiftDemangler.ts";
import { swiftDirectCall, swiftDirectTarget } from "./SwiftDirectCalls.ts";
import {
  swiftDirectScalar,
  transferSwiftRegisters,
} from "./SwiftDirectResults.ts";
import { type PayloadArm, swiftPayloadLayout } from "./SwiftPayloadLayout.ts";

type Host = Pick<
  Radare2Interface,
  "getFunctionSignature" | "getMangledNames" | "getMangledName" | "readHex"
>;
type Values = Map<string, ExprNode>;
interface Exit {
  result: ReturnNode;
  guard?: ExprNode;
}

const int = new TypeInfo("Int", 64);
const full = (name: string) => name.replace(/^w/, "x");

function terminal(
  fn: IRFunction,
  i: IRInstruction,
  values: Values,
  module: string,
  host: Host,
) {
  if (i.isReturn() && i.mnemonic === "ret" && !i.operands.length) {
    return swiftDirectScalar(values.get("x0"), "Int");
  }
  if (i.opcode !== IROpcode.Jmp || i.mnemonic !== "b") return;
  const target = swiftDirectTarget(fn, i, host);
  if (
    !target || target.info.path[0] !== module ||
    target.info.resultNominal?.name !== "Swift.Int" ||
    /^(?:input|value[1-3]?)$/.test(target.info.path[1]) ||
    target.info.params.length > 8 ||
    !target.info.params.every((_, j) =>
      target.info.paramNominals?.[j]?.name === "Swift.Int"
    )
  ) return;
  const args: ExprNode[] = [];
  for (const [j] of target.info.params.entries()) {
    const value = swiftDirectScalar(values.get("x" + j), "Int");
    if (!value) return;
    args.push(value);
  }
  return swiftDirectCall(i, target, args, int);
}

// Only the low byte of the incoming tag is defined. A bit test can use
// it directly, but a full comparison needs an explicit zero extension.
function predicate(
  branch: IRInstruction,
  compare: IRInstruction | undefined,
  tags: Set<string>,
  raw: string | undefined,
  arm: PayloadArm,
  values: Values,
) {
  const code = branch.mnemonic ?? "";
  const [reg, bit] = branch.operands;
  if (
    (code === "tbz" || code === "tbnz") && reg instanceof IRRegister &&
    bit instanceof IRConstant &&
    (full(reg.name) === raw || tags.has(full(reg.name)))
  ) {
    const n = Number(bit.value);
    if (!Number.isInteger(n) || n < 0 || n >= 8 || !(arm.mask & (1 << n))) {
      return;
    }
    return !!(arm.tag & (1 << n)) === (code === "tbnz");
  }
  if (!compare || !/^b(eq|ne|lt|le|gt|ge)$/.test(code)) return;
  const [a, b] = compare.operands;
  if (!(a instanceof IRRegister)) return;
  const limit = compare.mnemonic === "ands"
    ? 0
    : b instanceof IRConstant
    ? Number(b.value)
    : NaN;
  if (!Number.isSafeInteger(limit)) return;
  const op = conditionCodeToOperator(code);
  if (!op) return;
  if (tags.has(full(a.name)) && arm.mask === 255) {
    switch (op) {
      case "==":
        return arm.tag === limit;
      case "!=":
        return arm.tag !== limit;
      case "<":
        return arm.tag < limit;
      case "<=":
        return arm.tag <= limit;
      case ">":
        return arm.tag > limit;
      case ">=":
        return arm.tag >= limit;
    }
  }
  const value = values.get(a.name);
  if (value instanceof VarRefExpr && /^x\d+$/.test(a.name)) {
    const range: AddrRange = [compare.addr, branch.endAddr];
    return new BinaryExpr(range, op, value, new ConstExpr(range, limit));
  }
}

// Follow a single case from the entry. Only its payload words exist on
// this path. A guard may split it into two terminal paths, in source order.
function trace(
  fn: IRFunction,
  module: string,
  host: Host,
  words: number,
  arm: PayloadArm,
  reached: Set<IRBasicBlock>,
  tested: Map<IRInstruction, number>,
) {
  const initial: Values = new Map();
  arm.bindings.forEach((name, i) =>
    initial.set("x" + i, new VarRefExpr([fn.addr, fn.addr], name, int))
  );
  const seen = new Set<IRBasicBlock>();
  function visit(
    block: IRBasicBlock,
    values: Values,
    tags: Set<string>,
    raw?: string,
    guarded = false,
  ): Exit[] | undefined {
    if (seen.has(block) || block.switchOp || !block.instructions.length) return;
    seen.add(block);
    reached.add(block);
    const last = block.instructions.at(-1)!;
    let compare: IRInstruction | undefined;
    for (const i of block.instructions.slice(0, -1)) {
      const [a, b, c] = i.operands;
      if (!(a instanceof IRRegister)) return;
      if (
        i.mnemonic === "cmp" && i.operands.length === 2 &&
        b instanceof IRConstant
      ) {
        compare = i;
        continue;
      }
      compare = undefined;
      const dst = full(a.name);
      if (
        (i.mnemonic === "and" || i.mnemonic === "ands") &&
        i.operands.length === 3 &&
        b instanceof IRRegister && full(b.name) === raw &&
        c instanceof IRConstant &&
        Number(c.value) === 255 && /^x\d+$/.test(dst)
      ) {
        tags.add(dst);
        values.delete(dst);
        if (i.mnemonic === "ands") compare = i;
      } else {
        if (
          i.mnemonic !== "mov" || !/^x\d+$/.test(dst) ||
          !transferSwiftRegisters(values, [i])
        ) return;
        tags.delete(dst);
      }
      if (raw === dst) raw = undefined;
    }
    const successor = (addr?: number) =>
      [...block.successors].find((b) => b.addr === addr);
    if (last.opcode === IROpcode.CJmp) {
      const yes = successor(last.jump), no = successor(last.fail);
      if (!yes || !no || yes === no || block.successors.size !== 2) return;
      const test = predicate(last, compare, tags, raw, arm, values);
      if (test === undefined) return;
      if (typeof test === "boolean") {
        tested.set(last, (tested.get(last) ?? 0) | (test ? 1 : 2));
        return visit(test ? yes : no, values, tags, raw, guarded);
      }
      if (guarded || !tested.size) return;
      const guard = invertCondition(test);
      const hit = visit(no, new Map(values), new Set(tags), raw, true);
      const miss = visit(yes, values, tags, raw, true);
      if (!guard || hit?.length !== 1 || miss?.length !== 1) return;
      return [{ ...hit[0], guard }, miss[0]];
    }
    if (block.successors.size) {
      const next = successor(last.jump);
      if (
        block.successors.size !== 1 || !next || last.mnemonic !== "b" ||
        last.opcode !== IROpcode.Jmp
      ) return;
      return visit(next, values, tags, raw, guarded);
    }
    const expr = terminal(fn, last, values, module, host);
    if (expr) {
      return [{ result: new ReturnNode([last.addr, last.endAddr], expr) }];
    }
  }
  return visit(fn.entryBlock, initial, new Set(), "x" + words);
}

function bind(pattern: SwiftCasePattern, reads: Set<string>): SwiftCasePattern {
  const fields = pattern.fields.map(({ label, value }) => ({
    label,
    value: typeof value === "string"
      ? reads.has(value) ? value : "_"
      : bind(value, reads),
  }));
  return {
    name: pattern.name,
    fields: fields.every((f) => f.value === "_") ? [] : fields,
  };
}

export function recoverSwiftPayloadSwitch(
  ast: FunctionNode,
  fn: IRFunction,
  info: SwiftSymbolInfo,
  host: Host,
  facts: readonly CPlusPlusClassFact[],
): boolean {
  const type = info.paramNominals?.[0];
  const cc = fn.callingConvention;
  if (
    info.owner || info.kind !== "function" || info.path.length !== 2 ||
    info.isAsync || info.throws ||
    info.wrappers.length || info.resultNominal?.name !== "Swift.Int" ||
    info.params.length !== 1 ||
    info.abiParams.length !== 1 || info.abiParams[0] !== 0 || !type ||
    !(type.kind === "Enum" &&
        type.name === info.path[0] + "." + info.params[0] ||
      type.kind === "BoundGenericEnum" && type.name === "Swift.Int?") ||
    cc?.name !== "swift" || cc.ret !== "x0" ||
    fn.entryBlock?.addr !== fn.addr || fn.basicBlocks.size > 64 ||
    fn.exceptionHandlers.length || fn.diagnostics.length || !host.readHex
  ) return false;
  const layout = swiftPayloadLayout(
    type.name,
    facts,
    (addr, size) => host.readHex!(addr, size),
  );
  if (!layout) return false;
  for (let i = 0; i <= layout.words; i++) {
    if (cc.args[i] !== "x" + i) return false;
  }
  for (const block of fn.basicBlocks.values()) {
    if (
      block.instructions.some((i, index) =>
        i.addr !== block.addr + 4 * index || i.endAddr !== i.addr + 4 ||
        i.unlifted?.length || i.sourceStatement || i.sourceReturn ||
        i.sourceCondition ||
        i.opex?.operands?.some((o) => o.shift) || instructionHasStateBarrier(i)
      )
    ) return false;
  }
  const reached = new Set<IRBasicBlock>();
  const tested = new Map<IRInstruction, number>();
  const cases: SwitchCase[] = [];
  for (const arm of layout.arms) {
    const paths = trace(
      fn,
      info.path[0],
      host,
      layout.words,
      arm,
      reached,
      tested,
    );
    if (!paths) return false;
    for (const { result, guard } of paths) {
      const range = result.addrRange;
      const item = new SwitchCase(
        range,
        "." + arm.pattern.name,
        new BlockNode(range, [result]),
      );
      item.swiftPattern = bind(
        arm.pattern,
        variableReadNames(guard ? [guard, result] : [result]),
      );
      item.whereCondition = guard;
      item.tagValue = arm.tag;
      cases.push(item);
    }
  }
  if (
    reached.size !== fn.basicBlocks.size || !tested.size ||
    [...tested.values()].some((mask) => mask !== 3)
  ) return false;
  const range = ast.body.addrRange;
  const argType = new TypeInfo(info.params[0], layout.words * 64 + 8);
  const selector = new VarRefExpr(range, "input", argType);
  ast.signature.parameters = [{
    name: "input",
    label: info.labels[0],
    storage: "x0",
    type: argType as any,
  }];
  ast.signature.returnType = int as any;
  if (
    cases.length === 2 &&
    cases.filter((c) => c.swiftPattern!.fields.length).length === 1
  ) {
    const [hit, miss] = cases[0].swiftPattern!.fields.length
      ? cases
      : [cases[1], cases[0]];
    const branch = new IfNode(range, selector, hit.body);
    branch.swiftPattern = hit.swiftPattern;
    ast.body.statements = [branch, ...miss.body.statements];
  } else {
    const sw = new SwitchNode(range, selector, cases);
    sw.exhaustive = true;
    ast.body.statements = [sw];
  }
  return true;
}
