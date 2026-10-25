import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRExpression,
  MemoryExpression,
  RegisterExpression,
  UnaryOpExpression,
} from "../src/ir/IR.ts";
import { EsilParser } from "../src/r2/esil.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";

function run(esil: string): Map<string, bigint> {
  const registers = new Map([["r1", 96n], ["tp", 10n]]);
  const memory = new Map([[10n, 96n]]);
  const evaluate = (expression: IRExpression): bigint => {
    if (expression instanceof ConstantExpression) {
      return BigInt(expression.constant.value);
    }
    if (expression instanceof RegisterExpression) {
      return registers.get(expression.register.name) ?? 0n;
    }
    const address = (expression: MemoryExpression): bigint =>
      BigInt(expression.memref.offset) +
      (registers.get(expression.memref.base?.name ?? "") ?? 0n);
    if (expression instanceof MemoryExpression) {
      return memory.get(address(expression)) ?? 0n;
    }
    if (expression instanceof UnaryOpExpression && expression.op === "!") {
      return evaluate(expression.operand) === 0n ? 1n : 0n;
    }
    if (expression instanceof BinaryOpExpression) {
      const left = evaluate(expression.left),
        right = evaluate(expression.right);
      if (expression.op === "/") return left / right;
      if (expression.op === "%") return left % right;
      if (expression.op === "+") return left + right;
      if (expression.op === "-") return left - right;
    }
    if (
      expression instanceof AssignExpression &&
      expression.dst instanceof MemoryExpression
    ) {
      const value = evaluate(expression.src);
      memory.set(address(expression.dst), value);
      return value;
    }
    if (
      expression instanceof AssignExpression &&
      expression.dst instanceof RegisterExpression
    ) {
      const value = BigInt.asUintN(
        expression.dst.register.size,
        evaluate(expression.src),
      );
      registers.set(expression.dst.register.name, value);
      return value;
    }
    throw Error(`unexpected expression: ${expression}`);
  };
  const lift = new EsilParser(new Map([["r1", 32], ["tp", 32], ["r6", 32]]))
    .liftAll(esil, 0x1000);
  if (!lift.complete) throw Error(lift.diagnostic);
  for (const effect of lift.effects) evaluate(effect);
  return registers;
}
const division = run("tp,r1,%,tp,r1,/,r1,=,r6,=");
if (division.get("r1") !== 9n || division.get("r6") !== 6n) {
  throw Error("pending remainder used the overwritten dividend");
}
const addition = run("1,r1,+,1,r1,+=,r6,=");
if (addition.get("r6") !== 97n) {
  throw Error("pending arithmetic changed after a compound assignment");
}
const lazyRegister = run("r1,1,r1,=,r6,=");
if (lazyRegister.get("r6") !== 1n) {
  throw Error("bare ESIL register tokens must retain late binding");
}
for (const write of ["r1,++=", "r1,--=", "r1,!="]) {
  if (run(`1,r1,+,${write},r6,=`).get("r6") !== 97n) {
    throw Error(`pending value changed after ${write}`);
  }
}
for (const write of ["7,tp,=[4]", "tp,++=[4]", "1,tp,+=[4]"]) {
  if (run(`tp,[4],${write},r6,=`).get("r6") !== 96n) {
    throw Error(`pending memory load changed after ${write}`);
  }
}
const arch = ArchModel.fromRegisterProfile({
  reg_info: [{ name: "r1", size: 32 }],
});
arch.setTemporaryRegisters([["saved_value", 64]]);
if (
  !arch.isRegister("saved_value") || arch.registerBitWidth("saved_value") !== 64
) {
  throw Error("explicit lifter storage was ignored by the architecture model");
}
arch.setTemporaryRegisters([]);
if (arch.isRegister("saved_value")) {
  throw Error("lifter storage leaked into a different function");
}
console.log(
  "PASS evaluated ESIL stack values survive register writes while bare registers remain lazy",
);
