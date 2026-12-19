import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConditionalExpression,
  ConstantExpression,
  IRBasicBlock,
  IRConstant,
  IRExpression,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  SystemEffectExpression,
  UnaryOpExpression,
  UnknownEffectExpression,
} from "../ir/IR.ts";
import { BinaryOperator as B, UnaryOperator as U } from "../ir/IRTypes.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import type { FunctionCFG, Radare2Interface } from "../r2/RadareInterface.ts";

const reg = (name: string) => new RegisterExpression(new IRRegister(name, 32));
const c = (n: number) => new ConstantExpression(new IRConstant(n, 32));
const bin = (op: B, a: IRExpression, b: IRExpression) =>
  new BinaryOpExpression(op, a, b);
const set = (dst: IRExpression, src: IRExpression) =>
  new AssignExpression(dst, src);
function narrow(v: IRExpression, bits: number): IRExpression {
  if (
    bits === 32 || v instanceof MemoryExpression && v.integer?.bits === bits
  ) return v;
  const mask = 2 ** bits - 1;
  if (
    v instanceof BinaryOpExpression && v.op === B.And &&
    v.right instanceof ConstantExpression
  ) {
    const previous = Number(v.right.constant.value);
    if (previous >= 0 && previous <= mask) return v;
    return bin(B.And, v.left, c((previous & mask) >>> 0));
  }
  return v instanceof ConstantExpression
    ? c(Number(v.constant.value) & mask)
    : bin(B.And, v, c(mask));
}
function sign(v: IRExpression, bits: number): IRExpression {
  if (bits === 32) return v;
  if (
    v instanceof BinaryOpExpression && v.right instanceof ConstantExpression
  ) {
    const width = Number(v.right.constant.value);
    if (v.op === B.SignExt && width <= bits) return v;
    if (v.op === B.And && width === 2 ** bits - 1) v = v.left;
  }
  return new BinaryOpExpression(
    B.SignExt,
    v,
    c(bits),
    integerSemantics(32, true, bits),
  );
}
const arithmetic: Record<string, B> = {
  add: B.Add,
  adda: B.Add,
  addi: B.Add,
  addq: B.Add,
  sub: B.Sub,
  suba: B.Sub,
  subi: B.Sub,
  subq: B.Sub,
  and: B.And,
  andi: B.And,
  or: B.Or,
  ori: B.Or,
  eor: B.Xor,
  eori: B.Xor,
  lsl: B.Shl,
  asl: B.Shl,
  lsr: B.Shr,
  asr: B.Sar,
};
const branches: Record<string, B> = {
  beq: B.Eq,
  bne: B.Ne,
  bgt: B.Gt,
  bge: B.Ge,
  blt: B.Lt,
  ble: B.Le,
  bhi: B.Gt,
  bcc: B.Ge,
  bhs: B.Ge,
  bcs: B.Lt,
  blo: B.Lt,
  bls: B.Le,
  bmi: B.Lt,
  bpl: B.Ge,
};

type Comparison = {
  left: IRExpression;
  right: IRExpression;
  bits: number;
  zeroOnly?: boolean;
};

function bitTest(left: IRExpression, mask: number): Comparison {
  return {
    left: bin(B.And, left, c(mask)),
    right: c(0),
    bits: 32,
    zeroOnly: true,
  };
}

function compare(mnemonic: string, flags: Comparison): IRExpression {
  const { left, right, bits } = flags;
  const cast = /^(bgt|bge|blt|ble|bmi|bpl)$/.test(mnemonic) ? sign : narrow;
  return bin(
    branches[mnemonic],
    cast(left, bits),
    right instanceof ConstantExpression && right.constant.value === 0
      ? right
      : cast(right, bits),
  );
}

