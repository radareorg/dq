import { walkAst } from "../ast/AstTraversal.ts";
import {
  type AddrRange,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ContinueNode,
  ExprNode,
  ExprStmtNode,
  type FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { negateExpression } from "../ast/Condition.ts";
import {
  type IRBasicBlock,
  IRConstant,
  type IRFunction,
  type IRInstruction,
  IRMemoryRef,
  IROpcode,
  type IROperand,
  IRRegister,
  SystemEffectExpression,
  TypeInfo,
} from "../ir/IR.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import { BinaryOperator as Op } from "../ir/IRTypes.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import { Logger } from "../utils/Logger.ts";
import { swiftStringTypeInfo } from "./SwiftTypes.ts";
import { swiftSymbolInfo } from "./SwiftDemangler.ts";
import {
  expression,
  halves,
  integer,
  isHalf,
  range,
  requireValue,
  stringPredicate,
  SwiftCollectionValues as Values,
  Unsupported,
  type Word,
} from "./SwiftCollectionValues.ts";
import {
  foldSwiftByteEquality,
  structureCollectionFlow,
} from "./SwiftCollectionFlow.ts";

const log = new Logger("SwiftCollections");

function reg(op: IROperand) {
  requireValue(op instanceof IRRegister);
  return op.name.replace(/^w/, "x");
}

function read(s: Values, op: IROperand): Word {
  if (op instanceof IRConstant) {
    const n = exactInteger(op.value);
    requireValue(n !== undefined);
    return n;
  }
  const name = reg(op);
  if (name === "xzr") return 0n;
  const word = s.regs.get(name);
  if (op instanceof IRRegister && op.name.startsWith("w")) {
    if (typeof word === "bigint") return BigInt.asUintN(32, word);
    // Narrowing a pointer, a String word or an Int loses information.
    requireValue(
      word === undefined || "end" in word ||
        word instanceof ExprNode &&
          (word.typeInfo?.name === "UInt8" || word.typeInfo?.name === "bool"),
    );
  }
  return word;
}

function memory(i: IRInstruction, s: Values, out: AstNode[]) {
  const mn = i.mnemonic!, load = mn.startsWith("ld");
  const pair = mn === "ldp" || mn === "stp";
  const args = i.operands;
  const m = args[pair ? 2 : 1];
  requireValue(m instanceof IRMemoryRef && m.base && !m.index);
  let base = read(s, m.base), offset = m.offset;
  if (i.disasm?.endsWith("!")) {
    requireValue(
      m.base.name === "sp" && mn === "stp" && offset < 0 &&
        typeof base === "object" && "stack" in base,
    );
    base = { stack: base.stack + offset };
    s.regs.set("sp", base);
    offset = 0;
  }
  const r = range(i);
  for (const op of args.slice(0, pair ? 2 : 1)) {
    requireValue(op instanceof IRRegister);
    const size = mn.endsWith("b")
      ? 1
      : op.name.startsWith("w")
      ? 4
      : op.name.startsWith("q")
      ? 16
      : 8;
    if (load) {
      let word = s.load(base, offset, size, r);
      if (word instanceof ExprNode) word = s.checked.get(word) ?? word;
      // The two parts of an optimized String array load share one subscript.
      if (pair && op === args[1] && base instanceof ExprNode && isHalf(word)) {
        const first = s.regs.get(reg(args[0]));
        requireValue(isHalf(first) && first.part === 0 && word.part === 1);
        word = halves(first.value)[1];
      }
      s.regs.set(reg(op), word);
    } else s.store(base, offset, size, read(s, op), r, out);
    offset += size;
  }
  if (args.length > (pair ? 3 : 2)) {
    requireValue(
      mn === "ldp" && m.base.name === "sp" && typeof base === "object" &&
        "stack" in base,
    );
    s.regs.set("sp", { stack: base.stack + integer(read(s, args[3])) });
  }
}

type Comparison = [Word, Word];

function compare(r: AddrRange, [left, right]: Comparison, equal: boolean) {
  const op = equal ? Op.Eq : Op.Ne;
  if (
    typeof left === "bigint" && right instanceof ExprNode ||
    right instanceof BinaryExpr && right.op === Op.Xor
  ) [left, right] = [right, left];
  return new BinaryExpr(
    r,
    op,
    expression(left, r),
    expression(right, r),
    TypeInfo.boolean(),
  );
}

// Handle only the operations whose widths and addressing modes we know.
// Using the decoded operands keeps frame-relative loads independent of r2's
// local variable names and of ESIL substitution into subsequent statements.
function step(
  i: IRInstruction,
  s: Values,
  out: AstNode[],
  flags?: Comparison,
): Comparison | undefined {
  const mn = i.mnemonic ?? "", [dst, a, b] = i.operands, r = range(i);
  requireValue(
    !i.unlifted?.length && !i.sourceStatement && !i.conditionalCall &&
      !i.tailCall,
  );
  // Shifts and register extensions change the operand value. Only movk
  // and a redundant zero extension of a proven UInt8 are modeled below.
  const extended =
    /\b(?:[us]xt[bwhx]|lsl|lsr|asr|ror)\b/i.test(i.disasm ?? "") ||
    i.opex?.operands?.some((o) => o.shift || "ext" in o);
  if (extended && mn !== "movk") {
    requireValue(mn === "subs" && /,\s*uxtb$/i.test(i.disasm ?? ""));
    const byte = read(s, b);
    requireValue(byte instanceof ExprNode && byte.typeInfo?.name === "UInt8");
  }
  if (i.isCall()) {
    requireValue(mn === "bl" && i.callTargetAddr !== undefined);
    s.call(i, out);
    return;
  }
  if (mn === "nop") return flags;
  if (/^(?:ld|st)(?:p|u?rb?)$/.test(mn)) {
    memory(i, s, out);
    return flags;
  }
  if (mn === "cmp") return [read(s, dst), read(s, a)];
  const set = (word: Word) => s.regs.set(reg(dst), word);
  const x = a && read(s, a), y = b && read(s, b);
  switch (mn) {
    case "adrp":
    case "mov":
      set(x);
      break;
    case "movk": {
      const current = read(s, dst), shift = i.opex?.operands?.[1]?.shift;
      requireValue(
        typeof current === "bigint" && typeof x === "bigint" &&
          (!shift || shift.type === "lsl"),
      );
      const amount = Number(shift?.value ?? 0);
      requireValue([0, 16, 32, 48].includes(amount) && (!extended || shift));
      const n = BigInt(amount);
      set((current & ~(65535n << n)) | (x << n));
      break;
    }
    case "orr":
      requireValue(typeof x === "bigint" && typeof y === "bigint");
      set(x | y);
      break;
    case "and":
      requireValue(
        y === 1n &&
          (typeof x === "bigint" ||
            x instanceof ExprNode && x.typeInfo?.name === "bool"),
      );
      set(typeof x === "bigint" ? x & y : x);
      break;
    case "add":
    case "sub": {
      const delta = integer(y) * (mn === "add" ? 1 : -1);
      if (typeof x === "bigint") set(x + BigInt(delta));
      else if (typeof x === "object" && "stack" in x) {
        set({ stack: x.stack + delta });
      } else {
        requireValue(
          typeof x === "object" && "metadata" in x && x.metadata === "$sypN" &&
            delta === 8,
        );
        set({ metadata: "$sypN+8" });
      }
      break;
    }
    case "adds":
      requireValue(
        dst instanceof IRRegister && dst.name.startsWith("x") &&
          (typeof x === "bigint" && y instanceof VarRefExpr &&
              y.typeInfo?.name === "Int" ||
            typeof y === "bigint" && x instanceof VarRefExpr &&
              x.typeInfo?.name === "Int"),
      );
      set(
        new BinaryExpr(
          r,
          Op.Add,
          expression(x, r),
          expression(y, r),
          new TypeInfo("Int", 64),
        ),
      );
      return;
    case "eor":
      requireValue(
        x instanceof ExprNode && x.typeInfo?.name === "UInt8" &&
          y instanceof ExprNode && y.typeInfo?.name === "UInt8",
      );
      set(new BinaryExpr(r, Op.Xor, x, y, x.typeInfo));
      break;
    case "subs":
      set(undefined);
      return [x, y];
    case "cset":
      if (i.condCode === "vs") set(undefined); // checked by the consuming overflow guard
      else {
        requireValue(flags && (i.condCode === "eq" || i.condCode === "ne"));
        set(compare(r, flags, i.condCode === "eq"));
      }
      break;
    case "csel": {
      requireValue(
        flags && isHalf(flags[0]) && flags[0].part === 1 &&
          flags[0].value.typeInfo?.name === "String?" && flags[1] === 0n &&
          i.condCode === "eq",
      );
      set({ optional: flags[0].value, fallback: x, payload: y });
      break;
    }
    default:
      throw new Unsupported();
  }
  return flags;
}

interface Iteration {
  header: IRBasicBlock;
  back?: Values;
}

// Bounded path evaluation keeps different definitions of a spill at a join
// separate until an actual Swift consumer determines their type.
class CollectionFlow {
  budget = 256;
  at?: IRInstruction;
  traps = new Set<number>();

  // Only fold the two signed range guards of a checked UInt8 conversion.
  // Validate every instruction in each failure path, including stack stores.
  private assertion(block: IRBasicBlock, s: Values) {
    const out: AstNode[] = [];
    while (
      block.successors.size === 1 && block.instructions.length === 1 &&
      block.instructions[0].mnemonic === "b"
    ) {
      requireValue(--this.budget > 0);
      block = [...block.successors][0];
    }
    const ops = block.instructions, trap = ops.at(-1), call = ops.at(-2);
    requireValue(
      !block.successors.size && trap?.opcode === IROpcode.Trap &&
        trap.mnemonic === "brk" &&
        call?.isCall() && call.callTarget === "Swift._assertionFailure",
    );
    for (const op of ops.slice(0, -2)) {
      requireValue(!op.isCall());
      step(op, s, out);
    }
    requireValue(!out.length && !s.partialGlobal && !s.buffers.size);
    this.traps.add(trap.addr);
  }

  trace(
    block: IRBasicBlock,
    s: Values,
    loop?: Iteration,
    replay = false,
    checkedSum?: BinaryExpr,
  ): AstNode[] {
    requireValue(--this.budget > 0 && !block.switchOp);
    const out: AstNode[] = [];
    if (block === loop?.header) {
      requireValue(
        !checkedSum && !loop.back && !s.pending && !s.lowerBound &&
          !s.buffers.size &&
          !s.partialGlobal,
      );
      loop.back = s;
      return [new ContinueNode([block.addr, block.endAddr])];
    }
    const start =
      block.instructions.some((i) =>
          i.callTarget === "Swift.IndexingIterator.next"
        )
        ? s.fork()
        : undefined;
    const last = block.instructions.at(-1);
    requireValue(last);
    let flags: Comparison | undefined;
    let sum: BinaryExpr | undefined;
    for (const i of block.instructions) {
      this.at = i;
      if (i === last && (i.isJump() || i.isReturn())) break;
      flags = step(i, s, out, flags);
      if (i.mnemonic === "adds") {
        const value = read(s, i.operands[0]);
        requireValue(value instanceof BinaryExpr);
        sum = value;
      }
    }
    const r = range(last), edges = [...block.successors];
    if (
      checkedSum && block.instructions.length === 1 && last.mnemonic === "b" &&
      edges.length === 1 && last.jump === edges[0].addr
    ) {
      return this.trace(edges[0], s, loop, false, checkedSum);
    }
    if (checkedSum) {
      // The exact sum must feed the checked conversion, with no intervening
      // effects. Swift Int addition in UInt8(a + b) already traps on overflow.
      requireValue(
        last.mnemonic === "tbz" && edges.length === 2 &&
          read(s, last.operands[0]) === checkedSum &&
          read(s, last.operands[1]) === 63n &&
          !out.length && block.instructions.slice(0, -1).every((i) =>
            i.mnemonic === "ldr"
          ),
      );
    }
    if (!edges.length) {
      requireValue(
        !s.pending && !s.lowerBound && !s.buffers.size && !s.partialGlobal,
      );
      if (last.isReturn()) {
        const sp = s.regs.get("sp");
        requireValue(typeof sp === "object" && "stack" in sp && sp.stack === 0);
        out.push(new ReturnNode(r, expression(s.regs.get("x0"), r)));
      } else requireValue(last.callTarget === "exit");
      return out;
    }
    if (edges.length === 1) {
      requireValue(
        !last.isJump() || last.mnemonic === "b" && last.jump === edges[0].addr,
      );
      return out.concat(this.trace(edges[0], s, loop));
    }
    const yes = edges.find((b) => b.addr === last.jump),
      no = edges.find((b) => b.addr === last.fail);
    requireValue(
      edges.length === 2 && yes && no && yes !== no && last.isJump(),
    );
    const [arg, bit] = last.operands;
    let test: ExprNode;
    if (last.mnemonic === "tbnz" || last.mnemonic === "blo") {
      const trap = yes.instructions[0];
      requireValue(
        yes.instructions.length === 1 && !yes.successors.size &&
          trap.opcode === IROpcode.Trap &&
          trap.expr instanceof SystemEffectExpression,
      );
      this.traps.add(trap.addr);
      if (last.mnemonic === "tbnz") {
        const [add, save, set] = block.instructions.slice(-4);
        requireValue(
          sum && add?.mnemonic === "adds" &&
            save?.mnemonic === "str" &&
            reg(save.operands[0]) === reg(add.operands[0]) &&
            set?.mnemonic === "cset" && set.condCode === "vs" &&
            reg(set.operands[0]) === reg(arg) && read(s, bit) === 0n,
        );
        return out.concat(this.trace(no, s, loop, false, sum));
      }
      // Array counts are nonnegative. Preserve the bounds check even if
      // the same property was read on an earlier path.
      requireValue(
        flags && flags[0] instanceof MemberAccessExpr &&
          flags[0].member === "count" && typeof flags[1] === "bigint" &&
          flags[1] >= 0n,
      );
      const test = new BinaryExpr(
        r,
        Op.Lt,
        flags[0],
        expression(flags[1], r),
        TypeInfo.boolean(),
      );
      const site = range(trap);
      const stop = new CallExpr(
        site,
        trap.expr.intrinsic,
        trap.operands.map((op) => expression(read(s, op), site)),
        new TypeInfo("void", 0),
      );
      stop.callKind = "system-effect";
      stop.doesNotReturn = true;
      stop.machineClobbers = [];
      out.push(
        new IfNode(
          r,
          test,
          new BlockNode(site, [new ExprStmtNode(site, stop)]),
        ),
      );
      return out.concat(this.trace(no, s, loop));
    }
    if (last.mnemonic === "tbz") {
      const x = read(s, arg);
      requireValue(x instanceof ExprNode);
      if (read(s, bit) === 63n && x.typeInfo?.name === "Int") {
        this.assertion(no, s.fork());
        s.lowerBound = x;
        return out.concat(this.trace(yes, s, loop));
      }
      requireValue(
        read(s, bit) === 0n && x.typeInfo?.name === "bool" && s.pending === x,
      );
      s.pending = undefined;
      test = negateExpression(x);
    } else if (last.mnemonic === "bge") {
      requireValue(
        flags && flags[0] === 255n && s.lowerBound && flags[1] === s.lowerBound,
      );
      this.assertion(no, s.fork());
      const type = new TypeInfo("UInt8", 8);
      const value = new CastExpr(r, type, s.lowerBound);
      s.checked.set(s.lowerBound, s.bind("byte", value, type, out));
      s.lowerBound = undefined;
      return out.concat(this.trace(yes, s, loop));
    } else if (last.mnemonic === "cbz") {
      const x = read(s, arg);
      requireValue(isHalf(x) && x.part === 1 && x.value === s.pending);
      if (s.nil.has(x.value)) {
        return out.concat(this.trace(s.nil.get(x.value) ? yes : no, s, loop));
      }
      test = new BinaryExpr(r, Op.Eq, x.value, new VarRefExpr(r, "nil"));
      const fallback = s.fork();
      fallback.nil.set(x.value, true);
      s.nil.set(x.value, false);
      out.push(
        new IfNode(
          r,
          test,
          new BlockNode(r, this.trace(yes, fallback, loop)),
          new BlockNode(r, this.trace(no, s, loop)),
        ),
      );
      return out;
    } else {
      requireValue(
        flags && (last.mnemonic === "beq" || last.mnemonic === "bne"),
      );
      const [tag, absent] = flags;
      if (typeof tag === "object" && "end" in tag) {
        requireValue(
          start && !loop && !out.length && absent === 1n &&
            last.mnemonic === "beq" && !s.pending,
        );
        const iteration: Iteration = { header: block };
        const body = this.trace(no, s.fork(), iteration);
        const back = iteration.back;
        requireValue(back && back.globals.size === start.globals.size);
        // Replay with loop-carried definitions removed. A stale spill or
        // register used on a later iteration must not become an invariant.
        if (!replay) {
          for (const [k, v] of start.regs) {
            if (back.regs.get(k) !== v) start.regs.delete(k);
          }
          for (const [k, v] of start.stack) {
            if (back.stack.get(k) !== v) start.stack.delete(k);
          }
          return this.trace(block, start, undefined, true);
        }
        const node = new LoopNode(r, LoopType.ForIn);
        node.iterationVariable = new VarRefExpr(r, "i");
        node.iterable = tag.end;
        node.body = new BlockNode(r, body);
        return [node, ...this.trace(yes, s)];
      }
      test = compare(r, flags, last.mnemonic === "beq");
    }
    out.push(
      new IfNode(
        r,
        test,
        new BlockNode(r, this.trace(yes, s.fork(), loop)),
        new BlockNode(r, this.trace(no, s, loop)),
      ),
    );
    return out;
  }
}

export function recoverSwiftCollections(
  fn: FunctionNode,
  ir: IRFunction,
  r2: Radare2Interface,
) {
  const signature = r2.getFunctionSignature?.(ir.addr);
  if (
    !ir.entryBlock || ir.basicBlocks.size > 64 || ir.exceptionHandlers.length ||
    fn.receiver || fn.symbolAliases?.length || fn.swiftWitnesses?.length ||
    signature?.reflowExactSignature || signature?.reflowNativeSourceSignature ||
    signature?.reflowReturnRegister || signature?.reflowDisplayName
  ) return false;
  const info = swiftSymbolInfo(r2.getMangledName?.(ir.addr));
  const entry = /^(?:(?:dbg|sym)\.)?main$/.test(fn.name) && !info;
  if (!entry && !stringPredicate(info)) return false;
  const ops = [...ir.basicBlocks.values()].flatMap((b) => b.instructions);
  if (
    ops.length > 1024 ||
    ops.some((i) => i.sourceStatement || i.sourceCondition || i.sourceReturn) ||
    !ops.some((i) =>
      i.isCall() &&
      (entry
        ? [
          "Swift.CommandLine.arguments.getter",
          "Swift.print",
          "Swift.readLine",
        ]
        : [
          "Swift.String.utf8.getter",
          "Swift._copyCollectionToContiguousArray",
        ]).includes(i.callTarget ?? "")
    )
  ) return false;
  const flow = new CollectionFlow();
  const values = new Values(r2);
  const param = new VarRefExpr(fn.addrRange, "input", swiftStringTypeInfo());
  if (!entry) {
    const [a, b] = halves(param);
    values.regs.set("x0", a);
    values.regs.set("x1", b);
  }
  try {
    const stmts = structureCollectionFlow(flow.trace(ir.entryBlock, values));
    // A whole-function rewrite must account for every trap and cannot
    // silently cover an instruction whose semantics are still unknown.
    requireValue(ops.every((i) =>
      !i.unlifted?.length &&
      (i.opcode !== IROpcode.Trap || flow.traps.has(i.addr))
    ));
    const calls = new Set<number>();
    walkAst(stmts, (node) => {
      if (node instanceof CallExpr) {
        requireValue(!calls.has(node.addrRange[0]));
        calls.add(node.addrRange[0]);
      }
    });
    for (const name of values.names.values()) {
      const decl = new VariableDeclNode(
        fn.addrRange,
        name,
        swiftStringTypeInfo(),
      );
      decl.immutable = true;
      stmts.unshift(decl);
    }
    if (stringPredicate(info)) {
      foldSwiftByteEquality(stmts);
      fn.name = fn.signature.name = info.path[1];
      fn.signature.parameters = [{
        name: param.name,
        type: swiftStringTypeInfo(),
        storage: "x0",
        label: info.labels[0],
      }];
    } else {
      // The entry path starts without values in x0/x1. A successful trace
      // consumed CommandLine.arguments directly, never the C entry slots.
      fn.name = fn.signature.name = "main";
      fn.signature.parameters = [];
    }
    fn.attributes = { ...fn.attributes, method: false };
    fn.hasCustomFrame = false;
    fn.body.statements = stmts;
    return true;
  } catch (e) {
    if (!(e instanceof Unsupported)) throw e;
    log.debug(
      `Unsupported collection operation near ${
        flow.at?.addr.toString(16)
      } ${flow.at?.disasm}`,
    );
    return false;
  }
}
