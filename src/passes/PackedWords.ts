import {
  type FrameAccess,
  type PackedFrame,
  packedFrame,
} from "./PackedFrame.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { variableReadNames } from "../ast/AstTraversal.ts";
import {
  type AddrRange,
  ArrayAccessExpr,
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  type ExprNode,
  type FunctionNode,
  GotoNode,
  IfNode,
  ReturnNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  type IRBasicBlock,
  type IRFunction,
  type IRInstruction,
  TypeInfo,
} from "../ir/IR.ts";
import { BinaryOperator as Op, UnaryOperator } from "../ir/IRTypes.ts";
import type {
  DecodedOperand as Operand,
  Radare2Interface,
} from "../r2/RadareInterface.ts";
import {
  simplifyRegionLoops,
  structureLoopRegions,
} from "../structurer/LoopRegions.ts";
import type { LoopInfo } from "./LoopRecoveryPass.ts";

const word = TypeInfo.integer(32, false), wide = TypeInfo.integer(64, false);
const lanes = [0, 1, 2, 3];
const unsupported = Symbol("unsupported packed integer operation");
function requireLift(test: unknown): asserts test {
  if (!test) throw unsupported;
}
function reg(o?: Operand) {
  requireLift(o?.type === "reg" && typeof o.value === "string");
  return o.value;
}
function imm(o?: Operand) {
  requireLift(o?.type === "imm" && Number.isSafeInteger(o.value));
  return Number(o.value);
}
function vector(o?: Operand) {
  return o?.type === "reg" && /^(?:xmm|[vqsd])\d+$/.test(String(o.value));
}

// Work backwards over the actual edges. A use reaching entry must be an
// integer argument. In particular a loop-carried lane needs a first value.
function liveInputs(blocks: Map<IRBasicBlock, AstNode[]>, entry: IRBasicBlock) {
  const inputs = new Map<IRBasicBlock, Set<string>>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const [b, stmts] of blocks) {
      const live = new Set<string>();
      for (const next of b.successors) {
        for (const name of inputs.get(next) ?? []) {
          live.add(name);
        }
      }
      for (let i = stmts.length - 1; i >= 0; i--) {
        const s = stmts[i];
        if (s instanceof AssignmentNode && s.target instanceof VarRefExpr) {
          live.delete(s.target.name);
        }
        for (const name of variableReadNames(s)) live.add(name);
      }
      if (live.size !== inputs.get(b)?.size) changed = true;
      inputs.set(b, live);
    }
  }
  return inputs.get(entry)!;
}

