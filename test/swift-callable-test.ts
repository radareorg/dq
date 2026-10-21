import { CallRecoveryPass } from "../src/analysis/CallRecoveryPass.ts";
import type { CallableRecoveryContext } from "../src/analysis/CallableRecovery.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { ConstExpr, VarRefExpr } from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRBasicBlock,
  IRConstant,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
  UnaryOpExpression,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import { recoverSwiftCallable } from "../src/semantics/SwiftCallable.ts";
import { swiftCallableType } from "../src/semantics/SwiftFunctionTypes.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { ControlFlowSynthesizer } from "../src/structurer/ControlFlowSynthesizer.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import { GlobalConfig } from "../src/utils/Config.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

function fixture(bits = 64) {
  // Deliberately use generic register names: Swift context storage comes from
  // the calling-convention metadata, not a baked-in architecture register.
  const profile = {
    alias_info: [
      { role_str: "SP", reg: "p8" },
      ...Array.from({ length: 6 }, (_, index) => ({
        role_str: `A${index}`,
        reg: `p${index}`,
      })),
    ],
    reg_info: Array.from({ length: 10 }, (_, index) => [
      { name: `p${index}`, size: bits, offset: index * bits, type_str: "gpr" },
      {
        name: `n${index}`,
        size: bits / 2,
        offset: index * bits,
        type_str: "gpr",
      },
    ]).flat(),
  };
  const arch = ArchModel.fromRegisterProfile(profile);
  const register = (name: string) =>
    new RegisterExpression(new IRRegister(name, arch.registerBitWidth(name)));
  const constant = (value: number) =>
    new ConstantExpression(new IRConstant(value, bits));
  const assign = (addr: number, dst: string, src: any) =>
    new IRInstruction(
      addr,
      addr + 4,
      IROpcode.Assign,
      [],
      new AssignExpression(register(dst), src),
    );
  const params: any[] = [
    { name: "value", type: new TypeInfo("Int", bits), storage: "p0" },
    {
      name: "transform",
      type: swiftCallableType("$sS2iIgyd_D", bits),
      storage: "p2",
    },
  ];
  const r2: any = {
    getRegisterProfile: () => profile,
    cmd: (command: string) => command === "k anal/cc/cc.swift.self" ? "p9" : "",
  };
  const call = new IRInstruction(100, 104, IROpcode.Call, [
    register("p1").register,
  ]);
  const setup = assign(0, "p9", register("p2"));
  function context(insts: IRInstruction[] = [setup]): CallableRecoveryContext {
    const block = new IRBasicBlock(0);
    block.instructions = [...insts, call];
    return {
      arch,
      r2,
      currentInsts: block.instructions,
      instructionBlocks: new Map(
        block.instructions.map((inst) => [inst.addr, 0]),
      ),
      basicBlocks: new Map([[0, block]]),
      currentFunctionParams: params,
      fact: {
        addr: 100,
        target: "p1",
        args: [],
        confidence: "high",
        provenance: [],
      },
      machineArgs: [],
      mapExpr: (expr) => {
        if (expr instanceof ConstantExpression) {
          return new ConstExpr([100, 104], Number(expr.constant.value));
        }
        if (expr instanceof RegisterExpression) {
          const parameter = params.find((p) =>
            arch.sameRegister(p.storage, expr.register.name)
          );
          return new VarRefExpr(
            [100, 104],
            parameter?.name || expr.register.name,
            parameter?.type,
          );
        }
        return new VarRefExpr([100, 104], expr.toString());
      },
      mapOperand: (operand) => new VarRefExpr([100, 104], operand.toString()),
    };
  }
  return {
    bits,
    arch,
    register,
    constant,
    assign,
    params,
    r2,
    call,
    setup,
    context,
  };
}

