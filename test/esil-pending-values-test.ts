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
for (
  const [esil, expected] of [
    ["3,1,r1,=,DUP,+,r6,=", 6n],
    ["2,3,1,r1,=,SWAP,-,r6,=", 0xffffffffn],
    ["2,5,11,1,r1,=,ROT,-,-,r6,=", 0xfffffff2n],
    ["3,4,1,r1,=,POP,r6,=", 3n],
    ["1,r1,=,CLEAR,7,r6,=", 7n],
    ["r1,NUM,1,r1,=,r6,=", 96n],
  ] as const
) {
  const result = run(esil);
  if (result.get("r6") !== expected || result.get("r1") !== 1n) {
    throw Error(
      `stack operation consumed a recorded effect or changed a frozen value: ${esil}`,
    );
  }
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
const wideProduct = new EsilParser(
  new Map([
    ["rax", 64],
    ["rsi", 64],
    ["rdx", 64],
    ["cf", 1],
    ["of", 1],
  ]),
).liftAll("rsi,rax,L*,rax,=,DUP,rdx,=,!,!,DUP,cf,:=,of,:=", 0x2000);
if (
  !wideProduct.complete ||
  !["rax", "rdx"].every((name) =>
    wideProduct.effects.some((effect) =>
      effect instanceof AssignExpression &&
      effect.dst instanceof RegisterExpression &&
      effect.dst.register.name === name
    )
  )
) {
  throw Error(
    "wide multiply lost a result while manipulating the ESIL value stack",
  );
}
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
