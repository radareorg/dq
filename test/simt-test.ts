import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import {
  BinaryOpExpression,
  ConditionalEffectExpression,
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
      reg_info: ["pc", "r5", "p0", "p1"].map((name, i) => ({
        name,
        size: i < 2 ? 32 : 1,
        offset: i * 32,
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