for (const bits of [32, 64]) {
  const f = fixture(bits);
  const recover = (ctx = f.context()) => recoverSwiftCallable(ctx, f.call);
  const fact = recover();
  assert(
    `${bits}-bit typed closure recovers logical invocation and result`,
    fact?.abi === "swift-thick" && fact.callee.toString() === "transform" &&
      fact.args.map(String).join() === "value" &&
      fact.resultType.name === "Int" &&
      fact.resultType.size === bits && fact.context?.toString() === "p9",
  );
  assert(
    `${bits}-bit closure's DWARF location may name code word`,
    (() => {
      f.params[1].storage = "p1";
      const result = recover();
      f.params[1].storage = "p2";
      return !!result;
    })(),
  );
  assert(
    `${bits}-bit wrong context does not erase hidden arguments`,
    recover(f.context([f.assign(0, "p9", f.register("p3"))])) === undefined,
  );
  assert(
    `${bits}-bit overwritten context source is frozen at copy`,
    !!recover(f.context([f.setup, f.assign(4, "p2", f.constant(0))])),
  );
  assert(
    `${bits}-bit overwritten code loses parameter identity`,
    recover(f.context([f.setup, f.assign(4, "p1", f.constant(123))])) ===
      undefined,
  );
  assert(
    `${bits}-bit partial code write rejects reconstruction`,
    recover(f.context([f.setup, f.assign(4, "n1", f.constant(0))])) ===
      undefined,
  );
  assert(
    `${bits}-bit narrow source copy cannot prove full code pointer`,
    recover(f.context([f.setup, f.assign(4, "p1", f.register("n3"))])) ===
      undefined,
  );
  assert(
    `${bits}-bit exact constant user argument is preserved`,
    recover(f.context([f.setup, f.assign(4, "p0", f.constant(7))]))?.args[0]
      .toString() === "7",
  );
  for (
    const op of [
      BinaryOperator.Lt,
      BinaryOperator.Eq,
      BinaryOperator.LogAnd,
      BinaryOperator.UShr,
    ]
  ) {
    assert(
      `${bits}-bit unsupported integer argument operation ${op} retains machine call`,
      recover(
        f.context([
          f.setup,
          f.assign(
            4,
            "p0",
            new BinaryOpExpression(op, f.register("p0"), f.constant(1)),
          ),
        ]),
      ) === undefined,
    );
  }
  for (const op of [UnaryOperator.LogicalNot, UnaryOperator.AddressOf]) {
    assert(
      `${bits}-bit noninteger unary argument operation ${op} retains machine call`,
      recover(
        f.context([
          f.setup,
          f.assign(4, "p0", new UnaryOpExpression(op, f.register("p0"))),
        ]),
      ) === undefined,
    );
  }
  assert(
    `${bits}-bit proved integer addition remains recoverable`,
    !!recover(
      f.context([
        f.setup,
        f.assign(
          4,
          "p0",
          new BinaryOpExpression(
            BinaryOperator.Add,
            f.register("p0"),
            f.constant(1),
          ),
        ),
      ]),
    ),
  );
  assert(
    `${bits}-bit unknown effects reject context identity`,
    recover(
      f.context([
        f.setup,
        new IRInstruction(
          4,
          8,
          IROpcode.Invalid,
          [],
          new UnknownEffectExpression("opaque"),
        ),
      ]),
    ) === undefined,
  );
  assert(
    `${bits}-bit intervening call cannot prove entry values`,
    recover(
      f.context([f.setup, new IRInstruction(4, 8, IROpcode.Call, [])]),
    ) === undefined,
  );
  const loop = f.context();
  const block = loop.basicBlocks!.get(0)!;
  block.predecessors.add(block);
  assert(
    `${bits}-bit incoming loop cannot reuse original closure`,
    recover(loop) === undefined,
  );
  assert(
    `${bits}-bit missing self role retains raw call`,
    (() => {
      const ctx = f.context();
      ctx.r2 = {} as any;
      return recover(ctx) === undefined;
    })(),
  );
  assert(
    `${bits}-bit missing closure signature retains raw call`,
    (() => {
      const saved = f.params[1].type;
      f.params[1].type = new TypeInfo("void*", bits, true);
      const result = recover();
      f.params[1].type = saved;
      return result === undefined;
    })(),
  );
  assert(
    `${bits}-bit mismatched physical layout is rejected`,
    (() => {
      f.params[1].storage = "p4";
      const result = recover();
      f.params[1].storage = "p2";
      return result === undefined;
    })(),
  );
  assert(
    `${bits}-bit unmodelled floating user ABI is retained`,
    (() => {
      const saved = f.params[1].type;
      f.params[1].type = swiftCallableType("$sSdSiIgyd_D", bits);
      const result = recover();
      f.params[1].type = saved;
      return result === undefined;
    })(),
  );
  assert(
    `${bits}-bit DWARF builtin name proves an unspecified source size`,
    (() => {
      f.params[0].type = new TypeInfo("Int const", 0);
      const result = recover();
      f.params[0].type = new TypeInfo("Int", bits);
      return result?.args[0].toString() === "value";
    })(),
  );
  assert(
    `${bits}-bit conflicting concrete source width is rejected`,
    (() => {
      f.params[0].type = new TypeInfo("Int", bits / 2);
      const result = recover();
      f.params[0].type = new TypeInfo("Int", bits);
      return result === undefined;
    })(),
  );
  assert(
    `${bits}-bit pointer with builtin display name is not a scalar`,
    (() => {
      f.params[0].type = new TypeInfo("Int", bits, true);
      const result = recover();
      f.params[0].type = new TypeInfo("Int", bits);
      return result === undefined;
    })(),
  );
  assert(
    `${bits}-bit zero-argument closure has no invented user args`,
    (() => {
      const saved = f.params[1].type;
      f.params[1].type = swiftCallableType("$sSiIgd_D", bits);
      const result = recover();
      f.params[1].type = saved;
      return result?.args.length === 0 && result.resultType.name === "Int";
    })(),
  );
  assert(
    `${bits}-bit Bool user argument retains Boolean type`,
    (() => {
      const saved = f.params[1].type;
      f.params[0].type = new TypeInfo("Bool", 8);
      f.params[1].type = swiftCallableType("$sS2bIgyd_D", bits);
      const result = recover();
      f.params[0].type = new TypeInfo("Int", bits);
      f.params[1].type = saved;
      return result?.args[0].typeInfo?.name === "Bool" &&
        result.resultType.name === "Bool";
    })(),
  );
}

