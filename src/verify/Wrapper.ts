import { projectRegisters } from "./Prologue.ts";
import {
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  type FunctionNode,
  ReturnNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { isAddress } from "../r2/AddressRange.ts";
import type { Contract, Query } from "./Contract.ts";
import { armArithmetic, integerTerm } from "./IntegerIR.ts";
import { bv, view } from "./Machine.ts";

export interface Wrapper {
  target: string;
  args: string[];
  w0: number;
}

// Match a single balanced frame. The saved FP and LR are opaque tokens.
// Assume a normal ABI return with SP and this frame intact. Do not model
// pointer authentication as an arithmetic identity on the signed LR.
function frame(code: ReadonlyMap<number, number>, entry: number) {
  let pc = entry;
  const pac = code.get(pc);
  const signed = pac === 0xd503237f || pac === 0xd503233f;
  if (signed) pc += 4;
  let locals = 0;
  if (code.get(pc) === 0xa9bf7bfd && code.get(pc + 4) === 0x910003fd) {
    pc += 8;
  } else {
    // SUB SP,SP,#size; STP FP,LR,[SP,#size-16]; ADD FP,SP,#size-16.
    const sub = code.get(pc);
    if (sub === undefined || sub >>> 22 !== 0x344 || (sub & 1023) !== 1023) {
      return;
    }
    const size = (sub >>> 10) & 4095;
    if (size < 32 || size > 512 || size % 16) return;
    locals = size - 16;
    if (
      code.get(pc + 4) !== 0xa9007bfd + locals / 8 * 32768 ||
      code.get(pc + 8) !== 0x910003fd + locals * 1024
    ) return;
    pc += 12;
  }
  const start = pc;
  // One optional STURB from an incoming register below the saved FP/LR.
  let byte: { src: number; offset: number } | undefined;
  const store = code.get(pc);
  if (store !== undefined && ((store & 0xffe00fe0) >>> 0) === 0x380003a0) {
    const offset = (store << 11) >> 23, src = store & 31;
    if (src > 7 || offset >= 0 || offset < -locals) return;
    byte = { src, offset };
    pc += 4;
  }
  const setup = pc;
  while (pc < start + 64) {
    const w = code.get(pc);
    if (w === undefined) return;
    if (w >>> 26 === 0x25) break;
    const copy = ((w & 0xffe0ffe0) >>> 0) === 0xaa0003e0 &&
      ((w >>> 16) & 31) < 18;
    const literal = (w & 0x7fe00000) === 0x52800000;
    const pointer = byte && ((w & 0xffc003e0) >>> 0) === 0xd10003a0;
    if ((w & 31) > 17 || !(copy || literal || pointer)) return;
    pc += 4;
  }
  const bl = code.get(pc);
  if (bl === undefined || bl >>> 26 !== 0x25) return;
  const target = pc + ((bl << 6) >> 6) * 4;
  if (!isAddress(target)) return;
  const call = pc;
  const restore = locals ? 0xa9407bfd + locals / 8 * 32768 : 0xa8c17bfd;
  for (pc += 4; pc < call + 68; pc += 4) {
    const w = code.get(pc);
    if (w === undefined) return;
    if (w === restore) break;
    const write = armArithmetic(w);
    if (!write || write.destination === null || write.destination > 17) return;
  }
  if (code.get(pc) !== restore) return;
  const end = pc;
  if (locals) {
    pc += 4;
    if (code.get(pc) !== 0x910003ff + (locals + 16) * 1024) return;
  }
  const ret = code.get(pc + 4);
  if (signed) {
    const keyB = pac === 0xd503237f;
    const combined = keyB ? 0xd65f0fff : 0xd65f0bff;
    const auth = keyB ? 0xd50323ff : 0xd50323bf;
    if (
      ret !== combined && !(ret === auth && code.get(pc + 8) === 0xd65f03c0)
    ) return;
  } else if (ret !== 0xd65f03c0) return;
  return { setup, byte, call, target, end };
}

export function inferWrapper(
  code: ReadonlyMap<number, number>,
  entry: number,
): Contract | undefined {
  const f = frame(code, entry);
  if (!f || f.end !== f.call + 8) return;
  const mov = code.get(f.call + 4)!;
  if (![0x52800000, 0x12800000].includes((mov & 0xffe0001f) >>> 0)) return;
  const regs = Array.from({ length: 18 }, (_, i) => "x" + i);
  for (let pc = f.setup; pc < f.call; pc += 4) {
    const w = code.get(pc)!;
    if (w >>> 22 === 0x344) {
      if (!f.byte || ((w >>> 10) & 4095) !== -f.byte.offset) return;
      regs[w & 31] = "&byte(x" + f.byte.src + ")";
    } else if ((w & 0x7fe00000) === 0x52800000) {
      regs[w & 31] = String((w >>> 5) & 65535);
    } else regs[w & 31] = regs[(w >>> 16) & 31];
  }
  const args = regs.slice(0, 8);
  if (
    args.some((a) => /^x(8|9|1[0-7])$/.test(a)) ||
    f.byte && !args.some((a) => a.startsWith("&byte"))
  ) return;
  const imm = (mov >>> 5) & 65535;
  return {
    arch: "aarch64",
    bits: 32,
    wrapper: {
      target: "0x" + f.target.toString(16),
      args,
      w0: mov & 0x40000000 ? imm : ~imm,
    },
  };
}

export function wrapperAST(
  ast: FunctionNode,
  code: ReadonlyMap<number, number>,
  entry: number,
): Contract | undefined {
  const body = ast.body.statements;
  const local = body.length === 3 && body[0] instanceof VariableDeclNode
    ? body[0]
    : undefined;
  const [stmt, ret] = body.slice(-2);
  if (
    body.length !== (local ? 3 : 2) || !(stmt instanceof ExprStmtNode) ||
    !(stmt.expr instanceof CallExpr) ||
    !(ret instanceof ReturnNode) || !(ret.expr instanceof ConstExpr) ||
    ret.expr.literalKind ||
    ast.signature.returnType.size !== 32 ||
    ast.signature.returnType.isPointer ||
    !/^u?int(32_t)?$/.test(ast.signature.returnType.name)
  ) return;
  const call = stmt.expr, constant = ret.expr.value;
  if (
    call.callKind !== "bl" || call.callee || call.doesNotReturn ||
    call.targetAddr === undefined ||
    call.args.length > 8 ||
    !(typeof constant === "bigint" ||
      typeof constant === "number" && Number.isSafeInteger(constant))
  ) return;
  const f = frame(code, entry);
  if (!f || call.addrRange[0] !== f.call || !!local !== !!f.byte) return;
  const args: string[] = [];
  for (const [i, a] of call.args.entries()) {
    if (call.argumentStorage?.[i] !== "x" + i) return;
    if (
      a instanceof ConstExpr && !a.literalKind && typeof a.value === "number" &&
      Number.isInteger(a.value) && a.value >= 0 && a.value <= 65535
    ) {
      args.push(String(a.value));
      continue;
    }
    if (
      local && a instanceof UnaryExpr && a.op === "&" &&
      a.operand instanceof VarRefExpr && a.operand.name === local.name &&
      local.typeInfo.size === 8 && !local.typeInfo.isPointer &&
      local.initializer instanceof VarRefExpr
    ) {
      const name = local.initializer.name;
      const params = ast.signature.parameters.filter((p) => p.name === name);
      const reg = params[0]?.storage;
      if (
        params.length !== 1 || typeof reg !== "string" ||
        !/^x[0-7]$/.test(reg) || params[0].type.isPointer ||
        !/^(?:u?int(?:8|16|32|64)_t|char|unsigned char|signed char|int)$/.test(
          params[0].type.name,
        ) || !params[0].type.size
      ) return;
      args.push("&byte(" + reg + ")");
      continue;
    }
    if (!(a instanceof VarRefExpr)) return;
    const ps = ast.signature.parameters.filter((p) => p.name === a.name);
    if (ps.length !== 1) return;
    const { storage, type } = ps[0];
    if (
      typeof storage !== "string" || !/^[xw][0-7]$/.test(storage) ||
      !type.size || type.size !== a.typeInfo?.size ||
      (type.size !== 32 && type.size !== 64) ||
      (type.size === 64 && storage.startsWith("w"))
    ) return;
    args.push((type.size === 32 ? "w" : "x") + storage.slice(1));
  }
  if (local && !args.some((a) => a.startsWith("&byte"))) return;
  return {
    arch: "aarch64",
    bits: 32,
    wrapper: {
      target: "0x" + call.targetAddr.toString(16),
      args,
      w0: Number(BigInt.asIntN(32, BigInt(constant))),
    },
  };
}

export function checkWrapper(
  code: ReadonlyMap<number, number>,
  entry: number,
  s: Wrapper,
  inputs: string[],
): Query[] {
  const { target, args, w0 } = s;
  if (
    Object.keys(s).length !== 3 || typeof target !== "string" ||
    !/^0x[0-9a-f]+$/i.test(target) || !isAddress(Number(target)) ||
    Number(target) % 4 ||
    !Array.isArray(args) || args.length > 8 ||
    !args.every((a) =>
      typeof a === "string" &&
      /^(?:[wx][0-7]|&byte\(x[0-7]\)|[0-9]{1,5})$/.test(a)
    ) ||
    !Number.isInteger(w0) || w0 < -2147483648 || w0 > 4294967295
  ) throw Error("invalid wrapper contract");
  const f = frame(code, entry);
  if (!f) throw Error("unsupported wrapper frame or instruction");
  const fp = `(bvsub sp ${bv(16, 64)})`;
  const { defs, regs } = projectRegisters(code, f.setup, f.call, inputs, fp);
  regs.pop(); // Do not expose the frame pointer as an ordinary result input.
  if (!!f.byte !== args.some((a) => a.startsWith("&byte"))) {
    throw Error("stack byte contract mismatch");
  }
  const checks = [`(= ${bv(f.target, 64)} ${bv(BigInt(target), 64)})`];
  for (const [i, arg] of args.entries()) {
    if (arg.startsWith("&byte") && f.byte) {
      const address = `(bvadd ${fp} ${bv(f.byte.offset, 64)})`;
      checks.push(
        `(= ${regs[i]} ${address})`,
        `(= ${view(inputs[f.byte.src], 8)} ${view(arg.slice(6, -1), 8)})`,
      );
      continue;
    }
    if (/^\d/.test(arg)) {
      checks.push(`(= ${regs[i]} ${bv(Number(arg), 64)})`);
      continue;
    }
    const width = arg[0] === "w" ? 32 : 64;
    checks.push(
      `(= ${view(regs[i], width)} ${view(inputs[Number(arg[1])], width)})`,
    );
  }
  // Forget every caller-clobbered register, including the callee's result.
  const variables = [...inputs];
  for (let i = 0; i <= 18; i++) {
    const name = "post" + i;
    variables.push(name);
    defs.push(`(declare-const ${name} (_ BitVec 64))`);
    regs[i] = name;
  }
  for (let pc = f.call + 4; pc < f.end; pc += 4) {
    const w = code.get(pc)!;
    const value = integerTerm(armArithmetic(w)!.value, regs);
    const name = "after" + (pc - f.call);
    defs.push(
      `(define-fun ${name} () (_ BitVec 64) ${
        w >>> 31 ? value : "((_ zero_extend 32) " + value + ")"
      })`,
    );
    regs[w & 31] = name;
  }
  checks.push(`(= ${view(regs[0], 32)} ${bv(w0, 32)})`);
  const all = checks.reduce((a, b) => `(and ${a} ${b})`);
  const label = `wrapper BL ${target} (${
    args.join(", ")
  }), w0 = ${w0} for any callee result assuming normal ABI return`;
  return [{
    variables,
    label,
    smt: [...defs, `(assert (not ${all}))`, "(check-sat)", ""].join("\n"),
  }];
}