// Byte/word writes to a data register leave the upper bits intact.
function write(
  dst: IRExpression,
  value: IRExpression,
  bits: number,
  previous?: number,
) {
  if (
    bits < 32 && dst instanceof RegisterExpression &&
    dst.register.name.startsWith("d")
  ) {
    const mask = 2 ** 32 - 2 ** bits;
    // ANDI preserves the high bits with ones. ORI and EORI already
    // preserve them when the immediate is confined to the low part.
    if (
      value instanceof BinaryOpExpression && value.left === dst &&
      value.right instanceof ConstantExpression &&
      (value.op === B.And || value.op === B.Or || value.op === B.Xor)
    ) {
      const immediate = Number(value.right.constant.value) & ~mask;
      if (previous !== undefined) {
        const result = value.op === B.And
          ? previous & (mask | immediate)
          : value.op === B.Or
          ? previous | immediate
          : previous ^ immediate;
        return set(dst, c(result >>> 0));
      }
      return set(
        dst,
        bin(
          value.op,
          dst,
          c(value.op === B.And ? mask + immediate : immediate),
        ),
      );
    }
    const high = previous === undefined
      ? bin(B.And, dst, c(mask))
      : c((previous & mask) >>> 0);
    value = narrow(value, bits);
    if (!(high instanceof ConstantExpression && high.constant.value === 0)) {
      value = bin(B.Or, high, value);
    }
  }
  return set(dst, value);
}

function memory(
  base: string | undefined,
  offset: number,
  bits: number,
  symbol?: string,
) {
  const ref = new IRMemoryRef(
    base ? reg(base).register : undefined,
    offset,
    undefined,
    1,
    bits,
  );
  ref.symbol = symbol;
  return new MemoryExpression(ref);
}

/** Use the raw opcode for addressing modes: m68k opex omits PC and
 * pre/postincrement registers, and disasm substitutes flag names. */
function operand(
  text: string,
  bits: number,
  ptr: number | undefined,
  globals: ReadonlyMap<number, string> | undefined,
  gp?: number,
): IRExpression | undefined {
  if (/^[ad][0-7]$/.test(text)) return reg(text);
  if (/^-?(?:0x[\da-f]+|\d+)$/.test(text)) return c(parseInt(text, 0));
  const absolute = /^(0x[\da-f]+)\.[wl]$/.exec(text);
  if (absolute) {
    const addr = Number(absolute[1]);
    return memory(undefined, addr, bits, globals?.get(addr));
  }
  // 68020 memory-indirect mode reads the base pointer before adding
  // the outer displacement. The base is a slot, not the final address.
  const indirect =
    /^\(\[(-?0x[\da-f]+), (a[0-7])\], (-?0x[\da-f]+|([ad][0-7])\.l \* ([248]))\)$/
      .exec(
        text,
      );
  if (indirect) {
    const offset = parseInt(indirect[1], 0);
    const slot = indirect[2] === "a4" && gp !== undefined
      ? memory(undefined, gp + offset, 32, globals?.get(gp + offset))
      : memory(indirect[2], offset, 32);
    return new UnaryOpExpression(
      "*",
      bin(
        B.Add,
        slot,
        indirect[4]
          ? bin(B.Mul, reg(indirect[4]), c(Number(indirect[5])))
          : c(parseInt(indirect[3], 0)),
      ),
      integerSemantics(bits),
    );
  }
  const indexed =
    /^(-?0x[\da-f]+)?\((?:(a[0-7]|pc), )?([ad][0-7])\.([wl])(?: \* ([248]))?\)$/
      .exec(text);
  if (indexed) {
    const ref = new IRMemoryRef(
      !indexed[2] || indexed[2] === "pc" ? undefined : reg(indexed[2]).register,
      parseInt(indexed[1] ?? "0", 0),
      reg(indexed[3]).register,
      Number(indexed[5] ?? 1),
      bits,
    );
    if (indexed[4] === "w") ref.indexSignedBits = 16;
    return new MemoryExpression(ref);
  }
  const m = /^(?:(-?0x[\da-f]+)|-)?\((a[0-7]|pc)\)\+?$/.exec(text);
  if (!m) return;
  if (
    m[2] === "pc" ||
    m[2] === "a4" && m[1] && (ptr !== undefined || gp !== undefined)
  ) {
    const addr = ptr ?? (m[2] === "a4" ? gp! : 0) + parseInt(m[1], 0);
    if (!Number.isSafeInteger(addr)) return;
    return memory(undefined, addr, bits, globals?.get(addr));
  }
  return memory(m[2], m[1] ? parseInt(m[1], 0) : 0, bits);
}

