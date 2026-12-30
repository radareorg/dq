import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignmentNode,
  BlockNode,
  CallExpr,
  ConstExpr,
  FunctionNode,
  IfNode,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  TypeInfo,
} from "../src/ir/IR.ts";
import { exposeGuardedReturn } from "../src/semantics/GuardedReturn.ts";

for (
  const mode of [
    "missing",
    "defined",
    "argument",
    "alias",
    "call",
    "indirect",
    "opaque",
    "other-guard",
    "void",
  ]
) {
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "R0", reg: "rax" }, {
      role_str: "A0",
      reg: mode === "argument" ? "rax" : "rdi",
    }],
    reg_info: [{ name: "rax", size: 64, offset: 0 }, {
      name: "eax",
      size: 32,
      offset: 0,
    }, { name: "rdi", size: 64, offset: 64 }],
  });
  const ir = new IRFunction("test", 4);
  const a = ir.createBlock(4),
    b = ir.createBlock(12),
    exit = ir.createBlock(16);
  const before = new IRInstruction(4, 8, IROpcode.Cmp);
  if (mode === "alias") {
    before.opcode = IROpcode.Assign;
    before.operands = [new IRRegister("eax", 32)];
  }
  if (mode === "call") before.opcode = IROpcode.Call;
  if (mode === "opaque") before.opcode = IROpcode.Invalid;
  a.addInstruction(before);
  const branch = new IRInstruction(8, 12, IROpcode.CJmp);
  branch.jump = mode === "indirect" ? undefined : 16;
  branch.fail = 12;
  a.addInstruction(branch);
  a.addSuccessor(b);
  a.addSuccessor(exit);
  b.addSuccessor(exit);
  exit.addInstruction(new IRInstruction(16, 17, IROpcode.Ret));
  const result = TypeInfo.integer(64);
  const slot = new VariableDeclNode(
    [4, 4],
    "rax",
    result,
    mode === "defined" ? new ConstExpr([4, 8], 9) : undefined,
  );
  const value = new ConstExpr([12, 16], 0);
  const set = new AssignmentNode(
    [12, 16],
    new VarRefExpr([12, 16], "rax"),
    value,
  );
  const guard = new IfNode(
    [mode === "other-guard" ? 4 : 8, 16],
    new VarRefExpr([8, 12], "cond"),
    new BlockNode([12, 16], [set]),
  );
  const ret = new ReturnNode([16, 17], new VarRefExpr([16, 17], "rax"));
  const fn = new FunctionNode([4, 17], "test", {
    name: "test",
    parameters: [],
    returnType: mode === "void" ? new TypeInfo("void", 0) : result,
  }, new BlockNode([4, 17], [slot, guard, ret]));
  exposeGuardedReturn(fn, ir, arch, "rax");
  if (mode === "missing") {
    const fallback = guard.elseBlock?.statements[0];
    if (
      !(fallback instanceof ReturnNode) ||
      !(fallback.expr instanceof CallExpr) ||
      fallback.expr.callKind !== "unknown-value" ||
      fallback.addrRange[0] !== 16 ||
      !fallback.synthetic || set.value !== value ||
      !(ret.expr instanceof VarRefExpr)
    ) throw Error(mode);
  } else if (guard.elseBlock) throw Error(mode);
}
