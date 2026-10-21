import { TypePropagator } from "../src/analysis/TypePropagator.ts";
import { Logger } from "../src/utils/Logger.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { ReachingDefsPass } from "../src/passes/ReachingDefsPass.ts";
import { GlobalConfig } from "../src/utils/Config.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  DelayedControlFlow,
  DelayedTransferAdapter,
  DelayedTransferFact,
} from "../src/analysis/DelayedControlFlow.ts";
import { DisassemblyParser } from "../src/analysis/DisassemblyParser.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  instructionExprs,
  IRConstant,
  IRExpression,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
  UnaryOpExpression,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { EsilParser } from "../src/r2/esil.ts";
import { BasicBlockInfo, InstructionInfo } from "../src/r2/RadareInterface.ts";

Logger.setLevel("ERROR");

function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const reg = (name: string) => new RegisterExpression(new IRRegister(name, 32));
const constant = (n: number) => new ConstantExpression(new IRConstant(n, 32));
const profile = {
  alias_info: [{ role_str: "PC", reg: "pc" }, { role_str: "SP", reg: "sp" }, {
    role_str: "RA",
    reg: "link",
  }],
  reg_info: ["pc", "input", "target", "link", "seen", "observer"].map((
    name,
    i,
  ) => ({ name, size: 32, offset: i * 32, type_str: "gpr" })).concat([{
    name: "sp",
    size: 64,
    offset: 256,
    type_str: "gpr",
  }]),
};
const arch = ArchModel.fromRegisterProfile(profile);
assert(
  "RA profile role identifies return-address storage",
  arch.isLinkRegister("link"),
);

function evaluate(expr: IRExpression, state: Record<string, number>): number {
  if (expr instanceof ConstantExpression) return Number(expr.constant.value);
  if (expr instanceof RegisterExpression) return state[expr.register.name] ?? 0;
  if (expr instanceof UnaryOpExpression) return +!evaluate(expr.operand, state);
  if (expr instanceof BinaryOpExpression) {
    const a = evaluate(expr.left, state), b = evaluate(expr.right, state);
    if (expr.op === "!=") return +(a !== b);
    if (expr.op === "+") return a + b;
    throw Error(`unhandled binary ${expr.op}`);
  }
  if (
    expr instanceof AssignExpression && expr.dst instanceof RegisterExpression
  ) {
    return state[expr.dst.register.name] = evaluate(expr.src, state);
  }
  if (expr instanceof ConditionalEffectExpression) {
    for (
      const effect of evaluate(expr.condition, state)
        ? expr.whenTrue
        : expr.whenFalse
    ) evaluate(effect, state);
    return 0;
  }
  throw Error(`unhandled expression ${expr}`);
}

