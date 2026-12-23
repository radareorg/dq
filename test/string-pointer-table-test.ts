import { testClient } from "./harness/client.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { recoverStringPointerTables } from "../src/passes/StringPointerTable.ts";
const arch = ArchModel.fromRegisterProfile({
  alias_info: [],
  reg_info: ["base", "idx", "out"].map((name, i) => ({
    name,
    offset: i * 32,
    size: 32,
    type_str: "gpr",
  })),
});
for (
  const mode of [
    "valid",
    "unbounded",
    "mutable",
    "truncated",
    "mismatch",
    "device",
  ]
) {
  const fn = new IRFunction("lookup", 4);
  const block = fn.createBlock(4);
  const reg = (name: string) =>
    new RegisterExpression(new IRRegister(name, 32));
  const lit = (n: number) => new ConstantExpression(new IRConstant(n, 32));
  const mem = new IRMemoryRef(
    reg("base").register,
    0,
    reg("idx").register,
    4,
    32,
  );
  if (mode === "device") {
    mem.hardwareRegister = { name: "STATUS", address: 0x1000 } as NonNullable<
      typeof mem.hardwareRegister
    >;
  }
  const load = new AssignExpression(reg("out"), new MemoryExpression(mem));
  block.instructions.push(
    new IRInstruction(
      4,
      8,
      IROpcode.Assign,
      [],
      new AssignExpression(reg("base"), lit(0x1000)),
    ),
    new IRInstruction(
      8,
      12,
      IROpcode.Assign,
      [],
      new AssignExpression(
        reg("idx"),
        new BinaryOpExpression(
          mode === "unbounded" ? "+" : "&",
          reg("idx"),
          lit(1),
        ),
      ),
    ),
    new IRInstruction(12, 16, IROpcode.Assign, [], load),
  );
  recoverStringPointerTables(
    fn,
    arch,
    testClient({
      getByteOrder: () => "big",
      readReadOnlyBytes: (at) =>
        at === 0x1000
          ? mode === "mutable" ? undefined : [0, 0, 0, 65, 0, 0, 0, 66]
          : mode === "truncated"
          ? [at]
          : [at, 0],
      getStringAt: (at) => ({
        offset: at,
        string: mode === "mismatch" ? "Z" : String.fromCharCode(at),
      }),
    }),
  );
  if ((load.src instanceof ConditionalExpression) !== (mode === "valid")) {
    throw Error(mode);
  }
}
