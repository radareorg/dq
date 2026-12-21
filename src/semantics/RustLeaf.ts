import { rustMethod as method } from "./Rust.ts";
import {
  CallExpr,
  ConstExpr,
  ExprNode,
  FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { type IRFunction, TypeInfo } from "../ir/IR.ts";
import type { NativeSourcePrototype } from "../r2/NativePrototype.ts";
import { rustIdentifier, rustNonZeroOption } from "./RustTypes.ts";

function propagate(value: ExprNode) {
  const node = new CallExpr(value.addrRange, "__rust_try", [value]);
  node.callKind = "rust-try";
  return node;
}

// The tag in w0 must survive. Either select a neutral operand on Err or
// select the untouched error payload after computing the successful value.
function resultArithmetic(
  [a, b, c]: string[],
  r: string,
  [x, y, z]: ExprNode[],
) {
  const first = a === "tst w0, 1";
  const op = first ? b : a;
  const tmp = /^(?:csel|csinc|add|madd) ([wx](?:[3-9]|1[0-7])), /.exec(op)?.[1];
  if (!tmp?.startsWith(r)) return;
  const input = propagate(x);
  if (first && !z) {
    if (op === `csel ${tmp}, ${r}zr, ${r}2, ne`) {
      if (c === `add ${r}1, ${tmp}, ${r}1`) {
        return method(input, "wrapping_add", [y]);
      }
      if (c === `sub ${r}1, ${r}1, ${tmp}`) {
        return method(input, "wrapping_sub", [y]);
      }
    }
    if (
      op === `csinc ${tmp}, ${r}2, ${r}zr, eq` &&
      c === `mul ${r}1, ${tmp}, ${r}1`
    ) return method(input, "wrapping_mul", [y]);
  }
  if (b !== "tst w0, 1") return;
  if (
    z && a === `madd ${tmp}, ${r}2, ${r}1, ${r}3` &&
    c === `csel ${r}1, ${r}1, ${tmp}, ne`
  ) {
    return method(method(input, "wrapping_mul", [y]), "wrapping_add", [z]);
  }
  if (
    !z && a === `add ${tmp}, ${r}1, ${r}2` &&
    c === `csinc ${r}1, ${r}1, ${tmp}, ne`
  ) {
    return method(method(input, "wrapping_add", [y]), "wrapping_add", [
      new ConstExpr(x.addrRange, 1),
    ]);
  }
}

/** Match the complete ARM64 expression, including the flag producer and both result registers. */
function arithmetic(
  ops: string[],
  type: string,
  ret: string,
): string | undefined {
  if (!/^[iu](32|64)$/.test(type)) return;
  const r = type.endsWith("32") ? "w" : "x";
  const signed = type.startsWith("i");
  const [a, b, result, flags] = ops;
  if (ret === `(${type}, bool)` && ops.length === 2) {
    // Unlike Option, the tuple returns the wrapped value first and the overflow bit second.
    const add = a === `adds ${r}0, ${r}0, ${r}1` ||
      a === `adds ${r}0, ${r}1, ${r}0`;
    if (!add && a !== `subs ${r}0, ${r}0, ${r}1`) return;
    if (b === `cset w1, ${signed ? "vs" : add ? "hs" : "lo"}`) {
      return add ? "overflowing_add" : "overflowing_sub";
    }
    return;
  }
  if (ret === `Option<${type}>`) {
    // The full product must equal the sign or zero extension of its low half.
    const prefix = signed ? "s" : "u";
    if (
      r === "w" && ops.length === 3 && a === `${prefix}mull x1, w0, w1` &&
      b === (signed ? "cmp x1, w1, sxtw" : "tst x1, -0x100000000") &&
      result === "cset w0, eq"
    ) return "checked_mul";
    if (r === "x" && ops.length === 5) {
      const low = /^mul (x\d+), x0, x1$/.exec(a)?.[1];
      const high = /^[su]mulh (x\d+), x0, x1$/.exec(b)?.[1];
      if (
        low && high && low !== high && low !== "x0" && low !== "x1" &&
        b === `${prefix}mulh ${high}, x0, x1` &&
        result ===
          (signed ? `cmp ${high}, ${low}, asr 63` : `cmp xzr, ${high}`) &&
        flags === "cset w0, eq" && ops[4] === `mov x1, ${low}`
      ) return "checked_mul";
    }
    // The value goes in register 1 even though the usual return register is 0.
    if (
      !signed && ops.length === 3 && a === `add ${r}1, ${r}1, ${r}0` &&
      b === `cmp ${r}1, ${r}0` && result === "cset w0, hs"
    ) return "checked_add";
    if (ops.length !== 2) return;
    if (
      a === `subs ${r}1, ${r}0, ${r}1` &&
      b === (signed ? "cset w0, vc" : "cset w0, hs")
    ) return "checked_sub";
    if (
      a === `adds ${r}1, ${r}0, ${r}1` &&
      b === (signed ? "cset w0, vc" : "cset w0, lo")
    ) return "checked_add";
    return;
  }
  if (ret !== type) return;
  const sum = /^(adds|subs) ([wx]\d+), [wx]0, [wx]1$/.exec(a);
  if (
    !sum || a !== `${sum[1]} ${sum[2]}, ${r}0, ${r}1` || !sum[2].startsWith(r)
  ) return;
  const add = sum[1] === "adds", value = sum[2];
  if (!signed && ops.length === 2) {
    if (add && b === `csinv ${r}0, ${value}, ${r}zr, lo`) {
      return "saturating_add";
    }
    if (!add && b === `csel ${r}0, ${r}zr, ${value}, lo`) {
      return "saturating_sub";
    }
  }
  if (!signed || ops.length !== 4) return;
  // On overflow, invert the sign bit of the wrapped result's sign extension.
  const limit = /^asr ([wx]\d+),/.exec(b)?.[1];
  if (!limit?.startsWith(r) || limit === value) return;
  const sign = r === "w" ? "0x80000000" : "0x8000000000000000";
  if (
    b === `asr ${limit}, ${value}, ${r === "w" ? "0x1f" : "0x3f"}` &&
    result === `eor ${limit}, ${limit}, ${sign}` &&
    flags === `csel ${r}0, ${limit}, ${value}, vs`
  ) return add ? "saturating_add" : "saturating_sub";
}

/** Only use a linked source signature together with an exhaustive instruction and CFG match. */
export function recoverRustLeaf(
  fn: FunctionNode,
  ir: IRFunction,
  source: NativeSourcePrototype,
): boolean {
  const { args, ret } = source;
  if (
    !args.length || args.length > 3 ||
    ir.basicBlocks.size > (args.length === 3 ? 4 : 3) ||
    fn.attributes.noreturn || fn.attributes.interrupt || fn.rust?.nocall ||
    new Set(args.map((a) => rustIdentifier(a.name))).size !== args.length
  ) return false;
  const blocks = [...ir.basicBlocks.values()].sort((a, b) => a.addr - b.addr);
  const insts = blocks.flatMap((b) => b.instructions);
  if (
    !insts.length || insts.length > (args.length === 3 ? 12 : 6) ||
    insts.some((i, index) =>
      i.addr !== ir.addr + 4 * index || i.endAddr !== i.addr + 4 ||
      i.isCall() || i.unlifted?.length
    )
  ) return false;
  const ops = insts.map((i) => i.disasm?.trim().toLowerCase() ?? "");
  if (ops.pop() !== "ret" || !insts.at(-1)!.isReturn()) return false;
  const range = fn.addrRange;
  const parameters = args.map((a) => ({
    name: a.name,
    type: new TypeInfo(a.type, 0),
  }));
  const values = parameters.map((a) => new VarRefExpr(range, a.name, a.type));
  const [x, y] = values;
  const type = args[0].type;
  const slice = /^&\[([iu](?:8|16|32|64|size))\]$/.exec(type);
  let value: CallExpr | undefined;
  const result = /^Result<([iu](?:32|64)), \1>$/.exec(type);
  if (
    result && type === ret && args.length >= 2 &&
    args.slice(1).every((a) => a.type === result[1]) &&
    blocks.length === 1 && !blocks[0].successors.size && ops.length === 3
  ) {
    const payload = resultArithmetic(
      ops,
      result[1].endsWith("32") ? "w" : "x",
      values,
    );
    if (payload) value = new CallExpr(range, "Ok", [payload]);
  } else if (args.length === 3) {
    // A slice occupies x0:x1. Each failed check must reach the same
    // None return. Only the successful path may load or use the payload.
    const head = blocks[0], tail = blocks.at(-2), absent = blocks.at(-1)!;
    const guarded = (index: number) => {
      const block = blocks[index];
      return block.successors.size === 2 && block.successors.has(absent) &&
        block.successors.has(blocks[index + 1]) &&
        block.instructions.at(-1)?.jump === absent.addr;
    };
    if (
      !tail || blocks.length < 3 || type !== "&[u32]" ||
      args[1].type !== "usize" ||
      args[2].type !== "u32" || ret !== "Option<u32>" ||
      head.instructions.length !== 2 || !guarded(0) ||
      absent.instructions.length !== 2 || tail.successors.size ||
      absent.successors.size ||
      ops[0] !== "cmp x2, x1" || !ops[1].startsWith("b.hs ") ||
      ops.at(-1) !== "mov w0, 0" || ops.at(-2) !== "ret" ||
      !insts.at(-3)?.isReturn()
    ) return false;
    const reg = /^ldr w([0-9]|[12][0-9]|30), \[x0, x2, lsl 2\]$/.exec(ops[2])
      ?.[1];
    if (!reg || reg === "3") return false;
    value = propagate(method(x, "get", [y]));
    const product = (i: number, dst: string) =>
      ops[i] === `umull x${dst}, w${reg}, w3` &&
      (ops[i + 1] === `tst x${dst}, -0x100000000` ||
        ops[i + 1] === `tst x${dst}, 0xffffffff00000000`);
    let start = 3;
    if (blocks.length === 4) {
      if (!guarded(1)) return false;
      start = 2 + blocks[1].instructions.length;
      if (start === 6 && product(3, reg) && ops[5].startsWith("b.ne ")) {
        value = method(value, "checked_mul", [values[2]]);
      } else if (
        start === 5 && ops[3] === `adds w${reg}, w${reg}, w3` &&
        ops[4].startsWith("b.hs ")
      ) {
        value = method(value, "checked_add", [values[2]]);
      } else return false;
      value = propagate(value);
    }
    const last = ops.slice(start, -2);
    if (last.length === 3 && product(start, "1") && last[2] === "cset w0, eq") {
      value = method(value, "checked_mul", [values[2]]);
    } else if (
      last.length === 3 && reg !== "1" && last[0] === `add w1, w${reg}, w3` &&
      last[1] === `cmp w1, w${reg}` && last[2] === "cset w0, hs"
    ) {
      value = method(value, "checked_add", [values[2]]);
    } else if (
      last.length === 2 && last[0] === `subs w1, w${reg}, w3` &&
      last[1] === "cset w0, hs"
    ) {
      value = method(value, "checked_sub", [values[2]]);
    } else return false;
  } else if (blocks.length === 3 && args.length === 1 && slice?.[1] === ret) {
    const [head, body, empty] = blocks;
    const load: Record<string, string> = {
      u8: "ldrb w0",
      i8: "ldrb w0",
      u16: "ldrh w0",
      i16: "ldrh w0",
      u32: "ldr w0",
      i32: "ldr w0",
      u64: "ldr x0",
      i64: "ldr x0",
    };
    if (
      insts.length === 5 && head.instructions.length === 1 &&
      body.instructions.length === 2 &&
      head.successors.size === 2 && head.successors.has(body) &&
      head.successors.has(empty) &&
      !body.successors.size && !empty.successors.size &&
      insts[0].jump === empty.addr &&
      ops[0].startsWith("cbz x1, ") && load[ret] &&
      ops[1] === `${load[ret]}, [x0]` &&
      ops[2] === "ret" && /^mov [wx]0, 0$/.test(ops[3])
    ) {
      value = method(method(method(x, "first"), "copied"), "unwrap_or", [
        new ConstExpr(range, 0),
      ]);
    }
  } else if (
    blocks.length === 3 && args.length === 2 && type === `Option<&${ret}>` &&
    args[1].type === ret && /^[iu](32|64)$/.test(ret)
  ) {
    const [head, load, join] = blocks;
    const r = ret.endsWith("64") ? "x" : "w";
    if (
      ops.length === 3 && head.instructions.length === 1 &&
      load.instructions.length === 1 && head.successors.size === 2 &&
      head.successors.has(load) && head.successors.has(join) &&
      load.successors.size === 1 && load.successors.has(join) &&
      !join.successors.size && insts[0].jump === join.addr &&
      ops[0].startsWith("cbz x0, ") && ops[1] === `ldr ${r}1, [x0]` &&
      ops[2] === `mov ${r}0, ${r}1`
    ) value = method(method(x, "copied"), "unwrap_or", [y]);
  } else if (blocks.length === 1 && !blocks[0].successors.size) {
    const [a, b] = ops;
    if (args.length === 2 && args[1].type === type) {
      const op = arithmetic(ops, type, ret);
      if (op) value = method(x, op, [y]);
    }
    if (args.length === 1 && (slice || type === "&str")) {
      if (ret === "usize" && ops.length === 1 && a === "mov x0, x1") {
        value = method(x, "len");
      }
      if (
        ret === "bool" && ops.length === 2 && a === "cmp x1, 0" &&
        b === "cset w0, eq"
      ) value = method(x, "is_empty");
    }
    const option = /^Option<(&?[iu](?:32|64))>$/.exec(type);

    // NonZero reserves zero for None. Constructing this Option leaves the
    // input bits unchanged, so the exact linked result type is essential.
    if (args.length === 1 && !ops.length && rustNonZeroOption(ret) === type) {
      value = new CallExpr(range, "core::num::NonZero::new", [x]);
      value.callKind = "rust-intrinsic";
    }
    const nonzero = rustNonZeroOption(type);
    if (
      nonzero && args.length === 1 && ret === "bool" && ops.length === 2 &&
      a === `cmp ${nonzero.endsWith("32") ? "w" : "x"}0, 0` &&
      /^cset w0, (eq|ne)$/.test(b)
    ) value = method(x, b.endsWith("eq") ? "is_none" : "is_some");
    const inner = option?.[1] ?? result?.[1];
    if (inner && ops.length === 2) {
      const r = inner.startsWith("&") || inner.endsWith("64") ? "x" : "w";
      if (
        ret === "bool" && args.length === 1 && a === `cmp ${r}0, 0` &&
        /^cset w0, (eq|ne)$/.test(b)
      ) {
        const zero = b.endsWith("eq");
        value = method(
          x,
          option ? (zero ? "is_none" : "is_some") : (zero ? "is_ok" : "is_err"),
        );
      }
      if (ret === inner && !inner.startsWith("&") && a === "tst w0, 1") {
        const condition = option ? "ne" : "eq";
        if (
          args.length === 2 && args[1].type === inner &&
          b === `csel ${r}0, ${r}1, ${r}2, ${condition}`
        ) {
          value = method(x, "unwrap_or", [y]);
        } else if (
          args.length === 1 && inner.startsWith("i") &&
          b === `csinv ${r}0, ${r}1, ${r}zr, ${condition}`
        ) {
          value = method(x, "unwrap_or", [new ConstExpr(range, -1)]);
        }
      }
    }
  }
  if (!value) return false;
  fn.signature.parameters = parameters;
  fn.signature.returnType = value.typeInfo = new TypeInfo(ret, 0);
  fn.body.statements = [new ReturnNode(range, value)];
  return true;
}
