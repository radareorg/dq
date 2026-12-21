import {
  conditionCodeToOperator,
  zeroBranchOperator,
} from "../arch/Instructions.ts";
import { invertComparisonOperator } from "../ast/Condition.ts";
import { transferStackWord } from "./StackWord.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  ReturnNode,
  TupleAssignmentNode,
  TupleExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import type {
  BasicBlockInfo,
  FunctionCFG,
  InstructionInfo,
} from "../r2/RadareInterface.ts";
import type { GoFunctionFact } from "./Go.ts";
import { GoKind, type GoSignature, type GoType } from "./GoMetadata.ts";
import { goIdentifier } from "./GoTypes.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { TypeInfo } from "../ir/Operands.ts";

export type GoBuiltin =
  | "append"
  | { kind: "filter"; comparison: BinaryOperator; limit: number }
  | "make"
  | "__go_reslice"
  | "len"
  | "cap"
  | "close"
  | "send"
  | "receive"
  | "offer"
  | "tryReceive"
  | "lookup"
  | "mapSet"
  | "mapIncrement"
  | "mapRangeIncrement"
  | "delete"
  | "clear";

function sameType(a?: GoType, b?: GoType) {
  return !!a && !!b && a.kind === b.kind && a.name === b.name &&
    a.size === b.size;
}

function word(type?: GoType) {
  return type?.size === 8 && type.kind >= GoKind.Int &&
    type.kind <= GoKind.Uintptr;
}

const code = (i: InstructionInfo) => i.opcode ?? "";
const meaningful = (i: InstructionInfo) => !/^nop\b/.test(code(i));

/** Check both ends of a small ABIInternal frame after the stack retry has been removed. */
function frame(ops: string[]) {
  const arm = /^str x30, \[sp, -(0x[\da-f]+|\d+)\]!$/.exec(ops[0]);
  if (
    arm && ops[1] === "stur x29, [sp, -8]" && ops[2] === "sub x29, sp, 8" &&
    Number(arm[1]) >= 16
  ) {
    return {
      arm: true,
      size: Number(arm[1]),
      restore: ["ldur x29, [sp, -8]", `ldr x30, [sp], ${arm[1]}`, "ret"],
    };
  }
  const x86 = /^sub rsp, (0x[\da-f]+|\d+)$/.exec(ops[2]);
  if (
    x86 && ops[0] === "push rbp" && ops[1] === "mov rbp, rsp" &&
    Number(x86[1]) >= 8
  ) {
    return {
      arm: false,
      size: Number(x86[1]),
      restore: [`add rsp, ${x86[1]}`, "pop rbp", "ret"],
    };
  }
}
function exact(actual: string[], ...expected: string[]) {
  return actual.length === expected.length &&
    actual.every((s, i) => s === expected[i]);
}

function payloadSlot(op: string, arm: boolean, first = false) {
  const slot =
    (arm
      ? /^add (x[01]), sp, (0x[\da-f]+|\d+)$/
      : /^lea (rax|rbx), \[rsp \+ (0x[\da-f]+|\d+)\]$/).exec(op);
  if (!slot || first !== (slot[1] === "x0" || slot[1] === "rax")) return;
  const offset = Number(slot[2]);
  if (offset % 8 || offset < (arm ? 8 : 0)) return;
  const address = arm ? `[sp, ${slot[2]}]` : `qword [rsp + ${slot[2]}]`;
  return { offset, address };
}

function boolean(t: GoType | undefined) {
  return t?.kind === GoKind.Bool && t.name === "bool" && t.size === 1;
}

function mapVariant(key: GoType) {
  if (word(key)) return "fast64";
  if (
    key.size === 4 && (key.kind === GoKind.Int32 || key.kind === GoKind.Uint32)
  ) return "fast32";
  if (key.kind === GoKind.String && key.size === 16) return "faststr";
}

/** A type descriptor must match the specific map, including the key and element. */
function mapSetup(
  ops: InstructionInfo[],
  { arm, size }: { arm: boolean; size: number },
  map: GoType,
  variant: ReturnType<typeof mapVariant>,
) {
  const setup = [arm ? "mov x1, x0" : "mov rbx, rax"];
  if (variant) {
    setup.unshift(
      arm
        ? "mov x2, x1"
        : variant === "fast32"
        ? "mov ecx, ebx"
        : "mov rcx, rbx",
    );
  }
  if (variant === "faststr") {
    // Keep the length before moving the pointer. The pointer spill must target its home slot.
    const home = "0x" + (size + (arm ? 16 : 24)).toString(16);
    setup.unshift(
      arm ? `str x1, [sp, ${home}]` : `mov qword [rsp + ${home}], rbx`,
      arm ? "mov x3, x2" : "mov rdi, rcx",
    );
  }
  if (!exact(ops.slice(0, setup.length).map(code), ...setup)) return false;
  return typeDescriptor(ops.slice(setup.length), arm, map);
}

