import { execute } from "./AArch64.ts";
import { armArithmetic } from "./IntegerIR.ts";
import { inputs } from "./Machine.ts";
import { executeRV, rvArithmetic, rvReturn } from "./RV64.ts";

export interface Target {
  arch: "aarch64" | "rv64";
  r2Arch: string;
  registers: string[];
  stack: number;
  result: number;
  zero?: number;
  ret: number;
  nop?: number;
  integerLeavesOnly: boolean;
  arithmetic: typeof armArithmetic;
  run: typeof execute;
}

const arm: Target = {
  arch: "aarch64",
  r2Arch: "arm",
  registers: [...inputs, "sp"],
  stack: 31,
  result: 0,
  ret: 0xd65f03c0,
  nop: 0xd503201f,
  integerLeavesOnly: false,
  arithmetic: armArithmetic,
  run: execute,
};
const riscv: Target = {
  arch: "rv64",
  r2Arch: "riscv",
  registers: [...inputs, "x31"],
  stack: 2,
  result: 10,
  zero: 0,
  ret: rvReturn,
  integerLeavesOnly: true,
  arithmetic: rvArithmetic,
  run: executeRV,
};

export function targetFor(arch: unknown = "aarch64"): Target {
  if (arch === "aarch64") return arm;
  if (arch === "rv64") return riscv;
  throw Error("unsupported architecture");
}

export function targetForR2(arch: string): Target {
  const target = [arm, riscv].find((t) => t.r2Arch === arch);
  if (!target) throw Error("unsupported architecture");
  return target;
}

export function registerName(
  target: Target,
  index: number,
  bits: number,
): string {
  const name = target.registers[index];
  return bits === 32 ? name.replace(/^x/, "w") : name;
}
