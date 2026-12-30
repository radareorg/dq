import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRBasicBlock,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { recoverStackRecord } from "../src/structurer/StackRecords.ts";

const arch = ArchModel.fromRegisterProfile({
  reg_info: ["x0", "x1", "sp"].map((name, i) => ({
    name,
    size: 64,
    offset: i * 8,
    type_str: "gpr",
  })),
  alias_info: [{ role_str: "SP", reg: "sp" }],
});
const range: [number, number] = [4, 8];
const v = (s: string) => new VarRefExpr(range, s);
const reg = (name: string, bits = 64) =>
  new RegisterExpression(new IRRegister(name, bits));
const c = (n: number) => new ConstantExpression(new IRConstant(n, 64));
function check(reason: string, recover = false) {
  const fn = new IRFunction("example", 4);
  const slot = "var_4h";
  fn.localVarFacts = [{
    name: slot,
    kind: "local",
    source: "afvj",
    confidence: "high",
    storage: {
      kind: "stack",
      base: "sp",
      baseRole: "stack",
      offset: reason === "interior" ? 5 : 4,
      width: reason === "partial" ? 16 : 32,
    },
  }];
  const entry = new IRBasicBlock(4);
  fn.basicBlocks.set(4, entry);
  const reserve = reason === "short frame" ? 4 : 16;
  entry.addInstruction(
    new IRInstruction(
      4,
      8,
      IROpcode.Sub,
      [],
      new AssignExpression(
        reg("sp"),
        new BinaryOpExpression(BinaryOperator.Sub, reg("sp"), c(reserve)),
      ),
    ),
  );
  const src = reason === "wrong source"
    ? reg("x1")
    : reg("sp", reason === "narrow" ? 32 : 64);
  entry.addInstruction(
    new IRInstruction(
      8,
      12,
      IROpcode.Assign,
      [],
      new AssignExpression(reg("x0"), src),
    ),
  );
  if (reason === "clobber") {
    entry.addInstruction(
      new IRInstruction(
        12,
        16,
        IROpcode.Assign,
        [],
        new AssignExpression(reg("x0"), c(0)),
      ),
    );
  }
  if (reason === "intervening call") {
    entry.addInstruction(new IRInstruction(12, 16, IROpcode.Call));
  }
  entry.addInstruction(new IRInstruction(16, 20, IROpcode.Call));
  const decl = new VariableDeclNode(range, slot, TypeInfo.integer(32));
  decl.weakType = reason !== "explicit";
  const address = () =>
    new BinaryExpr(
      range,
      BinaryOperator.Sub,
      v("sp"),
      new ConstExpr(range, reserve),
    );
  const call = new CallExpr([16, 20], "read_pair", [address()]);
  call.argumentStorage = [reason === "wrong register" ? "x1" : "x0"];
  const body: AstNode[] = [
    decl,
    new AssignmentNode(range, v("sp"), address()),
    new ExprStmtNode(range, call),
    new ReturnNode([20, 24], v(slot)),
  ];
  if (reason === "other stack use") {
    body.unshift(new ExprStmtNode(range, v("sp")));
  }
  const fields = [{
    name: "first",
    offset: 0,
    size: reason === "overlap" ? 8 : 4,
    type: "uint32_t",
  }, {
    name: "second",
    offset: 4,
    size: reason === "unknown size" ? 0 : 4,
    type: "uint32_t",
  }];
  const before = body.join("\n");
  recoverStackRecord(body, fn, arch, new Set(["record"]), {
    getStructLayouts: () => new Map([["pair", fields]]),
    getFunctionType: () => ({
      args: [{ type: reason === "opaque" ? "void *" : "struct pair *" }],
    }),
  });
  const result = body.join("\n");
  if (
    recover
      ? !(result.includes("struct pair record2") &&
        result.includes("&record2") &&
        result.includes("record2.second") && !result.includes(slot) &&
        !result.includes("sp"))
      : result !== before
  ) {
    throw new Error(reason + "\n" + result);
  }
}
check("typed output", true);
for (
  const reason of [
    "opaque",
    "overlap",
    "short frame",
    "partial",
    "interior",
    "unknown size",
    "wrong source",
    "narrow",
    "wrong register",
    "clobber",
    "intervening call",
    "explicit",
    "other stack use",
  ]
) check(reason);
console.log("PASS: typed stack output and 13 ambiguous frames");
