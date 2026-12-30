import { amd64VoidTail, discardedThroughAmd64Calls } from "./Amd64ResultUse.ts";
import { discardedThroughArmReturns } from "./ArmResultUse.ts";
import { armSystemEffect } from "./ArmSystem.ts";
import { extractMnemonic } from "../arch/Instructions.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import type {
  FunctionCFG,
  InstructionInfo,
  Radare2Interface,
} from "../r2/RadareInterface.ts";

type Host =
  & Partial<Pick<Radare2Interface, "getFunctionCFG">>
  & Pick<
    Radare2Interface,
    | "usesArmHardFloat"
    | "getIncomingDirectCallsAt"
    | "getOpsAt"
    | "getFunctionSignature"
    | "getFunctionType"
    | "getFunctionAt"
  >;

// A read, partial write or ambiguous path gives no evidence of a discard.
function overwritten(
  host: Host,
  from: number,
  entry: number,
  result: string,
  arch: ArchModel,
  noFeedback: () => boolean,
): boolean {
  const ops = host.getOpsAt!(from, 10);
  const call = ops[0];
  if (
    !call || call.addr !== from || call.type !== "call" ||
    call.jump !== entry ||
    !call.size || call.delay
  ) return false;
  const matches = (reg: unknown) =>
    typeof reg === "string" && arch.sameRegister(reg, result);
  // Every successor must overwrite before a read. Following a direct
  // call into its prologue is safe only when the overwrite is proven
  // before returning. Do not equate an ABI clobber with a write.
  let budget = 48;
  const visit = (path: typeof ops, next: number, depth: number): boolean => {
    const target = (addr: number) =>
      depth < 6 && budget > 0 &&
      visit(host.getOpsAt!(addr, 12), addr, depth + 1);
    for (const op of path) {
      if (
        --budget < 0 || op.addr !== next || !op.size || op.delay ||
        op.opex?.packet
      ) return false;
      next += op.size;
      const mnemonic = extractMnemonic(op);
      if (mnemonic === "nop" || result === "rax" && mnemonic === "endbr64") {
        continue;
      }
      if (
        result === "rax" && op.type === "call" && op.jump !== undefined &&
        mnemonic === "call"
      ) {
        // A variadic callee can consume AL. Inspect the actual prologue
        // rather than assuming that a call discards the previous result.
        return target(op.jump);
      }
      if (result === "rax" && mnemonic === "push" && op.type === "rpush") {
        const saved = op.opex?.operands?.[0];
        if (
          saved?.type !== "reg" || typeof saved.value !== "string" ||
          matches(saved.value)
        ) return false;
        continue;
      }
      if (
        op.type === "jmp" && op.jump !== undefined &&
        /^(?:jmp|b|b\.w)$/.test(mnemonic)
      ) {
        if (op.jump === from) return noFeedback();
        return target(op.jump);
      }
      if (result === "r0" && op.regs_read && !op.regs_read.some(matches)) {
        if (
          op.type === "cjmp" && op.jump !== undefined &&
          /^b(?:eq|ne|hi|ls|lo|hs|cs|cc|lt|gt|le|ge|mi|pl|vs|vc)(?:\.w)?$/
            .test(mnemonic)
        ) {
          if (!target(op.jump)) return false;
          continue;
        }
        if (!op.cond || op.cond === "al") {
          if (
            op.type === "call" && op.jump !== undefined && mnemonic === "bl"
          ) return target(op.jump);
          if (/^(?:push|tst|cmp)(?:\.w)?$/.test(mnemonic)) continue;
        }
      }
      // Do not skip implicit uses, e.g. x86 multiply, a variadic call's AL
      // or an ARM conditional move which might leave R0 live.
      if (
        !/^(mov|movs|movabs|movzx|movsx|movsxd|lea|ldr|ldrb|ldrh|str|strb|strh|add|adds|sub|subs|and|orr|xor|udiv)(\.w)?$/
          .test(mnemonic) ||
        op.cond && op.cond !== "al" || op.esil?.includes("?{")
      ) return false;
      const operands = op.opex?.operands;
      if (!operands?.length) return false;
      const dest = operands[0];
      if (
        mnemonic === "xor" && result === "rax" &&
        dest.type === "reg" && typeof dest.value === "string" &&
        operands[1]?.type === "reg" && dest.value === operands[1].value &&
        matches(dest.value) && arch.registerWriteDefines(dest.value, result)
      ) return true;
      if (op.regs_read?.some(matches)) return false;
      // EDX can carry the other half of an i386 integer result.
      if (result === "eax") {
        if (
          operands.slice(1).some((o) => matches(o.value)) ||
          matches(dest.value) && dest.rw !== 2
        ) return false;
        const high = (v: unknown) =>
          typeof v === "string" && arch.sameRegister(v, "edx");
        if (
          op.regs_read?.some(high) ||
          operands.some((o) => high(o.value) || high(o.base) || high(o.index))
        ) return false;
      }
      for (const arg of operands) {
        if (matches(arg.base) || matches(arg.index)) return false;
        if (
          arg.type === "reg" && matches(arg.value) && arg.rw !== 2 &&
          !op.regs_write?.includes(String(arg.value))
        ) return false;
      }
      if (
        dest.type === "reg" && typeof dest.value === "string" &&
        matches(dest.value)
      ) {
        return (dest.rw === 2 || !!op.regs_write?.includes(dest.value)) &&
          arch.registerWriteDefines(dest.value, result);
      }
      if (op.esil?.split(",").some(matches)) return false;
    }
    return false;
  };
  return visit(ops.slice(1), from + call.size, 0);
}