function typeDescriptor(
  addr: InstructionInfo[],
  arm: boolean,
  type: GoType,
  register = "x0",
) {
  if (!type.runtimeAddress) return false;
  if (!arm) {
    return addr.length === 1 &&
      /^lea rax, \[rip [+-] (?:0x[\da-f]+|\d+)\]$/.test(code(addr[0])) &&
      addr[0].ptr === type.runtimeAddress;
  }
  if (addr.length !== 2) return false;
  const page = /^adrp (x[04]), (0x[\da-f]+)$/.exec(code(addr[0]));
  const offset = /^add (x[04]), \1, (0x[\da-f]+|\d+)$/.exec(code(addr[1]));
  return page?.[1] === register && offset?.[1] === register &&
    Number(page[2]) + Number(offset[2]) === type.runtimeAddress;
}

type Lookup = (addr: number) => GoFunctionFact | undefined;
function runtimeTarget(op: InstructionInfo | undefined, at: Lookup) {
  if (op?.jump === undefined || !/^(?:bl|call) /.test(code(op))) return;
  const target = at(op.jump);
  if (target && target.addr === op.jump && target.abi !== "abi0") {
    return target.name;
  }
}

function armMapStore(tail: string[], slot?: string) {
  const reg = /^ldr (x(?:[1-9]|1[0-7])), /.exec(tail[0])?.[1];
  if (!reg) return;
  const store = `str ${reg}, [x0]`;
  if (slot) {
    return exact(tail, `ldr ${reg}, ${slot}`, store) ? "mapSet" : undefined;
  }
  if (exact(tail, `ldr ${reg}, [x0]`, `add ${reg}, ${reg}, 1`, store)) {
    return "mapIncrement";
  }
}

function branchArms(blocks: BasicBlockInfo[], branch: BasicBlockInfo) {
  const { jump, fail, succs } = branch;
  if (
    jump === undefined || fail === undefined || jump === fail ||
    succs.length !== 2 ||
    !succs.includes(jump) || !succs.includes(fail)
  ) return;
  const taken = blocks.find((b) => b.addr === jump),
    fall = blocks.find((b) => b.addr === fail);
  if (taken && fall && taken !== branch && fall !== branch) {
    return { taken, fall };
  }
}

/** Prove the zero-trip edge, both loop-carried words and the map returned
 * to the next iteration. All stores, including the key spills, must match. */
