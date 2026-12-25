import { walkAst } from "../ast/AstTraversal.ts";
import { swiftSourceType } from "./SwiftTypes.ts";
import {
  AssignmentNode,
  BlockNode,
  CallExpr,
  CastExpr,
  type ExprNode,
  ReturnNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  type IRBasicBlock,
  IRConstant,
  type IRFunction,
  type IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  TypeInfo,
} from "../ir/IR.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import type { CPlusPlusClassFact } from "./CPlusPlusTypes.ts";
import { type SwiftSymbolInfo, swiftSymbolInfo } from "./SwiftDemangler.ts";
import { type SwiftDirectValue, swiftDirectValue } from "./SwiftDirect.ts";
import {
  assembleSwiftValue,
  swiftDirectScalar,
  swiftEntryValues,
  transferSwiftRegisters,
} from "./SwiftDirectResults.ts";

type Symbols = Pick<
  Radare2Interface,
  "getFunctionSignature" | "getMangledNames" | "getMangledName"
>;

export function swiftDirectTarget(
  fn: IRFunction,
  i: IRInstruction,
  symbols: Symbols,
) {
  const addr = i.isCall() && i.mnemonic === "bl"
    ? i.callTargetAddr
    : i.opcode === IROpcode.Jmp && i.mnemonic === "b"
    ? i.jump
    : undefined;
  if (
    addr === undefined || fn.basicBlocks.has(addr) || i.conditionalCall ||
    (symbols.getMangledNames?.(addr)?.length ?? 0) > 1
  ) return;
  const info = swiftSymbolInfo(symbols.getMangledName?.(addr));
  if (
    !info?.result || info.kind !== "function" || info.path.length !== 2 ||
    info.owner || info.throws || info.isAsync || info.wrappers.length ||
    info.params.length !== info.abiParams.length ||
    symbols.getFunctionSignature?.(addr)?.reflowExactSignature
  ) return;
  return { addr, info };
}

export function swiftDirectCall(
  inst: IRInstruction,
  callee: { addr: number; info: SwiftSymbolInfo },
  args: ExprNode[],
  type: TypeInfo,
) {
  const expr = new CallExpr(
    [inst.addr, inst.endAddr],
    callee.info.path.join("."),
    args,
    type,
  );
  expr.targetAddr = callee.addr;
  expr.argumentLabels = callee.info.labels.map((l) => l ?? "_");
  return expr;
}

/** Keep a tail return bound to its destination overload. In particular
 * display(Double) must call display(Int), even for an untyped zero. */
export function bindSwiftTailOverloads(
  body: BlockNode,
  fn: IRFunction,
  info: SwiftSymbolInfo,
  symbols: Symbols,
) {
  if (info.owner || info.path.length !== 2 || info.params.length !== 1) return;
  const exits = new Map<number, IRInstruction>();
  for (const block of fn.basicBlocks.values()) {
    const exit = block.instructions.at(-1);
    if (
      !block.successors.size && exit?.mnemonic === "b" &&
      exit.jump !== undefined
    ) exits.set(exit.addr, exit);
  }
  if (!exits.size) return;
  walkAst(body, (node) => {
    if (!(node instanceof ReturnNode && node.expr instanceof CallExpr)) return;
    const call = node.expr, exit = exits.get(call.addrRange[0]);
    if (
      call.callee || call.args.length !== 1 || !exit ||
      exit.jump !== call.targetAddr
    ) return;
    const target = swiftDirectTarget(fn, exit, symbols)?.info;
    if (
      !target || target.path.join(".") !== info.path.join(".") ||
      target.result !== info.result || target.params.length !== 1
    ) return;
    const type = target.params[0], arg = call.args[0];
    if (type === info.params[0] || !/^(?:Int|UInt)$/.test(type)) return;
    const value = arg instanceof CastExpr && !arg.registerTruncation &&
        swiftSourceType(arg.toType) === type + "64"
      ? arg.expr
      : swiftDirectScalar(arg, type);
    if (!value) return;
    call.args[0] = new CastExpr(arg.addrRange, new TypeInfo(type, 64), value);
    call.func = target.path.join(".");
    call.argumentLabels = target.labels.map((l) => l ?? "_");
  });
}

// These operations leave both Swift argument/result banks untouched.
// The normal frame handling still sees them.
function frame(i: IRInstruction): boolean {
  const [a, b, m] = i.operands;
  if (
    !(a instanceof IRRegister && b instanceof IRRegister) ||
    !["fp", "x29"].includes(a.name)
  ) return false;
  if (i.mnemonic === "mov") return b.name === "sp";
  return ["ldp", "stp"].includes(i.mnemonic ?? "") &&
    ["lr", "x30"].includes(b.name) &&
    m instanceof IRMemoryRef && m.base?.name === "sp" && !m.index;
}

