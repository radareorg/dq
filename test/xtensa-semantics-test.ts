import { ArchModel } from "../src/arch/ArchUtils.ts";
import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { DisassemblyParser } from "../src/analysis/DisassemblyParser.ts";
import { registerInputs } from "../src/analysis/RegisterInputs.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import {
  holdsEntryRegister,
  ReachingDefsPass,
} from "../src/passes/ReachingDefsPass.ts";
import { ConstPropPass } from "../src/passes/ConstPropPass.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  ConversionExpression,
  IRExpression,
  RegisterExpression,
} from "../src/ir/IR.ts";
import {
  isXtensa,
  liftXtensaInstruction,
  xtensaCallStorage,
} from "../src/semantics/Xtensa.ts";
import { Logger } from "../src/utils/Logger.ts";
Logger.setLevel("ERROR");
function assert(name: string, ok: boolean): void {
  if (!ok) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const profile = {
  alias_info: [
    { role_str: "PC", reg: "pc" },
    { role_str: "SP", reg: "a1" },
    { role_str: "LR", reg: "a0" },
    { role_str: "R0", reg: "a2" },
    ...Array.from(
      { length: 6 },
      (_, i) => ({ role_str: `A${i}`, reg: `a${i + 2}` }),
    ),
  ],
  reg_info: [...Array.from({ length: 16 }, (_, i) => `a${i}`), "sar", "pc"].map(
    (name, i) => ({ name, size: 32, offset: i * 32, type_str: "gpr" }),
  ),
};
const arch = ArchModel.fromRegisterProfile(profile);
assert(
  "Xtensa recognition requires its register bank",
  isXtensa(arch) && !isXtensa(ArchModel.fromRegisterProfile()),
);
for (const n of [0, 4, 8, 12]) {
  for (const indirect of [false, true]) {
    const bytes = indirect
      ? `${(0xc0 | n * 4).toString(16)}0800`
      : `${(5 | n * 4).toString(16).padStart(2, "0")}0000`;
    const storage = xtensaCallStorage({
      addr: 0x1000,
      bytes,
      opcode: `call${indirect ? "x" : ""}${n} ${indirect ? "a8" : "0x2000"}`,
    });
    assert(
      `CALL${
        indirect ? "X" : ""
      }${n} outgoing arguments, result and preserved bank`,
      storage?.argumentRegisters[0] === `a${n + 2}` &&
        storage.returnRegister === `a${n + 2}` &&
        storage.argumentRegisters.length === Math.min(6, 14 - n) &&
        storage.preservedRegisters?.includes("a1") === true &&
        !storage.preservedRegisters.includes(`a${n + 2}`),
    );
  }
}
assert(
  "mismatched CALL mnemonic and bytes cannot select an ABI",
  !xtensaCallStorage({ addr: 0, bytes: "050000", opcode: "call8 0x2000" }),
);

const parser = new DisassemblyParser(arch);
const op = (addr: number, bytes: string, opcode: string, extra: any = {}) => ({
  addr,
  bytes,
  size: bytes.length / 2,
  opcode,
  ...extra,
});
function build(ops: any[], prototypes: Record<string, any> = {}) {
  const cfg = { blocks: [{ addr: 0x1000, ops, succs: [] }] };
  const r2: any = {
    getRegisterProfile: () => profile,
    getFunctions:
      () => [{ addr: 0x1000, name: "sample", size: 64, callconv: "call0" }],
    getFunctionCFG: () => cfg,
    getFunctionVars: () => [],
    getFunctionType: (name: string) => prototypes[name],
    getComments: () => [],
    getStrings: () => [],
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
    getNameAt: (at: number) =>
      at === 0x2000 ? "first" : at === 0x3000 ? "second" : "third",
  };
  const fn = new IRBuilder(r2).buildIRForFunctionAt(0x1000)!;
  const snapshots = new ReachingDefsPass(arch).analyze(fn);
  const code = new CCodeGenerator().generateFunction(
    new Structurer(r2).structure(fn, snapshots),
  );
  return { fn, snapshots, code, cfg };
}
const sample = build([
  op(0x1000, "364100", "entry a1, 32", { type: "upush" }),
  op(0x1003, "3d02", "mov.n a3, a2", { type: "mov", esil: "a2,a3,=" }),
  op(0x1005, "a2a007", "movi a10, 7", { type: "mov", esil: "7,a10,=" }),
  op(0x1008, "250000", "call8 0x2000", { type: "call", jump: 0x2000 }),
  op(0x100b, "250000", "call8 0x3000", { type: "call", jump: 0x3000 }),
  op(0x100e, "2d03", "mov.n a2, a3", { type: "mov", esil: "a3,a2,=" }),
  op(0x1010, "1df0", "retw.n", { type: "ret" }),
]);
assert(
  "CALL8 does not invent result forwarding between unrelated calls",
  sample.code.includes("first(7);") && sample.code.includes("second();") &&
    !sample.code.includes("second(first("),
);
// CALL8 rotates the register window. The caller's a3 still holds
// the copy of the incoming a2 after both calls. The optimizer can
// therefore return the original argument without a temporary.
const savedA3 = sample.snapshots.get(0x1008)?.regs.get("a3");
assert(
  "both CALL8 instructions preserve the copy in a3",
  !!savedA3 &&
    sample.snapshots.get(0x100b)?.regs.get("a3") === savedA3 &&
    sample.snapshots.get(0x100e)?.regs.get("a3") === savedA3,
);
assert(
  "the restored a2 returns the original argument after both calls",
  /first\(7\);\s+second\(\);\s+return arg1;/.test(sample.code),
);
assert(
  "untouched incoming a2 remains the entry value across CALL8",
  holdsEntryRegister(sample.snapshots.get(0x100e)?.regs, "a2", arch),
);
assert(
  "CALL8 invalidates outgoing pre-call constants",
  sample.snapshots.get(0x100b)?.regs.get("a10") === null,
);
assert(
  "incoming argument inference does not count overwritten temporaries",
  [...registerInputs(sample.cfg, 0x1000, arch)].join(",") === "a2",
);
new ConstPropPass(arch).apply(sample.fn);

for (const inferred of [false, true]) {
  const forwarded = build([
    op(0x1000, "364100", "entry a1, 32", { type: "upush" }),
    op(0x1003, "a2a007", "movi a10, 7", { type: "mov", esil: "7,a10,=" }),
    op(0x1006, "250000", "call8 0x2000", { type: "call", jump: 0x2000 }),
    op(0x1009, "250000", "call8 0x3000", { type: "call", jump: 0x3000 }),
    op(0x100c, "1df0", "retw.n", { type: "ret" }),
  ], {
    second: {
      ret: "int32_t",
      args: [{ name: "value", type: "int32_t" }],
      reflowInferredSignature: inferred,
    },
  });
  assert(
    `implicit result forwarding requires a typed prototype (inferred=${inferred})`,
    forwarded.code.includes("second(first(7))") === !inferred,
  );
}

// The outgoing value is explicitly copied into the enclosing function's result.
const result = build([
  op(0x1000, "364100", "entry a1, 32", { type: "upush" }),
  op(0x1003, "a2a007", "movi a10, 7", { type: "mov", esil: "7,a10,=" }),
  op(0x1006, "250000", "call8 0x2000", { type: "call", jump: 0x2000 }),
  op(0x1009, "2d0a", "mov.n a2, a10", { type: "mov", esil: "a10,a2,=" }),
  op(0x100b, "1df0", "retw.n", { type: "ret" }),
]);
assert(
  "CALL8 result copied from a10 is retained",
  result.code.includes("first(7)") && !result.code.includes("return 7;") &&
    !result.code.includes("return a10;"),
);

const literalOp = op(0x1001, "21ffff", "l32r a2, 0x1000", { type: "load" });
let readAt = 0;
const literal = liftXtensaInstruction(literalOp, parser.parseOp(literalOp), {
  readBytes: (at: number) => {
    readAt = at;
    return new Uint8Array([0x78, 0x56, 0x34, 0x12]);
  },
  getByteOrder: () => "little",
} as any)?.[0];
assert(
  "unaligned L32R resolves its aligned literal pool word",
  readAt === 0x1000 && literal instanceof AssignExpression &&
    literal.src instanceof ConstantExpression &&
    literal.src.constant.value === 0x12345678,
);
assert(
  "unreadable L32R remains a load",
  liftXtensaInstruction(literalOp, parser.parseOp(literalOp), {
    readBytes: () => undefined,
  } as any) === undefined,
);

const state: Record<string, number> = { a2: 0xffffffff, a3: 20 };
function evalExpr(e: IRExpression): number {
  if (e instanceof ConstantExpression) return Number(e.constant.value);
  if (e instanceof RegisterExpression) return state[e.register.name];
  if (e instanceof ConversionExpression) {
    return e.operation === "uint32_t"
      ? evalExpr(e.value) >>> 0
      : evalExpr(e.value) | 0;
  }
  if (e instanceof BinaryOpExpression) {
    const left = evalExpr(e.left), right = evalExpr(e.right);
    if (e.op === ">=") return +(left >= right);
    if (e.op === "<") return +(left < right);
    if (e.op === "+") return left + right;
  }
  throw Error(`unexpected ${e}`);
}
for (
  const [name, bytes, expected] of [["bgeu", "27b305", false], [
    "bge",
    "27a305",
    true,
  ]] as const
) {
  const operation = op(0x1000, bytes, `${name} a3, a2, 0x1009`, {
    type: "cjmp",
    jump: 0x1009,
  });
  const effect = liftXtensaInstruction(
    operation,
    parser.parseOp(operation),
    {} as any,
  )?.[0];
  assert(
    `${name} retains its signedness at the high bit`,
    effect instanceof ConditionalEffectExpression &&
      !!evalExpr(effect.condition) === expected,
  );
}
const negative = op(0x1000, "32c3ec", "addi a3, a3, -20", { type: "add" });
const subtract = liftXtensaInstruction(
  negative,
  parser.parseOp(negative),
  {} as any,
)?.[0];
assert(
  "negative ADDI retains a 32-bit signed immediate",
  subtract instanceof AssignExpression && evalExpr(subtract.src) === 0 &&
    subtract.src.toString().includes("-20"),
);