function address(
  src: MemoryExpression,
  r2: Radare2Interface,
  pcRelative: boolean,
): IRExpression {
  const { base, offset, index, scale, indexSignedBits } = src.memref;
  if (index) {
    const idx = indexSignedBits
      ? sign(reg(index.name), indexSignedBits)
      : reg(index.name);
    const start = base ? reg(base.name) : c(offset);
    const address = base && offset ? bin(B.Add, start, c(offset)) : start;
    return bin(B.Add, address, scale === 1 ? idx : bin(B.Mul, idx, c(scale)));
  }
  if (base) {
    return offset ? bin(B.Add, reg(base.name), c(offset)) : reg(base.name);
  }
  const addr = c(offset);
  if (pcRelative) {
    const text = r2.getStringAt?.(offset)?.string;
    if (text) addr.constant.resolvedString = text;
  }
  if (src.memref.symbol) return new UnaryOpExpression(U.AddressOf, src);
  if (!addr.constant.resolvedString && offset >= 256) {
    addr.constant.integerFormat = { base: 16, bits: 32 };
  }
  return addr;
}

function libraryCall(
  inst: IRInstruction,
  r2: Radare2Interface,
  fn: IRFunction,
) {
  if (
    inst.callTargetAddr !== undefined ||
    !/^4eae[89a-f][\da-f]{3}$/i.test(inst.bytes ?? "")
  ) return;
  // The linked BeginIO stub has a zignature, not a fixed library base.
  if (fn.name === "amiga.lib.BeginIO" && inst.bytes === "4eaeffe2") {
    inst.callTarget = "BeginIO";
    inst.explicitCallArgRegisters = ["a1"];
    return;
  }
  const match = /^[a-zA-Z0-9_]+\.library\.([a-zA-Z_]\w*)$/.exec(
    inst.annotation ?? "",
  );
  if (!match) return;
  inst.callTarget = match[1];
  const type = r2.getFunctionType?.(match[1]);
  if (!Array.isArray(type?.args)) return;
  const registers = type.args.map((arg) => arg.loc);
  if (
    registers.every((name): name is string =>
      typeof name === "string" && /^[ad][0-7]$/.test(name)
    )
  ) {
    inst.explicitCallArgRegisters = registers;
    inst.callStorage = {
      argumentRegisters: registers,
      returnRegister: type.ret_reg,
    };
  }
}

// Fold contiguous, call-clobbered argument setup. Stop at any other effect,
// including a second definition of a register or an auto-increment load.
function vectorArguments(
  block: IRBasicBlock,
  index: number,
  registers: string[],
) {
  const values = new Map<string, IRExpression>();
  const setup: IRInstruction[] = [];
  for (let i = index - 1; i >= 0; i--) {
    const inst = block.instructions[i];
    const effect = inst.expr;
    if (
      inst.esil?.trim() || inst.exprs ||
      !(effect instanceof AssignExpression) ||
      !(effect.dst instanceof RegisterExpression)
    ) break;
    const name = effect.dst.register.name;
    if (
      name === "a6" && effect.src instanceof MemoryExpression &&
      effect.src.memref.symbol?.endsWith("Base")
    ) {
      setup.push(inst);
      break;
    }
    if (
      !/^[ad][01]$/.test(name) || !registers.includes(name) || values.has(name)
    ) break;
    const value = effect.src;
    if (
      !(value instanceof ConstantExpression ||
        value instanceof RegisterExpression ||
        value instanceof MemoryExpression && !value.memref.base &&
          !value.memref.index)
    ) break;
    if (
      value instanceof RegisterExpression && values.has(value.register.name)
    ) break;
    // A copy such as CLR D0 / MOVE D0,D1 can reuse an immediate, but
    // must not evaluate a load twice.
    for (const [other, src] of values) {
      if (src instanceof RegisterExpression && src.register.name === name) {
        if (!(value instanceof ConstantExpression)) return;
        values.set(other, value);
      }
    }
    values.set(name, value);
    setup.push(inst);
  }
  if (setup.length) {
    block.instructions[index].explicitCallArgs = registers.map((name) =>
      values.get(name) ?? reg(name)
    );
    for (const inst of setup) inst.expr = undefined;
  }
}