function lower(
  policy: DelayedTransferFact["execution"],
  options: {
    incoming?: boolean;
    successorEntry?: boolean;
    switchEntry?: boolean;
    unknown?: boolean;
    pcWrite?: boolean;
    missing?: boolean;
    nested?: boolean;
    indirect?: boolean;
  } = {},
) {
  const raw: InstructionInfo[] = [
    {
      addr: 0x1000,
      size: 2,
      type: "cjmp",
      opcode: "deferred",
      jump: 0x2000,
      fail: 0x1008,
    },
    { addr: 0x1002, size: 2, type: "mov", opcode: "slot one" },
    {
      addr: 0x1004,
      size: 4,
      type: options.nested ? "jmp" : "mov",
      opcode: "slot two",
    },
  ];
  if (options.missing) raw.pop();
  const block: BasicBlockInfo = {
    addr: 0x1000,
    size: 8,
    ops: raw,
    succs: [0x2000, 0x1008],
  };
  const cfg = {
    blocks: [
      block,
      ...(options.incoming ? [{ addr: 0x1002, ops: [], succs: [] }] : []),
    ],
  };
  if (options.successorEntry) {
    cfg.blocks.push({ addr: 0x900, ops: [], succs: [0x1002] });
  }
  if (options.switchEntry) {
    cfg.blocks.push(
      {
        addr: 0x900,
        ops: [],
        succs: [],
        rawSwitchOp: { cases: [{ jump: 0x1002 }] },
      } as BasicBlockInfo,
    );
  }
  const adapter: DelayedTransferAdapter = {
    name: "portable-test-ISA",
    recognizes: (op) => op.opcode === "deferred",
    slotSizes: () => [2, 4],
    decode: () => ({
      kind: options.indirect ? "call" : "branch",
      target: options.indirect ? reg("target") : constant(0x2000),
      predicate: options.indirect ? undefined : reg("input"),
      before: [new AssignExpression(reg("link"), constant(0x1008))],
      slotSizes: [2, 4],
      execution: policy,
      provenance: "test-ISA-definition",
    }),
  };
  const stage = new DelayedControlFlow(
    cfg,
    arch,
    new EsilParser(arch.getRegisterSizes()),
    [adapter],
  );
  const fn = new IRFunction("generic_delay", 0x1000);
  const ir = fn.createBlock(0x1000);
  const inst = new DisassemblyParser(arch).parseOp(raw[0]);
  const lift = stage.lift(block, raw[0], inst)!;
  inst.expr = lift.effects.at(-1);
  if (lift.effects.length > 1) inst.exprs = lift.effects;
  if (!lift.complete) inst.unlifted = lift.unliftedTokens;
  ir.addInstruction(inst);
  const effect1 = options.unknown
    ? new UnknownEffectExpression("unknown slot")
    : new AssignExpression(reg(options.pcWrite ? "pc" : "seen"), reg("link"));
  ir.addInstruction(
    new IRInstruction(0x1002, 0x1004, IROpcode.Assign, [], effect1),
  );
  if (!options.missing) {
    const second = new IRInstruction(
      0x1004,
      0x1008,
      options.nested ? IROpcode.Jmp : IROpcode.Assign,
      [],
      new AssignExpression(
        reg("observer"),
        new BinaryOpExpression("+", reg("observer"), constant(1)),
      ),
    );
    second.exprs = [
      second.expr!,
      new AssignExpression(reg("input"), constant(0)),
      new AssignExpression(reg("target"), constant(99)),
    ];
    ir.addInstruction(second);
  }
  stage.normalize(fn, ir);
  return { fn, ir, inst, lift };
}
for (
  const policy of ["always", "taken-only", "not-taken-only", "never"] as const
) {
  for (const taken of [0, 2]) {
    const { ir } = lower(policy);
    const state: Record<string, number> = {
      input: taken,
      target: 0x3000,
      observer: 0,
    };
    for (const inst of ir.instructions) {
      for (const effect of instructionExprs(inst)) {
        evaluate(effect, state);
      }
    }
    const execute = policy === "always" || policy === "taken-only" && !!taken ||
      policy === "not-taken-only" && !taken;
    assert(
      `${policy} multi-slot policy executes observable effects once (input=${taken})`,
      state.observer === +execute,
    );
    assert(
      `${policy} transfer retains pre-slot predicate (input=${taken})`,
      state.pc === (taken ? 0x2000 : undefined),
    );
    assert(
      `${policy} link is visible before slot (input=${taken})`,
      state.link === 0x1008 && (!execute || state.seen === 0x1008),
    );
  }
}
for (
  const negative of [
    "incoming",
    "unknown",
    "pcWrite",
    "missing",
    "nested",
  ] as const
) {
  const { ir } = lower("always", { [negative]: true });
  assert(
    `delay normalization retains opaque ${negative} context`,
    ir.instructions.some((i) =>
      instructionExprs(i).some((e) => e instanceof UnknownEffectExpression)
    ),
  );
}
{
  const { ir, inst, fn } = lower("always", { indirect: true });
  const state = { input: 2, target: 0x3000, observer: 0 };
  for (const instruction of ir.instructions) {
    for (const effect of instructionExprs(instruction)) {
      evaluate(effect, state);
    }
  }
  const saved = fn.locals.find((local) => local.name.includes("target"));
  assert(
    "indirect target is sampled before slot overwrite",
    (state as Record<string, number>).pc === 0x3000 &&
      inst.operands[0] instanceof IRRegister &&
      inst.operands[0].name === saved?.name,
  );
  assert(
    "PC and captured target widths use profile facts, independently of stack width",
    inst.expr instanceof AssignExpression && saved?.type.size === 32 &&
      inst.expr.dst instanceof RegisterExpression &&
      inst.expr.dst.register.size === 32,
  );
}

for (const delay of [0, 1]) {
  const raw = {
    addr: 0x4000,
    size: 4,
    type: "jmp",
    opcode: "unrecognized transfer",
    delay,
  };
  const block: BasicBlockInfo = {
    addr: 0x4000,
    size: 4,
    ops: [raw],
    succs: [],
  };
  const stage = new DelayedControlFlow(
    { blocks: [block] },
    arch,
    new EsilParser(),
    [],
  );
  const lift = stage.lift(block, raw, new DisassemblyParser(arch).parseOp(raw));
  assert(
    `unknown ISA delay=${delay} ${
      delay ? "is opaque" : "retains ordinary lifting"
    }`,
    delay
      ? lift?.complete === false &&
        lift.effects[0] instanceof UnknownEffectExpression
      : lift === undefined,
  );
}

