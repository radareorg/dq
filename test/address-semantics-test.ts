import { ArchModel } from "../src/arch/ArchUtils.ts";
import { recoverAddressSemantics } from "../src/analysis/AddressRecovery.ts";
import { truncateInteger } from "../src/ast/Integer.ts";
import {
  BinaryExpr,
  CastExpr,
  ConstExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { ReachingDefsPass } from "../src/passes/ReachingDefsPass.ts";

const arch = ArchModel.fromRegisterProfile({
  alias_info: [{ role_str: "A0", reg: "input" }],
  reg_info: [
    { name: "input", size: 32, offset: 0, type_str: "gpr" },
    { name: "byte", size: 8, offset: 0, type_str: "gpr", parent: "input" },
    { name: "saved", size: 32, offset: 32, type_str: "gpr" },
    { name: "index", size: 32, offset: 64, type_str: "gpr" },
  ],
});
const reg = (name: string) => new RegisterExpression(new IRRegister(name, 32));
const fn = new IRFunction("addresses", 0x1000);
fn.args.push({
  name: "buffer",
  ref: "input",
  type: TypeInfo.pointer(TypeInfo.integer(8)),
});
const block = fn.createBlock(0x1000);
const low = new RegisterExpression(new IRRegister("byte", 8));
low.register.entry = true;
block.instructions.push(
  new IRInstruction(
    0x1000,
    0x1004,
    IROpcode.Assign,
    [],
    new AssignExpression(reg("saved"), reg("input")),
  ),
  new IRInstruction(
    0x1004,
    0x1008,
    IROpcode.Add,
    [],
    new AssignExpression(
      reg("saved"),
      new BinaryOpExpression(
        "+",
        reg("saved"),
        reg("index"),
        integerSemantics(64),
      ),
    ),
  ),
  new IRInstruction(0x1008, 0x100c, IROpcode.Nop),
  new IRInstruction(0x100c, 0x1010, IROpcode.Ret, [], low),
);
const snapshots = new ReachingDefsPass(arch).analyze(fn);
recoverAddressSemantics(fn, arch, snapshots);
if (!arch.sameRegister("byte", "input") || low.address) {
  throw Error("a byte of a pointer to a byte became a complete address");
}
const saved = snapshots.get(0x1008)?.regs.get("saved");
if (saved?.address?.bits !== 32 || saved.address.unit !== "bytes") {
  throw Error(
    "pointer copy, byte addition and full-width register mask lost address facts",
  );
}
const range: [number, number] = [0, 4];
const address = new BinaryExpr(
  range,
  BinaryOperator.Add,
  new VarRefExpr(range, "base"),
  new ConstExpr(range, 4),
);
address.integer = integerSemantics(64);
address.address = { bits: 32, unit: "bytes" };
if (truncateInteger(address, 32) !== address) {
  throw Error("a target-width pointer write truncated the host representation");
}
address.address = { bits: 64, unit: "bytes" };
const narrowed = truncateInteger(address, 32);
if (
  !(narrowed instanceof CastExpr) || !narrowed.registerTruncation ||
  narrowed.address
) {
  throw Error("an actual 64-to-32-bit address truncation was dropped");
}
console.log(
  "PASS address facts distinguish byte arithmetic from intentional pointer narrowing",
);