// A call may have several incoming blocks, each pushing a different error
// message. Keep the assignment on its edge and use one slot at the join.
function stackArguments(
  fn: IRFunction,
  pushes: Map<IRInstruction, AssignExpression>,
) {
  const folded = new Map<IRInstruction, number>();
  for (const block of fn.basicBlocks.values()) {
    for (const [i, call] of block.instructions.entries()) {
      if (!call.isCall() || call.esil?.trim()) continue;
      if (call.explicitCallArgRegisters) {
        vectorArguments(block, i, call.explicitCallArgRegisters);
        continue;
      }
      if (call.callTargetAddr === undefined) continue;
      const incoming = i
        ? [{ block, end: i }]
        : [...block.predecessors].map((b) => ({
          block: b,
          end: b.successors.size === 1
            ? b.instructions.length - (b.instructions.at(-1)?.isJump() ? 1 : 0)
            : 0,
        }));
      const args: IRExpression[] = [];
      while (
        incoming.length &&
        incoming.every((path) =>
          pushes.has(path.block.instructions[path.end - 1])
        )
      ) {
        const name = "arg_" + call.addr.toString(16) + "_" + args.length;
        for (const path of incoming) {
          const push = path.block.instructions[--path.end];
          const { src, dst } = pushes.get(push)!;
          folded.set(push, -(dst as MemoryExpression).memref.offset);
          push.exprs = undefined;
          if (i) {
            args.push(src);
            push.expr = undefined;
            continue;
          }
          const slot = reg(name);
          slot.register.temporary = true;
          push.expr = set(slot, src);
        }
        if (!i) args.push(reg(name));
      }
      if (args.length) call.explicitCallArgs = args;
    }
  }
  return folded;
}

// Folding a push removes its SP change. Account for it until the caller
// releases those exact bytes, including delayed cleanup across calls.
function balanceStack(
  fn: IRFunction,
  folded: Map<IRInstruction, number>,
  refs: Map<IRInstruction, IRMemoryRef[]>,
) {
  if (!folded.size) return;
  function transfer(block: IRBasicBlock, depth: number, apply: boolean) {
    for (const inst of block.instructions) {
      if (depth) {
        if (apply) {
          for (const ref of refs.get(inst) ?? []) ref.offset -= depth;
        }
        const effect = inst.expr;
        if (
          effect instanceof AssignExpression &&
          effect.dst instanceof RegisterExpression &&
          !inst.esil?.trim() && effect.src instanceof BinaryOpExpression &&
          effect.src.op === B.Add &&
          effect.src.left instanceof RegisterExpression &&
          effect.src.left.register.name === "a7" &&
          effect.src.right instanceof ConstantExpression
        ) {
          const offset = Number(effect.src.right.constant.value);
          if (effect.dst.register.name !== "a7") {
            if (apply) effect.src.right = c(offset - depth);
          } else if (offset > 0 && offset <= depth) {
            depth -= offset;
            if (apply) inst.expr = undefined;
          } else {
            depth = 0;
          }
        }
      }
      depth += folded.get(inst) ?? 0;
    }
    return depth;
  }
  // Cleanup blocks can precede their callers in address order. Wait for
  // agreement from the incoming paths before changing any stack reference.
  const depths = new Map<IRBasicBlock, number | null>();
  const queue: IRBasicBlock[] = [];
  for (const block of fn.basicBlocks.values()) {
    if (block === fn.entryBlock || !block.predecessors.size) {
      depths.set(block, 0);
      queue.push(block);
    }
  }
  for (const block of queue) {
    const depth = transfer(block, depths.get(block) ?? 0, false);
    for (const next of block.successors) {
      const current = depths.get(next);
      if (current === null || current === depth) continue;
      depths.set(next, current === undefined ? depth : null);
      queue.push(next);
    }
  }
  for (const block of fn.basicBlocks.values()) {
    transfer(block, depths.get(block) ?? 0, true);
  }
}