// Exercise registration through the public pass, retaining the original raw
// arguments when reconstruction is disabled rather than changing Hermes calls.
const f = fixture();
const ctx = f.context();
const argRecovery = new CallArgRecovery(f.r2);
const mapper = new ExprMapper({
  r2: f.r2,
  arch: f.arch,
  currentInsts: [...ctx.currentInsts],
  currentFunctionParams: f.params,
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => f.arch.getArgumentRegisters(),
});
const passContext = {
  r2: f.r2,
  currentInsts: [...ctx.currentInsts],
  localVarMap: new StackSlotNameMap(),
  exprMapper: mapper,
  callArgRecovery: argRecovery,
  cfSynthesizer: new ControlFlowSynthesizer(),
  currentFunctionParams: f.params,
  instructionBlocks: ctx.instructionBlocks,
  basicBlocks: ctx.basicBlocks,
};
const config = GlobalConfig;
const before = config.get("lift.callables");
try {
  config.set("lift.callables", true);
  const enabled = new CallRecoveryPass().analyze(passContext).get(100);
  assert(
    "public pass attaches Swift ABI fact without replacing raw call target",
    enabled?.callable?.callee.toString() === "transform" &&
      enabled.target === "p1",
  );
  config.set("lift.callables", false);
  const disabled = new CallRecoveryPass().analyze(passContext).get(100);
  assert(
    "disabled ABI reconstruction preserves raw fact",
    !!disabled && !disabled.callable && disabled.target === "p1",
  );
} finally {
  config.set("lift.callables", before ?? true);
}