function stringMapRange(
  blocks: BasicBlockInfo[],
  entry: BasicBlockInfo,
  sig: GoSignature,
  stack: NonNullable<ReturnType<typeof frame>>,
  at: Lookup,
): GoBuiltin | undefined {
  const [map, items, key] = sig.parameters.map((p) => p.type);
  const lookup = sig.results.length === 2;
  if (
    !stack.arm || stack.size < 64 || map.kind !== GoKind.Map ||
    map.key?.kind !== GoKind.String ||
    map.key.size !== 16 || map.key.name !== "string" || !word(map.element) ||
    map.name !== `map[string]${map.element?.name}` ||
    items?.kind !== GoKind.Slice || items.size !== 24 ||
    items.name !== "[]string" || !sameType(items.element, map.key) ||
    (lookup
      ? !sameType(key, map.key) || !sameType(sig.results[0], map.element) ||
        !boolean(sig.results[1])
      : !!key || sig.results.length !== 0)
  ) return;
  const test = blocks.find((b) => b.addr === entry.jump);
  const arms = test && branchArms(blocks, test);
  if (!test || !arms) return;
  const { taken: body, fall: end } = arms;
  if (
    entry === body || entry === end || entry.succs.length !== 1 ||
    entry.succs[0] !== test.addr ||
    body.succs.length !== 1 || body.succs[0] !== test.addr || end.succs.length
  ) return;
  const pre = entry.ops.filter(meaningful), guard = test.ops.filter(meaningful);
  const slot = (offset: number) =>
    "[sp, 0x" + (stack.size + offset).toString(16) + "]";
  const home = (i: number) => `x${i}, ${slot(8 * (i + 1))}`;
  if (
    !exact(
      pre.slice(3, -1).map(code),
      ...(lookup ? [1, 0, 5, 4] : [1, 0]).map((i) => "str " + home(i)),
    ) ||
    !pre.at(-1)?.opcode?.startsWith("b ") || pre.at(-1)?.jump !== test.addr ||
    guard.length !== 2 || code(guard[0]) !== "cmp x2, 0" ||
    !code(guard[1]).startsWith("b.gt ") || guard[1].jump !== body.addr
  ) return;
  const ops = body.ops.filter(meaningful), loop = ops.map(code);
  if (
    !exact(
      loop.slice(0, 4),
      `str x2, ${slot(-24)}`,
      `str x1, ${slot(-16)}`,
      "ldp x2, x3, [x1]",
      "mov x1, x0",
    ) ||
    !typeDescriptor(ops.slice(4, 6), true, map) ||
    runtimeTarget(ops[6], at) !== "runtime.mapassign_faststr" ||
    !armMapStore(loop.slice(7, 10)) ||
    !exact(
      loop.slice(10),
      `ldr x4, ${slot(-16)}`,
      "add x1, x4, 0x10",
      `ldr x4, ${slot(-24)}`,
      "sub x2, x4, 1",
      ...(lookup ? [0, 4, 5] : [0]).map((i) => "ldr " + home(i)),
    )
  ) return;
  const exit = end.ops.filter(meaningful);
  if (
    lookup &&
    (!exact(
      exit.slice(0, 3).map(code),
      "mov x1, x0",
      "mov x2, x4",
      "mov x3, x5",
    ) ||
      !typeDescriptor(exit.slice(3, 5), true, map) ||
      runtimeTarget(exit[5], at) !== "runtime.mapaccess2_faststr" ||
      exit[6]?.opcode !== "ldr x0, [x0]")
  ) return;
  if (exact(exit.slice(lookup ? 7 : 0).map(code), ...stack.restore)) {
    return "mapRangeIncrement";
  }
}

// Follow the arguments into makeslice and independently reconstruct the
// returned header after the call clobbers the argument registers.
function sliceAllocation(
  ops: InstructionInfo[],
  frameSize: number,
  arity: number,
  element: GoType,
  at: Lookup,
) {
  const call = ops.findIndex((i) => code(i).startsWith("bl "));
  if (
    call < 2 || runtimeTarget(ops[call], at) !== "runtime.makeslice" ||
    !typeDescriptor(ops.slice(call - 2, call), true, element)
  ) return false;
  const state = new Map([["x0", 0]]);
  if (arity === 2) state.set("x1", 1);
  const transfer = (op: InstructionInfo) => {
    const text = code(op);
    const move = /^mov (x[012]), (x[012])$/.exec(text);
    if (move) {
      const value = state.get(move[2]);
      if (value === undefined) return false;
      state.set(move[1], value);
      return true;
    }
    const mem = /^(str|ldr) (x[012]), \[sp, (0x[\da-f]+|\d+)\]$/.exec(text);
    return !!mem &&
      transferStackWord(
        state,
        mem[2],
        mem[1] === "ldr",
        Number(mem[3]) - frameSize - 8,
        8,
        arity * 8,
      );
  };
  const header = () => state.get("x1") === 0 && state.get("x2") === arity - 1;
  if (!ops.slice(0, call - 2).every(transfer) || !header()) return false;
  state.set("x0", -1);
  state.delete("x1");
  state.delete("x2");
  return ops.slice(call + 1).every(transfer) && state.get("x0") === -1 &&
    header();
}

// Follow cap >= max >= high >= low. Every rejected edge must terminate
// in the bounds helper. Return only the operations after the final check.
function checkedBounds(
  blocks: BasicBlockInfo[],
  block: BasicBlockInfo,
  indices: number,
  at: Lookup,
) {
  const seen = new Set<BasicBlockInfo>();
  let bound = 2;
  for (let index = 2 + indices; index >= 3; index--) {
    const arms = branchArms(blocks, block);
    if (
      !arms || seen.has(block) || seen.has(arms.taken) ||
      arms.taken.succs.length
    ) return;
    const panic = arms.taken.ops.filter(meaningful);
    const guard = block.ops.filter(meaningful).map(code);
    if (
      panic.length !== 1 ||
      runtimeTarget(panic[0], at) !== "runtime.panicBounds" ||
      !exact(
        bound === 2 ? guard.slice(3) : guard,
        ...(bound === 2 ? ["str x0, [sp, 0x18]"] : []),
        `cmp x${bound}, x${index}`,
        `b.lo 0x${arms.taken.addr.toString(16)}`,
      )
    ) return;
    seen.add(block);
    seen.add(arms.taken);
    block = arms.fall;
    bound = index;
  }
  if (!seen.has(block) && !block.succs.length) {
    return block.ops.filter(meaningful).map(code);
  }
}

