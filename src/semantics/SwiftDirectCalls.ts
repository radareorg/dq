import {
  BlockNode,
  CallExpr,
  ConstExpr,
  type ExprNode,
  ReturnNode,
} from "../ast/HighLevelAST.ts";
import {
  type IRBasicBlock,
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
  swiftEntryValues,
  transferSwiftRegisters,
} from "./SwiftDirectResults.ts";

type Symbols = Pick<
  Radare2Interface,
  "getFunctionSignature" | "getMangledNames" | "getMangledName"
>;

function target(fn: IRFunction, i: IRInstruction, symbols: Symbols) {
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

function call(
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
  if (!producer.isCall()) {
    if (!transferSwiftRegisters(values, setup)) return;
    return assembleSwiftValue(layout, values, [
      setup[0].addr,
      producer.endAddr,
    ]);
  }
  const callee = target(fn, producer, symbols);
  if (
    !callee || callee.info.result !== layout.type ||
    callee.info.path[0] !== info.path[0] ||
    !transferSwiftRegisters(values, setup.slice(0, -1))
  ) return;
  const args: ExprNode[] = [];
  let x = 0, d = 0;
  for (const type of callee.info.params) {
    if (!/^(?:U?Int(?:64)?|Double)$/.test(type)) return;
    const value = values.get(type === "Double" ? "d" + d++ : "x" + x++);
    if (
      !value || value.typeInfo?.name !== type &&
        !(value instanceof ConstExpr && value.value === 0)
    ) return;
    args.push(value);
  }
  return call(
    producer,
    callee,
    args,
    new TypeInfo(layout.type, layout.fields.length * 64 + (layout.tag ? 8 : 0)),
  );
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
    const callee = consumer && target(fn, consumer, symbols);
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
    if (!layout || layout.fields.length < 2 || (!param && !exit.isReturn())) {
      return false;
    }
    const value = incoming(fn, info, symbols, block, setup, layout);
    if (!value) return false;
    const returned = param && callee && consumer
      ? call(consumer, callee, [value], new TypeInfo(info.result, 64))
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
