import {
  AssignmentNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { countAst } from "../src/ast/AstTraversal.ts";
import {
  AssignExpression,
  ConditionalEffectExpression,
  ConditionalExpression,
  ConstantExpression,
  IRBasicBlock,
  IRConstant,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import type { CallSiteFact } from "../src/structurer/CallSiteFact.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { InstructionMapper } from "../src/structurer/InstructionMapper.ts";
import { PrologueEpilogueFilter } from "../src/structurer/PrologueEpilogueFilter.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");
function assert(name: string, ok: boolean): void {
  if (!ok) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

function fixture(
  x86 = false,
  code = "eq",
  insert: IRInstruction[] = [],
  resultBits = 32,
  priorBlock = false,
  compareSelf = false,
) {
  const full = x86 ? "rax" : "x0";
  const low = x86 ? "eax" : "w0";
  const profile = {
    alias_info: [{ role_str: "R0", reg: full }],
    reg_info: [
      { name: full, size: 64, offset: 0, type_str: "gpr" },
      { name: low, size: 32, offset: 0, type_str: "gpr" },
      { name: x86 ? "al" : "b0", size: 8, offset: 0, type_str: "gpr" },
      { name: "zf", size: 1, offset: 128, type_str: "flg" },
      { name: "x8", size: 64, offset: 192, type_str: "gpr" },
      { name: "w8", size: 32, offset: 192, type_str: "gpr" },
    ],
  };
  const r2: any = { getRegisterProfile: () => profile };
  const recovery = new CallArgRecovery(r2);
  const constant = (n: number) => new ConstantExpression(new IRConstant(n, 32));
  const call = new IRInstruction(0x1000, 0x1004, IROpcode.Call, [{
    toString: () => "compare_values",
  }]);
  const cmp = new IRInstruction(
    0x1010,
    0x1014,
    IROpcode.Cmp,
    [
      new IRRegister(low, 32),
      compareSelf ? new IRRegister(low, 32) : new IRConstant(0, 32),
    ],
    undefined,
    undefined,
    "cmp",
  );
  const set = new IRInstruction(
    0x1014,
    0x1018,
    IROpcode.Cmov,
    [new IRRegister(low, 32)],
    new AssignExpression(
      new RegisterExpression(new IRRegister(low, 32)),
      new ConditionalExpression(
        new RegisterExpression(new IRRegister("zf", 1)),
        constant(1),
        constant(0),
      ),
    ),
    undefined,
    "cset",
  );
  (set as any).condCode = code;
  const ret = new IRInstruction(0x1018, 0x101c, IROpcode.Ret);
  const block = new IRBasicBlock(0x1000);
  block.instructions = [call, ...insert, cmp, set, ret];
  const expression = new CallExpr([call.addr, call.endAddr], "compare_values", [
    new ConstExpr([0, 0], 4),
    new ConstExpr([0, 0], 7),
  ]);
  expression.typeInfo = TypeInfo.integer(resultBits);
  expression.returnStorage = full;
  const locations = new Map(
    block.instructions.map(
      (i) => [i.addr, priorBlock && i === call ? 0x800 : block.addr],
    ),
  );
  const fact: CallSiteFact = {
    addr: call.addr,
    target: "compare_values",
    args: expression.args,
    returnValue: expression,
    confidence: "high",
    provenance: ["signature"],
  };
  const mapper = new InstructionMapper({
    r2,
    currentInsts: block.instructions,
    currentFunctionParams: [],
    currentFunctionReturnStorage: low,
    instructionBlocks: locations,
    basicBlocks: new Map([[block.addr, block]]),
    exprMapper: new ExprMapper({
      r2,
      arch: recovery.archModel(),
      currentInsts: block.instructions,
      localVarMap: new StackSlotNameMap(),
      getArgRegisters: () => [],
    }),
    callArgRecovery: recovery,
    callSiteFacts: new Map([[call.addr, fact]]),
  });
  const mappedSet = mapper.mapInstruction(
    set,
    block,
    block.instructions.indexOf(set),
  ) as AssignmentNode;
  const mappedReturn = mapper.mapInstruction(
    ret,
    block,
    block.instructions.indexOf(ret),
  ) as ReturnNode;
  return {
    mapper,
    block,
    call,
    cmp,
    set,
    ret,
    low,
    expression,
    mappedSet,
    mappedReturn,
    recovery,
    locations,
    fact,
  };
}

for (
  const [name, instruction] of [
    ["jump", new IRInstruction(0x1004, 0x1008, IROpcode.Jmp)],
    ["conditional jump", new IRInstruction(0x1004, 0x1008, IROpcode.CJmp)],
    [
      "unknown effect",
      new IRInstruction(
        0x1004,
        0x1008,
        IROpcode.Invalid,
        [],
        new UnknownEffectExpression("opaque"),
      ),
    ],
    [
      "partial alias write",
      new IRInstruction(
        0x1004,
        0x1008,
        IROpcode.Assign,
        [],
        new AssignExpression(
          new RegisterExpression(new IRRegister("b0", 8)),
          new ConstantExpression(new IRConstant(0, 8)),
        ),
      ),
    ],
    [
      "conditional alias write",
      new IRInstruction(
        0x1004,
        0x1008,
        IROpcode.Assign,
        [],
        new ConditionalEffectExpression(
          new ConstantExpression(new IRConstant(1, 1)),
          [
            new AssignExpression(
              new RegisterExpression(new IRRegister("w0", 32)),
              new ConstantExpression(new IRConstant(7, 32)),
            ),
          ],
          [],
        ),
      ),
    ],
  ] as const
) {
  const f = fixture(false, "eq", [instruction]);
  assert(
    `cset prior-value recovery stops at ${name}`,
    countAst(f.mappedReturn.expr, (n) => n instanceof CallExpr) === 0,
  );
}
{
  const f = fixture();
  f.call.conditionalCall = new RegisterExpression(new IRRegister("zf", 1));
  const ret = f.mapper.mapInstruction(
    f.ret,
    f.block,
    f.block.instructions.indexOf(f.ret),
  ) as ReturnNode;
  assert(
    "return recovery cannot replay a guarded producer",
    countAst(ret.expr, (n) => n instanceof CallExpr) === 0,
  );
}
const wide = fixture(false, "eq", [], 64);
assert(
  "narrow result view cannot erase a wide call-result conversion",
  countAst(wide.mappedReturn.expr, (n) => n instanceof CallExpr) === 0,
);
const join = fixture(false, "eq", [], 32, true);
assert(
  "a lexically preceding block cannot supply a joined conditional's old value",
  countAst(join.mappedReturn.expr, (n) => n instanceof CallExpr) === 0,
);
for (const calleeRead of [false, true]) {
  const f = fixture();
  if (calleeRead) f.fact.target = "(*x8)";
  else {f.fact.args.splice(
      0,
      f.fact.args.length,
      new VarRefExpr([0, 0], "x8"),
    );}
  const clobber = new IRInstruction(
    0x1018,
    0x101c,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(new IRRegister("x8", 64)),
      new ConstantExpression(new IRConstant(9, 64)),
    ),
  );
  f.ret.addr = 0x101c;
  f.ret.endAddr = 0x1020;
  f.locations.set(f.ret.addr, f.block.addr);
  f.locations.set(clobber.addr, f.block.addr);
  f.block.instructions.splice(f.block.instructions.indexOf(f.ret), 0, clobber);
  const result = f.mapper.mapInstruction(
    f.ret,
    f.block,
    f.block.instructions.indexOf(f.ret),
  ) as ReturnNode;
  assert(
    `later ${
      calleeRead ? "callee" : "argument"
    } register writes cannot change a moved call`,
    result.expr instanceof VarRefExpr,
  );
}
{
  const f = fixture();
  const store = new IRInstruction(
    0x1018,
    0x101c,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new MemoryExpression(
        new IRMemoryRef(undefined, 0x2000, undefined, 1, 64),
      ),
      new ConstantExpression(new IRConstant(1, 64)),
    ),
  );
  f.ret.addr = 0x101c;
  f.ret.endAddr = 0x1020;
  f.locations.set(f.ret.addr, f.block.addr);
  f.locations.set(store.addr, f.block.addr);
  f.block.instructions.splice(f.block.instructions.indexOf(f.ret), 0, store);
  const result = f.mapper.mapInstruction(
    f.ret,
    f.block,
    f.block.instructions.indexOf(f.ret),
  ) as ReturnNode;
  assert(
    "a call cannot move past an intervening memory write",
    result.expr instanceof VarRefExpr,
  );
}
for (
  const [kind, effect] of [
    [
      "call",
      new IRInstruction(0x1018, 0x101c, IROpcode.Call, [{
        toString: () => "later_effect",
      }]),
    ],
    [
      "unknown effect",
      new IRInstruction(
        0x1018,
        0x101c,
        IROpcode.Invalid,
        [],
        new UnknownEffectExpression("opaque"),
      ),
    ],
  ] as const
) {
  const f = fixture();
  f.ret.addr = 0x101c;
  f.ret.endAddr = 0x1020;
  f.locations.set(f.ret.addr, f.block.addr);
  f.locations.set(effect.addr, f.block.addr);
  f.block.instructions.splice(f.block.instructions.indexOf(f.ret), 0, effect);
  const result = f.mapper.mapInstruction(
    f.ret,
    f.block,
    f.block.instructions.indexOf(f.ret),
  ) as ReturnNode;
  assert(
    `the earlier call cannot move past a later ${kind}`,
    countAst(
      result.expr,
      (n) => n instanceof CallExpr && n.func === "compare_values",
    ) === 0,
  );
}
const unsigned = fixture(false, "ae");
assert(
  "an unsigned bound evaluates its producer once",
  countAst(unsigned.mappedReturn.expr, (n) => n instanceof CallExpr) === 1,
);
const multiple = fixture(false, "ae", [], 32, false, true);
assert(
  "a condition using the old result twice cannot duplicate its call",
  multiple.mappedReturn.expr instanceof VarRefExpr,
);
const filter = new PrologueEpilogueFilter(multiple.recovery.archModel());
const statements = [
  new ExprStmtNode(multiple.expression.addrRange, multiple.expression),
  multiple.mappedSet,
  multiple.mappedReturn,
];
filter.foldCallResultsIntoAssignments(statements);
assert(
  "fallback self-update anchors the call's result before overwriting it",
  statements[0] instanceof AssignmentNode &&
    countAst(statements, (n) => n instanceof CallExpr) === 1,
);
const copy = new AssignmentNode(
  [0x1004, 0x1008],
  new VarRefExpr([0, 0], "x8"),
  new VarRefExpr([0, 0], multiple.low),
);
const withCopy = [
  new ExprStmtNode(multiple.expression.addrRange, multiple.expression),
  copy,
  multiple.mappedSet,
  multiple.mappedReturn,
];
filter.foldCallResultsIntoAssignments(withCopy);
assert(
  "anchoring a self-update preserves earlier copies of the same call result",
  withCopy.includes(copy) && withCopy[0] instanceof AssignmentNode &&
    (withCopy[0] as AssignmentNode).target.toString() === "x0" &&
    countAst(withCopy, (n) => n instanceof CallExpr) === 1,
);
const overwritten = new IRInstruction(
  0x1004,
  0x1008,
  IROpcode.Assign,
  [],
  new AssignExpression(
    new RegisterExpression(new IRRegister("w0", 32)),
    new ConstantExpression(new IRConstant(2, 32)),
  ),
);
const replaced = fixture(false, "eq", [overwritten]);
assert(
  "a nearer definition replaces the earlier return value",
  replaced.mappedReturn.expr?.toString() === "((2 == 0) ? 1 : 0)",
);

for (const x86 of [false, true]) {
  for (const code of ["eq", "ne"]) {
    const f = fixture(x86, code);
    assert(
      `${
        x86 ? "x86" : "ARM"
      } ${code} cset return uses the value before its destination write`,
      f.mappedReturn.expr?.toString() ===
        `((compare_values(4, 7) ${code === "eq" ? "==" : "!="} 0) ? 1 : 0)`,
    );
    assert(
      `${x86 ? "x86" : "ARM"} ${code} return calls its producer exactly once`,
      countAst(f.mappedReturn.expr, (n) => n instanceof CallExpr) === 1,
    );
    let calls = 0;
    const execute = new Function(
      "compare_values",
      `return ${f.mappedReturn.expr!.toString()};`,
    );
    assert(
      `${x86 ? "x86" : "ARM"} ${code} zero comparison preserves polarity`,
      execute(() => {
            calls++;
            return 0;
          }) === (code === "eq" ? 1 : 0) && calls === 1,
    );
    assert(
      `${x86 ? "x86" : "ARM"} ${code} nonzero comparison preserves polarity`,
      execute(() => {
            calls++;
            return -3;
          }) === (code === "eq" ? 0 : 1) && calls === 2,
    );
  }
}
