import { PayloadRegisters } from "./SwiftPayloadValues.ts";
import {
  BlockNode,
  ConstExpr,
  type ExprNode,
  type FunctionNode,
  IfNode,
  ReturnNode,
  type SwiftCasePattern,
  type SwiftPatternField,
  SwitchCase,
  SwitchNode,
  type VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { variableReadNames } from "../ast/AstTraversal.ts";
import { invertCondition } from "../ast/Condition.ts";
import {
  instructionHasStateBarrier,
  type IRBasicBlock,
  type IRFunction,
  type IRInstruction,
  IROpcode,
  TypeInfo,
} from "../ir/IR.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import type { CPlusPlusClassFact } from "./CPlusPlusTypes.ts";
import type { SwiftSymbolInfo } from "./SwiftDemangler.ts";
import { swiftDirectCall, swiftDirectTarget } from "./SwiftDirectCalls.ts";
import { swiftDirectScalar } from "./SwiftDirectResults.ts";
import { type PayloadArm, swiftPayloadLayout } from "./SwiftPayloadLayout.ts";
import { traceSwiftBox } from "./SwiftRecursiveSwitch.ts";

type Host = Pick<
  Radare2Interface,
  | "getFunctionSignature"
  | "getMangledNames"
  | "getMangledName"
  | "readHex"
  | "readReadOnlyBytes"
>;
type Values = Map<string, ExprNode>;
interface Exit {
  result: ReturnNode;
  guard?: ExprNode;
  setup?: VariableDeclNode[];
}

const int = new TypeInfo("Int", 64);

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
  const target = swiftDirectTarget(fn, i, host);
  if (
    !target || target.info.path[0] !== module ||
    target.info.resultNominal?.name !== "Swift.Int" ||
    /^(?:input|value[1-3]?|child[12]?|part\d+)$/.test(target.info.path[1]) ||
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

// Follow a single case from the entry. Only its payload words exist on
// this path. Each guard must finish one arm and leave the other path to
// try the remaining guards. Two paths may share a return with different
// incoming values, so track cycles per path and bound total exploration.
function trace(
  fn: IRFunction,
  module: string,
  host: Host,
  words: number,
  arm: PayloadArm,
  reached: Set<IRBasicBlock>,
  tested: Map<IRInstruction, number>,
  tables: Map<number, DataView>,
) {
  let budget = 128;
  function visit(
    block: IRBasicBlock,
    state: PayloadRegisters,
    seen = new Set<IRBasicBlock>(),
  ): Exit[] | undefined {
    if (
      --budget < 0 || seen.has(block) || block.switchOp ||
      !block.instructions.length
    ) return;
    seen.add(block);
    reached.add(block);
    const last = block.instructions.at(-1)!;
    const transfer = last.isJump() || last.isReturn();
    const setup = transfer
      ? block.instructions.slice(0, -1)
      : block.instructions;
    if (state.empty && setup[0]?.mnemonic === "adrp") {
      const exit = transfer ? block : [...block.successors][0];
      if (
        !transfer &&
        (block.successors.size !== 1 || exit.addr !== last.endAddr ||
          exit.instructions.length !== 1 || exit.switchOp)
      ) return;
      const ret = exit.instructions.at(-1)!;
      if (
        !ret.isReturn() || ret.mnemonic !== "ret" || ret.operands.length ||
        exit.successors.size
      ) return;
      const value = state.empty.lookup(setup, host, tables);
      if (value === undefined) return;
      reached.add(exit);
      const range: [number, number] = [block.addr, ret.endAddr];
      return [{
        result: new ReturnNode(range, new ConstExpr(range, value, int)),
      }];
    }
    for (const i of setup) {
      if (!state.step(i)) return;
    }
    const successor = (addr?: number) =>
      [...block.successors].find((b) => b.addr === addr);
    if (!transfer) {
      const next = successor(last.endAddr);
      if (next && block.successors.size === 1) {
        return visit(next, state, seen);
      }
      return;
    }
    if (last.opcode === IROpcode.CJmp) {
      const yes = successor(last.jump), no = successor(last.fail);
      if (!yes || !no || yes === no || block.successors.size !== 2) return;
      const test = state.test(last);
      if (test === undefined) return;
      if (typeof test === "boolean") {
        return visit(test ? yes : no, state, seen);
      }
      if (!tested.size || state.empty) return;
      const fall = visit(no, state.fork(), new Set(seen));
      const taken = visit(yes, state, seen);
      if (!fall || !taken) return;
      if (fall.length === 1) {
        const guard = invertCondition(test);
        if (guard) return [{ ...fall[0], guard }, ...taken];
      }
      if (taken.length === 1) return [{ ...taken[0], guard: test }, ...fall];
      return;
    }
    if (block.successors.size) {
      const next = successor(last.jump);
      if (
        block.successors.size !== 1 || !next || last.mnemonic !== "b" ||
        last.opcode !== IROpcode.Jmp
      ) return;
      return visit(next, state, seen);
    }
    if (state.empty && !state.empty.used) return;
    const expr = terminal(fn, last, state.values, module, host);
    if (expr) {
      return [{ result: new ReturnNode([last.addr, last.endAddr], expr) }];
    }
  }
  return visit(
    fn.entryBlock,
    PayloadRegisters.entry(arm, words, fn.addr, tested),
  );
}

function bind(pattern: SwiftCasePattern, reads: Set<string>): SwiftCasePattern {
  function field({ label, value }: SwiftPatternField): SwiftPatternField {
    if (typeof value === "string") {
      return { label, value: reads.has(value) ? value : "_" };
    }
    if ("tuple" in value) {
      return { label, value: { tuple: value.tuple.map(field) } };
    }
    return { label, value: bind(value, reads) };
  }
  const fields = pattern.fields.map(field);
  return {
    name: pattern.name,
    fields: fields.every((f) => f.value === "_") ? [] : fields,
  };
}

export function recoverSwiftPayloadSwitch(
  fn: IRFunction,
  info: SwiftSymbolInfo,
  host: Host,
  facts: readonly CPlusPlusClassFact[],
): ((ast: FunctionNode) => void) | undefined {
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
  ) return;
  const layout = swiftPayloadLayout(
    type.name,
    facts,
    (addr, size) => host.readHex!(addr, size),
  );
  if (!layout) return;
  const packed = layout.boxMode === "packed";
  for (let i = 0; i <= (packed ? 0 : layout.words); i++) {
    if (cc.args[i] !== "x" + i) return;
  }
  for (const block of fn.basicBlocks.values()) {
    if (
      block.instructions.some((i, index) =>
        i.addr !== block.addr + 4 * index || i.endAddr !== i.addr + 4 ||
        i.unlifted?.length || i.sourceStatement || i.sourceReturn ||
        i.sourceCondition ||
        i.mnemonic !== "ldr" && i.opex?.operands?.some((o) => o.shift) ||
        instructionHasStateBarrier(i)
      )
    ) return;
  }
  const reached = new Set<IRBasicBlock>();
  const tested = new Map<IRInstruction, number>();
  const tables = new Map<number, DataView>();
  const cases: SwitchCase[] = [];
  for (const arm of layout.arms) {
    const paths: Exit[] | undefined = layout.boxMode
      ? traceSwiftBox(
        fn,
        info,
        layout,
        arm,
        reached,
        tested,
        (i, values) => terminal(fn, i, values, info.path[0], host),
      )
      : trace(
        fn,
        info.path[0],
        host,
        layout.words,
        arm,
        reached,
        tested,
        tables,
      );
    if (!paths) {
      if (layout.boxMode && tested.size) {
        fn.diagnostics.push(
          `/* reflow: incomplete Swift box projection at 0x${
            fn.addr.toString(16)
          } */`,
        );
      }
      if (arm.empty && tested.size) {
        fn.diagnostics.push(
          `/* reflow: unknown Swift empty-case discriminator at 0x${
            fn.addr.toString(16)
          } */`,
        );
      }
      return;
    }
    for (const { result, guard, setup = [] } of paths) {
      const range = result.addrRange;
      const statements = [...setup, result];
      const item = new SwitchCase(
        range,
        "." + arm.pattern.name,
        new BlockNode(range, statements),
      );
      item.swiftPattern = bind(
        arm.pattern,
        variableReadNames(guard ? [guard, ...statements] : statements),
      );
      item.whereCondition = guard;
      item.tagValue = arm.tag;
      item.emptyIndex = arm.empty?.index;
      cases.push(item);
    }
  }
  if (
    reached.size !== fn.basicBlocks.size || !tested.size ||
    [...tested.values()].some((mask) => mask !== 3)
  ) return;
  return (ast) => {
    const range = ast.body.addrRange;
    const argType = new TypeInfo(
      info.params[0],
      packed ? 64 : layout.words * 64 + 8,
    );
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
  };
}