// MOVEM reverses the encoded register mask for predecrement stores.
// Expand ordinary data transfers in memory order, keeping the base stable.
function moveMultiple(
  inst: IRInstruction,
  args: string[],
  stackRefs: Map<IRInstruction, IRMemoryRef[]>,
) {
  const store = /^-\((a[0-6])\)$/.exec(args[1]);
  const load = /^(-?0x[\da-f]+)?\((a[0-7])\)$/.exec(args[0]);
  if ((!store && !load) || !inst.bytes || inst.bytes.length < 8) return false;
  const mask = parseInt(inst.bytes.slice(4, 8), 16);
  const base = store ? store[1] : load![2];
  const names: string[] = [];
  for (let n = 0; n < 16; n++) {
    if (mask & (1 << (store ? 15 - n : n))) {
      names.push((n < 8 ? "d" : "a") + (n & 7));
    }
  }
  if (!names.length || names.includes(base)) return false;
  const start = store ? -4 * names.length : parseInt(load![1] ?? "0", 0);
  const cells = names.map((_, i) => memory(base, start + 4 * i, 32));
  if (base === "a7") stackRefs.set(inst, cells.map((cell) => cell.memref));
  inst.exprs = names.map((name, i) =>
    store ? set(cells[i], reg(name)) : set(reg(name), cells[i])
  );
  if (store) inst.exprs.push(set(reg(base), bin(B.Sub, reg(base), c(-start))));
  inst.opcode = IROpcode.Assign;
  inst.expr = inst.exprs.at(-1);
  return true;
}

