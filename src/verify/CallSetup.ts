import {
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  type FunctionNode,
} from "../ast/HighLevelAST.ts";
import { isAddress } from "../r2/AddressRange.ts";
import type { R2Pipe } from "../r2pipe.ts";
import type { Contract, Query } from "./Contract.ts";
import { bv } from "./Machine.ts";
import { frameInstruction, projectRegisters } from "./Prologue.ts";

export interface CallSetup {
  at: string;
  target: string;
  args: string[];
}

// Only infer a contiguous prefix of known argument registers. The call
// itself is the observation boundary, regardless of whether it returns.
export function inferCallSetup(
  code: ReadonlyMap<number, number>,
  entry: number,
): Contract | undefined {
  const values = new Map<number, number>();
  for (let pc = entry; pc < entry + 256; pc += 4) {
    const w = code.get(pc);
    if (w === undefined) return;
    if (frameInstruction(w, pc === entry)) continue;
    if (w >>> 26 === 0x25) {
      const args: string[] = [];
      for (let i = 0; i < 8; i++) {
        const value = values.get(i);
        if (value === undefined || !isAddress(value)) break;
        args.push("0x" + value.toString(16));
      }
      if (!args.length) return;
      const dest = pc + ((w << 6) >> 6) * 4;
      if (!isAddress(dest)) return;
      return {
        arch: "aarch64",
        bits: 64,
        callSetup: {
          at: "0x" + pc.toString(16),
          target: "0x" + dest.toString(16),
          args,
        },
      };
    }
    const rd = w & 31, rn = (w >>> 5) & 31;
    if (rd > 28) return;
    if (((w & 0x9f000000) >>> 0) === 0x90000000) {
      const imm = ((w >>> 5) & 0x7ffff) * 4 + ((w >>> 29) & 3);
      values.set(rd, pc - pc % 4096 + ((imm << 11) >> 11) * 4096);
    } else if (w >>> 22 === 0x244 && values.has(rn)) {
      values.set(rd, values.get(rn)! + ((w >>> 10) & 4095));
    } else if ((w & 0x7fe00000) === 0x52800000) {
      values.set(rd, (w >>> 5) & 65535);
    } else return;
  }
}

export function checkCallSetup(
  code: ReadonlyMap<number, number>,
  entry: number,
  s: CallSetup,
  variables: string[],
): Query[] {
  const { at, target, args } = s;
  const addr = (v: string) =>
    typeof v === "string" && /^0x[0-9a-f]+$/i.test(v) && isAddress(Number(v));
  const end = Number(at);
  if (
    Object.keys(s).length !== 3 || !addr(at) || end < entry ||
    end >= entry + 256 || !addr(target) || Number(target) % 4 ||
    !Array.isArray(args) || !args.length || args.length > 8 || !args.every(addr)
  ) throw Error("invalid call setup");
  const word = code.get(end);
  if (word === undefined || word >>> 26 !== 0x25) {
    throw Error("expected BL at " + at);
  }
  const { regs, defs } = projectRegisters(code, entry, end, variables);
  const dest = end + ((word << 6) >> 6) * 4;
  const checks = args.map((v, i) => `(= ${regs[i]} ${bv(BigInt(v), 64)})`);
  checks.push(`(= ${bv(dest, 64)} ${bv(BigInt(target), 64)})`);
  const all = checks.reduce((a, b) => `(and ${a} ${b})`);
  const label = `call setup only at ${at}, BL ${target} (${
    args.map((a, i) => "x" + i + " = " + a).join(", ")
  })`;
  return [{
    variables,
    label,
    smt: [...defs, `(assert (not ${all}))`, "(check-sat)", ""].join("\n"),
  }];
}

// A displayed string need not have a unique address. Verify its bytes
// at the candidate pointer, including the terminating NUL.
export function callSetupAST(
  ast: FunctionNode,
  code: ReadonlyMap<number, number>,
  entry: number,
  r2: R2Pipe,
): Contract | undefined {
  const [stmt] = ast.body.statements;
  if (!(stmt instanceof ExprStmtNode) || !(stmt.expr instanceof CallExpr)) {
    return;
  }
  const call = stmt.expr;
  if (
    call.callKind !== "bl" || call.callee || call.targetAddr === undefined ||
    !call.args.length || call.args.length > 8
  ) return;
  const setup = inferCallSetup(code, entry)?.callSetup;
  if (
    !setup || Number(setup.at) !== call.addrRange[0] ||
    setup.args.length !== call.args.length
  ) return;
  setup.target = "0x" + call.targetAddr.toString(16);
  for (const [i, arg] of call.args.entries()) {
    if (
      !(arg instanceof ConstExpr) || arg.literalKind ||
      call.argumentStorage?.[i] !== "x" + i
    ) return;
    if (typeof arg.value === "string") {
      if (!/^[ -~]{1,256}$/.test(arg.value) || !arg.typeInfo?.isPointer) return;
      const hex = Array.from(arg.value, (ch) =>
        ch.charCodeAt(0).toString(16)).join("") + "00";
      if (
        r2.cmd("p8 " + hex.length / 2 + " @ " + setup.args[i]).trim()
          .toLowerCase() !== hex
      ) {
        throw Error("literal differs at " + setup.args[i]);
      }
    } else {
      if (
        !isAddress(Number(arg.value)) || arg.typeInfo?.isPointer ||
        !/^u?int(32_t|64_t)?$/.test(arg.typeInfo?.name ?? "")
      ) return;
      setup.args[i] = "0x" + arg.value.toString(16);
    }
  }
  return { arch: "aarch64", bits: 64, callSetup: setup };
}