// AAPCS-VFP reuses S0 for the first float argument and for results.
// Accept a move into S0 only if it feeds a direct call in this block.
// After a call, allow its result to be saved, never a new result producer.
function localFloatMove(ops: InstructionInfo[], index: number): boolean {
  const op = ops[index];
  const args = op.opex?.operands;
  if (
    extractMnemonic(op) !== "vmov.f32" || op.cond && op.cond !== "al" ||
    args?.length !== 2 || args.some((a) => a.type !== "reg")
  ) return false;
  const direct = (call?: InstructionInfo) =>
    call?.type === "call" &&
    call.jump !== undefined && extractMnemonic(call) === "bl" &&
    (!call.cond || call.cond === "al");
  if (args[1].value === "s0") {
    return args[0].value !== "s0" && direct(ops[index - 1]);
  }
  if (args[0].value !== "s0") return false;
  for (let i = index + 1; i < ops.length; i++) {
    const next = ops[i];
    if (direct(next)) return true;
    if (!/^(?:movs?|adds?|ldr)(?:\.w)?$/.test(extractMnemonic(next))) {
      return false;
    }
  }
  return false;
}

// A caller may discard R0 yet immediately consume S0, D0 or Q0. Require
// straight-line integer code up to a new argument setup or a direct BL.
function floatDiscarded(ops: InstructionInfo[]): boolean {
  let next = ops[0]?.addr;
  for (const op of ops) {
    if (op.addr !== next || !op.size || op.cond && op.cond !== "al") {
      return false;
    }
    next += op.size;
    if (op === ops[0]) continue;
    const mnemonic = extractMnemonic(op);
    if (op.type === "call" && mnemonic === "bl" && op.jump !== undefined) {
      return true;
    }
    if (
      mnemonic === "vmov.f32" && op.opex?.operands?.[0]?.value === "s0" &&
      op.regs_read && !op.regs_read.some((r) => /^(?:s|d|q)0$/.test(r))
    ) return true;
    if (!/^(?:movs?|adds?|ldr[bh]?|str[bh]?)(?:\.w)?$/.test(mnemonic)) {
      return false;
    }
  }
  return false;
}

