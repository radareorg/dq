import { functionAttributes } from "../src/analysis/FunctionAttributes.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  BlockNode,
  CallExpr,
  CastExpr,
  ExprStmtNode,
  FunctionNode,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  type IRExpression,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import { simplifyIntegerLocals } from "../src/passes/IntegerCleanup.ts";
import { MemoryLiftingPass } from "../src/passes/MemoryLiftingPass.ts";
import { markPrivateFrame } from "../src/passes/PrivateFrame.ts";
import { ReachingDefsPass } from "../src/passes/ReachingDefsPass.ts";
import { stackScalars } from "../src/passes/ScalarSROA.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");
function check(ok: boolean, reason: string) {
  if (!ok) throw Error(reason);
}

// Deliberately use roles with no architecture-specific register names.
for (const bits of [32, 64]) {
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [
      { role_str: "PC", reg: "cursor" },
      { role_str: "SP", reg: "top" },
      { role_str: "BP", reg: "frame" },
      { role_str: "A0", reg: "input" },
      { role_str: "R0", reg: "out" },
    ],
    reg_info: ["top", "frame", "input", "out", "cursor"].map((name, i) => ({
      name,
      size: bits,
      offset: i * bits,
      type_str: "gpr",
    })),
  });
  const type = TypeInfo.integer(bits, false);
  const reg = (name: string) =>
    new RegisterExpression(new IRRegister(name, bits));
  const num = (n: number) => new ConstantExpression(new IRConstant(n, bits));
  const mem = (base: string, offset: number, width = bits) =>
    new MemoryExpression(
      new IRMemoryRef(reg(base).register, offset, undefined, 1, width),
    );
  const assign = (at: number, dst: IRExpression, src: IRExpression) =>
    new IRInstruction(
      at,
      at + 4,
      IROpcode.Assign,
      [],
      new AssignExpression(dst, src),
    );
  const callAt = (addr: number) => {
    const call = new IRInstruction(addr, addr + 4, IROpcode.Call);
    call.callTargetAddr = 0x1000;
    call.callSummary = {
      address: 0x1000,
      name: "sink",
      attributes: functionAttributes(),
      variadic: false,
      doesNotReturn: false,
    };
    call.callStorage = {
      argumentRegisters: ["input"],
      registerVarargs: {
        floating: [],
        sharedPositions: false,
        stackOffset: 32,
      },
      preservedRegisters: ["top", "frame"],
    };
    return call;
  };
  for (
    const mode of [
      "stack",
      "frame",
      "twice",
      "second call escapes",
      "second call home",
      "push",
      "bad push",
      "input",
      "home",
      "outside",
      "escape",
      "partial",
      "unknown",
      "indirect",
      "variadic",
      "stack argument",
      "duplicate",
      "inferred",
      "no layout",
      "clobbered sp",
      "clobbered fp",
      "dynamic",
      "entry loop",
      "call effect",
    ]
  ) {
    const fn = new IRFunction("example", 0, type);
    const block = fn.createBlock(0), ops = block.instructions;
    const fp = mode === "frame" || mode === "clobbered fp";
    const base = fp ? "frame" : "top";
    const offset = fp
      ? -24
      : mode === "home"
      ? 16
      : mode === "outside"
      ? 64
      : 40;
    ops.push(
      assign(
        0,
        reg("top"),
        new BinaryOpExpression(
          "-",
          reg("top"),
          mode === "dynamic" ? reg("input") : num(64),
        ),
      ),
    );
    if (fp) {
      ops.push(
        assign(
          4,
          reg("frame"),
          new BinaryOpExpression("+", reg("top"), num(64)),
        ),
      );
    }
    ops.push(
      assign(8, mem(base, offset), mode === "input" ? reg("input") : num(7)),
    );
    if (mode === "escape") {
      ops.push(
        assign(
          12,
          reg("input"),
          new BinaryOpExpression("+", reg("top"), num(offset)),
        ),
      );
    }
    if (mode === "partial") {
      ops.push(assign(12, mem(base, offset + 2, 16), num(0)));
    }
    if (mode === "unknown") {
      ops.push(new IRInstruction(12, 16, IROpcode.Invalid));
    }
    if (mode === "entry loop") block.predecessors.add(block);
    const call = callAt(16);
    if (mode === "indirect") call.operands.push(reg("input").register);
    if (mode === "variadic") call.callSummary!.variadic = true;
    if (mode === "no layout") delete call.callStorage!.registerVarargs;
    if (mode === "clobbered sp") call.callStorage!.preservedRegisters = [];
    if (mode === "clobbered fp") call.callStorage!.preservedRegisters = ["top"];
    if (mode === "call effect") {
      call.expr = new AssignExpression(mem(base, offset), num(9));
    }
    if (mode === "push" || mode === "bad push") {
      call.exprs = [
        new AssignExpression(
          reg("top"),
          new BinaryOpExpression("-", reg("top"), num(bits / 8)),
        ),
        new AssignExpression(
          mem("top", mode === "push" ? 0 : 40),
          num(call.endAddr),
        ),
        new AssignExpression(reg("cursor"), num(call.callTargetAddr!)),
      ];
    }
    ops.push(call);
    if (mode === "twice") ops.push(callAt(20));
    if (mode === "second call escapes") {
      ops.push(
        assign(
          20,
          reg("input"),
          new BinaryOpExpression("+", reg("top"), num(offset)),
        ),
        callAt(24),
      );
    }
    if (mode === "second call home") {
      const second = callAt(20);
      second.callStorage!.registerVarargs = {
        floating: [],
        sharedPositions: true,
        stackOffset: 48,
      };
      ops.push(second);
    }
    const load = assign(28, reg("out"), mem(base, offset));
    ops.push(load, new IRInstruction(32, 36, IROpcode.Ret));
    const args = mode === "duplicate"
      ? [{ cc: "input" }, { cc: "input" }]
      : [{ cc: mode === "stack argument" ? "stack" : "input" }];
    markPrivateFrame(
      block,
      arch,
      () => ({
        argc: args.length,
        args,
        reflowExactSignature: mode !== "inferred",
      }),
    );
    const snapshots = new ReachingDefsPass(arch).analyze(fn);
    const slots = stackScalars(fn, arch, snapshots);
    const ok = ["stack", "frame", "twice", "push"].includes(mode);
    const label = bits + " " + mode;
    const value = snapshots.get(load.addr)?.mem.get(base + ":" + offset);
    check(
      (value instanceof ConstantExpression &&
        Number(value.constant.value) === 7) === ok,
      label + " reaching value",
    );
    if (mode === "input") {
      check(
        value instanceof RegisterExpression && !!value.register.entry,
        label + " frozen argument",
      );
    }
    check(
      ok || mode === "input"
        ? slots.length === 1 && !!slots[0].acrossCall &&
          slots[0].copy === "invariant"
        : !slots.length,
      label + " promotion",
    );
    new MemoryLiftingPass(arch).apply(fn);
    check(
      ((load.expr as AssignExpression).src instanceof ConstantExpression) ===
        ok,
      label + " forwarding",
    );
    if (mode !== "input") continue;
    check(
      (load.expr as AssignExpression).src instanceof MemoryExpression,
      label + " avoid re-reading clobbered argument",
    );
    const r: [number, number] = [0, 36];
    const name = slots[0].name;
    const sideEffect = new ExprStmtNode(
      r,
      new CallExpr(r, "sink", [new VarRefExpr(r, name)]),
    );
    const ret = new ReturnNode(r, new VarRefExpr(r, name));
    const ast = new FunctionNode(
      r,
      "example",
      { name: "example", parameters: [{ name: "a", type }], returnType: type },
      new BlockNode(r, [
        new VariableDeclNode(r, name, type, new VarRefExpr(r, "a")),
        sideEffect,
        ret,
      ]),
    );
    simplifyIntegerLocals(ast, () => false, slots);
    const arg = (sideEffect.expr as CallExpr).args[0];
    check(
      ast.body.statements.length === 2 &&
        ast.body.statements[0] === sideEffect &&
        [arg, ret.expr].every((e) => {
          const v = e instanceof CastExpr ? e.expr : e;
          return v instanceof VarRefExpr && v.name === "a";
        }),
      label + " retain call exactly once",
    );
  }
}
