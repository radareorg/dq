import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  liftBpfBranch,
  normalizeBpfIntegerWidths,
  recoverBpfUnalignedLoads,
} from "../src/semantics/Bpf.ts";
import {
  recoverSolanaRustCall,
  solanaLogSignature,
} from "../src/semantics/Solana.ts";
import {
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  FunctionNode,
  MemExpr,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import {
  BinaryOpExpression,
  ConstantExpression,
  ConversionExpression,
  IRConstant,
  TypeInfo,
} from "../src/ir/IR.ts";
import { RustCodeGenerator } from "../src/codegen/RustCodeGenerator.ts";
const range: [number, number] = [0x1000, 0x1100];
const u8 = TypeInfo.integer(8, false), word = TypeInfo.integer(64, false);
const pointer = new TypeInfo("uint8_t *", 64, true);
const ref = (name = "input") => new VarRefExpr(range, name, pointer);
function assert(name: string, ok: boolean) {
  if (!ok) throw Error(name);
  console.log(`PASS ${name}`);
}
const arch = ArchModel.fromRegisterProfile({
  alias_info: [
    { role_str: "SP", reg: "r10" },
    { role_str: "R0", reg: "r0" },
    ...Array.from(
      { length: 5 },
      (_, i) => ({ role_str: `A${i}`, reg: `r${i + 1}` }),
    ),
  ],
  reg_info: Array.from(
    { length: 11 },
    (_, i) => ({ name: `r${i}`, size: 64, offset: i * 64, type_str: "gpr" }),
  ),
});
assert(
  "BPF preservation excludes argument registers and keeps r6-r9",
  arch.isBpf() && !arch.isCalleeSavedRegister("r4") &&
    !arch.isCalleeSavedRegister("r5") && arch.isCalleeSavedRegister("r6") &&
    arch.isCalleeSavedRegister("r9"),
);
assert(
  "ARM numbered registers do not imply BPF",
  !ArchModel.fromRegisterProfile().isBpf(),
);
function fn(expr: any) {
  return new FunctionNode(
    range,
    "sample",
    {
      name: "sample",
      returnType: word,
      parameters: [{ name: "input", type: pointer }],
    } as any,
    new BlockNode(range, [new ReturnNode(range, expr)]),
  );
}
const bin = (op: string, a: any, b: any) =>
  new BinaryExpr(range, op as BinaryOperator, a, b, word);
const constant = (value: number) => new ConstExpr(range, value, word);
function assembly(
  change: (
    byte: number,
  ) => { offset?: number; shift?: number; base?: string; mask?: number } =
    () => ({}),
) {
  let tree: any;
  for (let byte = 0; byte < 8; byte++) {
    const tweak = change(byte), offset = tweak.offset ?? byte;
    // Use both raw dereference and typed indexing, as the memory pass does.
    const load = byte === 0
      ? new MemExpr(range, ref(tweak.base), u8)
      : new ArrayAccessExpr(range, ref(tweak.base), constant(offset), u8);
    let value: any = bin("<<", load, constant(tweak.shift ?? byte * 8));
    if (tweak.mask !== undefined) value = bin("&", value, constant(tweak.mask));
    tree = tree ? bin("|", tree, value) : value;
  }
  return tree;
}
import { ArrayAccessExpr } from "../src/ast/HighLevelAST.ts";
const recovered = fn(assembly());
recoverBpfUnalignedLoads(recovered);
assert(
  "complete byte assembly becomes one unaligned little-endian load",
  (recovered.body.statements[0] as ReturnNode).expr instanceof CallExpr &&
    new RustCodeGenerator().generateFunction(recovered).includes(
      "u64::from_le(unsafe { core::ptr::read_unaligned",
    ),
);
for (
  const [name, change] of [
    ["missing lane", (i: number) => i === 7 ? { mask: 0 } : {}],
    ["wrong shift", (i: number) => i === 7 ? { shift: 48 } : {}],
    ["wrong byte", (i: number) => i === 7 ? { offset: 6 } : {}],
    ["mixed base", (i: number) => i === 7 ? { base: "other" } : {}],
    ["oversized shift", (i: number) => i === 7 ? { shift: 64 } : {}],
  ] as const
) {
  const tree = assembly(change), sample = fn(tree);
  recoverBpfUnalignedLoads(sample);
  assert(
    `unaligned recovery rejects ${name}`,
    (sample.body.statements[0] as ReturnNode).expr === tree,
  );
}
const arithmetic = fn(bin("+", constant(1), constant(2)));
normalizeBpfIntegerWidths(arithmetic);
assert(
  "BPF arithmetic keeps modular overflow",
  new RustCodeGenerator().generateFunction(arithmetic).includes("wrapping_add"),
);
for (
  const [bytes, signed, bits] of [
    ["ad21010000000000", false, 64],
    ["cd21010000000000", true, 64],
    ["ae21010000000000", false, 32],
    ["ce21010000000000", true, 32],
  ] as const
) {
  const branch = liftBpfBranch({ type: "cjmp", bytes, jump: 0x1020 });
  const condition = branch?.condition as BinaryOpExpression;
  assert(
    `BPF comparison preserves ${
      signed ? "signed" : "unsigned"
    } ${bits}-bit operands`,
    condition.left instanceof ConversionExpression &&
      condition.left.operation === `${signed ? "int" : "uint"}${bits}_t`,
  );
}
assert(
  "BPF branch adapter rejects malformed input",
  !liftBpfBranch({ type: "cjmp", bytes: "ad21", jump: 1 }),
);
const negative = liftBpfBranch({
  type: "cjmp",
  bytes: "15010000ffffffff",
  jump: 0x1020,
})!.condition as BinaryOpExpression;
assert(
  "BPF immediate comparison sign extends the 32-bit immediate",
  ((negative.right as ConversionExpression).value as ConstantExpression)
    .constant.value === -1n,
);
assert(
  "Solana five-argument logger has exact arity",
  solanaLogSignature("sym.imp.sol_log_64_")?.args.length === 5 &&
    !solanaLogSignature("sol_unknown"),
);
const snapshot = {
  regs: new Map([["r1", new ConstantExpression(new IRConstant(0x2000, 64))], [
    "r2",
    new ConstantExpression(new IRConstant(3, 64)),
  ]]),
  mem: new Map(),
};
const context: any = {
  callArgRecovery: { archModel: () => arch },
  argSnapshots: new Map([[0x1000, snapshot]]),
  r2: {
    readBytes: (_addr: number, length: number) =>
      [97, 98, 99, 100].slice(0, length),
  },
};
const inst: any = { addr: 0x1000, endAddr: 0x1008 };
const log = recoverSolanaRustCall(context, inst, "sym.imp.sol_log_", [
  constant(0x2000),
  constant(3),
]);
assert(
  "Solana strings obey their byte length rather than a merged string table",
  !!log &&
    new RustCodeGenerator().generateExpression(log).includes('"abc".as_ptr()'),
);
context.r2.readBytes = () => [0xff, 0xff, 0xff];
assert(
  "unknown UTF-8 stays a raw call",
  !recoverSolanaRustCall(context, inst, "sol_log_", [
    constant(0x2000),
    constant(3),
  ]),
);
context.callArgRecovery.archModel = () => ArchModel.fromRegisterProfile();
assert(
  "Solana recovery requires BPF architecture evidence",
  !recoverSolanaRustCall(context, inst, "sol_log_", [
    constant(0x2000),
    constant(3),
  ]),
);
