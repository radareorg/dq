import { tailPointerReturn } from "../src/analysis/TailReturn.ts";
import type {
  FunctionInfo,
  InstructionInfo,
} from "../src/r2/RadareInterface.ts";

function check(mode: string, expected?: string) {
  const functions = new Map<number, FunctionInfo>();
  for (const addr of [4, 16, 24]) {
    functions.set(addr, {
      addr,
      name: addr === 24 ? "sym.imp.strchr" : "fcn." + addr,
      size: addr === 4 ? 12 : 8,
      callconv: mode === "different ABI" && addr === 16 ? "arm32" : "amd64",
    });
  }
  const op = (addr: number, type: string, jump?: number): InstructionInfo => ({
    addr,
    size: 4,
    type,
    mnemonic: type,
    jump,
  });
  const end = op(12, "jmp", 16);
  if (mode === "fallthrough") end.fail = 16;
  if (mode === "conditional") end.cond = "ne";
  if (mode === "delayed") end.delay = 1;
  if (mode === "middle") end.jump = 17;
  if (mode === "local") end.jump = 8;
  const first = [
    op(4, mode === "alternate" ? "cjmp" : "call", 100),
    op(8, "mov"),
    end,
  ];
  if (mode === "gap") first.splice(1, 1);
  if (mode === "short") first.pop();
  if (mode === "return") first[1] = op(8, "ret");
  const second = [op(16, "lea"), op(20, "jmp", mode === "cycle" ? 4 : 24)];
  const result = tailPointerReturn(
    functions.get(4)!,
    (addr) => addr === 4 ? first : second,
    (addr) => functions.get(addr),
    (fn) =>
      fn.addr === 24
        ? mode === "integer" ? "int" : "char *"
        : mode === "declared" && fn.addr === 16
        ? "long"
        : undefined,
  );
  if (result !== expected) throw Error(mode + ": " + result);
}
check("tail chain", "char *");
for (
  const mode of [
    "different ABI",
    "fallthrough",
    "conditional",
    "delayed",
    "middle",
    "local",
    "alternate",
    "gap",
    "short",
    "return",
    "cycle",
    "integer",
    "declared",
  ]
) check(mode);
console.log("PASS direct tail chain and 13 unproven results");
