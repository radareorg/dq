import {
  AssignmentNode,
  type FunctionNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { armArithmetic, integerTerm } from "./IntegerIR.ts";
import { pageAddress } from "./AArch64.ts";
import { view } from "./Machine.ts";
import type { Contract, Query } from "./Contract.ts";

// Only track X0-X28. Frame setup can change SP, FP and LR, so keep
// all three unavailable to subsequent arithmetic in this projection.
export function frameInstruction(w: number, first: boolean) {
  if (w === 0xd503201f || (first && (w === 0xd503237f || w === 0xd503233f))) {
    return "hint";
  }
  // STP Xt,Xt2,[SP,...] with offset, pre-index or post-index.
  if (
    [0xa9000000, 0xa9800000, 0xa8800000].includes((w & 0xffc00000) >>> 0) &&
    ((w >>> 5) & 31) === 31
  ) return "store";
  // ADD X29,SP,#imm or SUB SP,SP,#imm.
  if ([0x910003fd, 0xd10003ff].includes((w & 0xff8003ff) >>> 0)) return "frame";
}

// Project only X0-X28 copies. SP-relative pair stores cannot change these
// registers, even with writeback. No loads, calls or control flow are allowed.
export function prologue(
  code: ReadonlyMap<number, number>,
  entry: number,
  ast?: FunctionNode,
): Contract | undefined {
  const saves: Record<string, string> = {};
  let pc = entry;
  let frame = false;
  for (; pc < entry + 256; pc += 4) {
    const w = code.get(pc);
    if (w === undefined) return;
    const effect = frameInstruction(w, pc === entry);
    if (effect) {
      if (effect === "store") frame = true;
      continue;
    }
    const dst = w & 31, src = (w >>> 16) & 31;
    if (
      ((w & 0xffe0ffe0) >>> 0) !== 0xaa0003e0 || dst < 19 || dst > 28 || src > 7
    ) break;
    saves["x" + dst] = "x" + src;
  }
  if (!frame || !Object.keys(saves).length || !code.has(pc)) return;
  if (ast) {
    const copies: Record<string, string> = {};
    const bindings = new Map<string, string[]>();
    for (const stmt of ast.body.statements) {
      if (
        !(stmt instanceof VariableDeclNode || stmt instanceof AssignmentNode)
      ) break;
      const decl = stmt instanceof VariableDeclNode;
      const dst = decl
        ? stmt.name
        : stmt.target instanceof VarRefExpr && !stmt.indirectStore
        ? stmt.target.name
        : undefined;
      const value = decl ? stmt.initializer : stmt.value;
      if (!dst) continue;
      if (
        decl && stmt.addrRange[0] === 0 && stmt.addrRange[1] === 0 &&
        /^x[0-7]$/.test(dst) && value instanceof VarRefExpr
      ) {
        bindings.set(value.name, [...(bindings.get(value.name) ?? []), dst]);
        continue;
      }
      if (stmt.addrRange[0] < entry || stmt.addrRange[0] >= pc) continue;
      if (ast.signature.parameters.some((p) => p.name === dst)) return;
      if (!Object.keys(saves).includes(dst)) continue;
      delete copies[dst];
      if (!(value instanceof VarRefExpr)) continue;
      const name = value.name;
      const params = ast.signature.parameters.filter((p) => p.name === name);
      if (params.length !== 1) continue;
      const param = params[0];
      if (param.type.size !== 32 && param.type.size !== 64) continue;
      const aliases = bindings.get(name);
      const reg = param.storage ??
        (aliases?.length === 1 ? aliases[0] : undefined);
      if (typeof reg === "string" && /^[wx][0-7]$/.test(reg)) {
        copies[dst] = (param.type.size === 32 || reg[0] === "w" ? "w" : "x") +
          reg.slice(1);
      }
    }
    if (!Object.keys(copies).length) return;
    return {
      arch: "aarch64",
      bits: 64,
      prologue: { before: "0x" + pc.toString(16), saves: copies },
    };
  }
  return {
    arch: "aarch64",
    bits: 64,
    prologue: { before: "0x" + pc.toString(16), saves },
  };
}

// Independently execute the straight-line register writes up to the boundary.
// X30 is opaque after PAC and cannot be read in this projection.
export function checkPrologue(
  code: ReadonlyMap<number, number>,
  entry: number,
  spec: NonNullable<Contract["prologue"]>,
  variables: string[],
): Query[] {
  const { before, saves } = spec;
  const end = Number(before);
  if (
    Object.keys(spec).length !== 2 || typeof before !== "string" ||
    !/^0x[0-9a-f]+$/i.test(before) || !code.has(end) || end <= entry ||
    end > entry + 256 || !saves || typeof saves !== "object" ||
    !Object.keys(saves).length
  ) throw Error("invalid prologue contract");
  const { regs, defs } = projectRegisters(code, entry, end, variables);
  return Object.entries(saves).map(([dst, src]) => {
    if (
      !/^x(19|2[0-8])$/.test(dst) || typeof src !== "string" ||
      !/^[wx][0-7]$/.test(src)
    ) throw Error("invalid prologue register");
    const bits = src[0] === "w" ? 32 : 64;
    const lhs = view(regs[Number(dst.slice(1))], bits),
      rhs = view(variables[Number(src.slice(1))], bits);
    return {
      label: `prologue only before ${before}: ${
        bits === 32 ? "w" + dst.slice(1) : dst
      } = in.${src}`,
      variables,
      smt: [...defs, `(assert (distinct ${lhs} ${rhs}))`, "(check-sat)", ""]
        .join("\n"),
    };
  });
}

export function projectRegisters(
  code: ReadonlyMap<number, number>,
  entry: number,
  end: number,
  variables: string[],
  frameBase?: string,
) {
  const regs = variables.slice(0, 29);
  if (frameBase) regs.push(frameBase);
  const defs = [
    "(set-logic QF_BV)",
    ...variables.map((v) => `(declare-const ${v} (_ BitVec 64))`),
  ];
  for (let pc = entry; pc < end; pc += 4) {
    const w = code.get(pc);
    if (w === undefined) throw Error("missing prologue instruction");
    if (frameInstruction(w, pc === entry)) continue;
    if (((w & 0x9f000000) >>> 0) === 0x90000000 && (w & 31) < 29) {
      regs[w & 31] = pageAddress(w, pc);
      continue;
    }
    const a = armArithmetic(w);
    if (!a || a.destination === null || a.destination > 28) {
      throw Error("unsupported prologue instruction at 0x" + pc.toString(16));
    }
    const name = "v" + (pc - entry);
    const term = integerTerm(a.value, regs);
    const value = w >>> 31 ? term : `((_ zero_extend 32) ${term})`;
    defs.push(
      `(define-fun ${name} () (_ BitVec 64) ${value})`,
    );
    regs[a.destination] = name;
  }
  return { regs, defs };
}
