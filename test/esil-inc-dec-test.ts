import { EsilParser } from "../src/r2/esil.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRExpression,
  RegisterExpression,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

function constant(expr: IRExpression, value: number): boolean {
  return expr instanceof ConstantExpression && expr.constant.value === value;
}

function register(expr: IRExpression, name: string): boolean {
  return expr instanceof RegisterExpression && expr.register.name === name;
}

const parser = new EsilParser();
for (
  const [token, op] of [
    ["++", BinaryOperator.Add],
    ["--", BinaryOperator.Sub],
  ] as const
) {
  const literal = parser.liftAll(`8,${token}`);
  const value = literal.effects[0];
  assert(
    `${token} transforms a literal into a value`,
    literal.complete && literal.effects.length === 1 &&
      value instanceof BinaryOpExpression && value.op === op &&
      constant(value.left, 8) && constant(value.right, 1),
  );

  const reg = parser.liftAll(`tp,${token},r10,:=`);
  const write = reg.effects[0];
  assert(
    `${token} does not write its source register`,
    reg.complete && reg.effects.length === 1 &&
      write instanceof AssignExpression && register(write.dst, "r10") &&
      write.src instanceof BinaryOpExpression && write.src.op === op &&
      register(write.src.left, "tp") && constant(write.src.right, 1),
  );

  const flags = parser.liftAll(`1,rax,=,8,${token},$z,rbx,:=`);
  const flag = flags.effects[1];
  assert(
    `${token} preserves the previous flag result`,
    flags.complete && flags.effects.length === 2 &&
      flag instanceof AssignExpression && register(flag.dst, "rbx") &&
      flag.src instanceof BinaryOpExpression &&
      flag.src.op === BinaryOperator.Eq && constant(flag.src.left, 1) &&
      constant(flag.src.right, 0),
  );

  const effects = parser.liftAll(`8,1,r10,=,${token},r11,:=`);
  const second = effects.effects[1];
  assert(
    `${token} skips recorded effects when popping its operand`,
    effects.complete && effects.effects.length === 2 &&
      second instanceof AssignExpression && register(second.dst, "r11") &&
      second.src instanceof BinaryOpExpression && second.src.op === op &&
      constant(second.src.left, 8),
  );

  for (const esil of [token, `1,rax,=,${token}`]) {
    const missing = parser.liftAll(esil);
    assert(
      `${esil} rejects a missing value`,
      !missing.complete && missing.effects.length === 1 &&
        missing.effects[0] instanceof UnknownEffectExpression &&
        missing.diagnostic?.includes("requires 1 operand") === true,
    );
  }
}

// V850 `shr 8, tp`: CY receives the last bit shifted out, then TP is
// shifted and the remaining flags and hardwired zero register are written.
const v850 = parser.liftAll(
  "8,--,tp,>>,1,&,cy,:=,8,tp,>>=,31,$s,s,:=,$z,z,:=,0,ov,:=,0,r0,:=",
);
const [carry, shift] = v850.effects;
assert(
  "V850 shift ESIL lifts completely with all six writes in order",
  v850.complete && v850.unliftedTokens.length === 0 &&
    v850.effects.length === 6 &&
    v850.effects.every((effect, index) =>
      effect instanceof AssignExpression &&
      register(effect.dst, ["cy", "tp", "s", "z", "ov", "r0"][index])
    ),
);
assert(
  "V850 carry extracts bit (8 - 1) from TP",
  carry instanceof AssignExpression &&
    carry.src instanceof BinaryOpExpression &&
    carry.src.op === BinaryOperator.And && constant(carry.src.left, 1) &&
    carry.src.right instanceof BinaryOpExpression &&
    carry.src.right.op === BinaryOperator.Shr &&
    register(carry.src.right.left, "tp") &&
    carry.src.right.right instanceof BinaryOpExpression &&
    carry.src.right.right.op === BinaryOperator.Sub &&
    constant(carry.src.right.right.left, 8) &&
    constant(carry.src.right.right.right, 1),
);
assert(
  "V850 TP shifts right by eight",
  shift instanceof AssignExpression &&
    shift.src instanceof BinaryOpExpression &&
    shift.src.op === BinaryOperator.Shr && register(shift.src.left, "tp") &&
    constant(shift.src.right, 8),
);
