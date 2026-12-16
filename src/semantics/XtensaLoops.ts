import type {
  BasicBlockInfo,
  FunctionCFG,
  InstructionInfo,
} from "../r2/RadareInterface.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  ConversionExpression,
  instructionExprs,
  IRConstant,
  IRExpression,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
  UnknownEffectExpression,
} from "../ir/IR.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";

interface HardwareLoop {
  setup: number;
  begin: number;
  end: number;
  source: string;
  kind: "loop" | "loopnez" | "loopgtz";
  latch?: number;
  counter?: IRRegister;
  reason?: string;
}

/** Decode the physical loop bounds even when r2 prints a symbolic target. */
export function xtensaLoop(op: InstructionInfo): HardwareLoop | undefined {
  const match = /^(loop|loopnez|loopgtz)\s+(a\d+),\s*\S+$/i.exec(
    String(op.disasm ?? op.opcode ?? ""),
  );
  if (!match || !/^76[89a][0-9a-f][0-9a-f]{2}$/i.test(op.bytes ?? "")) return;
  const control = parseInt(op.bytes!.slice(2, 4), 16);
  if (
    op.size !== 3 || match[2] !== `a${control & 15}` ||
    match[1] !== ["loop", "loopnez", "loopgtz"][(control >> 4) - 8]
  ) return;
  return {
    setup: op.addr,
    begin: op.addr + 3,
    end: op.addr + 4 + parseInt(op.bytes!.slice(4), 16),
    source: match[2],
    kind: match[1] as HardwareLoop["kind"],
  };
}

const value = (n: number) => new ConstantExpression(new IRConstant(n, 32));
const read = (r: IRRegister) => new RegisterExpression(r);
const branch = (condition: IRExpression, target: number) =>
  new ConditionalEffectExpression(condition, [
    new AssignExpression(read(new IRRegister("pc", 32)), value(target)),
  ]);

/** Supply the implicit sequential backedge before data-flow analysis. */
export class XtensaHardwareLoops {
  readonly cfg: FunctionCFG;
  private setups = new Map<number, HardwareLoop>();
  private latches = new Map<number, HardwareLoop>();

  constructor(cfg: FunctionCFG) {
    const ops = [
      ...new Map(cfg.blocks.flatMap((b) => b.ops).map((op) => [op.addr, op]))
        .values(),
    ]
      .sort((a, b) => a.addr - b.addr);
    const byAddress = new Map(ops.map((op) => [op.addr, op]));
    const loops = ops.map(xtensaLoop).filter((loop): loop is HardwareLoop =>
      !!loop
    );
    const special = ops.some((op) =>
      /\b(?:lbeg|lend|lcount|ps)\b|^(?:rsr|wsr|xsr)(?:\s|$)|^(?:rsil|rf[a-z]*)\b/i
        .test(String(op.disasm ?? op.opcode ?? ""))
    );
    for (const loop of loops) {
      this.setups.set(loop.setup, loop);
      loop.reason = special
        ? "manual loop/status register access"
        : "overlapping loop banks";
      if (
        special ||
        loops.some((other) =>
          other !== loop && other.setup < loop.end && loop.setup < other.end
        )
      ) continue;
      let next = loop.begin;
      const body: InstructionInfo[] = [];
      loop.reason = "incomplete instruction boundaries";
      while (next < loop.end) {
        const op = byAddress.get(next);
        if (!op) {
          // Padding after a terminal transfer is not an executed instruction.
          if (!/^(?:jmp|ret)$/.test(body.at(-1)?.type ?? "")) break;
          const resume = ops.find((candidate) =>
            candidate.addr > next && candidate.addr < loop.end
          );
          if (!resume) break;
          next = resume.addr;
          continue;
        }
        if (![2, 3].includes(op.size ?? 0)) break;
        body.push(op);
        next += op.size!;
      }
      const last = body.at(-1);
      if (next !== loop.end || !last || !byAddress.has(loop.end)) continue;
      loop.reason = "unmodeled transfer or loop-bank clobber";
      if (
        body.some((op) =>
          /^(?:call|ucall|rcall|icall|ujmp|rjmp|ijmp|ill|invalid|unk|unknown|trap|swi)$/
            .test(
              op.type ?? "",
            ) ||
          /^(?:call|loop|waiti|isync)/i.test(
            String(op.disasm ?? op.opcode ?? ""),
          )
        )
      ) continue;
      loop.reason = "control transfer at the sequential latch";
      if (
        /^(?:cjmp|jmp|ujmp|rjmp|ret)$/.test(last.type ?? "") ||
        /^(?:b|j|ret)/i.test(String(last.disasm ?? last.opcode ?? ""))
      ) continue;
      // An entry that bypasses setup would use a different active loop bank.
      const inside = (address: number) =>
        address >= loop.begin && address < loop.end;
      loop.reason = "branch target without decoded instructions";
      if (
        body.some((op) =>
          [op.jump, op.fail].some((target) =>
            typeof target === "number" && inside(target) &&
            !byAddress.has(target)
          )
        )
      ) continue;
      loop.reason = "entry bypasses loop setup";
      const reachesLatch = (target: number): boolean => {
        const pending = [target], visited = new Set<number>();
        while (pending.length) {
          const address = pending.pop()!;
          if (address === loop.setup || visited.has(address)) continue;
          if (address === last.addr) return true;
          visited.add(address);
          const op = byAddress.get(address);
          if (!op) return true;
          if (op.type === "ret") continue;
          if (op.type === "jmp" || op.type === "cjmp") {
            if (op.jump === undefined || !Number.isSafeInteger(op.jump)) {
              return true;
            }
            pending.push(op.jump);
            if (op.type === "cjmp") pending.push(op.fail ?? address + op.size!);
          } else {
            if (
              /^(?:ujmp|rjmp|ijmp|unk|unknown|ill|invalid|trap|swi)$/.test(
                op.type ?? "",
              )
            ) return true;
            pending.push(address + op.size!);
          }
        }
        return false;
      };
      if (
        cfg.blocks.some((block) =>
          [...block.succs, block.jump, block.fail].some((target) =>
            typeof target === "number" && inside(target) &&
            !inside(block.addr) &&
            !block.ops.some((op) => op.addr === loop.setup) &&
            reachesLatch(target)
          )
        )
      ) continue;
      loop.latch = last.addr;
      loop.reason = undefined;
      this.latches.set(last.addr, loop);
    }
    if (!this.latches.size) {
      this.cfg = cfg;
      return;
    }
    const starts = new Set(
      [...this.latches.values()].flatMap((loop) => [loop.begin, loop.end]),
    );
    const blocks: BasicBlockInfo[] = [];
    for (const original of cfg.blocks) {
      let pending: InstructionInfo[] = [];
      const emit = (final: boolean) => {
        if (!pending.length) return;
        const last = pending.at(-1)!;
        const end = last.addr + (last.size ?? 0);
        const setup = this.setups.get(last.addr);
        const latch = this.latches.get(last.addr);
        let jump = final ? original.jump : end;
        let fail = final ? original.fail : undefined;
        let succs = final ? [...original.succs] : [end];
        if (setup?.latch !== undefined) {
          jump = setup.kind === "loop" ? setup.begin : setup.end;
          fail = setup.kind === "loop" ? undefined : setup.begin;
          succs = setup.kind === "loop"
            ? [setup.begin]
            : [setup.end, setup.begin];
        }
        if (latch) {
          jump = latch.begin;
          fail = latch.end;
          succs = [latch.begin, latch.end];
        }
        blocks.push({
          ...original,
          addr: pending[0].addr,
          size: end - pending[0].addr,
          ops: pending,
          jump,
          fail,
          succs,
          switchOp: final ? original.switchOp : undefined,
          rawSwitchOp: final ? original.rawSwitchOp : undefined,
        });
        pending = [];
      };
      for (const op of original.ops) {
        if (starts.has(op.addr)) emit(false);
        pending.push(op);
      }
      emit(true);
    }
    this.cfg = { ...cfg, blocks };
  }

