import {
  XtensaHardwareLoops,
  xtensaLoop,
} from "../src/semantics/XtensaLoops.ts";
import {
  IRFunction,
  IRInstruction,
  IROpcode,
  RegisterExpression,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import type {
  FunctionCFG,
  InstructionInfo,
} from "../src/r2/RadareInterface.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const op = (
  addr: number,
  bytes: string,
  opcode: string,
  type = "mov",
): InstructionInfo => ({ addr, size: bytes.length / 2, bytes, opcode, type });
const setup = op(0, "769201", "loopnez a2, exit", "cjmp");
const body = op(3, "1b33", "addi.n a3, a3, 1", "add");
const exit = op(5, "1df0", "retw.n", "ret");
const cfg = (ops: InstructionInfo[]): FunctionCFG => ({
  blocks: [{ addr: 0, ops, succs: [] }],
});
const input = cfg([setup, body, exit]);
const original = JSON.stringify(input);
const loops = new XtensaHardwareLoops(input);
assert(
  "split setup, body and continuation without changing r2 CFG",
  JSON.stringify(input) === original && loops.cfg.blocks.length === 3,
);
assert(
  "implicit latch has a backedge and normal exit",
  JSON.stringify(loops.cfg.blocks[1].succs) === "[3,5]",
);
const fn = new IRFunction("sample", 0);
fn.locals.push({
  name: "__xtensa_count_0",
  type: { name: "int32_t", size: 32 } as any,
  addr: 0,
});
loops.prepare(fn);
const initial = new IRInstruction(0, 3, IROpcode.CJmp, []);
const effects = loops.liftSetup(setup, initial)!;
assert(
  "counter has its own unsigned storage and avoids local name collisions",
  fn.locals.at(-1)?.name === "__xtensa_count_0_" &&
    fn.locals.at(-1)?.type.name === "uint32_t",
);
assert(
  "loopnez retains its skip edge",
  effects.length === 2 && initial.jump === 5 && initial.fail === 3,
);
const latch = new IRInstruction(
  3,
  5,
  IROpcode.Add,
  [],
  new RegisterExpression({ name: "sentinel", size: 32 } as any),
);
const prior = latch.expr;
loops.appendLatch(body, latch);
assert(
  "latch preserves the final instruction before decrement and branch",
  latch.exprs?.length === 3 && latch.exprs[0] === prior &&
    latch.hardwareLoopLatch === true && latch.jump === 3 && latch.fail === 5,
);
assert(
  "encoding proves kind, source register and physical target",
  xtensaLoop(setup)?.end === 5 &&
    !xtensaLoop({ ...setup, opcode: "loopgtz a2, exit" }) &&
    !xtensaLoop({ ...setup, opcode: "loopnez a3, exit" }),
);

function unsupported(name: string, input: FunctionCFG): void {
  const recovery = new XtensaHardwareLoops(input);
  recovery.prepare(new IRFunction("sample", 0));
  const inst = new IRInstruction(0, 3, IROpcode.CJmp, []);
  const effects = recovery.liftSetup(input.blocks[0].ops[0], inst);
  assert(
    name,
    effects?.[0] instanceof UnknownEffectExpression && !!inst.unlifted,
  );
}
unsupported("missing body instruction is visible", cfg([setup, exit]));
unsupported(
  "call cannot silently clobber the active loop bank",
  cfg([
    op(0, "769202", "loopnez a2, exit", "cjmp"),
    op(3, "050000", "call0 target", "call"),
    op(6, "1df0", "retw.n", "ret"),
  ]),
);
unsupported(
  "manual loop register access remains opaque",
  cfg([
    setup,
    { ...body, opcode: "rsr.lcount a3" },
    exit,
  ]),
);
unsupported("external entry cannot bypass loop setup", {
  blocks: [
    ...input.blocks,
    { addr: 16, ops: [op(16, "060000", "j 3", "jmp")], succs: [3], jump: 3 },
  ],
});
unsupported(
  "a taken transfer cannot serve as the implicit latch",
  cfg([
    setup,
    { ...body, type: "jmp", opcode: "j exit" },
    exit,
  ]),
);
unsupported(
  "overlapping loops cannot invent independent hardware banks",
  cfg([
    op(0, "769204", "loopnez a2, exit", "cjmp"),
    op(3, "769301", "loopnez a3, exit", "cjmp"),
    op(6, "1b33", "addi.n a3, a3, 1", "add"),
    op(8, "1df0", "retw.n", "ret"),
  ]),
);

const padded: FunctionCFG = {
  blocks: [
    {
      addr: 0,
      ops: [
        op(0, "769207", "loopnez a2, exit", "cjmp"),
        { ...op(3, "160000", "beqz a4, 9", "cjmp"), jump: 9, fail: 6 },
      ],
      succs: [9, 6],
      jump: 9,
      fail: 6,
    },
    { addr: 6, ops: [op(6, "1df0", "retw.n", "ret")], succs: [] },
    { addr: 9, ops: [op(9, "3df0", "nop.n", "nop")], succs: [11], jump: 11 },
    { addr: 11, ops: [op(11, "1df0", "retw.n", "ret")], succs: [] },
  ],
};
const paddingLoops = new XtensaHardwareLoops(padded);
paddingLoops.prepare(new IRFunction("sample", 0));
assert(
  "unreachable alignment padding after an early return does not hide a loop",
  !(paddingLoops.liftSetup(
    padded.blocks[0].ops[0],
    new IRInstruction(0, 3, IROpcode.CJmp, []),
  )?.[0] instanceof UnknownEffectExpression),
);
const missingTarget = structuredClone(padded);
missingTarget.blocks[0].ops[1].jump = 8;
unsupported(
  "a branch into undecoded padding cannot become a recovered loop",
  missingTarget,
);
