import { reachingFlags } from "../src/analysis/FlagFlow.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  IRBasicBlock,
  IRConstant,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
  UnaryOpExpression,
} from "../src/ir/IR.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { BinaryOperator as Op } from "../src/ir/IRTypes.ts";
import { simplifyIntegerLocals } from "../src/passes/IntegerCleanup.ts";
import {
  captureIntegerFlag,
  carryConsumers,
  overflowExpression,
} from "../src/semantics/IntegerPredicates.ts";

const range: [number, number] = [4, 8];
const v = (s: string) => new VarRefExpr(range, s);
const n = (value: number) => new ConstExpr(range, value);
function check(ok: boolean, reason: string) {
  if (!ok) throw Error(reason);
}

function sample(flag = "of", width = 32, inputWidth = width) {
  const dst = new IRRegister("rd", width);
  const x = new RegisterExpression(dst);
  const y = new RegisterExpression(new IRRegister("rs", inputWidth));
  const add = new IRInstruction(
    4,
    8,
    IROpcode.Add,
    [dst, y.register],
    new AssignExpression(x, new BinaryOpExpression("+", x, y)),
    undefined,
    "add",
  );
  add.setsFlags = true;
  const read = new RegisterExpression(new IRRegister(flag, 1));
  const use = new IRInstruction(
    8,
    12,
    IROpcode.Cmov,
    [dst],
    new AssignExpression(x, new UnaryOpExpression("!", read)),
  );
  const sum = new BinaryExpr(range, Op.Add, v("rd"), v("rs"));
  const stmt = new AssignmentNode(range, v("rd"), sum);
  const capture = () => captureIntegerFlag(new ArchModel(), add, use, [stmt]);
  return { add, use, sum, capture };
}
for (const bits of [8, 16, 32, 64]) {
  const { capture, use, sum } = sample("of", bits);
  const saved = capture();
  check(
    !!saved?.immutable && !!sum.wrapsInteger,
    "destructive arithmetic wraps",
  );
  sum.left = n(0);
  check(
    saved?.initializer instanceof CallExpr &&
      saved.initializer.args[0].integer?.bits === bits &&
      saved.initializer.toString().includes("rd + rs"),
    "frozen inputs at machine width",
  );
  check(
    use.sourceCondition instanceof BinaryExpr &&
      use.sourceCondition.op === Op.Eq,
    "negative polarity",
  );
}
check(!sample("cf", 32, 64).capture(), "mixed widths");
check(!sample("zf").capture(), "unrelated flag");
const gap = sample();
gap.use.addr += 4;
check(!gap.capture(), "intervening instruction");
const inc = sample("cf");
inc.add.mnemonic = "inc";
check(!inc.capture(), "increment preserves carry");
const clobber = sample();
clobber.add.setsFlags = false;
check(!clobber.capture(), "no flag evidence");
const unknown = sample();
unknown.use.unlifted = ["?"];
check(!unknown.capture(), "unknown effects");

function saturation(
  op: Op,
  shift = 31,
  alternate = "b",
  pure = true,
  signBits = 32,
  limitBits = 32,
) {
  const type = TypeInfo.integer(32);
  const result = (rhs = "b") => {
    const value = new BinaryExpr(range, op, v("a"), v(rhs));
    value.integer = integerSemantics(32, true);
    return value;
  };
  const mask = new BinaryExpr(range, Op.Sar, result(alternate), n(shift));
  mask.integer = integerSemantics(64, true, signBits);
  const limit = new BinaryExpr(range, Op.Xor, mask, n(0x80000000));
  limit.integer = integerSemantics(limitBits);
  const flag = overflowExpression(range, result());
  if (!pure) delete flag.callKind;
  const condition = new BinaryExpr(range, Op.Ne, flag, n(0));
  const ret = new ReturnNode(
    range,
    new ConditionalExpr(range, condition, limit, result()),
  );
  const fn = new FunctionNode(range, "test", {
    name: "test",
    returnType: type,
    parameters: ["a", "b"].map((name) => ({ name, type })),
  }, new BlockNode(range, [ret]));
  simplifyIntegerLocals(fn, () => false);
  return ret.expr instanceof CallExpr ? ret.expr.func : undefined;
}
check(saturation(Op.Add) === "__sat_add", "signed saturating add");
check(saturation(Op.Sub) === "__sat_sub", "signed saturating subtract");
check(!saturation(Op.Add, 30), "wrong sign mask");
check(!saturation(Op.Add, 31, "a"), "different operand");
check(!saturation(Op.Add, 31, "b", false), "ordinary call named __overflow");
check(!saturation(Op.Add, 31, "b", true, 64), "shift observes wrong sign bit");
check(!saturation(Op.Add, 31, "b", true, 32, 16), "narrowed limit");

// Both sides reach the same carry consumer. A definition on just one
// side, a back edge or an unmodelled effect invalidates that fact.
{
  const entry = new IRBasicBlock(4),
    arm = new IRBasicBlock(12),
    join = new IRBasicBlock(16);
  const add = sample("cf").add;
  const reg = (name: string) =>
    new RegisterExpression(new IRRegister(name, 32));
  const branch = new IRInstruction(
    8,
    12,
    IROpcode.CJmp,
    [],
    new ConditionalEffectExpression(reg("r1"), [
      new AssignExpression(
        reg("pc"),
        new ConstantExpression(new IRConstant(16, 32)),
      ),
    ]),
  );
  branch.jump = 16;
  branch.fail = 12;
  entry.addInstruction(add);
  entry.addInstruction(branch);
  entry.addSuccessor(arm);
  entry.addSuccessor(join);
  const copy = new IRInstruction(
    12,
    16,
    IROpcode.Assign,
    [],
    new AssignExpression(reg("r3"), reg("r2")),
  );
  arm.addInstruction(copy);
  arm.addSuccessor(join);
  const use = new IRInstruction(
    16,
    20,
    IROpcode.Add,
    [],
    new AssignExpression(
      reg("r2"),
      new BinaryOpExpression(
        "+",
        reg("r2"),
        new BinaryOpExpression("+", reg("r3"), reg("cf")),
      ),
    ),
  );
  join.addInstruction(use);
  const verify = () =>
    carryConsumers([entry, arm, join], new ArchModel(), new Set()).get(add) ===
      use;
  check(verify(), "same carry along both edges");
  copy.setsFlags = true;
  check(!verify(), "one path clobbers flags");
  copy.setsFlags = false;
  copy.opcode = IROpcode.Call;
  check(!verify(), "unknown call clobbers carry");
  copy.opcode = IROpcode.Assign;
  branch.delaySlots = 1;
  check(!verify(), "delayed transfer");
  branch.delaySlots = undefined;
  const arch = new ArchModel();
  const graph = [entry, arm, join];
  add.opex = { flags_write: ["cf", "zf"] };
  copy.opex = { flags_write: ["zf"] };
  copy.setsFlags = true;
  use.opex = { flags_read: ["cf"] };
  const reaches = () =>
    carryConsumers(
      graph,
      arch,
      new Set(),
      reachingFlags(graph, entry.addr, arch, new Set()),
    ).get(add);
  check(reaches() === use, "carry survives a partial flag write on one path");
  copy.opex.flags_undefined = ["cf"];
  check(!reaches(), "undefined carry prevents chaining");
  copy.setsFlags = false;
  join.addSuccessor(join);
  check(!verify(), "unproved loop input");
}