/** Fallback for the Capstone m68k decoder, which supplies operands without ESIL. */
export function liftM68k(
  fn: IRFunction,
  cfg: FunctionCFG,
  r2: Radare2Interface,
) {
  const globals = r2.getAmigaGlobals?.();
  const pushes = new Map<IRInstruction, AssignExpression>();
  const stackRefs = new Map<IRInstruction, IRMemoryRef[]>();
  const ops = new Map(
    cfg.blocks.flatMap((b) => b.ops.map((op) => [op.addr, op] as const)),
  );
  // Recover the configured A4 base only from resolved A4-relative references.
  const seeds = new Set<number>();
  for (const op of ops.values()) {
    const disp = /(-?0x[\da-f]+)\(a4\)/.exec(op.opcode ?? "");
    if (disp && op.ptr !== undefined) seeds.add(op.ptr - parseInt(disp[1], 0));
  }
  const gp = seeds.size === 1 ? [...seeds][0] : undefined;
  const comparisons = new Map<IRBasicBlock, Comparison>();
  for (const block of fn.basicBlocks.values()) {
    const constants = new Map<string, number>();
    let lastWrite: {
      inst: IRInstruction;
      name: string;
      bits: number;
      value: IRExpression;
      copiedFrom?: string;
    } | undefined;
    let flags: Comparison | undefined;
    if (block.predecessors.size === 1) {
      flags = comparisons.get([...block.predecessors][0]);
    }
    // agfj can report a stray invalid byte inside a decoded instruction
    // when an auto-detected string starts in its immediate field.
    block.instructions = block.instructions.filter((inst, i, all) =>
      !((inst.opType === "invalid" || inst.opType === "ill") && i &&
        all[i - 1].addr < inst.addr &&
        all[i - 1].endAddr >= inst.endAddr)
    );
    for (const inst of block.instructions) {
      const previous = lastWrite;
      lastWrite = undefined;
      const op = ops.get(inst.addr);
      if (!op || op.esil?.trim()) constants.clear();
      if (inst.isCall()) {
        if (inst.callTargetAddr !== undefined && !inst.callTarget) {
          inst.callTarget = "fcn." +
            inst.callTargetAddr.toString(16).padStart(8, "0");
        }
        if (globals) libraryCall(inst, r2, fn);
        if (inst.explicitCallArgRegisters) {
          constants.delete("d0");
          constants.delete("d1");
        } else constants.clear();
        flags = undefined;
        continue;
      }
      if (!op || op.esil?.trim() || inst.isReturn()) {
        flags = undefined;
        continue;
      }
      const text = (op.opcode ?? op.disasm ?? "").toLowerCase();
      const [, mnemonic, width, operands] =
        /^(\w+)(?:\.([bwl]))?(?: (.*))?$/.exec(text) ?? [];
      const args = operands?.split(/, (?![^()]*\))/) ?? [];
      const bits = width === "b" ? 8 : width === "w" ? 16 : 32;
      const unknown = () => {
        constants.clear();
        flags = undefined;
        inst.unlifted = ["<m68k-instruction>"];
        inst.expr = new UnknownEffectExpression(
          "unsupported m68k instruction: " + text,
        );
      };
      if (inst.isJump()) {
        if (op.jump === undefined) {
          const target = operand(args[0], bits, op.ptr, globals, gp);
          if (target instanceof MemoryExpression) {
            inst.expr = new SystemEffectExpression(
              "control",
              "indirect-jump",
              [],
              [address(target, r2, false)],
            );
            continue;
          }
          unknown();
          continue;
        }
        const jump = set(reg("pc"), c(op.jump));
        if (inst.opcode === IROpcode.Jmp) inst.expr = jump;
        else if (mnemonic === "dbra" && /^d[0-7]$/.test(args[0])) {
          const counter = reg(args[0]);
          inst.expr = new ConditionalEffectExpression(
            bin(B.Ne, narrow(counter, 16), c(65535)),
            [jump],
          );
          inst.exprs = [
            write(counter, bin(B.Sub, counter, c(1)), 16),
            inst.expr,
          ];
        } else if (
          flags && branches[mnemonic] &&
          (!flags.zeroOnly || /^(beq|bne)$/.test(mnemonic))
        ) {
          inst.expr = new ConditionalEffectExpression(
            compare(mnemonic, flags),
            [jump],
          );
        } else unknown();
        continue;
      }
      if (mnemonic === "nop") continue;
      if (mnemonic === "movem") {
        constants.clear();
        if (/-\(a7\)|\(a7\)\+/.test(text)) continue;
        if (bits === 32 && moveMultiple(inst, args, stackRefs)) continue;
        unknown();
        continue;
      }
      const field = /^d([0-7])\{(\d+):(\d+)\}$/.exec(args[0]);
      if (
        field &&
        (mnemonic === "bftst" ||
          mnemonic === "bfextu" && /^d[0-7]$/.test(args[1]))
      ) {
        const count = Number(field[3]), shift = 32 - Number(field[2]) - count;
        if (shift >= 0 && count > 0) {
          const source = reg("d" + field[1]);
          if (mnemonic === "bftst") {
            flags = bitTest(source, (2 ** count - 1) * 2 ** shift);
            continue;
          }
          inst.expr = set(
            reg(args[1]),
            narrow(bin(B.Shr, source, c(shift)), count),
          );
          constants.delete(args[1]);
          flags = undefined;
          continue;
        }
      }
      const readOperand = (arg: string) => {
        const value = operand(arg, bits, op.ptr, globals, gp);
        if (value instanceof MemoryExpression && arg?.startsWith("-(")) {
          value.memref.offset = -bits / 8;
        }
        if (
          value instanceof MemoryExpression &&
          value.memref.base?.name === "a7" && arg !== "-(a7)"
        ) {
          const refs = stackRefs.get(inst) ?? [];
          refs.push(value.memref);
          stackRefs.set(inst, refs);
        }
        return value;
      };
      const src = readOperand(args[0]);
      const dst = args.length === 2 ? readOperand(args[1]) : src;
      if (!src || !dst) {
        unknown();
        continue;
      }
      if (mnemonic === "btst" && src instanceof ConstantExpression) {
        const width = dst instanceof RegisterExpression ? 32 : 8;
        flags = bitTest(dst, 2 ** (Number(src.constant.value) & (width - 1)));
        continue;
      }
      if (mnemonic === "tst" || /^cmp[ia]?$/.test(mnemonic)) {
        flags = { left: dst, right: mnemonic === "tst" ? c(0) : src, bits };
        continue;
      }
      let value: IRExpression;
      if (
        (mnemonic === "lea" || mnemonic === "pea") &&
        src instanceof MemoryExpression
      ) {
        value = address(src, r2, args[0].endsWith("(pc)"));
      } else if (mnemonic === "moveq" && src instanceof ConstantExpression) {
        value = c(Number(src.constant.value) << 24 >> 24);
      } else if (mnemonic === "move" || mnemonic === "movea") {
        value = mnemonic === "movea" && bits === 16
          ? sign(src, 16)
          : narrow(src, bits);
      } else if (mnemonic === "clr") value = c(0);
      else if ((mnemonic === "seq" || mnemonic === "sne") && flags) {
        value = new ConditionalExpression(
          compare(mnemonic === "seq" ? "beq" : "bne", flags),
          c(255),
          c(0),
        );
      } else if (mnemonic === "swap" && dst instanceof RegisterExpression) {
        value = bin(
          B.Or,
          bin(B.Shl, narrow(dst, 16), c(16)),
          bin(B.Shr, dst, c(16)),
        );
      } else if (
        /^mul[su]$/.test(mnemonic) && bits === 32 &&
        dst instanceof RegisterExpression
      ) {
        value = bin(B.Mul, dst, src);
      } else if (mnemonic === "ext" || mnemonic === "extb") {
        const from = mnemonic === "extb" || bits === 16 ? 8 : 16;
        // EXT consumes only the low byte/word. The intervening merge of
        // the old high bits is dead if the extension overwrites them.
        if (
          previous && previous.name === args[0] && previous.bits >= from &&
          previous.bits <= bits
        ) {
          value = sign(previous.value, from);
          previous.inst.expr = undefined;
        } else value = sign(src, from);
      } else if (mnemonic === "not" || mnemonic === "neg") {
        const known = constants.get(args[0]);
        value = known === undefined
          ? new UnaryOpExpression(
            mnemonic === "not" ? U.BitwiseNot : U.Neg,
            src,
          )
          : c(mnemonic === "not" ? ~known : -known);
      } else if (arithmetic[mnemonic]) {
        value = arithmetic[mnemonic] === B.Sub && args[0] === args[1]
          ? c(0)
          : bin(arithmetic[mnemonic], dst, src);
      } else {
        unknown();
        continue;
      }
      inst.opcode = IROpcode.Assign;
      if (mnemonic === "pea" || args.at(-1) === "-(a7)") {
        const size = Math.max(2, bits / 8);
        const store = set(memory("a7", -size, bits), value);
        pushes.set(inst, store);
        inst.expr = set(reg("a7"), bin(B.Sub, reg("a7"), c(size)));
        inst.exprs = [store, inst.expr];
        if (mnemonic !== "pea") flags = undefined;
        continue;
      }
      const name = args.at(-1)!;
      const assignment = write(dst, value, bits, constants.get(name));
      inst.expr = assignment;
      if (/^d[0-7]$/.test(name)) {
        if (assignment.src instanceof ConstantExpression) {
          constants.set(name, Number(assignment.src.constant.value));
        } else constants.delete(name);
        if (!args.some((arg) => arg.endsWith(")+") || arg.startsWith("-("))) {
          const copiedFrom =
            mnemonic === "move" && src instanceof RegisterExpression
              ? src.register.name
              : undefined;
          lastWrite = { inst, name, bits, value, copiedFrom };
        }
      } else if (
        previous?.copiedFrom && dst instanceof RegisterExpression &&
        src instanceof RegisterExpression &&
        src.register.name !== previous.name &&
        name !== previous.copiedFrom && args.length === 2
      ) {
        // An independent address calculation can separate MOVE.W and EXT.L.
        lastWrite = previous;
      }
      if (mnemonic === "seq" || mnemonic === "sne") {
        flags = undefined;
      } else if (
        dst instanceof RegisterExpression && dst.register.name.startsWith("a")
      ) {
        if (args.at(-1) !== "a7") flags = undefined;
      } else {
        flags = { left: dst, right: c(0), bits };
      }
      for (const arg of args) {
        const auto = /^(?:-\((a[0-7])\)|\((a[0-7])\)\+)$/.exec(arg);
        if (auto) {
          const base = auto[1] ?? auto[2];
          const stride = base === "a7" && bits === 8 ? 2 : bits / 8;
          if (
            flags && flags.left instanceof MemoryExpression &&
            flags.left.memref.base?.name === base
          ) {
            flags.left = memory(base, auto[1] ? 0 : -stride, bits);
          }
          const update = set(
            reg(base),
            bin(auto[1] ? B.Sub : B.Add, reg(base), c(stride)),
          );
          inst.exprs ??= [inst.expr];
          inst.exprs.push(update);
          inst.expr = update;
        }
      }
    }
    if (flags) comparisons.set(block, flags);
  }
  balanceStack(fn, stackArguments(fn, pushes), stackRefs);
}