/** Only replace complete CFGs with proven helper calls and no other effects. */
// Both the inline filter and the standalone append have one growth edge.
// Leave the surrounding register saves and the continuation to the caller.
function appendRegion(
  blocks: BasicBlockInfo[],
  guard: BasicBlockInfo,
  type: GoType,
  at: Lookup,
) {
  const arms = branchArms(blocks, guard);
  if (!arms || !onlyEdge(arms.fall, arms.taken)) return;
  const ops = arms.fall.ops.filter(meaningful);
  const index = ops.findIndex((op) => code(op) === "orr x3, xzr, 1");
  if (
    index < 0 || index + 4 > ops.length ||
    !typeDescriptor(ops.slice(index + 1, index + 3), true, type, "x4") ||
    runtimeTarget(ops[index + 3], at) !== "runtime.growslice"
  ) return;
  return {
    ...arms,
    save: ops.slice(0, index).map(code),
    reload: ops.slice(index + 4).map(code),
  };
}

function appendAccess(type: GoType) {
  if (word(type)) return ["str x3", "ldr x3", ", lsl 3"];
  const signed = type.kind >= GoKind.Int8 && type.kind <= GoKind.Int32;
  const kind = signed ? type.kind - GoKind.Int8 : type.kind - GoKind.Uint8;
  if (kind < 0 || kind > 2 || type.size !== 1 << kind) return;
  const suffix = ["b", "h", ""][kind];
  const load = signed
    ? "ldrs" + (suffix || "w") + " x3"
    : "ldr" + suffix + " w3";
  return ["str" + suffix + " w3", load, kind ? ", lsl " + kind : ""];
}

function onlyEdge(from: BasicBlockInfo, to: BasicBlockInfo) {
  return from.succs.length === 1 && from.succs[0] === to.addr;
}

// The taken edge skips the append. Decode its complement, including
// the sign-bit and zero-test forms that do not materialize flags.
function filterCondition(
  block: BasicBlockInfo,
  skip: string,
): GoBuiltin | undefined {
  const [load, test, branch, ...rest] = block.ops.filter(meaningful).map(code);
  if (rest.length || load !== "ldr x6, [x5, x3, lsl 3]" || !test) return;
  if (!branch) {
    if (test === `tbz x6, 0x3f, ${skip}`) {
      return { kind: "filter", comparison: BinaryOperator.Lt, limit: 0 };
    }
    if (test === `tbnz x6, 0x3f, ${skip}`) {
      return { kind: "filter", comparison: BinaryOperator.Ge, limit: 0 };
    }
  }
  const n = /^cmp x6, (0x[0-9a-f]+|[0-9]+)$/.exec(test);
  const cc = branch && /^b\.(gt|ge|lt|le|ne|eq) /.exec(branch)?.[1];
  const zero = /^(cbz|cbnz) x6, /.exec(test)?.[1];
  const taken = branch
    ? cc && n && branch === "b." + cc + " " + skip &&
      conditionCodeToOperator(cc)
    : zero && test === zero + " x6, " + skip && zeroBranchOperator(zero);
  const comparison = taken && invertComparisonOperator(taken);
  const limit = n ? Number(n[1]) : 0;
  if (comparison && Number.isSafeInteger(limit)) {
    return { kind: "filter", comparison, limit };
  }
}

