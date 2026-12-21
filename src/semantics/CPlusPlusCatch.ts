import { transferStackWord } from "./StackWord.ts";
// Itanium landing pads can follow the normal RET and branch back to a
// common epilogue. Follow the selector for each LSDA action separately.
// Only replace a scalar wrapper if the protected call, every return value
// and every effect along each of those paths are accounted for.
import {
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  IfNode,
  ReturnNode,
  ThrowNode,
  TryNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { someAst } from "../ast/AstTraversal.ts";
import {
  IRConstant,
  type IRExceptionHandler,
  type IRFunction,
  type IRInstruction,
  IRMemoryRef,
  type IROperand,
  IRRegister,
  TypeInfo,
} from "../ir/IR.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { arm64Frame } from "./Arm64Frame.ts";
import type { CPlusPlusFunctionResolver } from "./CPlusPlus.ts";
import { normalizeRuntimeSymbolName } from "./RuntimeSymbol.ts";

type Value =
  | ExprNode
  | "exception"
  | "unwinding"
  | "caught"
  | "selector"
  | "allocated";
type State = Map<string, Value>;

function reg(op?: IROperand) {
  return op instanceof IRRegister && /^[wx]\d+$/.test(op.name)
    ? op.name.replace(/^w/, "x")
    : undefined;
}

function integer(op?: IROperand) {
  if (op instanceof IRConstant && Number.isSafeInteger(Number(op.value))) {
    return Number(op.value);
  }
}

function adjust(op: IRInstruction, mnemonic: string) {
  const [a, b, c] = op.operands;
  if (
    op.mnemonic === mnemonic && op.operands.length === 3 &&
    a instanceof IRRegister && a.name === "sp" &&
    b instanceof IRRegister && b.name === "sp"
  ) return integer(c);
}

function frameLayout(ir: IRFunction) {
  const ops = ir.basicBlocks.get(ir.addr)?.instructions;
  if (!ops?.length) return;
  const allocation = adjust(ops[0], "sub") ?? 0;
  if (allocation < 0 || allocation % 16 || allocation > 4096) return;
  const saves = allocation ? ops.slice(1) : ops;
  const slot = saves[0]?.operands[2];
  const locals = allocation && slot instanceof IRMemoryRef ? slot.offset : 0;
  if (locals < 0 || locals % 16) return;
  const frame = arm64Frame(saves, false, allocation, locals);
  if (!frame) return;
  const epilogue = (code: Map<number, IRInstruction>, op?: IRInstruction) => {
    while (op?.mnemonic === "ldp") {
      if (!frame.restore(op)) return;
      op = code.get(op.endAddr);
    }
    if (allocation) {
      if (!op || adjust(op, "add") !== allocation) return;
      op = code.get(op.endAddr);
    }
    if (
      !frame.saved.size && op?.isReturn() && op.mnemonic === "ret" &&
      !op.operands.length
    ) return op;
  };
  return {
    frame,
    allocation,
    locals,
    start: saves[frame.start]?.addr,
    epilogue,
  };
}

function clobber(state: State) {
  for (let i = 0; i <= 18; i++) state.delete("x" + i);
}

// Model only full spills in the local area, never memory through a user
// pointer. FP and SP can both address the same slot.
function transfer(
  op: IRInstruction,
  state: State,
  allocation: number,
  locals: number,
  caught: VarRefExpr | undefined,
) {
  const [a, m] = op.operands;
  const key = reg(a);
  if (
    !key || !(a instanceof IRRegister) || !(m instanceof IRMemoryRef) ||
    !m.base || m.index || op.operands.length !== 2 || m.hardwareRegister ||
    (op.exprs?.length ?? 0) > 1
  ) return false;
  const load = op.mnemonic === "ldr" || op.mnemonic === "ldur";
  const size = a.name.startsWith("w") ? 4 : 8;
  if (
    load && size === 4 && caught && state.get(m.base.name) === "caught" &&
    !m.offset
  ) {
    state.set(key, caught);
    return true;
  }
  const offset = m.base.name === "fp"
    ? allocation - 16 + m.offset
    : m.base.name === "sp"
    ? m.offset
    : -1;
  const value = state.get(key);
  if (
    !load && size === 4 && typeof value === "string" && value !== "selector"
  ) return false;
  return transferStackWord(state, key, load, offset, size, locals);
}

function runtimeCall(op?: IRInstruction) {
  if (
    op?.mnemonic === "bl" && op.isCall() && !op.conditionalCall &&
    op.callTargetAddr && integer(op.operands[0]) === op.callTargetAddr
  ) return normalizeRuntimeSymbolName(op.callTarget ?? "");
}

// For "throw T(message)" the constructor can itself throw. Only elide
// the cleanup if the same allocation is thrown on success and freed on
// failure, and the failed construction's exception is passed to the unwinder.
export function constructorThrowPath(
  ir: IRFunction,
  before: Map<number, IRInstruction>,
  region: TryNode,
  ctor: CallExpr,
  thrown: CallExpr,
) {
  const pad = ir.exceptionHandlers.find((h) =>
    h.kind === "cleanup" &&
    h.from === region.tryBlock.addrRange[0] &&
    h.handler === region.catchBlock?.addrRange[0]
  );
  const layout = frameLayout(ir);
  if (
    !pad || !layout?.start || pad.to !== ctor.addrRange[1] ||
    region.catchClauses.length !== 1 ||
    region.catchClauses[0].kind !== "cleanup" ||
    region.finallyBlock
  ) return;
  const save = before.get(pad.from);
  const alloc = save && before.get(save.addr);
  if (
    !save || !alloc || runtimeCall(alloc) !== "cxa_allocate_exception" ||
    !["str", "stur", "mov"].includes(save.mnemonic ?? "")
  ) return;
  const copy = (op: IRInstruction, state: State) =>
    op.mnemonic === "mov"
      ? move(op, state)
      : ["ldr", "ldur", "str", "stur"].includes(op.mnemonic ?? "") &&
        transfer(op, state, layout.allocation, layout.locals, undefined);
  const initial: State = new Map([["x0", "allocated"]]);
  if (!copy(save, initial)) return;
  const at = (addr: number) => before.get(addr + 4);
  // The protected range sets up the message in x1, leaving x0 intact.
  if (
    pad.to <= pad.from || pad.to - pad.from > 32 ||
    (pad.to - pad.from) % 4 || ctor.addrRange[0] !== pad.to - 4
  ) return;
  for (let pc = pad.from; pc < pad.to; pc += 4) {
    const op = at(pc);
    if (!op || op.addr !== pc || op.unlifted?.length || op.sourceStatement) {
      return;
    }
    if (op.endAddr === pad.to) {
      if (!runtimeCall(op) || op.callTargetAddr !== ctor.targetAddr) return;
    } else if (
      !["adrp", "add", "adr"].includes(op.mnemonic ?? "") ||
      reg(op.operands[0]) !== "x1"
    ) return;
  }
  clobber(initial);
  function trace(pc: number, cleanup: boolean) {
    const state = new Map(initial);
    let freed = false;
    if (cleanup) {
      state.set("x0", "unwinding");
      state.set("x1", "selector");
    }
    for (let i = 0; i < 20; i++) {
      const op = at(pc);
      if (!op || op.addr !== pc || op.unlifted?.length || op.sourceStatement) {
        return false;
      }
      pc = op.endAddr;
      if (
        op.mnemonic === "b" && op.isJump() && op.jump &&
        op.jump === integer(op.operands[0])
      ) {
        pc = op.jump;
      } else if (op.mnemonic === "bl") {
        const name = runtimeCall(op);
        if (!cleanup) {
          return name === "cxa_throw" && op.addr === thrown.addrRange[0] &&
            state.get("x0") === "allocated";
        }
        if (freed) {
          return name === "Unwind_Resume" && state.get("x0") === "unwinding";
        }
        if (name !== "cxa_free_exception" || state.get("x0") !== "allocated") {
          return false;
        }
        clobber(state);
        freed = true;
      } else if (
        !cleanup && ["x1", "x2"].includes(reg(op.operands[0]) ?? "") &&
        ["adrp", "ldr"].includes(op.mnemonic ?? "") &&
        (op.exprs?.length ?? 0) <= 1
      ) {
        // Typeinfo and destructor address materialization.
        state.delete(reg(op.operands[0])!);
      } else if (!copy(op, state)) return false;
    }
    return false;
  }
  if (!trace(pad.to, false) || !trace(pad.handler, true)) return;
  const size = before.get(alloc.addr);
  return {
    allocation: alloc.addr,
    save: save.addr,
    frameOnly: size?.addr === layout.start && size?.mnemonic === "mov" &&
      reg(size.operands[0]) === "x0" && integer(size.operands[1]) !== undefined,
  };
}

function rethrowBlock(start: number, end: number, range: [number, number]) {
  return new BlockNode([start, end], [
    new ThrowNode(range, new VarRefExpr(range, "__current_exception")),
  ]);
}

function traceReturn(
  ir: IRFunction,
  code: Map<number, IRInstruction>,
  state: State,
  call: CallExpr,
  errorName: string,
  unwind: Map<number, IRExceptionHandler>,
  handler?: IRExceptionHandler,
  outer?: { begin?: number },
) {
  const layout = frameLayout(ir);
  if (!layout) return;
  const { allocation, locals } = layout;
  const start = handler?.handler ?? call.addrRange[1];
  let pc = start, high = start;
  let equal: boolean | undefined;
  let phase: "landing" | "active" | "ended" = "landing";
  let rethrow: [number, number] | undefined;
  if (handler) {
    state.set("x0", "exception");
    state.set("x1", "selector");
  } else state.set("x0", call);
  const seen = new Set<number>();
  while (!seen.has(pc)) {
    const op = code.get(pc);
    if (!op) return;
    seen.add(pc);
    const range: [number, number] = [pc, op.endAddr];
    pc = op.endAddr;
    high = Math.max(high, pc);
    const [a, b, c] = op.operands;
    const dst = reg(a);
    const src = state.get(reg(b) ?? "");
    switch (op.mnemonic) {
      case "ldp": {
        if (rethrow || (handler && phase !== "ended")) return;
        const end = layout.epilogue(code, op);
        const value = state.get("x0");
        if (!end || !(value instanceof ExprNode)) return;
        const result = new ReturnNode([end.addr, end.endAddr], value);
        const statements = !handler && !someAst(value, (node) => node === call)
          ? [new ExprStmtNode(call.addrRange, call), result]
          : [result];
        return new BlockNode([
          handler?.handler ?? call.addrRange[0],
          Math.max(end.endAddr, high),
        ], statements);
      }
      case "b":
      case "beq":
      case "bne":
        if (!op.isJump() || op.jump === undefined || integer(a) !== op.jump) {
          return;
        }
        if (op.mnemonic !== "b" && (equal === undefined || op.fail !== pc)) {
          return;
        }
        if (op.mnemonic === "b" || equal === (op.mnemonic === "beq")) {
          pc = op.jump;
        }
        break;
      case "bl": {
        if (!handler) return;
        const name = runtimeCall(op);
        const pad = unwind.get(op.addr);
        // A nested rethrow must reach exactly the same outer catch as
        // an unmatched exception, carrying the original exception pointer.
        if (
          outer && rethrow && phase === "ended" && name === "cxa_begin_catch" &&
          outer.begin === op.addr && state.get("x0") === "unwinding"
        ) {
          return rethrowBlock(start, high, rethrow);
        }
        if (
          name === "cxa_begin_catch" && phase === "landing" &&
          state.get("x0") === "exception"
        ) {
          if (outer && handler.catchAll) {
            outer.begin = op.addr;
            // Do not infer outer results from registers specific to one edge.
            state.clear();
          }
          phase = "active";
          clobber(state);
          state.set("x0", "caught");
        } else if (name === "cxa_rethrow" && phase === "active" && !rethrow) {
          // A rethrow must end the current catch and carry the exception
          // to the enclosing handler or the unwinder.
          if (
            !pad ||
            (outer ? handler.catchAll || !pad.catchAll : pad.kind !== "cleanup")
          ) return;
          rethrow = range;
          pc = pad.handler;
          clobber(state);
          state.set("x0", "unwinding");
          state.set("x1", "selector");
        } else if (name === "cxa_end_catch" && phase === "active") {
          if (
            rethrow && !outer && (!pad?.catchAll || pad.kind !== "catch" ||
              runtimeCall(code.get(pad.handler)) !== "clang_call_terminate")
          ) return;
          phase = "ended";
          clobber(state);
        } else if (
          name === "Unwind_Resume" && phase === "ended" && rethrow &&
          state.get("x0") === "unwinding"
        ) {
          if (!outer) return rethrowBlock(start, high, rethrow);
          return;
        } else return;
        equal = undefined;
        break;
      }
      case "cmp":
      case "subs": {
        const compare = op.mnemonic === "cmp";
        const filter = integer(compare ? b : c);
        if (
          !handler || rethrow || filter === undefined ||
          !ir.exceptionHandlers.some((h) =>
            h.from === handler.from && h.typeFilter === filter
          ) ||
          state.get(reg(compare ? a : b) ?? "") !== "selector"
        ) return;
        equal = filter === handler.typeFilter;
        if (!compare && dst) state.delete(dst);
        break;
      }
      case "cinc": {
        if (
          !dst || !(src instanceof ConstExpr) || equal === undefined ||
          !["eq", "ne"].includes(op.condCode ?? "")
        ) return;
        const add = equal === (op.condCode === "eq") ? 1 : 0;
        state.set(dst, new ConstExpr(range, (Number(src.value) + add) | 0));
        break;
      }
      case "ldr":
      case "ldur":
      case "str":
      case "stur":
        if (
          !transfer(
            op,
            state,
            allocation,
            locals,
            phase === "active" && handler?.type === "int"
              ? new VarRefExpr(range, errorName)
              : undefined,
          )
        ) return;
        break;
      case "mov":
        if (!move(op, state)) return;
        break;
      case "add":
      case "sub": {
        const delta = integer(c);
        if (
          !dst || !(src instanceof ExprNode) || delta === undefined ||
          op.operands.length !== 3 || !(a instanceof IRRegister) ||
          !a.name.startsWith("w")
        ) return;
        state.set(
          dst,
          new BinaryExpr(
            range,
            op.mnemonic === "add" ? BinaryOperator.Add : BinaryOperator.Sub,
            src,
            new ConstExpr(range, delta),
          ),
        );
        break;
      }
      default:
        return;
    }
  }
}

function move(op: IRInstruction, state: State) {
  const [a, b] = op.operands;
  const dst = reg(a);
  const n = integer(b);
  const v = n === undefined
    ? state.get(reg(b) ?? "")
    : new ConstExpr([op.addr, op.endAddr], n);
  if (
    !dst || v === undefined || op.operands.length !== 2 ||
    (typeof v === "string" && v !== "selector" && !String(a).startsWith("x"))
  ) return false;
  state.set(dst, v);
  return true;
}

export function recoverCPlusPlusCatch(
  body: BlockNode,
  ir: IRFunction,
  resolve: CPlusPlusFunctionResolver,
) {
  const first = ir.exceptionHandlers[0];
  if (
    !first || ir.exceptionHandlers.length > 18 || ir.returnType?.name !== "int"
  ) return;
  const code = new Map<number, IRInstruction>();
  for (const block of ir.basicBlocks.values()) {
    if (block.switchOp || !block.instructions.length) return;
    let pc = block.addr;
    for (const op of block.instructions) {
      if (
        op.addr !== pc || op.opex?.operands?.some((operand) => operand.shift) ||
        op.endAddr !== op.addr + 4 || op.sourceStatement ||
        op.sourceCondition || op.sourceReturn ||
        op.unlifted?.length || code.has(op.addr) || code.size >= 256
      ) return;
      code.set(op.addr, op);
      pc = op.endAddr;
    }
  }
  const layout = frameLayout(ir);
  if (!layout?.start) return;
  if (first.kind === "cleanup" || first.catchAll) {
    const objects = automaticObjects(ir, code, resolve, layout);
    if (objects) {
      body.statements = objects;
      return true;
    }
    if (first.kind === "cleanup") return;
  }
  const handlers = ir.exceptionHandlers.filter((h) => h.from === first.from);
  // Adjacent call sites can have distinct LSDA entries for one try.
  // Never cross a different selector, cleanup, handler or filter order.
  const covered = new Set(handlers);
  let limit = first.to;
  while (limit > first.from) {
    const next = ir.exceptionHandlers.filter((h) => h.from === limit);
    if (
      !next.length || next.length !== handlers.length || next[0].to <= limit ||
      !next.every((h, i) =>
        h.to === next[0].to && h.handler === first.handler &&
        h.kind === "catch" && h.type === handlers[i].type &&
        h.catchAll === handlers[i].catchAll &&
        h.filter === handlers[i].filter &&
        h.typeFilter === handlers[i].typeFilter
      )
    ) break;
    for (const h of next) covered.add(h);
    limit = next[0].to;
  }
  const unwind = new Map<number, IRExceptionHandler>();
  for (const h of ir.exceptionHandlers) {
    if (covered.has(h)) continue;
    if (h.from < limit && h.to > first.from) return;
    if (h.to !== h.from + 4 || unwind.has(h.from)) return;
    unwind.set(h.from, h);
  }
  if (
    unwind.size > 2 ||
    handlers.some((h, i) =>
      h.kind !== "catch" ||
      h.to !== first.to || h.handler !== first.handler ||
      !Number.isSafeInteger(h.typeFilter) || !h.typeFilter ||
      h.typeFilter < 0 ||
      (h.catchAll ? i !== handlers.length - 1 : !h.type)
    ) ||
    new Set(handlers.map((h) => h.typeFilter)).size !== handlers.length
  ) return;
  const state: State = new Map();
  for (const arg of ir.args) {
    if (
      arg.type.name !== "int" || typeof arg.ref !== "string" ||
      !/^x[0-7]$/.test(arg.ref)
    ) return;
    state.set(arg.ref, new VarRefExpr([ir.addr, ir.addr], arg.name, arg.type));
  }
  let op = code.get(layout.start);
  while (op && !op.isCall()) {
    if (
      op.mnemonic === "mov"
        ? !move(op, state)
        : !["str", "stur", "ldr", "ldur"].includes(op.mnemonic ?? "") ||
          !transfer(op, state, layout.allocation, layout.locals, undefined)
    ) return;
    op = code.get(op.endAddr);
  }
  // Keep the landing-pad state identical at every possible throw.
  // Between calls only the volatile argument register may be reloaded.
  const prior: ExprStmtNode[] = [];
  let call: CallExpr | undefined;
  while (op && op.addr >= first.from && op.addr < limit) {
    // Debug builds include the result spill in the protected range.
    // Let traceReturn validate it with the rest of the normal exit.
    if (
      call && op.endAddr === limit &&
      (op.mnemonic === "str" || op.mnemonic === "stur")
    ) break;
    if (call && op.mnemonic === "mov" && reg(op.operands[0]) === "x0") {
      if (!move(op, state)) return;
      op = code.get(op.endAddr);
      continue;
    }
    if (
      op.mnemonic !== "bl" || !op.isCall() || op.conditionalCall ||
      !op.callTarget ||
      !op.callTargetAddr || op.endAddr > limit ||
      op.callTargetAddr !== integer(op.operands[0])
    ) return;
    const method = resolve(op.callTargetAddr, op.callTarget);
    if (
      !method || method.owner || method.parameterTypes.length > 8 ||
      method.parameterTypes.some((t) => t !== "int")
    ) return;
    const args: ExprNode[] = [];
    for (let i = 0; i < method.parameterTypes.length; i++) {
      const arg = state.get("x" + i);
      if (!(arg instanceof ExprNode)) return;
      args.push(arg);
    }
    if (call && !args.includes(call)) {
      prior.push(new ExprStmtNode(call.addrRange, call));
    }
    call = new CallExpr([op.addr, op.endAddr], op.callTarget, args);
    call.targetAddr = op.callTargetAddr;
    clobber(state);
    state.set("x0", call);
    op = code.get(op.endAddr);
  }
  if (!call) return;
  let error = "error";
  while (ir.args.some((arg) => arg.name === error)) error += "_";
  const normal = traceReturn(ir, code, new Map(state), call, error, unwind);
  if (!normal) return;
  normal.statements.unshift(...prior);
  const outer = unwind.size === 1 ? {} : undefined;
  if (outer) {
    const [pad] = unwind.values();
    if (
      handlers.length !== 2 || !handlers[1].catchAll || pad.kind !== "catch" ||
      !pad.catchAll || pad.type || pad.typeFilter !== handlers[1].typeFilter
    ) return;
  }
  const clauses: TryNode["catchClauses"] = [];
  for (const handler of [...handlers].reverse()) {
    const block = traceReturn(
      ir,
      code,
      new Map(state),
      call,
      error,
      unwind,
      handler,
      outer,
    );
    if (!block) return;
    const { type, typeFilter, kind, catchAll } = handler;
    clauses.unshift({ type, typeFilter, kind, catchAll, body: block });
  }
  if (
    unwind.size &&
    !clauses.some((c) => c.body?.statements[0] instanceof ThrowNode)
  ) return;
  const end = body.addrRange[1];
  const region = (block: BlockNode, catches: TryNode["catchClauses"]) =>
    new TryNode(
      [first.from, end],
      block,
      error,
      new BlockNode([first.handler, end], []),
      undefined,
      catches,
    );
  const inner = region(normal, outer ? clauses.slice(0, 1) : clauses);
  body.statements = [
    outer
      ? region(new BlockNode(inner.addrRange, [inner]), clauses.slice(1))
      : inner,
  ];
  return true;
}

// Reconstruct automatic objects only when the normal exit and every
// exceptional exit destroy precisely the completed constructor prefix.
function automaticObjects(
  ir: IRFunction,
  code: Map<number, IRInstruction>,
  resolve: CPlusPlusFunctionResolver,
  layout: NonNullable<ReturnType<typeof frameLayout>>,
) {
  const { frame, allocation, locals, start } = layout;
  const [arg] = ir.args;
  // A catch-all may rethrow through an end-catch cleanup before the guards die.
  const handlers = ir.exceptionHandlers;
  const caught = handlers.at(-3);
  const rethrows = caught?.kind === "catch" && caught.catchAll && !caught.type;
  const pads = rethrows ? handlers.slice(0, -2) : handlers;
  if (
    !start || !allocation || ir.args.length !== 1 || arg.ref !== "x0" ||
    arg.type.name !== "int" ||
    pads.some((p) =>
      !(rethrows && p === caught) &&
      (p.kind !== "cleanup" || p.type || p.catchAll)
    )
  ) return;
  const input = new VarRefExpr([ir.addr, ir.addr], arg.name, arg.type);
  const saved = code.get(start)?.operands[0];
  if (
    !(saved instanceof IRRegister) || !frame.saved.has(saved.name) ||
    !/^x\d+$/.test(saved.name)
  ) return;
  const copy = (pc: number, to: string, from: string) => {
    const op = code.get(pc);
    return op?.mnemonic === "mov" && op.operands.length === 2 &&
      op.operands.every((v, i) =>
        v instanceof IRRegister && v.name === (i ? from : to)
      );
  };
  const slot = (pc: number) => {
    const op = code.get(pc);
    if (
      op?.mnemonic === "add" && op.operands.length === 3 &&
      op.operands[0] instanceof IRRegister && op.operands[0].name === "x0" &&
      op.operands[1] instanceof IRRegister && op.operands[1].name === "sp"
    ) return integer(op.operands[2]);
  };
  const target = (op?: IRInstruction) =>
    runtimeCall(op) && op?.callTarget
      ? resolve(op.callTargetAddr, op.callTarget)
      : undefined;
  const objects = new Map<number, VariableDeclNode>();
  if (!copy(start, saved.name, "x0")) return;
  let pc = start + 4;
  let early: IfNode | undefined;
  const word = "w" + saved.name.slice(1);
  for (const [i, pad] of pads.entries()) {
    const offset = slot(pc),
      setup = code.get(pc + 4),
      call = code.get(pc + 8),
      ctor = target(call);
    if (
      offset === undefined || offset < 0 || offset >= locals ||
      objects.has(offset) ||
      !setup || !call || !ctor?.isConstructor || !ctor.owner ||
      ctor.addr !== call.callTargetAddr ||
      !/C1Ei$/.test(ctor.rawName ?? "") ||
      ctor.parameterTypes.join() !== "int" ||
      i > 0 && pads[i - 1].to !== call.endAddr
    ) return;
    const range: [number, number] = [pc, call.endAddr];
    let value: ExprNode = input;
    if (!copy(pc + 4, "x1", saved.name)) {
      const [dst, src, n] = setup.operands;
      const delta = integer(n);
      if (
        setup.mnemonic !== "add" || setup.operands.length !== 3 ||
        !(dst instanceof IRRegister && dst.name === "w1") ||
        !(src instanceof IRRegister &&
          src.name === word) ||
        delta === undefined
      ) return;
      value = new BinaryExpr(
        range,
        BinaryOperator.Add,
        input,
        new ConstExpr(range, delta),
      );
      value.integer = integerSemantics(32);
      value = new CastExpr(range, arg.type, value);
    }
    const name = "local" + objects.size;
    if (name === arg.name) return;
    const init = new CallExpr(range, ctor.qualifiedName, [value]);
    init.targetAddr = call.callTargetAddr;
    init.constructorCall = true;
    objects.set(
      offset,
      new VariableDeclNode(range, name, new TypeInfo(ctor.owner, 0), init),
    );
    pc = call.endAddr;
    if (pc === pad.from) continue;
    // A nonthrowing guard can sit in the gap between LSDA ranges.
    // Both results must enter the very same destructor chain.
    if (!rethrows || pad !== caught || pc + 4 !== pad.from) return;
    const branch = code.get(pc),
      skip = code.get(pc + 16),
      constant = code.get(pc + 20);
    const isWord = (op?: IROperand) =>
      op instanceof IRRegister && op.name === word;
    const n = integer(constant?.operands[1]);
    if (
      branch?.mnemonic !== "cbz" || !branch.isJump() ||
      !isWord(branch.operands[0]) ||
      branch.jump !== pc + 20 || integer(branch.operands[1]) !== branch.jump ||
      branch.fail !== pad.from ||
      skip?.mnemonic !== "b" || !skip.isJump() || skip.jump !== pc + 24 ||
      integer(skip.operands[0]) !== skip.jump ||
      constant?.mnemonic !== "mov" || !isWord(constant.operands[0]) ||
      n === undefined || n < 0 || n > 0x7fffffff
    ) return;
    const span: [number, number] = [pc, constant.endAddr];
    early = new IfNode(
      span,
      new BinaryExpr(span, BinaryOperator.Eq, input, new ConstExpr(span, 0)),
      new BlockNode(span, [new ReturnNode(span, new ConstExpr(span, n))]),
    );
    pc = pad.from;
  }
  const op = code.get(pc + 4), work = target(op);
  if (
    !copy(pc, "x0", saved.name) || !op?.callTarget || !work || work.owner ||
    work.addr !== op.callTargetAddr ||
    work.parameterTypes.join() !== "int" ||
    pads.at(-1)?.to !== op.endAddr
  ) return;
  const result = new CallExpr([op.addr, op.endAddr], op.callTarget, [input]);
  result.targetAddr = op.callTargetAddr;
  const stack = [...objects];
  const destructors = new Map<number, number>();
  const cleanup = (at: number, count: number, endCatch = false) => {
    if (!copy(at, saved.name, "x0")) return;
    at += 4;
    if (endCatch) at += 4;
    else if (early && at === op.endAddr + 4) at += 8;
    while (count) {
      const jump = code.get(at);
      if (
        jump?.mnemonic === "b" && jump.isJump() && jump.jump &&
        jump.jump === integer(jump.operands[0])
      ) at = jump.jump;
      const [offset, decl] = stack[--count];
      const call = code.get(at + 4), destructor = target(call);
      if (
        slot(at) !== offset || !call?.callTargetAddr ||
        !destructor?.isDestructor || destructor.addr !== call.callTargetAddr ||
        destructor.owner !== decl.typeInfo.name ||
        !/D1Ev$/.test(destructor.rawName ?? "") ||
        destructors.has(offset) &&
          destructors.get(offset) !== call.callTargetAddr
      ) return;
      destructors.set(offset, call.callTargetAddr);
      at = call.endAddr;
    }
    if (copy(at, "x0", saved.name)) return code.get(at + 4);
  };
  const ret = layout.epilogue(code, cleanup(op.endAddr, stack.length));
  if (!ret) return;
  const exit = new ReturnNode([ret.addr, ret.endAddr], result);
  for (const [i, pad] of pads.entries()) {
    if (rethrows && pad === caught) {
      const [unwind, terminate] = handlers.slice(-2);
      if (
        runtimeCall(code.get(pad.handler)) !== "cxa_begin_catch" ||
        unwind.from !== pad.handler + 4 || unwind.to !== unwind.from + 4 ||
        unwind.kind !== "cleanup" || unwind.type || unwind.catchAll ||
        runtimeCall(code.get(unwind.from)) !== "cxa_rethrow" ||
        terminate.from !== unwind.handler + 4 ||
        terminate.to !== terminate.from + 4 ||
        terminate.kind !== "catch" || !terminate.catchAll || terminate.type ||
        runtimeCall(code.get(terminate.from)) !== "cxa_end_catch" ||
        runtimeCall(code.get(terminate.handler)) !== "clang_call_terminate" ||
        runtimeCall(cleanup(unwind.handler, i + 1, true)) !== "Unwind_Resume"
      ) return;
      const range: [number, number] = [unwind.from, unwind.to];
      const handler = rethrowBlock(pad.handler, unwind.to, range);
      return [
        ...objects.values(),
        ...early ? [early] : [],
        new TryNode(
          [pad.from, unwind.to],
          new BlockNode([pad.from, pad.to], [exit]),
          "error",
          handler,
          undefined,
          [{
            kind: "catch",
            catchAll: true,
            typeFilter: pad.typeFilter,
            body: handler,
          }],
        ),
      ];
    }
    if (runtimeCall(cleanup(pad.handler, i + 1)) !== "Unwind_Resume") return;
  }
  return [...objects.values(), exit];
}