  prepare(fn: IRFunction): void {
    const names = new Set([...fn.args, ...fn.locals].map((v) => v.name));
    for (const loop of this.latches.values()) {
      let name = `__xtensa_count_${loop.setup.toString(16)}`;
      while (names.has(name)) name += "_";
      names.add(name);
      const type = TypeInfo.integer(32, false);
      loop.counter = new IRRegister(name, 32, type);
      loop.counter.temporary = true;
      fn.locals.push({ name, type, addr: loop.setup, synthetic: true });
    }
  }

  liftSetup(
    op: InstructionInfo,
    inst: IRInstruction,
  ): IRExpression[] | undefined {
    const loop = this.setups.get(op.addr);
    if (!loop) return;
    if (!loop.counter) {
      inst.unlifted = ["<xtensa-hardware-loop>"];
      return [
        new UnknownEffectExpression(
          `unsupported Xtensa hardware loop region (${loop.reason})`,
          inst.unlifted,
        ),
      ];
    }
    const counter = read(loop.counter);
    const effects: IRExpression[] = [
      new AssignExpression(
        counter,
        new ConversionExpression(
          "uint32_t",
          read(new IRRegister(loop.source, 32)),
        ),
      ),
    ];
    inst.opcode = loop.kind === "loop" ? IROpcode.Assign : IROpcode.CJmp;
    inst.jump = loop.kind === "loop" ? undefined : loop.end;
    inst.fail = loop.kind === "loop" ? undefined : loop.begin;
    if (loop.kind !== "loop") {
      effects.push(branch(
        new BinaryOpExpression(
          loop.kind === "loopgtz" ? "<=" : "==",
          loop.kind === "loopgtz"
            ? new ConversionExpression("int32_t", counter)
            : counter,
          value(0),
        ),
        loop.end,
      ));
    }
    return effects;
  }

  appendLatch(op: InstructionInfo, inst: IRInstruction): void {
    const loop = this.latches.get(op.addr);
    if (!loop?.counter) return;
    const counter = read(loop.counter);
    const effects = instructionExprs(inst);
    inst.exprs = [
      ...effects,
      new AssignExpression(
        counter,
        new BinaryOpExpression("-", counter, value(1), integerSemantics(32)),
      ),
      branch(new BinaryOpExpression("!=", counter, value(0)), loop.begin),
    ];
    inst.expr = inst.exprs.at(-1);
    inst.opcode = IROpcode.CJmp;
    inst.jump = loop.begin;
    inst.fail = loop.end;
    inst.hardwareLoopLatch = true;
  }
}