function filteredRange(
  blocks: BasicBlockInfo[],
  entry: BasicBlockInfo,
  element: GoType,
  restore: string[],
  at: Lookup,
) {
  const ops = entry.ops.filter(meaningful);
  const header = blocks.find((b) => onlyEdge(entry, b));
  const bounds = header && branchArms(blocks, header);
  const test = bounds && branchArms(blocks, bounds.fall);
  const append = test && appendRegion(blocks, test.fall, element, at);
  if (!header || !bounds || !test || !append) return;
  const step = blocks.find((b) => onlyEdge(test.taken, b));
  if (
    !step || !onlyEdge(step, header) || !onlyEdge(append.taken, step) ||
    bounds.taken.succs.length ||
    new Set([
        entry,
        header,
        step,
        bounds.taken,
        bounds.fall,
        test.taken,
        test.fall,
        append.taken,
        append.fall,
      ]).size !== 9
  ) return;
  const jump = (b: BasicBlockInfo) => "0x" + b.addr.toString(16);
  const matches = (b: BasicBlockInfo, ...expected: string[]) =>
    exact(b.ops.filter(meaningful).map(code), ...expected);
  // A fresh non-nil slice, with capacity equal to the original length.
  if (
    !exact(
      ops.slice(3, 5).map(code),
      "str x1, [sp, 0x80]",
      "str x0, [sp, 0x78]",
    ) ||
    !typeDescriptor(ops.slice(5, 7), true, element) ||
    !exact(ops.slice(7, 9).map(code), "mov x2, x1", "mov x1, xzr") ||
    runtimeTarget(ops[9], at) !== "runtime.makeslice" ||
    !exact(
      ops.slice(10).map(code),
      "mov x3, xzr",
      "ldr x4, [sp, 0x80]",
      "ldr x5, [sp, 0x78]",
      "mov x1, x4",
      "mov x2, xzr",
      "b " + jump(header),
    )
  ) return;
  if (
    matches(header, "cmp x1, x3", "b.le " + jump(bounds.taken)) &&
    matches(test.taken, "mov x7, x2", "b " + jump(step)) &&
    matches(
      test.fall,
      "add x7, x2, 1",
      "cmp x4, x7",
      "b.hs " + jump(append.taken),
    ) &&
    exact(
      append.save,
      "str x3, [sp, 0x60]",
      "str x6, [sp, 0x58]",
      "mov x1, x7",
      "mov x2, x4",
    ) &&
    exact(
      append.reload,
      "ldr x3, [sp, 0x60]",
      "ldr x5, [sp, 0x78]",
      "ldr x6, [sp, 0x58]",
      "mov x7, x1",
      "mov x4, x2",
      "ldr x1, [sp, 0x80]",
    ) &&
    matches(
      append.taken,
      "sub x8, x7, 1",
      "str x6, [x0, x8, lsl 3]",
      "b " + jump(step),
    ) &&
    matches(step, "add x3, x3, 1", "mov x2, x7") &&
    matches(bounds.taken, "mov x1, x2", "mov x2, x4", ...restore)
  ) return filterCondition(bounds.fall, jump(test.taken));
}

