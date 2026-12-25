import { conditionCodeToOperator } from "../arch/Instructions.ts";
import { someAst, variableReadNames } from "../ast/AstTraversal.ts";
import {
  type AddrRange,
  BinaryExpr,
  ExprNode,
  ReturnNode,
  VariableDeclNode,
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
import { BinaryOperator } from "../ir/IRTypes.ts";
import { swiftBoxFrame } from "./SwiftBoxFrame.ts";
import type { BoxField } from "./SwiftBoxLayout.ts";
import type { SwiftSymbolInfo } from "./SwiftDemangler.ts";
import { swiftDirectCall } from "./SwiftDirectCalls.ts";
import { compareSwiftTag } from "./SwiftEnumSwitch.ts";
import type { PayloadArm, PayloadLayout } from "./SwiftPayloadLayout.ts";

type Word =
  | ExprNode
  | "input"
  | "box"
  | "tagByte"
  | "tag"
  | "factor"
  | {
    field: BoxField;
    tag: boolean;
  }
  | { pointer: BoxField }
  | { product: ExprNode; factorFirst: boolean };
type KnownCall = (
  i: IRInstruction,
  values: Map<string, ExprNode>,
) => ExprNode | undefined;

const int = new TypeInfo("Int", 64);
const wide = (reg: string) => reg.replace(/^w/, "x");
const general = (name: string) => /^x(?:[0-9]|1[0-7]|19|2[0-8])$/.test(name);
const ops = new Map([["add", BinaryOperator.Add], ["sub", BinaryOperator.Sub], [
  "mul",
  BinaryOperator.Mul,
]]);

function arithmetic(
  range: AddrRange,
  op: BinaryOperator,
  a: ExprNode,
  b: ExprNode,
) {
  const expr = new BinaryExpr(range, op, a, b, int);
  expr.wrapsInteger = true;
  return expr;
}

// Trace one declared case. A child in a split layout consists of a full
// word and the tag byte from that same field. Never combine siblings.
export function traceSwiftBox(
  fn: IRFunction,
  info: SwiftSymbolInfo,
  layout: PayloadLayout,
  arm: PayloadArm,
  reached: Set<IRBasicBlock>,
  tested: Map<IRInstruction, number>,
  external: KnownCall,
) {
  const packed = layout.boxMode === "packed";
  const shift = layout.arms.length === 2 ? 63 : 62;
  let frame: ReturnType<typeof swiftBoxFrame>;
  if (/^(?:input|child\d*|value|part\d+)$/.test(info.path[1])) {
    return;
  }
  const regs = new Map<string, Word>();
  const setup: VariableDeclNode[] = [];
  const retained = new Set<BoxField>();
  const type = info.paramNominals?.[0]?.name;
  const retain = packed ? "swift_retain" : type + ".outlinedCopy";
  const release = packed ? "swift_release" : type + ".outlinedConsume";
  const called = new Set<BoxField>();
  const children = arm.box?.filter((f) => f.child) ?? [];
  const seen = new Set<IRBasicBlock>();
  const entry: [number, number] = [fn.addr, fn.addr];
  regs.set(
    "x0",
    packed
      ? "input"
      : arm.box
      ? "box"
      : new VarRefExpr(entry, arm.bindings[0], int),
  );
  if (!packed) regs.set("x1", "tagByte");

  function field(
    offset: number,
    byte: boolean,
    range: AddrRange,
  ): Word | undefined {
    const f = arm.box?.find((f) => offset === f.offset + (byte ? 8 : 0));
    if (!f || byte && (!f.child || packed)) return;
    if (f.child) return { field: f, tag: byte };
    return new VarRefExpr(range, f.name, int);
  }
  function child() {
    const data = regs.get("x0");
    if (!data || typeof data !== "object" || !("field" in data) || data.tag) {
      return;
    }
    if (!packed) {
      const tag = regs.get("x1");
      if (
        !tag || typeof tag !== "object" || !("field" in tag) || !tag.tag ||
        data.field !== tag.field
      ) return;
    }
    return data.field;
  }
  function recurse(i: IRInstruction) {
    const f = child();
    if (!f || called.has(f)) return;
    called.add(f);
    return swiftDirectCall(i, { addr: fn.addr, info }, [
      new VarRefExpr([i.addr, i.endAddr], f.name),
    ], int);
  }
  function clobber() {
    for (const reg of regs.keys()) {
      if (!frame?.saved.has(reg)) regs.delete(reg);
    }
  }
  function call(i: IRInstruction) {
    const available = new Map<string, ExprNode>();
    for (const [name, v] of regs) {
      if (v instanceof ExprNode) available.set(name, v);
    }
    return external(i, available);
  }
  function finish(i: IRInstruction, expr: ExprNode) {
    if (retained.size || called.size !== children.length) return;
    const result = new ReturnNode([i.addr, i.endAddr], expr);
    const reads = variableReadNames([...setup, result]);
    if (setup.some((s) => !reads.has(s.name))) return;
    return [{ result, setup }];
  }
  let header: IRBasicBlock | undefined;
  let factor: string | undefined;
  let restoring = false;
  let block = fn.entryBlock;
  while (!seen.has(block)) {
    if (!block.instructions.length || block.switchOp) return;
    seen.add(block);
    reached.add(block);
    const last = block.instructions.at(-1)!;
    let limit: number | undefined;
    let next: IRBasicBlock | undefined;
    // Swift can shrink-wrap the frame around just the recursive arm.
    // The leaf may return before any callee-saved register is touched.
    let start = 0;
    if (block.instructions[0].mnemonic === "stp") {
      if (frame) return;
      frame = swiftBoxFrame(block.instructions);
      if (!frame) return;
      start = frame.start;
    }
    for (const i of block.instructions.slice(start)) {
      const range: AddrRange = [i.addr, i.endAddr];
      const [a, b, c] = i.operands;
      const name = i.mnemonic ?? "";
      if (i === last && (i.isReturn() || i.isJump())) {
        if (i.isJump()) {
          const target = i.operands.at(-1);
          if (
            !(target instanceof IRConstant) || Number(target.value) !== i.jump
          ) return;
        }
        const successor = (addr?: number) =>
          [...block.successors].find((b) => b.addr === addr);
        if (i.opcode === IROpcode.CJmp) {
          if (
            restoring || block.successors.size !== 2 || i.jump === i.fail ||
            i.fail !== i.endAddr
          ) {
            return;
          }
          let take: boolean | undefined;
          if (name === "tbz" || name === "tbnz") {
            if (
              layout.arms.length !== 2 || !(a instanceof IRRegister) ||
              (packed
                ? regs.get(a.name) !== "input"
                : regs.get(wide(a.name)) !== "tagByte") ||
              !(b instanceof IRConstant) ||
              Number(b.value) !== (packed ? shift : 0)
            ) return;
            take = (arm.tag === 0) === (name === "tbz");
          } else if (name === "cbz" || name === "cbnz") {
            if (
              !(a instanceof IRRegister) || regs.get(wide(a.name)) !== "tag"
            ) return;
            take = (arm.tag === 0) === (name === "cbz");
          } else if (
            limit !== undefined && /^b(eq|ne|lt|gt|le|ge)$/.test(name)
          ) {
            take = compareSwiftTag(
              conditionCodeToOperator(name)!,
              arm.tag,
              limit,
            );
          }
          if (take === undefined || !successor(i.jump) || !successor(i.fail)) {
            return;
          }
          tested.set(i, (tested.get(i) ?? 0) | (take ? 1 : 2));
          next = successor(take ? i.jump : i.fail);
        } else if (name === "b" && block.successors.size === 1) {
          next = successor(i.jump);
          if (!next) return;
        } else {
          if (block.successors.size || frame?.saved.size) return;
          if (i.isReturn() && name === "ret" && !i.operands.length) {
            const v = regs.get("x0");
            if (factor) {
              // Each terminating path applies the accumulated factor
              // exactly once. With the entry value of one, return the base.
              if (v && typeof v === "object" && "product" in v) {
                return finish(i, v.product);
              }
            } else if (v instanceof ExprNode) return finish(i, v);
          } else if (name === "b" && !factor) {
            const expr = call(i);
            if (expr) return finish(i, expr);
          }
          return;
        }
        break;
      }
      if (name === "ldp" && c instanceof IRMemoryRef && c.base?.name === "sp") {
        const restored = frame?.restore(i);
        if (!restored) return;
        restoring = true;
        regs.delete(restored.a);
        regs.delete(restored.b);
        continue;
      }
      if (restoring) return;
      if (name === "bl" && i.isCall()) {
        limit = undefined;
        if (
          !frame?.saved.has("lr") || i.conditionalCall ||
          i.fail !== undefined && i.fail !== i.endAddr ||
          i.callTargetAddr === undefined ||
          i.jump !== undefined && i.jump !== i.callTargetAddr ||
          !(a instanceof IRConstant) ||
          Number(a.value) !== i.callTargetAddr
        ) return;
        // Match balanced ARC calls on the same child around its recursive
        // use. Split enums pass both words to type-specific copy helpers.
        if (i.callTarget === retain || i.callTarget === release) {
          const arg = regs.get("x0");
          const f = !packed
            ? child()
            : arg && typeof arg === "object" && "pointer" in arg
            ? arg.pointer
            : undefined;
          if (!f) return;
          if (i.callTarget === retain) {
            if (retained.has(f) || called.has(f)) return;
            retained.add(f);
          } else if (!called.has(f) || !retained.delete(f)) return;
          clobber();
          continue;
        }
        const expr = i.callTargetAddr === fn.addr ? recurse(i) : call(i);
        if (!expr) return;
        // Materialize each call in machine order, even when the arithmetic
        // consumes its operands in the opposite order.
        const local = "part" + (setup.length + 1);
        const decl = new VariableDeclNode(range, local, int, expr);
        decl.immutable = true;
        setup.push(decl);
        clobber();
        regs.set("x0", new VarRefExpr(range, local, int));
        continue;
      }
      if (!(a instanceof IRRegister)) return;
      const dst = wide(a.name);
      if (
        !general(dst) || Number(dst.slice(1)) >= 19 && !frame?.saved.has(dst)
      ) return;
      if (
        name === "cmp" && b instanceof IRConstant && regs.get(dst) === "tag"
      ) {
        limit = Number(b.value);
        if (!Number.isSafeInteger(limit)) return;
        continue;
      }
      limit = undefined;
      if (dst === factor && name !== "mul") return;
      const left = b instanceof IRRegister ? regs.get(b.name) : undefined;
      const right = c instanceof IRRegister ? regs.get(c.name) : undefined;
      const op = ops.get(name);
      if (
        name === "mov" && b instanceof IRConstant && Number(b.value) === 1 &&
        !factor && block === fn.entryBlock && i === last &&
        frame?.saved.has(dst) &&
        block.instructions.length === frame.start + 1 &&
        block.successors.size === 1
      ) {
        [header] = block.successors;
        if (header.addr !== i.endAddr) return;
        factor = dst;
        regs.set(dst, "factor");
      } else if (name === "mov" && left && a.name === dst) {
        regs.set(dst, left);
      } else if (
        name === "lsr" && packed && left === "input" && a.name === dst &&
        c instanceof IRConstant && Number(c.value) === shift
      ) {
        regs.set(dst, "tag");
      } else if (
        (name === "and" || name === "ands") && c instanceof IRConstant &&
        b instanceof IRRegister
      ) {
        if (
          packed && name === "and" && a.name === dst &&
          typeof c.value === "bigint" && c.value === (1n << BigInt(shift)) - 1n
        ) {
          if (left === "input") regs.set(dst, "box");
          else if (
            left && typeof left === "object" && "field" in left && !left.tag
          ) {
            regs.set(dst, { pointer: left.field });
          } else return;
        } else if (
          !packed && regs.get(wide(b.name)) === "tagByte" &&
          Number(c.value) === 255
        ) {
          regs.set(dst, "tag");
          if (name === "ands") limit = 0;
        } else return;
      } else if (name === "ldp" || name === "ldr" || name === "ldrb") {
        const mem = name === "ldp" ? c : b;
        if (
          !(mem instanceof IRMemoryRef) || !mem.base || mem.index ||
          mem.hardwareRegister ||
          i.operands.length !== (name === "ldp" ? 3 : 2) ||
          i.disasm?.includes("!") ||
          (name === "ldrb") !== a.name.startsWith("w")
        ) return;
        const base = regs.get(mem.base.name);
        if (base !== "box" && !(base === "input" && arm.tag === 0)) return;
        const v = field(mem.offset, name === "ldrb", range);
        if (!v) return;
        if (name === "ldp") {
          const second = field(mem.offset + 8, false, range);
          if (
            !second || !(b instanceof IRRegister) || !general(b.name) ||
            b.name === dst || b.name === factor ||
            Number(b.name.slice(1)) >= 19 && !frame?.saved.has(b.name)
          ) return;
          regs.set(b.name, second);
        }
        regs.set(dst, v);
      } else if (op && a.name === dst && !i.setsFlags) {
        if (left instanceof ExprNode && right instanceof ExprNode) {
          const value = arithmetic(range, op, left, right);
          let nodes = 0;
          if (dst === factor || someAst(value, () => ++nodes > 128)) return;
          regs.set(dst, value);
        } else if (
          name === "mul" && left === "factor" && right instanceof ExprNode
        ) regs.set(dst, { product: right, factorFirst: true });
        else if (
          name === "mul" && right === "factor" && left instanceof ExprNode
        ) regs.set(dst, { product: left, factorFirst: false });
        else return;
      } else return;
    }
    if (!next && !last.isJump() && block.successors.size === 1) {
      [next] = block.successors;
      if (last.endAddr !== next.addr) return;
    }
    if (!next) return;
    if (next === header && block !== fn.entryBlock && factor) {
      // A scaled child may be a tail loop. Only fold a wrapping multiply
      // when the next iteration receives a complete child and the updated
      // factor, with no intervening calls or other observable work.
      const v = regs.get(factor);
      if (
        restoring || setup.length || last.mnemonic !== "b" || !v ||
        typeof v !== "object" || !("product" in v)
      ) return;
      const product = v.product;
      if (
        !(product instanceof VarRefExpr) ||
        !arm.box?.some((f) => !f.child && f.name === product.name)
      ) return;
      const recursive = recurse(last);
      if (!recursive) return;
      const args = v.factorFirst
        ? [recursive, v.product]
        : [v.product, recursive];
      return finish(
        last,
        arithmetic(
          [block.addr, last.endAddr],
          BinaryOperator.Mul,
          args[0],
          args[1],
        ),
      );
    }
    block = next;
  }
}