{
  const raw = {
    addr: 0x5000,
    size: 4,
    type: "cjmp",
    opcode: "annulled branch",
  };
  const block: BasicBlockInfo = {
    addr: 0x5000,
    size: 4,
    ops: [raw],
    succs: [0x5008],
  };
  const next: BasicBlockInfo = {
    addr: 0x5008,
    size: 4,
    ops: [{ addr: 0x5008, size: 4, type: "ret", opcode: "return" }],
    succs: [],
  };
  const adapter: DelayedTransferAdapter = {
    name: "test-annulled-physical-word",
    recognizes: (op) => op.opcode === raw.opcode,
    slotSizes: () => [4],
    decode: () => ({
      kind: "branch",
      target: constant(0x5008),
      before: [],
      slotSizes: [4],
      execution: "never",
      provenance: "test-ISA-annul-bit",
    }),
  };
  const stage = new DelayedControlFlow(
    { blocks: [block, next] },
    arch,
    new EsilParser(),
    [adapter],
  );
  const fn = new IRFunction("omitted_annul", 0x5000);
  const ir = fn.createBlock(0x5000);
  const inst = new DisassemblyParser(arch).parseOp(raw);
  const lift = stage.lift(block, raw, inst)!;
  inst.expr = lift.effects[0];
  ir.addInstruction(inst);
  const tail = fn.createBlock(0x5008);
  const ret = new IRInstruction(0x5008, 0x500c, IROpcode.Ret);
  tail.addInstruction(ret);
  stage.normalize(fn, ir);
  assert(
    "proven never policy accepts omitted annulled physical word without consuming next block",
    lift.complete && ir.instructions.length === 1 &&
      ir.instructions[0].opcode === IROpcode.Jmp &&
      tail.instructions[0] === ret,
  );
}

for (const enabled of [false, true]) {
  const original = GlobalConfig.getBoolean("lift.callables");
  GlobalConfig.set("lift.callables", enabled);
  try {
    const type = new TypeInfo("void (*)(void)", 32, true);
    const raw = { addr: 0x6000, size: 4, type: "call", opcode: "sampled call" };
    const slot = { addr: 0x6004, size: 4, type: "mov", opcode: "zero target" };
    const block: BasicBlockInfo = {
      addr: 0x6000,
      size: 8,
      ops: [raw, slot],
      succs: [],
    };
    const adapter: DelayedTransferAdapter = {
      name: "typed-test-ISA",
      recognizes: (op) => op === raw,
      slotSizes: () => [4],
      decode: () => ({
        kind: "call",
        target: new RegisterExpression(new IRRegister("target", 32, type)),
        before: [],
        slotSizes: [4],
        execution: "always",
        provenance: "typed-test-target",
        callStorage: { argumentRegisters: [] },
      }),
    };
    const stage = new DelayedControlFlow(
      { blocks: [block] },
      arch,
      new EsilParser(),
      [adapter],
    );
    const fn = new IRFunction("typed_delay", 0x6000, new TypeInfo("void", 0));
    fn.args = [{ name: "transform", type, ref: "target" }];
    const ir = fn.createBlock(0x6000);
    const call = new IRInstruction(0x6000, 0x6004, IROpcode.Call, [
      new IRRegister("target", 32, type),
    ]);
    call.expr = stage.lift(block, raw, call)!.effects.at(-1);
    ir.addInstruction(call);
    ir.addInstruction(
      new IRInstruction(
        0x6004,
        0x6008,
        IROpcode.Assign,
        [],
        new AssignExpression(reg("target"), constant(0)),
      ),
    );
    stage.normalize(fn, ir);
    const capture = fn.locals.find((local) =>
      local.name === "__delay_target_6000"
    )!;
    assert(
      `compatible target capture preserves function-pointer type (lift.callables=${enabled})`,
      capture.type === type &&
        call.sampledCallee instanceof RegisterExpression &&
        call.sampledCallee.register.typeInfo === type,
    );
    const r2: any = {
      getRegisterProfile: () => profile,
      getFunctionSignature: () => ({
        ret: "void",
        reflowExactSignature: true,
        args: [{ name: "transform", type: "void (*)(void)", cc: "target" }],
      }),
      getFunctionType: () => ({ ret: "void", args: [] }),
      getStrings: () => [],
      getVars: () => ({ reg: [], sp: [], bp: [] }),
      getCallConventionRegs: () => ({ args: ["target"] }),
    };
    const ast = new Structurer(r2).structure(
      fn,
      new ReachingDefsPass(arch).analyze(fn),
    );
    new TypePropagator({
      pointerBits: 32,
      getFunctionType: r2.getFunctionType,
      isRegister: (name) => arch.isRegister(name),
    }).propagate(ast);
    const code = new CCodeGenerator(false).generateFunction(ast);
    assert(
      `typed sampled callee uses existing C declarator and expression invocation (lift.callables=${enabled})`,
      code.includes(`void (*${capture.name})(void)`) &&
        code.includes(`${capture.name}()`),
    );
  } finally {
    GlobalConfig.set("lift.callables", original ?? true);
  }
}
