// `adds`/`subs`/`cmp` followed by `cset vs`, `csel .., vs` or `b.vs` test the
// signed overflow of that add or subtract. radare2's arm64 ESIL leaves the V
// flag as `$o`; without a recovered condition the consumer would read a
// stale or undefined `vf`.
import {
  AssignmentNode,
  CallExpr,
  ConditionalExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalExpression,
  ConstantExpression,
  ConversionExpression,
  IRConstant,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { EsilParser } from "../src/r2/esil.ts";
import { containsObservableEffect } from "../src/ast/AstTraversal.ts";
import { overflowExpression } from "../src/analysis/ConditionRecovery.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { InstructionMapper } from "../src/structurer/InstructionMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const lifted = new EsilParser(new Map([["x23", 64]])).liftAll(
  "0x4,-1,*,x23,==,63,$o,vf,:=,0x4,x23,+,x22,=",
);
assert("adds ESIL lifts completely", lifted.complete);

// The V flag value itself, as the lifter spells it for a later consumer.
const overflow = (() => {
  const p = new EsilParser(new Map([["x23", 64], ["x9", 64]]));
  const result = p.liftAll("0x4,-1,*,x23,==,63,$o,x9,=");
  const effect = result.effects[0] as AssignExpression;
  return effect.src;
})();
assert(
  "$o of r2's adds encoding is OVERFLOW(x23 + 4)",
  overflow instanceof ConversionExpression &&
    overflow.operation === "OVERFLOW" &&
    overflow.value.toString() === "(x23 + 4)",
);

const profile = {
  alias_info: [{ role_str: "R0", reg: "x0" }, { role_str: "SP", reg: "sp" }],
  reg_info: ["x0", "x1", "x8", "x9", "x22", "x23", "x28"].flatMap((
    name,
    i,
  ) => [
    { name, size: 64, offset: i * 64 },
    { name: `w${name.slice(1)}`, size: 32, offset: i * 64, parent: name },
  ]).concat([{ name: "sp", size: 64, offset: 1024 }] as any),
};
const r2 = { getRegisterProfile: () => profile } as any;
const reg = (name: string) =>
  new IRRegister(name, name.startsWith("w") ? 32 : 64);
function mapperFor(instructions: IRInstruction[]): InstructionMapper {
  const callArgRecovery = new CallArgRecovery(r2);
  const exprMapper = new ExprMapper({
    r2,
    currentInsts: instructions,
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => callArgRecovery.getArgRegisters(),
    arch: callArgRecovery.archModel(),
    currentFunctionParams: [],
  });
  return new InstructionMapper({
    r2,
    currentInsts: instructions,
    exprMapper,
    callArgRecovery,
    currentFunctionParams: [],
  });
}
function addsThenCset(dst: string, src: string) {
  const producer = new IRInstruction(
    0x1000,
    0x1004,
    IROpcode.Invalid,
    [reg(dst), reg(src), new IRConstant(4, 64)],
    new AssignExpression(
      new RegisterExpression(reg(dst)),
      new BinaryOpExpression(
        "+",
        new RegisterExpression(reg(src)),
        new ConstantExpression(new IRConstant(4, 64)),
      ),
    ),
    undefined,
    "adds",
  );
  producer.setsFlags = true;
  const cset = new IRInstruction(
    0x1004,
    0x1008,
    IROpcode.Cmov,
    [reg("w28")],
    new AssignExpression(
      new RegisterExpression(reg("w28")),
      new ConditionalExpression(
        new RegisterExpression(reg("vf")),
        new ConstantExpression(new IRConstant(1, 32)),
        new ConstantExpression(new IRConstant(0, 32)),
      ),
    ),
    undefined,
    "cset",
  );
  (cset as any).condCode = "vs";
  const node = mapperFor([producer, cset]).mapInstruction(cset) as
    | AssignmentNode
    | undefined;
  return node?.value instanceof ConditionalExpr
    ? node.value.condition
    : undefined;
}

const set = addsThenCset("x22", "x23");
assert(
  "adds x22, x23, 4; cset vs is __overflow(x23 + 4)",
  set !== undefined && /__overflow\(\(x23 \+ 4\)\)/.test(set.toString()) &&
    (set as any).left instanceof CallExpr,
);
assert(
  "adds x23, x23, 4 overwrote its operand: no overflow condition invented",
  addsThenCset("x23", "x23") === undefined ||
    !/__overflow/.test(String(addsThenCset("x23", "x23"))),
);
const actualCall = new CallExpr([0, 4], "__overflow", []);
assert(
  "synthetic overflow can be discarded when unused",
  !containsObservableEffect(set),
);
assert(
  "a call with the same spelling is observable",
  containsObservableEffect(actualCall),
);
assert(
  "an effect inside an overflow test survives",
  containsObservableEffect(overflowExpression([0, 4], actualCall)),
);
console.log("overflow-condition: all assertions passed");
