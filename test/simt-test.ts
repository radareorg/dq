import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  instructionHasStateBarrier,
  IROpcode,
  RegisterExpression,
  UnaryOpExpression,
  UnknownValueExpression,
} from "../src/ir/IR.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import type { InstructionInfo } from "../src/r2/RadareInterface.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("error");
function check(ok: boolean, name: string) {
  if (!ok) throw Error(name);
  console.log("PASS " + name);
}

// The graph has the edges and bytes. Only aoj supplies execution metadata.
const branch: InstructionInfo = {
  addr: 0x50,
  size: 16,
  bytes: "4709ec00fcffffffffff830300ea0f00",
  type: "cjmp",
  jump: 0x10,
  fail: 0x60,
  opcode: "@p0 bra 0x10",
};
const schedule = {
  raw: 2037,
  stall: 5,
  yield_bit: 1,
  write_barrier: 7,
  read_barrier: 7,
  wait_mask: 0,
  reuse_mask: 0,
};
function lift(
  predicate: string,
  target_predicate?: string,
  changes: Partial<InstructionInfo> = {},
  stale = false,
) {
  const op = { ...branch, ...changes };
  const simt = { predicate, target_predicate, schedule };
  const pipe = new MetadataContext({
    fload: () => "",
    cmd(cmd) {
      if (cmd.startsWith("agfj")) {
        return JSON.stringify([{
          blocks: [{ addr: op.addr, size: op.size, ops: [op] }],
        }]);
      }
      if (cmd.startsWith("aoj") && cmd.endsWith(" @ 0x50")) {
        return JSON.stringify([{
          ...op,
          bytes: stale ? "00".repeat(16) : op.bytes,
          opex: { simt },
        }]);
      }
      return "[]";
    },
  });
  const client = Object.assign(new Radare2Client(pipe), {
    getFunctionAt: () => ({ addr: op.addr, size: 16, name: "kernel" }),
    getRegisterProfile: () => ({
      alias_info: [{ role_str: "PC", reg: "pc" }],
      reg_info: ["pc", "r5", "p0", "p1", "r0"].map((name, i) => ({
        name,
        size: name.startsWith("p") && name !== "pc" ? 1 : 32,
        offset: name === "r0" ? 0 : i * 32,
        type_str: "gpr",
      })),
    }),
  });
  return new IRBuilder(client).buildIRForFunctionAt(op.addr)!.basicBlocks.get(
    op.addr,
  )!.instructions[0];
}
function condition(inst: ReturnType<typeof lift>) {
  if (!(inst.expr instanceof ConditionalEffectExpression)) {
    throw Error("missing branch");
  }
  return inst.expr.condition;
}
const sample = lift("p0", "pt");
const guard = condition(sample);
check(
  guard instanceof RegisterExpression && guard.register.name === "p0" &&
    sample.explicitPredicate === true &&
    sample.opex?.simt?.schedule.raw === schedule.raw,
  "thread predicate and raw schedule survive graph enrichment",
);
const inverse = condition(lift("pt", "!p1", { opcode: "unrelated text" }));
check(
  inverse instanceof UnaryOpExpression &&
    inverse.op === UnaryOperator.LogicalNot &&
    inverse.operand instanceof RegisterExpression &&
    inverse.operand.register.name === "p1",
  "target polarity comes from structured fields",
);
const both = condition(lift("!p0", "p1"));
check(
  both instanceof BinaryOpExpression && both.op === BinaryOperator.LogAnd &&
    both.left instanceof UnaryOpExpression &&
    both.right instanceof RegisterExpression,
  "both execution and target predicates must hold",
);
for (
  const inst of [
    lift("r5", "pt"),
    lift("p0"),
    lift("p0", "pt", { fail: 0x58 }),
    lift("p0", "pt", {}, true),
  ]
) {
  check(
    condition(inst) instanceof UnknownValueExpression,
    "keep unverified branches unknown",
  );
}
check(
  lift("!pt", "pt", { type: "nop", jump: undefined, fail: undefined })
    .opcode === IROpcode.Nop,
  "disabled branch remains a nop",
);
const compare = lift("pt", undefined, {
  type: "cmp",
  opcode: "isetp.ne.u32.and p0, pt, r5, 0xff, pt",
  bytes: "0c720005ff0000007050f00300da0f00",
  jump: undefined,
  fail: undefined,
});
check(
  instructionHasStateBarrier(compare),
  "missing predicate producer semantics block propagation",
);

// SM110 MOV immediate from the ptxas call sample, with varying guard,
// destination and value. The printed opcode does not carry the guard.
function move(predicate: string, bytes: string, stale = false) {
  return lift(predicate, undefined, {
    type: "mov",
    bytes,
    opcode: "mov r5, 0xdead",
    jump: undefined,
    fail: undefined,
  }, stale);
}
const enabled = move("pt", "02780500785634f2000f000000e20f00");
check(
  enabled.expr instanceof AssignExpression &&
    enabled.expr.dst instanceof RegisterExpression &&
    enabled.expr.dst.register.name === "r5" &&
    enabled.expr.src instanceof ConstantExpression &&
    enabled.expr.src.constant.value === 0xf2345678,
  "full-width immediate is read from the encoding",
);
for (const inverted of [false, true]) {
  const inst = inverted
    ? move("!p0", "028805000b000000000f000000e20f00")
    : move("p0", "020805000b000000000f000000e20f00");
  const effect = inst.expr;
  if (!(effect instanceof ConditionalEffectExpression)) {
    throw Error("missing guard");
  }
  const test = effect.condition;
  const input = test instanceof UnaryOpExpression ? test.operand : test;
  check(
    input instanceof RegisterExpression && input.register.name === "p0" &&
      (test instanceof UnaryOpExpression &&
          test.op === UnaryOperator.LogicalNot) === inverted &&
      effect.whenTrue.length === 1 &&
      effect.whenTrue[0] instanceof AssignExpression &&
      effect.whenFalse.length === 0 && !inst.operands.length,
    "guarded definition leaves the inactive path untouched, inverted=" +
      inverted,
  );
}
check(
  move("!pt", "02f805000b000000000f000000e20f00").opcode === IROpcode.Nop &&
    move("pt", "0278ff000b000000000f000000e20f00").opcode === IROpcode.Nop,
  "disabled and discarded writes have no effect",
);
for (
  const bad of [
    move("p1", "020805000b000000000f000000e20f00"),
    move("pt", "027805000b0000000001000000e20f00"),
    move("pt", "027805000b000000000f000000e20f00", true),
    move("pt", "197905000b000000000f000000e20f00"),
    move("pt", "027800000b000000000f000000e20f00"),
  ]
) {
  check(instructionHasStateBarrier(bad), "ambiguous move remains opaque");
}