// Build a fresh typed body for a closed integer leaf. No mutation of the
// structured function until every operation, input and CFG edge is covered.
class WordBlock {
  readonly body: AstNode[] = [];
  private r: AddrRange = [0, 0];
  private pages = new Map<string, number>();
  private flags?: [ExprNode, ExprNode];
  private compared = false;
  writesResult = false;
  constructor(
    private arm: boolean,
    private r2: Radare2Interface,
    private locals: Map<string, TypeInfo>,
    private frame?: PackedFrame,
  ) {}
  private num(n: number) {
    return new ConstExpr(this.r, n, word);
  }
  private binary(op: Op, l: ExprNode, r: ExprNode, type = word) {
    return new BinaryExpr(this.r, op, l, r, type);
  }
  private cast(type: TypeInfo, x: ExprNode) {
    return new CastExpr(this.r, type, x);
  }
  private invert(x: ExprNode) {
    return new UnaryExpr(this.r, UnaryOperator.BitwiseNot, x, word);
  }
  private ref(name: string, type = word) {
    this.locals.set(name, type);
    return new VarRefExpr(this.r, name, type);
  }
  private set(dst: VarRefExpr, value: ExprNode) {
    if (value instanceof ConstExpr) {
      this.constants.set(dst.name, Number(value.value));
    } else this.constants.delete(dst.name);
    this.body.push(new AssignmentNode(this.r, dst, value));
    if (this.flags?.some((e) => variableReadNames(e).has(dst.name))) {
      this.flags = undefined;
    }
  }
  private gpr(name: string) {
    if (this.arm) {
      requireLift(/^[wx]\d+$/.test(name));
      return this.ref("reg_x" + name.slice(1), wide);
    }
    requireLift(/^(?:[er](?:[abcd]x|[sd]i)|r\d+d?|dil|sil)$/.test(name));
    return this.ref(
      "reg_" +
        name.replace(/^e/, "r").replace(/^([ds]i)l$/, "r$1").replace(
          /(\d)d$/,
          "$1",
        ),
      wide,
    );
  }
  private narrow(name: string) {
    return this.arm ? name.startsWith("w") : /^e|d$/.test(name);
  }
  private shift(mode: string, x: ExprNode, n: number, type = word) {
    const op = mode === "lsl" || mode === "shl"
      ? Op.Shl
      : mode === "lsr" || mode === "shr"
      ? Op.Shr
      : mode === "asr" || mode === "sar"
      ? Op.Sar
      : undefined;
    requireLift(op && Number.isInteger(n) && n >= 0 && n < type.size);
    return this.shiftExpr(op, x, this.num(n), type);
  }
  private shiftExpr(op: Op, x: ExprNode, n: ExprNode, type = word) {
    const result = this.binary(op, x, n, type);
    result.integer = integerSemantics(type.size, op === Op.Sar, type.size);
    return result;
  }
  private pair(lo: ExprNode, hi: ExprNode) {
    return this.binary(
      Op.Or,
      this.cast(wide, lo),
      this.shift("lsl", this.cast(wide, hi), 32, wide),
      wide,
    );
  }
  private read(o: Operand): ExprNode {
    if (o?.shift) {
      requireLift(o.shift.type && o.type === "reg" && this.narrow(reg(o)));
      return this.shift(
        o.shift.type,
        this.read({ ...o, shift: undefined }),
        Number(o.shift.value),
      );
    }
    requireLift(o && !o.shift);
    if (o.type === "imm") return this.num(imm(o));
    const name = reg(o);
    if (this.arm && /^(?:x|w)zr$/.test(name)) return this.num(0);
    const value = this.gpr(name);
    return this.narrow(name) ? this.cast(word, value) : value;
  }
  private write(dst: Operand, x: ExprNode) {
    const name = reg(dst);
    if (name === (this.arm ? "w0" : "eax")) this.writesResult = true;
    this.pages.delete(name.replace(/^w/, "x"));
    this.set(this.gpr(name), this.narrow(name) ? this.cast(word, x) : x);
  }
  private lane(o: Operand, i: number) {
    requireLift(vector(o) && i >= 0 && i < 4);
    return this.ref("lane" + reg(o).replace(/^\D+/, "") + "_" + i);
  }
  private constants = new Map<string, number>();
  private put(dst: Operand, values: ExprNode[]) {
    // A shuffle reads all of its source lanes before overwriting any.
    const saved = values.map((v, i) => {
      if (
        !lanes.slice(0, i).some((j) =>
          variableReadNames(v).has(this.lane(dst, j).name)
        )
      ) return v;
      const tmp = this.ref("shuffle" + i);
      this.set(tmp, v);
      return tmp;
    });
    saved.forEach((v, i) => this.set(this.lane(dst, i), v));
  }
  private words(o: Operand, i: IRInstruction) {
    if (vector(o)) return lanes.map((j) => this.lane(o, j));
    requireLift(o?.type === "mem" && !o.index && !o.segment && o.base);
    const base = this.arm
      ? this.pages.get(o.base)
      : o.base === "rip"
      ? i.endAddr
      : undefined;
    requireLift(base !== undefined);
    const bytes = this.r2.readReadOnlyBytes?.(base + (o.disp ?? 0), 16);
    requireLift(bytes?.length === 16);
    const view = new DataView(Uint8Array.from(bytes).buffer);
    return lanes.map((j) => this.num(view.getUint32(j * 4, true)));
  }
  // Direct spills must stay inside one balanced private frame. Represent
  // both scalar and vector slots as words so overlapping reloads agree.
  private frameSize = 0;
  private spill(m: string, d: Operand, mem: Operand) {
    const vectorSlot = /^q\d+$/.test(reg(d));
    const offset = mem.disp ?? 0, count = vectorSlot ? 4 : 2;
    requireLift(
      (vectorSlot || /^x\d+$/.test(reg(d))) && !mem.index && !mem.writeback &&
        offset >= 0 && offset % 4 === 0 && offset + 4 * count <= this.frameSize,
    );
    const slots = lanes.slice(0, count).map((j) =>
      this.ref("spill" + (offset / 4 + j))
    );
    if (m === "ldr") {
      if (vectorSlot) return this.put(d, slots);
      return this.write(d, this.pair(slots[0], slots[1]));
    }
    const words = vectorSlot ? lanes.map((j) => this.lane(d, j)) : [
      this.cast(word, this.read(d)),
      this.shift("lsr", this.read(d), 32, wide),
    ];
    slots.forEach((v, j) => this.set(v, words[j]));
  }
  finish() {
    requireLift(this.frameSize === 0);
    return this.body;
  }
  private packed(i: IRInstruction, ops: Operand[]) {
    const [d, s, t] = ops, m = i.mnemonic;
    requireLift(s);
    const zeros = () => lanes.map(() => this.num(0));
    if (m === "mov" && d.vas === "1d" && d.vector_index !== undefined) {
      const j = d.vector_index * 2;
      requireLift((j === 0 || j === 2) && /^x\d+$/.test(reg(s)));
      this.set(this.lane(d, j), this.cast(word, this.read(s)));
      return this.set(
        this.lane(d, j + 1),
        this.shift("lsr", this.read(s), 32, wide),
      );
    }
    if (m === "mov" && /^d\d+$/.test(reg(d)) && s.vector_index !== undefined) {
      const j = s.vector_index * 2;
      return this.put(d, [
        this.lane(s, j),
        this.lane(s, j + 1),
        this.num(0),
        this.num(0),
      ]);
    }
    if (m === "fmov" && /^d\d+$/.test(reg(s)) && !this.narrow(reg(d))) {
      return this.write(d, this.pair(this.lane(s, 0), this.lane(s, 1)));
    }
    if (m === "ext" && d.vas === "16b") {
      const offset = imm(ops[3]) / 4;
      requireLift(Number.isInteger(offset) && offset >= 0 && offset < 4);
      return this.put(
        d,
        [...this.words(s, i), ...this.words(t, i)].slice(offset, offset + 4),
      );
    }
    if (m === "movd" && !vector(d) || m === "fmov" && /^s\d+$/.test(reg(s))) {
      return this.write(d, this.lane(s, 0));
    }
    if (m === "movd") return this.put(d, [this.read(s), ...zeros().slice(1)]);
    if (m === "addv" && s.vas === "4s") {
      return this.put(d, [
        this.words(s, i).reduce<ExprNode>(
          (a, b) => this.binary(Op.Add, a, b),
          this.num(0),
        ),
        ...zeros().slice(1),
      ]);
    }
    if (
      m === "dup" && d.vas === "4s" ||
      m === "movi" && (d.vas === "4s" || d.vas === "2d" && imm(s) === 0)
    ) return this.put(d, lanes.map(() => this.read(s)));
    if (
      m === "movdqa" || m === "movaps" ||
      m === "ldr" && /^q\d+$/.test(reg(d)) ||
      m === "mov" && d.vas === "16b"
    ) return this.put(d, this.words(s, i));
    if ((m === "ushl" || m === "sshl") && d.vas === "4s") {
      return this.put(
        d,
        lanes.map((j) => {
          // NEON uses the signed low byte as a bidirectional shift count.
          const raw = this.constants.get(this.lane(t, j).name);
          requireLift(raw !== undefined);
          const count = (raw << 24) >> 24;
          requireLift(Math.abs(count) < 32);
          return this.shift(
            count >= 0 ? "lsl" : m === "ushl" ? "lsr" : "asr",
            this.lane(s, j),
            Math.abs(count),
          );
        }),
      );
    }
    if (m === "pshuflw") {
      const src = this.words(s, i);
      const half = (j: number) => {
        const at = (imm(t) >> (j * 2)) & 3;
        const x = src[at >> 1];
        return at & 1
          ? this.shift("lsr", x, 16)
          : this.binary(Op.And, x, this.num(65535));
      };
      const pair = (j: number) =>
        this.binary(Op.Or, half(j), this.shift("lsl", half(j + 1), 16));
      return this.put(d, [pair(0), pair(2), src[2], src[3]]);
    }
    if (m === "psrad" && vector(s)) {
      // The entire low quadword supplies one saturating shift count.
      const raw = this.pair(this.lane(s, 0), this.lane(s, 1));
      const count = this.ref("shift_count");
      this.set(
        count,
        new ConditionalExpr(
          this.r,
          this.binary(Op.Gt, raw, this.num(31)),
          this.num(31),
          this.lane(s, 0),
          word,
        ),
      );
      return this.put(
        d,
        lanes.map((j) => this.shiftExpr(Op.Sar, this.lane(d, j), count)),
      );
    }
    if (m === "punpcklqdq" || m === "punpckhqdq") {
      const k = m === "punpcklqdq" ? 0 : 2;
      return this.put(d, [
        this.lane(d, k),
        this.lane(d, k + 1),
        this.lane(s, k),
        this.lane(s, k + 1),
      ]);
    }
    if (m === "shufps") {
      return this.put(
        d,
        lanes.map((j) => this.lane(j < 2 ? d : s, (imm(t) >> (j * 2)) & 3)),
      );
    }
    if (m === "pshufd") {
      const source = this.words(s, i);
      return this.put(d, lanes.map((j) => source[(imm(t) >> (j * 2)) & 3]));
    }
    if (m === "pxor" && s.type === "reg" && reg(d) === reg(s)) {
      return this.put(d, zeros());
    }
    if (this.arm) {
      requireLift(
        (m === "eor" && d.vas === "8b") ||
          d.vas === (["add", "cmhi", "cmeq"].includes(m!) ? "4s" : "16b"),
      );
    }
    const a = this.words(this.arm ? s : d, i),
      b = m === "cmeq" && t?.type === "imm" && imm(t) === 0
        ? zeros()
        : this.words(this.arm ? t : s, i);
    const signed = TypeInfo.integer(32, true);
    this.put(
      d,
      lanes.map((j) => {
        if (d.vas === "8b" && j >= 2) return this.num(0);
        const x = a[j], y = b[j];
        switch (m) {
          case "add":
          case "paddd":
            return this.binary(Op.Add, x, y);
          case "pxor":
          case "eor":
            return this.binary(Op.Xor, x, y);
          case "por":
            return this.binary(Op.Or, x, y);
          case "and":
          case "andps":
          case "pand":
            return this.binary(Op.And, x, y);
          case "pandn":
            return this.binary(Op.And, this.invert(x), y);
          case "bit":
            return this.binary(
              Op.Or,
              this.binary(Op.And, this.lane(d, j), this.invert(y)),
              this.binary(Op.And, x, y),
            );
          case "pcmpeqd":
          case "cmeq":
            return new ConditionalExpr(
              this.r,
              this.binary(Op.Eq, x, y),
              this.num(0xffffffff),
              this.num(0),
              word,
            );
          case "pcmpgtd":
          case "cmhi": {
            const test = m === "cmhi"
              ? this.binary(Op.Gt, x, y)
              : this.binary(Op.Gt, this.cast(signed, x), this.cast(signed, y));
            return new ConditionalExpr(
              this.r,
              test,
              this.num(0xffffffff),
              this.num(0),
              word,
            );
          }
          default:
            throw unsupported;
        }
      }),
    );
  }
  private condition(code?: string) {
    const op = code === "eq"
      ? Op.Eq
      : code === "ne"
      ? Op.Ne
      : code === "hs"
      ? Op.Ge
      : code === "lo"
      ? Op.Lt
      : undefined;
    requireLift(
      this.flags && op && (this.compared || code === "eq" || code === "ne"),
    );
    return this.binary(op, ...this.flags);
  }
  private array(kind: FrameAccess, ops: Operand[]) {
    const [d, s, t] = ops;
    const type = TypeInfo.array(word, this.frame!.length);
    const at = (index: ExprNode) =>
      new ArrayAccessExpr(this.r, this.ref("words", type), index, word);
    const store = (index: ExprNode, x: ExprNode) =>
      this.body.push(new AssignmentNode(this.r, at(index), x));
    if (kind === "alias" || kind === "close") return;
    if (kind === "open") {
      [d, s].forEach((v, k) =>
        lanes.forEach((j) => store(this.num(k * 4 + j), this.lane(v, j)))
      );
      return;
    }
    if (kind === "pair") {
      const offset = (t.disp ?? 0) / 4;
      this.write(d, at(this.num(offset)));
      return this.write(s, at(this.num(offset + 1)));
    }
    const index = this.gpr(String(ops.find((o) => o.type === "mem")!.index));
    if (kind === "fill") {
      lanes.forEach((j) =>
        store(this.binary(Op.Add, index, this.num(j), wide), this.lane(s, j))
      );
    } else if (kind === "store") {
      store(index, this.read(this.arm ? d : s));
    } else if (this.arm) {
      this.write(d, at(this.shift("lsr", index, 2, wide)));
    } else {
      this.flags = undefined;
      this.write(d, this.binary(Op.Add, this.read(d), at(index)));
    }
  }
  lift(i: IRInstruction) {
    this.r = [i.addr, i.endAddr];
    const m = i.mnemonic, ops = i.opex?.operands;
    requireLift(
      m && ops && !i.isCall() && (m === "nop" || m === "ret" || ops.length),
    );
    const [d, s, t] = ops;
    if (
      m === "nop" ||
      !this.arm && (m === "push" || m === "pop") && reg(d) === "rbp"
    ) return;
    if (m === "ret" && !d) {
      this.body.push(
        new ReturnNode(
          this.r,
          this.cast(word, this.gpr(this.arm ? "x0" : "rax")),
        ),
      );
      return;
    }
    const access = this.frame?.accesses.get(i);
    if (access) return this.array(access, ops);
    if (i.jump !== undefined) {
      requireLift(
        /^(?:b|jmp|beq|bne|bhs|je|jne|jb)$/.test(m) && imm(d) === i.jump,
      );
      const go = new GotoNode(this.r, i.jump);
      this.body.push(
        m === "jmp" || m === "b" ? go : new IfNode(
          this.r,
          this.condition(i.condCode),
          new BlockNode(this.r, [go]),
        ),
      );
      return;
    }
    if (
      this.arm && d?.value === "sp" && s?.value === "sp" &&
      (m === "add" || m === "sub")
    ) {
      const size = imm(t);
      requireLift(
        size > 0 && size % 16 === 0 && !t.shift &&
          (m === "sub" ? this.frameSize === 0 : this.frameSize === size),
      );
      this.frameSize = m === "sub" ? size : 0;
      return;
    }
    if (this.arm && (m === "ldr" || m === "str") && s?.base === "sp") {
      requireLift(!t && !i.disasm?.includes("!"));
      return this.spill(m, d, s);
    }
    if (ops.some(vector)) return this.packed(i, ops);
    if (m === "mov" && !this.arm && d.value === "rbp" && s?.value === "rsp") {
      return;
    }
    if (m === "mov") return this.write(d, this.read(s));
    if (m === "adrp") {
      this.write(d, this.num(imm(s)));
      this.pages.set(reg(d), imm(s));
      return;
    }
    if (m === "test" || m === "tst") {
      this.compared = false;
      const x = this.read(d);
      this.flags = [
        this.binary(
          Op.And,
          d.size === 1 ? this.cast(TypeInfo.integer(8, false), x) : x,
          this.read(s),
        ),
        this.num(0),
      ];
      return;
    }
    if (m === "cmove" || m === "csel") {
      const condition = this.condition(m === "cmove" ? "eq" : i.condCode);
      requireLift(this.narrow(reg(d)));
      return this.write(
        d,
        new ConditionalExpr(
          this.r,
          condition,
          this.read(s),
          this.read(m === "cmove" ? d : t),
          word,
        ),
      );
    }
    if (m === "movk") {
      requireLift(
        this.narrow(reg(d)) && s?.shift?.type === "lsl" && s.shift.value === 16,
      );
      return this.write(
        d,
        this.binary(
          Op.Or,
          this.binary(Op.And, this.read(d), this.num(0xffff)),
          this.num(imm(s) * 65536),
        ),
      );
    }
    if (m === "not" || m === "mvn") {
      requireLift(this.narrow(reg(d)));
      return this.write(d, this.invert(this.read(this.arm ? s : d)));
    }
    if (["shr", "shl", "sar", "lsr", "lsl", "asr"].includes(m)) {
      if (!this.arm) this.flags = undefined;
      return this.write(
        d,
        this.shift(
          m,
          this.read(this.arm ? s : d),
          imm(this.arm ? t : s),
          this.narrow(reg(d)) ? word : wide,
        ),
      );
    }
    if (m === "cmp") {
      this.compared = true;
      this.flags = [this.read(d), this.read(s)];
      return;
    }
    if (
      !this.arm && m === "lea" && s?.base && typeof s.index === "string" &&
      !s.disp
    ) {
      const scaled = this.binary(
        Op.Mul,
        this.gpr(s.index),
        this.num(Number(s.scale ?? 1)),
        wide,
      );
      return this.write(d, this.binary(Op.Add, this.gpr(s.base), scaled, wide));
    }
    if (!this.arm && (m === "add" || m === "inc") && !this.narrow(reg(d))) {
      this.write(
        d,
        this.binary(
          Op.Add,
          this.read(d),
          m === "inc" ? this.num(1) : this.read(s),
          wide,
        ),
      );
      this.flags = [this.read(d), this.num(0)];
      this.compared = false;
      return;
    }
    if (m === "lea" && s?.type === "mem" && s.base && !s.index) {
      return this.write(
        d,
        this.binary(Op.Add, this.gpr(s.base), this.num(s.disp ?? 0), wide),
      );
    }
    if (this.arm && m === "umulh") {
      const full = new TypeInfo("__uint128_t", 128);
      const product = this.binary(Op.Mul, this.read(s), this.read(t), full);
      product.integer = integerSemantics(128);
      return this.write(d, this.shift("lsr", product, 64, full));
    }
    if (this.arm && (m === "mul" || m === "add") && !this.narrow(reg(d))) {
      return this.write(
        d,
        this.binary(
          m === "mul" ? Op.Mul : Op.Add,
          this.read(s),
          this.read(t),
          wide,
        ),
      );
    }
    const op = ({
      ands: Op.And,
      and: Op.And,
      add: Op.Add,
      sub: Op.Sub,
      subs: Op.Sub,
      xor: Op.Xor,
      eor: Op.Xor,
      dec: Op.Sub,
    } as Record<string, Op>)[m];
    requireLift(op && this.narrow(reg(d)));
    const left = this.arm ? s : d, right = this.arm ? t : s;
    this.write(
      d,
      m === "xor" && d.value === s?.value ? this.num(0) : this.binary(
        op,
        this.read(left),
        m === "dec" ? this.num(1) : this.read(right),
      ),
    );
    if (!this.arm || m === "ands" || m === "subs") {
      this.compared = false;
      this.flags = [this.read(d), this.num(0)];
    }
  }
}

