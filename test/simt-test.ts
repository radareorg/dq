import { CallExpr, ExprStmtNode, IfNode } from "../src/ast/HighLevelAST.ts";
import { mapperFor } from "./fixtures/instruction-mapper.ts";
import { ReachingDefsPass } from "../src/passes/ReachingDefsPass.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  instructionHasStateBarrier,
  IRFunction,
  IROpcode,
  RegisterExpression,
  UnaryOpExpression,
  UnimplementedExpression,
  UnknownValueExpression,
} from "../src/ir/IR.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import type {
  DecodedOperandDetails,
  InstructionInfo,
} from "../src/r2/RadareInterface.ts";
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
type Simt = NonNullable<DecodedOperandDetails["simt"]>;
function lift(
  facts: Omit<Simt, "schedule">,
  changes: Partial<InstructionInfo> = {},
  stale = false,
) {
  const op = { ...branch, ...changes };
  const simt = { ...facts, schedule };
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
      reg_info: ["pc", "r5", "p0", "p1", "r0", "r2"].map((name, i) => ({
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
    throw Error("missing conditional effect");
  }
  return inst.expr.condition;
}
const direct = { predicate: "p0", target_predicate: "pt" };
const sample = lift(direct);
const guard = condition(sample);
check(
  guard instanceof RegisterExpression && guard.register.name === "p0" &&
    sample.explicitPredicate === true &&
    sample.opex?.simt?.schedule.raw === schedule.raw,
  "thread predicate and raw schedule survive graph enrichment",
);
const inverse = condition(
  lift({ predicate: "pt", target_predicate: "!p1" }, {
    opcode: "unrelated text",
  }),
);
check(
  inverse instanceof UnaryOpExpression &&
    inverse.op === UnaryOperator.LogicalNot &&
    inverse.operand instanceof RegisterExpression &&
    inverse.operand.register.name === "p1",
  "target polarity comes from structured fields",
);
const both = condition(lift({ predicate: "!p0", target_predicate: "p1" }));
check(
  both instanceof BinaryOpExpression && both.op === BinaryOperator.LogAnd &&
    both.left instanceof UnaryOpExpression &&
    both.right instanceof RegisterExpression,
  "both execution and target predicates must hold",
);
for (
  const inst of [
    lift({ ...direct, predicate: "r5" }),
    lift({ predicate: "p0" }),
    lift(direct, { fail: 0x58 }),
    lift(direct, {}, true),
  ]
) {
  check(
    condition(inst) instanceof UnknownValueExpression,
    "keep unverified branches unknown",
  );
}
check(
  lift({ ...direct, predicate: "!pt" }, {
    type: "nop",
    jump: undefined,
    fail: undefined,
  })
    .opcode === IROpcode.Nop,
  "disabled branch remains a nop",
);
// ptxas 13.3 sm_110 backward branch sample. Only the producer carries
// the comparison. A later write must not change the earlier guard.
function compare(bytes = "0c720005ff0000007050f00300da0f00", predicate = "pt") {
  return lift({ predicate }, {
    type: "cmp",
    opcode: "isetp.ne.u32.and p0, pt, r5, 0xff, pt",
    bytes,
    jump: undefined,
    fail: undefined,
  });
}
const producer = compare();
const assignment = producer.expr;
check(
  producer.opcode === IROpcode.Assign && !producer.setsFlags &&
    assignment instanceof AssignExpression &&
    assignment.dst instanceof RegisterExpression &&
    assignment.dst.register.name === "p0" &&
    assignment.dst.register.size === 1 &&
    assignment.src instanceof BinaryOpExpression &&
    assignment.src.op === BinaryOperator.Ne &&
    assignment.src.left instanceof RegisterExpression &&
    assignment.src.left.register.name === "r5" &&
    assignment.src.left.register.size === 32 &&
    assignment.src.right instanceof ConstantExpression &&
    assignment.src.right.constant.value === 255 &&
    assignment.src.right.constant.size === 32,
  "ISETP compares a full word and writes a single predicate",
);
const guarded = compare("0c120005ff0000007050f00300da0f00", "p1");
check(
  guarded.expr instanceof ConditionalEffectExpression &&
    guarded.expr.whenTrue[0] instanceof AssignExpression &&
    !guarded.expr.whenFalse.length &&
    !guarded.operands.length,
  "inactive comparisons preserve the old predicate",
);
for (
  const bad of [
    compare("0c720005ff0000007050700300da0f00"),
    compare("0c720005ff0000007020f00300da0f00"),
    compare("0c720005ff0000007050f20300da0f00"),
    compare("0c720000ff0000007050f00300da0f00"),
    compare("0c120005ff0000007050f00300da0f00"),
  ]
) check(instructionHasStateBarrier(bad), "unverified comparison stays opaque");
{
  const fn = new IRFunction("test", 0x40);
  producer.addr = 0x40;
  producer.endAddr = 0x50;
  const later = compare("0c720005010000007050f00300da0f00");
  later.addr = 0x60;
  later.endAddr = 0x70;
  const next = lift(direct);
  next.addr = 0x70;
  next.endAddr = 0x80;
  const first = fn.createBlock(0x40);
  const second = fn.createBlock(0x60);
  first.instructions.push(producer, sample);
  second.instructions.push(later, next);
  first.successors.add(second);
  second.predecessors.add(first);
  const snapshots = new ReachingDefsPass(ArchModel.fromRegisterProfile({
    reg_info: [{ name: "p0", size: 1, offset: 64 }, {
      name: "r5",
      size: 32,
      offset: 0,
    }],
  })).analyze(fn);
  function threshold(at: number) {
    const saved = snapshots.get(at)?.regs.get("p0");
    const test =
      saved instanceof BinaryOpExpression && saved.op === BinaryOperator.And &&
        saved.right instanceof ConstantExpression &&
        saved.right.constant.value === 1
        ? saved.left
        : saved;
    if (
      test instanceof BinaryOpExpression && test.op === BinaryOperator.Ne &&
      test.right instanceof ConstantExpression
    ) return test.right.constant.value;
  }
  check(
    threshold(sample.addr) === 255 && threshold(next.addr) === 1,
    "a branch sees its own reaching predicate before and after overwrite",
  );
}

// SM110 MOV immediate from the ptxas call sample, with varying guard,
// destination and value. The printed opcode does not carry the guard.
function move(predicate: string, bytes: string, stale = false) {
  return lift({ predicate }, {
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

const stg = "86090002040000002419100c00e21f00";
function access(
  predicate: string,
  type: "load" | "store",
  bytes: string,
  space: string,
  uniform?: Simt["uniform"],
) {
  return lift(
    { predicate, space, uniform },
    { type, bytes, opcode: "unrelated text", jump: undefined, fail: undefined },
  );
}
const store = access("p0", "store", stg, "global", { reg: "ur36", rw: 1 });
check(
  store.opex?.simt?.uniform?.reg === "ur36",
  "guarded store retains uniform input",
);
for (
  const inst of [
    store,
    access("p0", "load", "81090002040000002419100c00e21f00", "global"),
    access("p0", "load", "820b02ff00e00000000a000000640e00", "constant"),
    access("p0", "store", "87090002040000002419100c00e21f00", "local"),
  ]
) {
  const effect = inst.expr;
  check(
    instructionHasStateBarrier(inst) &&
      effect instanceof ConditionalEffectExpression &&
      effect.condition instanceof RegisterExpression &&
      effect.condition.register.name === "p0" &&
      effect.whenTrue.length === 1 &&
      effect.whenTrue[0] instanceof UnimplementedExpression &&
      !effect.whenFalse.length,
    "only the active path executes the opaque access",
  );
}
check(
  condition(access("!p0", "store", "8689" + stg.slice(4), "global")) instanceof
      UnaryOpExpression &&
    access("!pt", "store", "86f9" + stg.slice(4), "global").opcode ===
      IROpcode.Nop,
  "inverted and disabled accesses respect polarity",
);
for (
  const bad of [
    access("!pt", "store", stg, "global"),
    access("p0", "store", stg, "local"),
    access("p0", "load", "ac0724ff006b0000000a0008006c0e00", "constant", {
      reg: "ur36",
      rw: 2,
    }),
  ]
) {
  check(
    bad.expr instanceof UnimplementedExpression,
    "keep conflicting or uniform writes opaque",
  );
}

const callOp = {
  bytes: "44092400000000000000c00300ea0f00",
  type: "ccall",
  opcode: "call 0xf0",
  jump: 0xf0,
};
const callArch = ArchModel.fromRegisterProfile({
  reg_info: [{ name: "p0", size: 1, offset: 64 }, {
    name: "r2",
    size: 32,
    offset: 0,
  }],
});
for (const type of ["ccall", "rcall", "uccall"]) {
  const call = lift(
    direct,
    type === "ccall" ? callOp : {
      type,
      bytes: "4403dc02fcffffffffffc30300ea3f00",
      opcode: "call r2",
      jump: undefined,
      fail: type === "rcall" ? undefined : 0x60,
    },
  );
  const mapped = mapperFor(callArch, [call]).mapInstruction(call);
  check(
    call.conditionalCall instanceof RegisterExpression &&
      mapped instanceof IfNode && mapped.condition.toString() === "p0" &&
      mapped.thenBlock.statements.length === 1 && !mapped.elseBlock &&
      mapped.thenBlock.statements[0] instanceof ExprStmtNode &&
      mapped.thenBlock.statements[0].expr instanceof CallExpr,
    type +
      " executes once on participating lanes and falls through on skipped lanes",
  );
}
for (const type of ["ccall", "rcall", "uccall"]) {
  const call = lift({ predicate: "p0" }, { ...callOp, type });
  const guard = call.conditionalCall;
  const mapped = mapperFor(callArch, [call]).mapInstruction(call);
  check(
    guard instanceof UnknownValueExpression && guard.addr === call.addr &&
      mapped instanceof IfNode && mapped.thenBlock.statements.length === 1,
    type + " keeps a missing predicate explicit from lifting through mapping",
  );
}
check(
  !lift({ predicate: "pt", target_predicate: "pt" }, {
    ...callOp,
    type: "call",
    bytes: "44792400000000000000c00300ea0f00",
    fail: undefined,
  }).conditionalCall,
  "always enabled call remains unconditional",
);

for (const type of ["trap", "ctrap"]) {
  const exit = lift({ predicate: "p0" }, {
    type,
    bytes: "4d090000000000000000800300ea0f00",
    opcode: "exit",
    jump: undefined,
    fail: type === "trap" ? undefined : 0x60,
  });
  const effect = exit.expr;
  check(
    instructionHasStateBarrier(exit) &&
      effect instanceof ConditionalEffectExpression &&
      effect.condition instanceof RegisterExpression &&
      effect.condition.register.name === "p0" &&
      effect.whenTrue[0] instanceof UnimplementedExpression &&
      !effect.whenFalse.length,
    type + " preserves an opaque exit only on participating lanes",
  );
}

{
  // Deliberately conflicting scalar effects cannot erase thread guards.
  const esil = "5,r2,=";
  const call = lift(direct, { ...callOp, esil });
  check(
    call.conditionalCall instanceof RegisterExpression && !call.expr,
    "scalar ESIL cannot bypass a guarded call",
  );
  const load = lift({ predicate: "p0", space: "global" }, {
    type: "load",
    bytes: "81090002040000002419100c00e21f00",
    jump: undefined,
    fail: undefined,
    esil,
  });
  check(
    instructionHasStateBarrier(load) &&
      load.expr instanceof ConditionalEffectExpression,
    "unverified device memory remains guarded and opaque",
  );
  for (const opcode of ["bar.sync", "vote", "shfl"]) {
    const unknown = lift({ predicate: "p0" }, {
      type: "unk",
      opcode,
      bytes: "00".repeat(16),
      jump: undefined,
      fail: undefined,
      esil,
    });
    check(
      instructionHasStateBarrier(unknown),
      opcode + " text alone cannot establish lane participation",
    );
  }
}