export function identifyGoBuiltin(
  cfg: FunctionCFG,
  entry: number,
  sig: GoSignature,
  at: Lookup,
): GoBuiltin | undefined {
  const params = sig.parameters, results = sig.results;
  const container = params[0]?.type;
  if (
    !container || params.length > 4 ||
    (container.kind !== GoKind.Map && container.kind !== GoKind.Chan &&
      results[0]?.kind !== GoKind.Slice) ||
    results.length > 3 || cfg.blocks.length > 10 ||
    cfg.exceptionHandlers?.length
  ) return;
  const head = cfg.blocks.find((b) => b.addr === entry);
  if (!head) return;
  const split = !head.ops.length && head.succs.length === 1;
  const body = split ? cfg.blocks.find((b) => b.addr === head.succs[0]) : head;
  if (!body || body === head && split) return;
  const ops = body.ops.filter(meaningful), text = ops.map(code);
  const stack = frame(text);
  if (!stack) return;
  const count = cfg.blocks.length - Number(split);
  const slice = results[0];
  if (
    stack.arm && results.length === 1 && slice.kind === GoKind.Slice &&
    slice.size === 24 && slice.element
  ) {
    const { size, restore } = stack;
    const integer = (t: GoType) =>
      t.kind === GoKind.Int && t.size === 8 && t.name === "int";
    if (
      count === 1 && !body.succs.length && size >= 48 && size % 16 === 0 &&
      params.length <= 2 && params.every((p) => integer(p.type)) &&
      exact(text.slice(-3), ...restore) &&
      sliceAllocation(ops.slice(3, -3), size, params.length, slice.element, at)
    ) return "make";
    if (
      !sameType(container, slice) || !sameType(container.element, slice.element)
    ) return;
    if (
      count === 9 && size === 112 && params.length === 1 &&
      integer(slice.element)
    ) return filteredRange(cfg.blocks, body, slice.element, restore, at);
    const indices = params.length - 1;
    if (
      size === 16 && indices && count === 2 * indices + 1 &&
      params.slice(1).every((p) => integer(p.type))
    ) {
      const tail = checkedBounds(cfg.blocks, body, indices, at);
      if (!tail) return;
      if (indices === 1) {
        return exact(tail, "mov x1, x3", ...restore)
          ? "__go_reslice"
          : undefined;
      }
      const limit = indices === 3 ? "x5" : "x2", scratch = "x" + (indices + 3);
      if (
        slice.element.size === 1 &&
        exact(
          tail,
          `sub ${scratch}, x3, ${limit}`,
          "sub x1, x4, x3",
          `sub x2, ${limit}, x3`,
          `and x3, x3, ${scratch}, asr 63`,
          "add x0, x0, x3",
          ...restore,
        )
      ) return "__go_reslice";
      return;
    }
    if (
      size !== 96 || count !== 3 || indices !== 1 ||
      !sameType(slice.element, params[1].type)
    ) return;
    const access = appendAccess(slice.element);
    const arms = access && appendRegion(cfg.blocks, body, slice.element, at);
    if (!access || !arms) return;
    const [store, load, scale] = access;
    const { taken, save, reload } = arms;
    if (
      !taken.succs.length &&
      exact(
        text.slice(3),
        "str x0, [sp, 0x68]",
        "add x1, x1, 1",
        "cmp x2, x1",
        `b.hs 0x${taken.addr.toString(16)}`,
      ) &&
      exact(save, `${store}, [sp, 0x80]`) &&
      exact(reload, `${load}, [sp, 0x80]`) &&
      exact(
        taken.ops.filter(meaningful).map(code),
        "sub x4, x1, 1",
        `${store}, [x0, x4${scale}]`,
        ...restore,
      )
    ) return "append";
    return;
  }
  if (
    ![GoKind.Map, GoKind.Chan].includes(container.kind) ||
    container.size !== 8 ||
    params.length > (container.kind === GoKind.Map ? 3 : 2)
  ) return;
  if (count === 4) {
    return stringMapRange(cfg.blocks, body, sig, stack, at);
  }
  const { arm, restore } = stack;
  const index = text.findIndex((op) => op.startsWith(arm ? "bl " : "call "));
  const name = runtimeTarget(ops[index], at);
  if (index < 3 || !name) return;
  const before = ops.slice(3, index);
  const after = text.slice(index + 1);
  const select = name === "runtime.selectnbsend" ||
    name === "runtime.selectnbrecv";
  if (count !== (select ? 3 : 1)) return;
  if (!select && (body.succs.length || !exact(after.slice(-3), ...restore))) {
    return;
  }
  const tail = after.slice(0, -3);
  const element = container.element, arg = params[1]?.type;
  if (!element) return;
  const pair = results.length === 2 && boolean(results[1]);
  if (container.kind === GoKind.Map) {
    const key = container.key;
    const variant = key && arg ? mapVariant(key) : undefined;
    if (!key || container.name !== `map[${key.name}]${element.name}`) return;
    const write = variant && name === "runtime.mapassign_" + variant;
    const saved = params[2]?.type, stringKey = variant === "faststr";
    const valueIndex = stringKey ? 3 : 2;
    const offset = "0x" +
      (stack.size + 8 * (valueIndex + (arm ? 1 : 2))).toString(16);
    const slot = arm ? `[sp, ${offset}]` : `qword [rsp + ${offset}]`;
    if (saved) {
      // The incoming value must survive the runtime call in its ABI home.
      const spill = stringKey ? 1 : 0;
      const save = arm
        ? `str x${valueIndex}, ${slot}`
        : `mov ${slot}, ${stringKey ? "rdi" : "rcx"}`;
      if (
        !write || !sameType(saved, element) || before[spill]?.opcode !== save
      ) return;
      before.splice(spill, 1);
    }
    if (!mapSetup(before, stack, container, variant)) return;
    if (!arg) {
      return name === "runtime.mapclear" && !results.length && !tail.length
        ? "clear"
        : undefined;
    }
    if (!variant || !sameType(arg, key)) return;
    if (write && !results.length && word(element)) {
      // Follow the returned element pointer through the entire update.
      if (!arm) {
        if (saved) {
          return exact(tail, `mov rdx, ${slot}`, "mov qword [rax], rdx")
            ? "mapSet"
            : undefined;
        }
        return exact(tail, "inc qword [rax]") ? "mapIncrement" : undefined;
      }
      return armMapStore(tail, saved ? slot : undefined);
    }
    if (
      name === `runtime.mapdelete_${variant}` && !results.length && !tail.length
    ) return "delete";
    if (
      name === `runtime.mapaccess${pair ? 2 : 1}_${variant}` &&
      results.length === (pair ? 2 : 1) && word(element) &&
      sameType(element, results[0]) &&
      exact(tail, arm ? "ldr x0, [x0]" : "mov rax, qword [rax]")
    ) return "lookup";
    return;
  }
  const direction = /^(chan<-|<-chan|chan) (.+)$/.exec(container.name);
  if (!direction || direction[2] !== element.name) return;
  if (!arg && !before.length && !tail.length) {
    if (
      name === "runtime.closechan" && direction[1] !== "<-chan" &&
      !results.length
    ) return "close";
    if (
      results.length === 1 && results[0].kind === GoKind.Int &&
      results[0].name === "int"
    ) {
      if (name === "runtime.chanlen") return "len";
      if (name === "runtime.chancap") return "cap";
    }
  }
  if (!word(element) || !before.length) return;
  if (select) {
    const arms = branchArms(cfg.blocks, body);
    if (
      !arms ||
      !(arm
        ? after.length === 1 && after[0].startsWith("tbz w0, 0, ")
        : after.length === 2 && after[0] === "test al, al" &&
          after[1].startsWith("je "))
    ) return;
    const returns = (block: BasicBlockInfo, ...values: string[]) => {
      return !block.succs.length &&
        exact(block.ops.filter(meaningful).map(code), ...values, ...restore);
    };
    const simple = results.length === 1 && boolean(results[0]) &&
      returns(arms.fall, arm ? "orr x0, xzr, 1" : "mov eax, 1") &&
      returns(arms.taken, arm ? "mov x0, xzr" : "xor eax, eax");
    if (name === "runtime.selectnbrecv") {
      if (
        arg || direction[1] === "chan<-" || before.length !== 2 ||
        code(before[0]) !== (arm ? "mov x1, x0" : "mov rbx, rax")
      ) return;
      const dest = code(before[1]);
      if (simple && dest === (arm ? "mov x0, xzr" : "xor eax, eax")) {
        return "tryReceive";
      }
      // selectnbrecv reports selection first and channel status second. A
      // closed channel selects the receive arm with a false status.
      const slot = payloadSlot(dest, arm, true);
      if (
        !slot || slot.offset + 8 > stack.size ||
        !sameType(results[0], element) || !boolean(results[1]) ||
        !boolean(results[2])
      ) return;
      if (
        arm
          ? returns(arms.fall, `ldr x0, ${slot.address}`, "orr x2, xzr, 1") &&
            returns(arms.taken, "mov x0, xzr", "mov x1, xzr", "mov x2, xzr")
          : returns(arms.fall, `mov rax, ${slot.address}`, "mov ecx, 1") &&
            returns(arms.taken, "xor eax, eax", "xor ebx, ebx", "mov ecx, ebx")
      ) return "tryReceive";
      return;
    }
    if (!simple || !arg) return;
  }
  // The slot the helper sees must be the one initialized or read by the wrapper.
  const slot = payloadSlot(code(before.at(-1)!), arm);
  if (!slot) return;
  const { address, offset } = slot;
  const store = before.slice(0, -1).map(code);
  if (arg) {
    // A spill in the caller's second home slot follows the saved LR or the pushed PC and BP.
    if (
      direction[1] === "<-chan" || !sameType(element, arg) ||
      !(offset + 8 <= stack.size || offset === stack.size + (arm ? 16 : 24)) ||
      !exact(store, arm ? `str x1, ${address}` : `mov ${address}, rbx`)
    ) return;
    if (name === "runtime.chansend1" && !results.length && !tail.length) {
      return "send";
    }
    return select ? "offer" : undefined;
  }
  if (
    direction[1] === "chan<-" || offset + 8 > stack.size ||
    !sameType(results[0], element) ||
    store.length &&
      !exact(store, arm ? `str xzr, ${address}` : `mov ${address}, 0`)
  ) return;
  if (
    name === "runtime.chanrecv1" && results.length === 1 &&
    exact(tail, arm ? `ldr x0, ${address}` : `mov rax, ${address}`)
  ) return "receive";
  if (
    name === "runtime.chanrecv2" && pair &&
    (arm
      ? exact(tail, `ldr x2, ${address}`, "mov x1, x0", "mov x0, x2")
      : exact(tail, `mov rcx, ${address}`, "mov ebx, eax", "mov rax, rcx"))
  ) return "receive";
}

