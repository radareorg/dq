import { extractMnemonic } from "../arch/Instructions.ts";
import type {
  AnalyzedBlockInfo,
  DecodedOperand,
} from "../r2/RadareInterface.ts";

// SysV AMD64, glibc. Track only a candidate function address, stack
// addresses, and stores relevant to the disposition. Keep paths separate
// so one path's flags can never describe another path's handler.
export const glibcAmd64Action = { flagsOffset: 136, sigInfo: 4 } as const;
type Value = number | "handler" | "flags";
const preserved = new Set(["rbx", "rbp", "r12", "r13", "r14", "r15", "rsp"]);
function reg(op?: DecodedOperand) {
  return op?.type === "reg" && op.size === 8 && typeof op.value === "string"
    ? op.value
    : undefined;
}

export function installsSignalHandler(
  blocks: AnalyzedBlockInfo[],
  target: number,
  registration: number,
  action: boolean,
) {
  const byAddr = new Map(blocks.map((b) => [b.addr, b]));
  const successors = new Set(blocks.flatMap((b) => b.succs ?? []));
  const pending = blocks.filter((b) => !successors.has(b.addr)).map((b) => ({
    addr: b.addr,
    regs: new Map<string, Value>([["rsp", 0]]),
    slots: new Map<number, Value>(),
  }));
  const visited = new Set<string>();
  while (pending.length && visited.size < 192) {
    const { addr, regs, slots } = pending.pop()!;
    const block = byAddr.get(addr);
    if (!block?.ops?.length || block.switch_op || block.switchop) continue;
    const key = JSON.stringify([addr, [...regs], [...slots]]);
    if (visited.has(key)) continue;
    visited.add(key);
    const memory = (op?: DecodedOperand) => {
      if (op?.type !== "mem" || !op.base || op.index || op.segment) return;
      const base = regs.get(op.base);
      if (typeof base === "number") return base + (op.disp ?? 0);
    };
    let valid = true;
    for (const op of block.ops) {
      const mnemonic = extractMnemonic(op);
      const [dst, src] = op.opex?.operands ?? [];
      if (op.type === "call") {
        const arg = regs.get("rsi");
        if (
          op.jump === registration &&
          (action
            ? typeof arg === "number" && slots.get(arg) === "handler" &&
              slots.get(arg + glibcAmd64Action.flagsOffset) === "flags"
            : arg === "handler")
        ) return true;
        // A call may overwrite a passed stack object, including oldact.
        if (
          ["rdi", "rsi", "rdx", "rcx", "r8", "r9"].some((r) =>
            typeof regs.get(r) === "number"
          )
        ) slots.clear();
        for (const r of regs.keys()) if (!preserved.has(r)) regs.delete(r);
        continue;
      }
      if (
        ["cjmp", "jmp", "cmp", "acmp", "nop"].includes(op.type ?? "") ||
        mnemonic === "endbr64"
      ) continue;
      if (
        mnemonic === "pop" && reg(dst) && reg(dst) !== "rsp" &&
        typeof regs.get("rsp") === "number"
      ) {
        regs.delete(reg(dst)!);
        regs.set("rsp", Number(regs.get("rsp")) + 8);
        slots.clear();
        continue;
      }
      if (
        mnemonic === "push" && dst?.size === 8 &&
        typeof regs.get("rsp") === "number"
      ) {
        regs.set("rsp", Number(regs.get("rsp")) - 8);
        slots.clear();
        continue;
      }
      if (
        !dst || !src ||
        !["mov", "lea", "cmov", "add", "sub", "xor", "and", "or"].includes(
          op.type ?? "",
        )
      ) {
        valid = false;
        break;
      }
      const source = reg(src), dest = reg(dst);
      const value = source ? regs.get(source) : undefined;
      if (dst.type === "mem") {
        const off = memory(dst);
        if (off === undefined || typeof dst.size !== "number") {
          slots.clear();
          continue;
        }
        for (const [at, v] of slots) {
          if (off < at + (v === "flags" ? 4 : 8) && at < off + dst.size) {
            slots.delete(at);
          }
        }
        if (mnemonic === "mov") {
          if (dst.size === 8 && value === "handler") slots.set(off, "handler");
          // sa_handler is followed by the 128-byte sigset_t. SA_SIGINFO
          // selects a different callback, with two more arguments.
          if (
            dst.size === 4 && src.type === "imm" &&
            typeof src.value === "number" &&
            !(src.value & glibcAmd64Action.sigInfo)
          ) slots.set(off, "flags");
        }
        continue;
      }
      if (dst.type !== "reg" || typeof dst.value !== "string") {
        valid = false;
        break;
      }
      const name = dst.value.replace(/^e([abcd]x|[sb]p|[sd]i)$/, "r$1").replace(
        /^(r\d+)[dwb]$/,
        "$1",
      );
      const old = regs.get(name);
      regs.delete(name);
      if (!dest) {
        if (dst.size !== 4 && !/^xmm\d+$/.test(name)) {
          valid = false;
          break;
        }
        continue;
      }
      if (mnemonic === "lea") {
        const location = memory(src);
        if (src.base === "rip" && !src.index && op.ptr === target) {
          regs.set(dest, "handler");
        } else if (location !== undefined) regs.set(dest, location);
      } else if (mnemonic === "mov" && value !== undefined) {
        regs.set(dest, value);
      } else if (
        op.type === "cmov" && (value === "handler" || old === "handler")
      ) regs.set(dest, "handler");
      else if (
        (mnemonic === "sub" || mnemonic === "add") && typeof old === "number" &&
        src.type === "imm" && typeof src.value === "number"
      ) {
        regs.set(dest, old + (mnemonic === "sub" ? -1 : 1) * src.value);
      }
    }
    if (valid) {
      for (const next of block.succs ?? []) {
        pending.push({
          addr: next,
          regs: new Map(regs),
          slots: new Map(slots),
        });
      }
    }
  }
  return false;
}