// A forwarded float can survive a call even if no instruction explicitly
// produces it. Require a second path back to the caller without touching
// the float result lanes, including inside any direct integer leaf.
function integerExit(cfg: FunctionCFG, entry: number, host: Host): boolean {
  const blocks = new Map(cfg.blocks.map((b) => [b.addr, b]));
  const seen = new Set<number>();
  const pending = [entry];
  const touches = (op: InstructionInfo) =>
    /\b[sqd]0\b/.test(op.opcode ?? "") ||
    [...op.regs_read ?? [], ...op.regs_write ?? []].some((r) =>
      /^[sdq]0$/.test(r)
    );
  let budget = 4;
  paths: while (pending.length) {
    const addr = pending.pop()!;
    if (seen.has(addr)) continue;
    seen.add(addr);
    const block = blocks.get(addr);
    if (!block) return false;
    for (const op of block.ops) {
      if (touches(op)) continue paths;
      if (op.type !== "call") continue;
      if (op.jump === undefined || !host.getFunctionCFG || --budget < 0) {
        return false;
      }
      let leaf: FunctionCFG;
      try {
        leaf = host.getFunctionCFG(op.jump);
      } catch {
        // The optional callee may not have been analyzed yet.
        continue paths;
      }
      // Raw agfj blocks expose jump/fail before CFG normalization.
      const addresses = new Set(leaf.blocks.map((b) => b.addr));
      if (
        !addresses.has(op.jump) ||
        !leaf.blocks.some((b) => b.ops.at(-1)?.type === "ret") ||
        leaf.blocks.some((b) =>
          b.ops.at(-1)?.type !== "ret" && (
              b.jump === undefined || !addresses.has(b.jump) ||
              b.ops.at(-1)?.type === "cjmp" &&
                (b.fail === undefined || !addresses.has(b.fail))
            ) ||
          b.ops.some((o) =>
            !o.type || /call|ill|null|swi|trap/.test(o.type) ||
            touches(o) || extractMnemonic(o).startsWith("v")
          )
        )
      ) continue paths;
    }
    if (block.ops.at(-1)?.type === "ret") return true;
    pending.push(...block.succs);
  }
  return false;
}

// An indirect initializer may set a completion flag after calling a
// callback. Only recognize an immediate store through a callee-saved
// base followed by a return. A callback alone could forward its result.
function armCallbackStore(ops: InstructionInfo[], index: number) {
  const [call, set, store, ret] = ops.slice(index);
  if (
    index + 4 !== ops.length || call.type !== "rcall" ||
    extractMnemonic(call) !== "blx" ||
    call.opex?.operands?.[0]?.type !== "reg" ||
    !/^movs?$/.test(extractMnemonic(set)) ||
    !/^str[bh]?$/.test(extractMnemonic(store)) ||
    store.type !== "store" || ret.type !== "ret" ||
    [call, set, store, ret].some((op) =>
      op.cond && op.cond !== "al" || op.opex?.packet || op.delay
    ) ||
    [set, store, ret].some((op) =>
      !op.regs_read || !op.regs_write ||
      op.regs_read.includes("r0") || op.regs_write.includes("r0")
    )
  ) return false;
  const value = set.opex?.operands, dst = store.opex?.operands;
  return value?.length === 2 && value[0].type === "reg" &&
    value[1].type === "imm" && dst?.length === 2 &&
    dst[0].type === "reg" && dst[0].value === value[0].value &&
    dst[1].type === "mem" && !dst[1].index &&
    /^(?:r[4-9]|r1[01]|sb|sl|fp)$/.test(dst[1].base ?? "") &&
    dst[1].base !== value[0].value;
}