/** Build ordinary calls, indexing, and comma-ok assignments with one evaluation. */
export function applyGoBuiltin(
  fn: FunctionNode,
  sig: GoSignature,
  op: GoBuiltin,
) {
  const range = fn.addrRange;
  // Keep the source name (in particular int versus int64) at the boundary.
  const sourceType = (t: GoType) => new TypeInfo(t.name, t.size * 8);
  const parameters = sig.parameters.map((p) => ({
    name: p.name,
    type: sourceType(p.type),
  }));
  const args = parameters.map((p) => new VarRefExpr(range, p.name, p.type));
  const names = new Set(args.map((a) => goIdentifier(a.name)));
  const reserved = typeof op === "string"
    ? [op]
    : ["make", "append", "len", "int"];
  if (names.size !== args.length || reserved.some((n) => names.has(n))) return;
  fn.signature.parameters = parameters;
  const results = sig.results.map(sourceType);
  fn.signature.returnTypes = results;
  if (results.length) fn.signature.returnType = results[0];
  fn.body.statements = [];
  const body = fn.body.statements;
  const local = (name: string, type: TypeInfo) => {
    while (names.has(name)) name += "_";
    names.add(name);
    body.push(new VariableDeclNode(range, name, type));
    return new VarRefExpr(range, name, type);
  };
  if (typeof op !== "string") {
    const integer = sourceType(sig.results[0].element!);
    const out = local("result", results[0]), item = local("item", integer);
    const alloc = new CallExpr(range, "make", [
      new ConstExpr(range, 0),
      new CallExpr(range, "len", args, integer),
    ], results[0]);
    alloc.callKind = "go-make";
    const loop = new LoopNode(range, LoopType.ForIn);
    loop.iterationVariable = item;
    loop.iterable = args[0];
    const append = new CallExpr(range, "append", [out, item], results[0]);
    loop.body.statements.push(
      new IfNode(
        range,
        new BinaryExpr(
          range,
          op.comparison,
          item,
          new ConstExpr(range, op.limit),
          TypeInfo.boolean(),
        ),
        new BlockNode(range, [new AssignmentNode(range, out, append)]),
      ),
    );
    body.push(
      new AssignmentNode(range, out, alloc),
      loop,
      new ReturnNode(range, out),
    );
    return;
  }
  if (op === "mapIncrement" || op === "mapSet" || op === "mapRangeIncrement") {
    const map = sig.parameters[0].type;
    const type = sourceType(map.element!);
    const key = op === "mapRangeIncrement"
      ? local("item", sourceType(map.key!))
      : args[1];
    const slot = new ArrayAccessExpr(range, args[0], key, type);
    const one = new ConstExpr(range, 1);
    const rhs = op === "mapSet"
      ? args[2]
      : new BinaryExpr(range, BinaryOperator.Add, slot, one, type);
    const update = new AssignmentNode(range, slot, rhs);
    if (op !== "mapRangeIncrement") {
      body.push(update);
      return;
    }
    const loop = new LoopNode(range, LoopType.ForIn);
    loop.iterationVariable = key;
    loop.iterable = args[1];
    loop.body.statements.push(update);
    body.push(loop);
    if (!results.length) return;
    op = "lookup";
  }

  let expr: ExprNode;
  if (op === "lookup") {
    expr = new ArrayAccessExpr(range, args[0], args.at(-1)!, results[0]);
  } else {
    const call = new CallExpr(range, op, args, fn.signature.returnType);
    if (op === "__go_reslice") call.callKind = "go-reslice";
    if (op === "make") call.callKind = "go-make";
    if (op === "send") call.callKind = "go-send";
    if (op === "receive") call.callKind = "go-receive";
    if (op === "tryReceive") call.callKind = "go-select-receive";
    if (op === "offer") call.callKind = "go-select-send";
    expr = call;
  }
  const vars = results.length < 2
    ? []
    : [local("value", results[0]), local("ok", results[1])];
  const operation = vars.length
    ? new TupleAssignmentNode(range, vars, expr)
    : expr;
  const result = (values: ExprNode[]) =>
    new ReturnNode(
      range,
      values.length === 1 ? values[0] : new TupleExpr(range, values),
    );
  if (op === "offer" || op === "tryReceive") {
    const selected = new BlockNode(range, [
      result([...vars, new ConstExpr(range, 1)]),
    ]);
    const skipped = new BlockNode(range, [
      result(results.map(() => new ConstExpr(range, 0))),
    ]);
    body.push(new IfNode(range, operation, selected, skipped));
  } else if (vars.length) body.push(operation, result([...vars]));
  else {
    body.push(
      results.length
        ? new ReturnNode(range, expr)
        : new ExprStmtNode(range, expr),
    );
  }
}
