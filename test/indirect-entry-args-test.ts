import { CallSiteAnalyzer } from "../src/analysis/CallSiteAnalyzer.ts";
import { ConstExpr, VarRefExpr } from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  IRConstant,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { ControlFlowSynthesizer } from "../src/structurer/ControlFlowSynthesizer.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import { Logger } from "../src/utils/Logger.ts";
Logger.setLevel("ERROR");
function assert(name: string, ok: boolean): void {
  if (!ok) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
for (
  const regs of [["rdi", "rsi", "rdx", "rbp"], ["x0", "x1", "x2", "x8"], [
    "rcx",
    "rdx",
    "r8",
    "r11",
  ]]
) {
  const r2: any = {
    getRegisterProfile: () => ({
      alias_info: regs.slice(0, 3).map((reg, index) => ({
        role_str: `A${index}`,
        reg,
      })),
      reg_info: [
        ...regs.map((name, index) => ({
          name,
          size: 64,
          offset: index * 64,
          type_str: "gpr",
        })),
        ...(regs[0] === "rcx"
          ? [{ name: "ch", size: 8, offset: 8, type_str: "gpr" }]
          : []),
      ],
    }),
  };
  const recovery = new CallArgRecovery(r2), arch = recovery.archModel();
  const instructions = [
    new IRInstruction(
      0x1000,
      0x1004,
      IROpcode.Assign,
      [],
      new AssignExpression(
        new RegisterExpression(new IRRegister(regs[2], 64)),
        new ConstantExpression(new IRConstant(99, 64)),
      ),
    ),
    new IRInstruction(
      0x1004,
      0x1008,
      IROpcode.Assign,
      [],
      new AssignExpression(
        new RegisterExpression(new IRRegister(regs[1], 64)),
        new ConstantExpression(new IRConstant(7, 64)),
      ),
    ),
    new IRInstruction(0x1008, 0x100c, IROpcode.Call, [
      new IRRegister(regs[3], 64),
    ]),
  ];
  const params = [{
    name: "input",
    storage: regs[0],
    type: TypeInfo.integer(32),
  }];
  const localVarMap = new StackSlotNameMap();
  const recover = (prefix: IRInstruction[] = []) => {
    const currentInsts = [...prefix, ...instructions];
    const analyzer = new CallSiteAnalyzer({
      r2,
      currentInsts,
      localVarMap,
      currentFunctionParams: params,
      callArgRecovery: recovery,
      exprMapper: new ExprMapper({
        r2,
        arch,
        currentInsts,
        currentFunctionParams: params,
        localVarMap,
        getArgRegisters: () => recovery.getArgRegisters(),
      }),
      cfSynthesizer: new ControlFlowSynthesizer(arch),
    });
    return analyzer.analyze().get(0x1008)!;
  };
  const fact = recover();
  assert(
    `${
      regs[0]
    } untouched entry input fills an indirect call's leading argument gap`,
    fact.args.length === 2 && fact.args[0] instanceof VarRefExpr &&
      fact.args[0].name === "input" && fact.args[1] instanceof ConstExpr &&
      fact.args[1].value === 7,
  );
  assert(
    "unrelated arithmetic argument register does not become an extra argument",
    fact.args.length === 2,
  );
  for (
    const [name, effect] of [
      [
        "call",
        new IRInstruction(0x900, 0x904, IROpcode.Call, [{
          toString: () => "clobber",
        }]),
      ],
      [
        "jump",
        new IRInstruction(0x900, 0x904, IROpcode.Jmp, [
          new IRConstant(0x1000, 64),
        ]),
      ],
      [
        "unknown",
        new IRInstruction(
          0x900,
          0x904,
          IROpcode.Invalid,
          [],
          new UnknownEffectExpression("unmodeled"),
        ),
      ],
      [
        "conditional write",
        new IRInstruction(
          0x900,
          0x904,
          IROpcode.Assign,
          [],
          new ConditionalEffectExpression(
            new RegisterExpression(new IRRegister("condition", 1)),
            [
              new AssignExpression(
                new RegisterExpression(new IRRegister(regs[0], 64)),
                new ConstantExpression(new IRConstant(9, 64)),
              ),
            ],
            [],
          ),
        ),
      ],
    ] as const
  ) {
    const fact = recover([effect]);
    assert(
      `unknown indirect entry gap is not guessed across ${name}`,
      !fact.args.some((arg) =>
        arg instanceof VarRefExpr && arg.name === "input"
      ),
    );
  }
  if (regs[0] === "rcx") {
    const changed = new IRInstruction(
      0x900,
      0x904,
      IROpcode.Assign,
      [],
      new AssignExpression(
        new RegisterExpression(new IRRegister("ch", 8)),
        new ConstantExpression(new IRConstant(1, 8)),
      ),
    );
    const fact = recover([changed]);
    assert(
      "shifted CH write prevents original RCX entry substitution",
      !fact.args.some((arg) =>
        arg instanceof VarRefExpr && arg.name === "input"
      ),
    );
    const operandWrite = new IRInstruction(0x900, 0x904, IROpcode.Assign, [
      new IRRegister("ch", 8),
      new IRConstant(1, 8),
    ]);
    assert(
      "operand-only shifted alias writes also kill the entry value",
      !recover([operandWrite]).args.some((arg) =>
        arg instanceof VarRefExpr && arg.name === "input"
      ),
    );
  }
}