function forwardsInputs(fn: IRFunction, block: IRBasicBlock) {
  const seen = new Set<IRBasicBlock>();
  while (block.addr !== fn.addr) {
    if (block.predecessors.size !== 1 || seen.has(block)) return false;
    seen.add(block);
    block = [...block.predecessors][0];
    if (
      !block.instructions.every((i) =>
        !i.unlifted?.length &&
        (i.isJump() || i.mnemonic === "cmp" || frame(i))
      )
    ) return false;
  }
  return !block.predecessors.size;
}

// A producer is indivisible. A second call or a write after it invalidates
// the proof, even when the first register alone still looks correct.
function incoming(
  fn: IRFunction,
  info: SwiftSymbolInfo,
  symbols: Symbols,
  block: IRBasicBlock,
  setup: IRInstruction[],
  layout: SwiftDirectValue,
) {
  const values = forwardsInputs(fn, block)
    ? swiftEntryValues(fn, info)
    : new Map<string, ExprNode>();
  const producer = setup.at(-1);
  if (!producer) return;
  if (!producer.isCall() && !producer.isJump()) {
    if (!transferSwiftRegisters(values, setup)) return;
    return assembleSwiftValue(layout, values, [
      setup[0].addr,
      producer.endAddr,
    ]);
  }
  const callee = swiftDirectTarget(fn, producer, symbols);
  if (
    !callee || callee.info.result !== layout.type ||
    callee.info.path[0] !== info.path[0] ||
    !transferSwiftRegisters(values, setup.slice(0, -1))
  ) return;
  const args: ExprNode[] = [];
  let x = 0, d = 0;
  for (const type of callee.info.params) {
    if (!/^(?:U?Int(?:64)?|Double)$/.test(type)) return;
    const value = swiftDirectScalar(
      values.get(type === "Double" ? "d" + d++ : "x" + x++),
      type,
    );
    if (!value) return;
    args.push(value);
  }
  return swiftDirectCall(
    producer,
    callee,
    args,
    new TypeInfo(layout.type, layout.fields.length * 64 + (layout.tag ? 8 : 0)),
  );
}

// Every incoming edge must define the entire value. Assign it in the
// producing block so a call cannot move across a branch or be evaluated
// once per field. Leave the actual control transfers in the CFG.
function mergeIncoming(
  fn: IRFunction,
  info: SwiftSymbolInfo,
  symbols: Symbols,
  join: IRBasicBlock,
  layout: SwiftDirectValue,
  edits: (() => void)[],
) {
  if (join.addr === fn.addr || !join.predecessors.size) return;
  const name = "result_" + join.addr.toString(16);
  if ([...fn.args, ...fn.locals].some((v) => v.name === name)) return;
  const type = new TypeInfo(
    layout.type,
    layout.fields.length * 64 + (layout.tag ? 8 : 0),
  );
  const seen = new Set([join]);
  const work = [join];
  while (work.length) {
    const next = work.pop()!;
    for (const pred of next.predecessors) {
      if (
        seen.has(pred) || pred.successors.size !== 1 || pred.switchOp ||
        pred.instructions.some((i) =>
          i.sourceReturn || i.sourceStatement || i.unlifted?.length
        )
      ) return;
      seen.add(pred);
      const setup = pred.instructions.filter((i) => !frame(i));
      const branch = setup.at(-1);
      if (branch?.isJump()) {
        if (
          branch.opcode !== IROpcode.Jmp || branch.mnemonic !== "b" ||
          branch.jump !== next.addr
        ) return;
        setup.pop();
      }
      const last = setup.at(-1);
      if (!last) {
        if (pred.addr === fn.addr || !pred.predecessors.size) return;
        work.push(pred);
        continue;
      }
      const value = incoming(fn, info, symbols, pred, setup, layout);
      if (!value) return;
      edits.push(() => {
        for (const i of setup.slice(0, -1)) {
          i.sourceStatement = new BlockNode([i.addr, i.endAddr]);
        }
        last.sourceStatement = new AssignmentNode(
          [last.addr, last.endAddr],
          new VarRefExpr([last.addr, last.endAddr], name, type),
          value,
        );
      });
    }
  }
  edits.push(() =>
    fn.locals.push({ name, type, synthetic: true, sourceValue: true })
  );
  return new VarRefExpr([join.addr, join.endAddr], name, type);
}

