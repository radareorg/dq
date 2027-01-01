import { installsSignalHandler } from "../src/semantics/SignalHandler.ts";
import type {
  AnalyzedBlockInfo,
  DecodedOperand,
  InstructionInfo,
} from "../src/r2/RadareInterface.ts";

const reg = (value: string): DecodedOperand => ({
  type: "reg",
  size: 8,
  value,
});
const mem = (disp: number, size = 8, base = "rsp"): DecodedOperand => ({
  type: "mem",
  base,
  disp,
  size,
});
const imm = (value: number): DecodedOperand => ({ type: "imm", value });
const op = (type: string, ...operands: DecodedOperand[]): InstructionInfo => ({
  addr: 0,
  mnemonic: type,
  type,
  opex: { operands },
});
const address = (name: string) => ({
  ...op("lea", reg(name), mem(10, 8, "rip")),
  ptr: 123,
});
const install = { ...op("call"), jump: 321 };
const block = (
  addr: number,
  ops: InstructionInfo[],
  ...succs: number[]
): AnalyzedBlockInfo => ({ addr, ops, succs });
const signal = [block(1, [address("rsi"), install])];
if (
  !installsSignalHandler(signal, 123, 321, false) ||
  installsSignalHandler(signal, 123, 321, true)
) throw Error("signal vs sigaction");
for (
  const mode of [
    "normal",
    "conditional",
    "extended",
    "unknown",
    "overlap",
    "killed",
    "alias",
    "other",
    "wrong object",
    "wrong import",
    "passed",
  ]
) {
  const store = op("mov", mem(136, 4), imm(mode === "extended" ? 4 : 0));
  const start = [op("mov", reg("r12"), reg("rsp")), address("r15")];
  if (mode !== "unknown") start.push(store);
  if (mode === "killed") start.push(op("xor", reg("r15"), reg("r15")));
  if (mode === "alias") start.push(op("mov", mem(0, 8, "rcx"), imm(1)));
  if (mode === "passed") start.push(op("mov", reg("rdi"), reg("rsp")));
  const use = [
    op("mov", reg("rsi"), reg(mode === "wrong object" ? "r14" : "r12")),
    op(mode === "conditional" ? "cmov" : "mov", reg("rax"), reg("r15")),
    op("mov", mem(0), reg("rax")),
  ];
  if (mode === "overlap") use.push(op("mov", mem(135, 4), imm(0)));
  const cfg = [
    block(1, start, 2),
    block(2, [{ ...op("call"), jump: 44 }], 2, 3),
    block(3, [...use, install]),
  ];
  const result = installsSignalHandler(
    cfg,
    mode === "other" ? 124 : 123,
    mode === "wrong import" ? 322 : 321,
    true,
  );
  if (result !== (mode === "normal" || mode === "conditional")) {
    throw Error(mode);
  }
}
const split = [
  block(1, [op("mov", reg("rsi"), reg("rsp"))], 2, 3),
  block(2, [op("mov", mem(136, 4), imm(0))], 4),
  block(3, [address("rax"), op("mov", mem(0), reg("rax"))], 4),
  block(4, [install]),
];
if (installsSignalHandler(split, 123, 321, true)) {
  throw Error("unrelated paths");
}

import {
  AssignmentNode,
  type AstNode,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import {
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  TypeInfo,
} from "../src/ir/IR.ts";
import { UnaryOperator } from "../src/ir/IRTypes.ts";
import { recoverSignalAction } from "../src/structurer/StackRecords.ts";

for (
  const mode of [
    "valid",
    "siginfo",
    "wrong field",
    "partial",
    "unverified",
    "other libc",
    "later use",
    "indirect",
  ]
) {
  const ir = new IRFunction("example", 4);
  ir.callingConvention = { name: "amd64", args: [] };
  const type = new TypeInfo("struct sigaction", 0);
  ir.localVarFacts = [{
    name: "action",
    type,
    kind: "local",
    source: "afvj",
    confidence: "high",
    storage: { kind: "stack", base: "rsp", baseRole: "stack", offset: 32 },
  }];
  const sa = new VariableDeclNode(
    [8, 12],
    "action",
    type,
    new VarRefExpr([8, 12], "rax"),
  );
  const value = mode === "siginfo" ? 4 : 0;
  const flags = new VariableDeclNode(
    [12, 16],
    "f",
    TypeInfo.integer(32),
    new ConstExpr([12, 16], value),
  );
  flags.weakType = true;
  const r: [number, number] = [16, 20];
  const v = (name: string) => new VarRefExpr(r, name);
  const target = new CallExpr(r, "sigaction", [
    new ConstExpr(r, 2),
    new UnaryExpr(r, UnaryOperator.AddressOf, v("action")),
    new ConstExpr(r, 0),
  ]);
  const body: AstNode[] = [
    new AssignmentNode([4, 8], v("rax"), new ConstExpr(r, 123)),
    sa,
    flags,
    new ExprStmtNode(r, target),
  ];
  if (mode === "later use") {
    body.push(new ExprStmtNode(r, new CallExpr(r, "consume", [v("f")])));
  }
  const stack = (offset: number, bits: number) =>
    new IRMemoryRef(new IRRegister("rsp", 64), offset, undefined, 1, bits);
  const use = new IRInstruction(16, 20, IROpcode.Call);
  use.callTargetAddr = 321;
  if (mode !== "indirect") use.jump = 321;
  const ins = [
    new IRInstruction(
      8,
      12,
      IROpcode.Assign,
      [stack(32, mode === "partial" ? 32 : 64), new IRRegister("rax", 64)],
      undefined,
      undefined,
      "mov",
    ),
    new IRInstruction(
      12,
      16,
      IROpcode.Assign,
      [
        stack(mode === "wrong field" ? 160 : 168, 32),
        new IRConstant(value, 32),
      ],
      undefined,
      undefined,
      "mov",
    ),
    use,
  ];
  const fn = new FunctionNode(r, "example", {
    name: "example",
    returnType: new TypeInfo("void", 0),
    parameters: [],
  }, new BlockNode(r, body));
  const gen = new CCodeGenerator();
  gen.casts = false;
  const before = gen.generateFunction(fn);
  recoverSignalAction(body, ir, ins, {
    isSignalHandler: (addr) => mode !== "unverified" && addr === 123,
    isGnuLibcImport: (addr, name) =>
      mode !== "other libc" && addr === 321 && name === "sigaction",
  });
  const result = gen.generateFunction(fn);
  if (
    mode === "valid"
      ? !result.includes("action.sa_handler = (void (*)(int))rax;") ||
        !result.includes("action.sa_flags = 0;") ||
        !gen.generatePreamble(fn).includes("<signal.h>")
      : before !== result
  ) throw Error(mode + " " + result);
  console.log("PASS signal action " + mode);
}
