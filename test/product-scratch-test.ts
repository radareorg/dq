import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import { discardProductScratch } from "../src/passes/ProductScratch.ts";
const arch = ArchModel.fromRegisterProfile({
  alias_info: [{ role_str: "A0", reg: "input" }, {
    role_str: "A1",
    reg: "tmp",
  }],
  reg_info: ["input", "tmp"].map((name, i) => ({
    name,
    size: 64,
    offset: i * 64,
    type_str: "gpr",
  })),
});
for (const mode of ["scratch", "named", "read", "call"]) {
  const fn = new IRFunction("example", 0);
  fn.args = ["input", "tmp"].map((ref, i) => ({
    ref,
    type: TypeInfo.integer(64),
    name: i === 1 && mode === "named" ? "explicit" : "arg" + (i + 1),
  }));
  const reg = (name: string) =>
    new RegisterExpression(new IRRegister(name, 64));
  const product = new BinaryOpExpression(
    "*",
    reg(mode === "read" ? "tmp" : "input"),
    new ConstantExpression(new IRConstant(0x55555556, 64)),
  );
  fn.addInstruction(
    new IRInstruction(
      0,
      4,
      IROpcode.Mul,
      [],
      new AssignExpression(reg("tmp"), product),
    ),
    0,
  );
  if (mode === "call") {
    fn.addInstruction(new IRInstruction(4, 8, IROpcode.Call), 0);
  }
  discardProductScratch(fn, arch);
  if (fn.args.length !== (mode === "scratch" ? 1 : 2)) throw Error(mode);
}