// Commit the rewrite only after every exit has a complete value. A tail
// branch and a bl followed by the epilogue have the same source return.
export function recoverSwiftDirectCalls(
  fn: IRFunction,
  info: SwiftSymbolInfo,
  symbols: Symbols,
  facts: readonly CPlusPlusClassFact[],
  result?: SwiftDirectValue,
): boolean {
  if (
    info.owner || !info.result || info.isAsync || info.throws ||
    info.wrappers.length || info.kind !== "function"
  ) return false;
  const edits: (() => void)[] = [];
  for (const block of fn.basicBlocks.values()) {
    if (block.successors.size) continue;
    if (
      block.instructions.some((i) =>
        i.sourceReturn || i.sourceStatement || i.unlifted?.length
      )
    ) return false;
    const setup = block.instructions.filter((i) => !frame(i));
    const exit = setup.pop();
    if (!exit) return false;
    const consumer = exit.isReturn() ? setup.at(-1) : exit;
    const callee = consumer && swiftDirectTarget(fn, consumer, symbols);
    const param = callee && callee.info.params.length === 1 &&
        callee.info.result === info.result &&
        callee.info.path[0] === info.path[0]
      ? swiftDirectValue(
        callee.info.params[0],
        info.path[0],
        facts,
        fn.callingConvention,
      )
      : undefined;
    if (param && consumer !== exit) setup.pop();
    const layout = param ?? result;
    if (!layout || layout.fields.length < 2) {
      return false;
    }
    // A one-bit optional tag can be normalized after a call or before
    // forwarding. Still require a complete producer for the unmasked value.
    const last = setup.at(-1);
    const [dst, src, mask] = last?.operands ?? [];
    const masked = layout.tag && last?.mnemonic === "and" &&
      last.operands.length === 3 && dst instanceof IRRegister &&
      src instanceof IRRegister && dst.name === src.name &&
      dst.name === layout.tag.replace(/^x/, "w") &&
      mask instanceof IRConstant && Number(mask.value) === 1;
    const forwardsTag = masked && param && block.instructions.length === 2 &&
      block.instructions[0] === last;
    if (fn.attributes.thunk || forwardsTag) {
      // Require a direct branch with matching signatures. A thunk
      // attribute alone also covers adjusting wrappers.
      if (
        !callee || fn.basicBlocks.size !== 1 ||
        (!forwardsTag && block.instructions.length !== 1) ||
        exit.opcode !== IROpcode.Jmp ||
        !(exit.operands[0] instanceof IRConstant) ||
        Number(exit.operands[0].value) !== callee.addr ||
        ((fn.attributes.thunk || fn.summary?.forwardTarget) &&
          fn.summary?.forwardTarget?.address !== callee.addr) ||
        fn.summary?.variadic ||
        callee.info.result !== info.result ||
        callee.info.params.length !== info.params.length ||
        !info.params.every((t, i) => callee.info.params[i] === t)
      ) return false;
      const range: [number, number] = [exit.addr, exit.endAddr];
      let value: ExprNode | undefined;
      if (param) {
        if (
          !param.tag || fn.args.length !== param.fields.length + 1 ||
          !param.fields.every((field, i) =>
            fn.args[i].ref === field.register
          ) ||
          fn.args.at(-1)?.ref !== param.tag
        ) return false;
        const arg = new VarRefExpr(
          range,
          param.fields[0].register,
          new TypeInfo(param.type, param.fields.length * 64 + 8),
        );
        value = swiftDirectCall(
          exit,
          callee,
          [arg],
          new TypeInfo(info.result, 64),
        );
      } else {
        value = incoming(fn, info, symbols, block, [exit], layout);
      }
      if (!value) return false;
      if (forwardsTag) {
        last.sourceStatement = new BlockNode([last.addr, last.endAddr]);
        last.forwardsEntryArguments = true;
      }
      exit.forwardsEntryArguments = true;
      exit.sourceStatement = new ReturnNode(range, value);
      return true;
    }
    if (!param && !exit.isReturn()) return false;
    const inputs = masked ? setup.slice(0, -1) : setup;
    const value = inputs.length
      ? incoming(fn, info, symbols, block, inputs, layout)
      : mergeIncoming(fn, info, symbols, block, layout, edits);
    if (!value) {
      fn.diagnostics.push(
        `/* reflow: incomplete Swift value ${layout.type} at 0x${
          exit.addr.toString(16)
        } */`,
      );
      return false;
    }
    const returned = param && callee && consumer
      ? swiftDirectCall(
        consumer,
        callee,
        [value],
        new TypeInfo(info.result, 64),
      )
      : value;
    edits.push(() => {
      for (const i of setup) {
        i.sourceStatement = new BlockNode([i.addr, i.endAddr]);
      }
      if (param && consumer && consumer !== exit) {
        consumer.sourceStatement = new BlockNode([
          consumer.addr,
          consumer.endAddr,
        ]);
      }
      if (exit.isReturn()) exit.sourceReturn = returned;
      else {
        exit.sourceStatement = new ReturnNode(
          [exit.addr, exit.endAddr],
          returned,
        );
      }
    });
  }
  for (const edit of edits) edit();
  return edits.length > 0;
}