// A discarded return at one call site is common even for non-void functions.
// Require additional evidence at the callee: a path that leaves the result
// unassigned or uses it as a branch predicate, with only incidental call
// clobbers on other paths. An explicit scalar producer blocks this inference.
export function discardedResult(
  cfg: FunctionCFG,
  entry: number,
  result: string,
  arch: ArchModel,
  host: Host,
  noArguments = false,
  notes?: string[],
): boolean {
  if (
    !host.getIncomingDirectCallsAt || !host.getOpsAt ||
    !["rax", "eax", "r0"].includes(result)
  ) return false;
  // For i386 require a full-width predicate load on every return path.
  // An untouched register or a forwarded call alone is ambiguous.
  const i386 = result === "eax";
  const pending: Array<{ addr: number; tested: boolean }> = [];
  const blocks = new Map(cfg.blocks.map((b) => [b.addr, b]));
  const parents = new Map<number, number[]>();
  const matches = (reg: unknown) =>
    typeof reg === "string" && arch.sameRegister(reg, result);
  let effects = false;
  let floatMoves = false, voidTail = false;
  for (const block of cfg.blocks) {
    if (!block.succs.length) {
      const last = block.ops.at(-1);
      if (last?.type === "ret") {
        pending.push({ addr: block.addr, tested: false });
      } else if (
        result === "rax" && last?.type === "jmp" &&
        extractMnemonic(last) === "jmp" &&
        last.jump !== undefined && !blocks.has(last.jump) &&
        amd64VoidTail(host, last.jump)
      ) {
        voidTail = true;
      } else if (
        last?.type !== "call" || last.jump === undefined ||
        !host.getFunctionSignature?.(last.jump)?.noreturn
      ) {
        // A missing successor is not itself proof of a non-returning call.
        return false;
      }
    }
    for (const [index, op] of block.ops.entries()) {
      if (result === "r0" && /\b[sqd]0\b/.test(op.opcode ?? "")) {
        if (!localFloatMove(block.ops, index)) return false;
        floatMoves = true;
      }
      if (
        op.type === "call" || op.type === "store" ||
        op.opex?.operands?.some((o) => o.type === "mem" && o.rw === 2)
      ) effects = true;
      if (
        !op.type || op.type === "ill" || op.type === "trap" ||
        op.type === "null" &&
          !/^(?:endbr32|endbr64|nop)$/.test(extractMnemonic(op)) &&
          !(result === "r0" && armSystemEffect(op)) ||
        i386 && /^f/.test(extractMnemonic(op)) ||
        op.type?.includes("swi") ||
        /\b(?:[xyz]mm0|st0)\b/.test(op.opcode ?? "")
      ) return false;
    }
    for (const succ of block.succs) {
      if (!blocks.has(succ)) return false;
      if (!parents.has(succ)) parents.set(succ, []);
      parents.get(succ)!.push(block.addr);
    }
  }
  if (!effects || !pending.length) return false;
  // Only the nonzero edge may return to the predicate. A search loop
  // that exits with a non-null pointer could be returning that pointer.
  const reaches = (from: number, to: number) => {
    const work = [from];
    const visited = new Set<number>();
    while (work.length) {
      const current = work.pop()!;
      if (current === to) return true;
      if (visited.has(current)) continue;
      visited.add(current);
      for (const next of blocks.get(current)!.succs) work.push(next);
    }
    return false;
  };
  const seen = new Set<string>();
  let incidental = false;
  let unassigned = false, storedStep = false, callbackStore = false;
  paths: while (pending.length) {
    const path = pending.pop()!;
    const addr = path.addr;
    let tested = path.tested;
    const key = addr + "/" + tested;
    if (seen.has(key)) continue;
    seen.add(key);
    const block = blocks.get(addr)!;
    for (let i = block.ops.length - 1; i >= 0; i--) {
      const op = block.ops[i];
      if (op.type === "call") {
        if (i386) return false;
        incidental ||= tested;
        continue paths;
      }
      if (
        result === "r0" && op.type === "rcall" && !block.succs.length &&
        armCallbackStore(block.ops, i)
      ) {
        callbackStore = true;
        continue paths;
      }
      if (op.type?.includes("call")) return false;
      const operands = op.opex?.operands ?? [];
      // Thumb CBZ/CBNZ includes the comparison in the branch itself.
      // Keep requiring a real producer and a discard at every caller.
      if (
        result === "r0" && op.type === "cjmp" &&
        /^(cbz|cbnz)$/.test(extractMnemonic(op)) &&
        operands[0]?.type === "reg" && operands[0].value === result &&
        op.jump !== undefined && block.succs.length === 2 &&
        block.succs.includes(op.jump) &&
        block.ops[i - 1]?.type === "call"
      ) {
        tested = true;
        continue;
      }
      if (op.type === "cmp" || op.type === "acmp") {
        if (block.ops[i + 1]?.type !== "cjmp") continue;
        if (i386) {
          // A loaded pointer returned after a null check is a common
          // result. Only accept a whole-register loop predicate here.
          const branch = block.ops[i + 1];
          const mnemonic = extractMnemonic(branch);
          const other = block.succs.find((s) => s !== branch.jump);
          if (
            extractMnemonic(op) === "test" && operands.length === 2 &&
            operands.every((o) => o.type === "reg" && o.value === result) &&
            block.succs.length === 2 && branch.jump !== undefined &&
            block.succs.includes(branch.jump) && other !== undefined &&
            (/^jn(e|z)$/.test(mnemonic) && reaches(branch.jump, addr) &&
                !reaches(other, addr) ||
              /^j(e|z)$/.test(mnemonic) && reaches(other, addr) &&
                !reaches(branch.jump, addr))
          ) {
            tested = true;
          }
        } else if (operands.some((o) => o.type === "reg" && matches(o.value))) {
          tested = true;
        } else if (result === "r0") {
          // A copy immediately following BL may feed the predicate.
          const copy = block.ops[i - 1], args = copy?.opex?.operands;
          if (
            block.ops[i - 2]?.type === "call" && copy.type === "mov" &&
            (!copy.cond || copy.cond === "al") &&
            /^mov(?:\.w)?$/.test(extractMnemonic(copy)) &&
            args?.length === 2 && args[0].type === "reg" &&
            args[1].type === "reg" && args[1].value === "r0" &&
            operands.some((o) => o.type === "reg" && o.value === args[0].value)
          ) tested = true;
        }
        continue;
      }
      if (
        op.regs_write?.some(matches) ||
        operands.some((o) =>
          o.type === "reg" && matches(o.value) &&
          (o.rw === 2 || o.rw === 3 ||
            o.rw == null && !op.regs_read?.some(matches) && op.type !== "store")
        ) ||
        op.esil?.split(",").some((t, i, ts) =>
          matches(t) && /^(?:[-+*^|&]|<<|>>)?=$/.test(ts[i + 1])
        )
      ) {
        // An in-place pointer advance can leave RAX at the epilogue.
        // Require the updated value to be committed to memory, a loop
        // back edge and another exit with no result definition at all.
        const store = block.ops[i + 1], to = store?.opex?.operands;
        if (
          result === "rax" && /^(?:add|sub)$/.test(extractMnemonic(op)) &&
          operands[0]?.value === "rax" && operands[1]?.type === "imm" &&
          operands[1].value === 1 && extractMnemonic(store) === "mov" &&
          to?.[0]?.type === "mem" && to[0].size === 8 && to[0].rw === 2 &&
          to[1]?.value === "rax" && to[1].rw === 1 &&
          !matches(to[0].base) && !matches(to[0].index) &&
          block.succs.length === 2 && block.succs.some((s) => reaches(s, addr))
        ) {
          storedStep = true;
          continue paths;
        }
        if (
          !tested || !["mov", "load"].includes(op.type ?? "") ||
          operands[1]?.type !== "mem" ||
          i386 && (operands[0]?.value !== result || operands[0]?.rw !== 2)
        ) return false;
        incidental = true;
        continue paths;
      }
    }
    if (addr === entry) {
      if (i386) return false;
      unassigned = true;
      incidental = true;
    } else if (!parents.has(addr)) return false;
    for (const pred of parents.get(addr) ?? []) {
      pending.push({ addr: pred, tested });
    }
  }
  if (!incidental || (storedStep || callbackStore || voidTail) && !unassigned) {
    return false;
  }
  const callers = host.getIncomingDirectCallsAt(entry, true);
  if (
    floatMoves &&
    (!host.usesArmHardFloat?.() || !integerExit(cfg, entry, host) ||
      !callers.every((from) => floatDiscarded(host.getOpsAt!(from, 10))))
  ) return false;
  // Follow every path on which a result could feed the next invocation.
  // A nested call can consume R0 even without an explicit register read.
  const noFeedback = () => {
    if (!noArguments || result !== "r0") return false;
    const visited = new Set<number>();
    const live = [entry];
    paths: while (live.length) {
      const addr = live.pop()!;
      if (visited.has(addr)) continue;
      visited.add(addr);
      const block = blocks.get(addr);
      if (!block) return false;
      for (const op of block.ops) {
        if (!op.regs_read || op.regs_read.some(matches)) return false;
        if (op.type === "call" && op.jump !== undefined) {
          const sig = host.getFunctionSignature?.(op.jump);
          if (sig?.argc !== 0 || sig.args?.length) return false;
          continue paths;
        }
        if (op.type?.includes("call")) return false;
        if (
          op.regs_write?.some(matches) && (!op.cond || op.cond === "al") &&
          /^(mov|movs|ldr|ldrb|ldrh)(\.w)?$/.test(extractMnemonic(op))
        ) continue paths;
      }
      live.push(...block.succs);
    }
    return true;
  };
  const discarded = callers.length > 0 &&
    callers.every((from) =>
      overwritten(host, from, entry, result, arch, noFeedback) ||
      result === "rax" && discardedThroughAmd64Calls(host, from, entry) ||
      result === "r0" && discardedThroughArmReturns(host, from, entry)
    );
  if (discarded && storedStep) {
    notes?.push("RAX is undefined on a path that skips the loop");
  }
  if (discarded && voidTail) {
    notes?.push("RAX is undefined as a result on an early return");
  }
  if (discarded && callbackStore) {
    notes?.push("R0 is undefined as a result on an early return");
  }
  return discarded;
}