export function recoverPackedWords(
  fn: FunctionNode,
  ir: IRFunction,
  loops: LoopInfo[],
  arm: boolean,
  r2: Radare2Interface,
) {
  const entry = ir.basicBlocks.get(ir.addr);
  const insts = [...ir.basicBlocks.values()].flatMap((b) => b.instructions);
  if (
    !entry || ir.basicBlocks.size > 40 || insts.length > 160 ||
    !insts.some((i) => i.opex?.operands?.some(vector)) ||
    r2.getFunctionSignature?.(ir.addr)?.reflowExactSignature ||
    r2.getByteOrder?.() === "big"
  ) return false;
  try {
    const locals = new Map<string, TypeInfo>();
    const frame = packedFrame(ir, arm);
    const blocks = new Map<IRBasicBlock, AstNode[]>();
    let hasResult = false;
    for (const b of ir.basicBlocks.values()) {
      const lift = new WordBlock(arm, r2, locals, frame);
      for (const i of b.instructions) lift.lift(i);
      hasResult ||= lift.writesResult;
      blocks.set(b, lift.finish());
    }
    requireLift(hasResult);
    const params = fn.signature.parameters.filter((p) =>
      !/^(?:v|xmm)\d+$/.test(String(p.storage))
    );
    const live = liveInputs(blocks, entry);
    // The verified fill covers the whole array before its first read.
    if (frame) live.delete("words");
    const decls: AstNode[] = [];
    for (const [name, type] of locals) {
      const p = params.find((p) => name === "reg_" + p.storage);
      requireLift(!live.has(name) || p && !p.type.isPointer && !p.type.isArray);
      requireLift(!params.some((p) => p.name === name));
      decls.push(
        new VariableDeclNode(
          fn.body.addrRange,
          name,
          type,
          p && live.has(name)
            ? new VarRefExpr(fn.body.addrRange, p.name, p.type)
            : undefined,
        ),
      );
    }
    const result = structureLoopRegions(ir.addr, blocks, loops);
    requireLift(result);
    simplifyRegionLoops(result);
    fn.body.statements = [...decls, ...result];
    fn.signature.returnType = word;
    fn.signature.parameters = params;
    return true;
  } catch (error) {
    if (error !== unsupported) throw error;
    return false;
  }
}
