import type { FunctionCFG } from "../r2/RadareInterface.ts";
import { goSymbolName } from "./GoTypes.ts";

/** Compiler panic helpers never return, even when agfj supplies a fallthrough. */
export function isGoPanicHelper(raw: string): boolean {
  const name = goSymbolName(raw).replace(/\.abi(?:0|internal)$/i, "");
  return /^runtime\.(?:panicBounds|panicIndexU?|panicSlice(?:AlenU?|AcapU?|BU?|CU?|3AlenU?|3AcapU?|3BU?|3CU?|Convert)|panicdivide|panicoverflow|panicshift|panicmem|gopanic)$/
    .test(name);
}

/** Repair runtime termination before recognizing retries or inferring arguments. */
export function recoverGoControlFlow(
  cfg: FunctionCFG,
  entry: number,
  functionAt: (addr: number) => GoFunctionFact | undefined,
): FunctionCFG {
  cfg = {
    ...cfg,
    blocks: cfg.blocks.map((block) => {
      const end = block.ops.findIndex((op) =>
        /^(?:bl|call)\b/.test(op.opcode ?? "") &&
        typeof op.jump === "number" &&
        isGoPanicHelper(functionAt(op.jump)?.name ?? "")
      );
      return end < 0 ? block : {
        ...block,
        ops: block.ops.slice(0, end + 1),
        succs: [],
        jump: undefined,
        fail: undefined,
        edgeProvenance: [],
      };
    }),
  };
  return recoverGoStackSplit(cfg, entry, functionAt);
}

export interface GoFunctionFact {
  addr: number;
  name: string;
  file?: string;
  line?: number;
  abi?: "abi0";
}

/** ABIInternal integer registers. ABI0 entry points use stack arguments instead. */
export function goRegisterConvention(
  arch: string,
  bits: number,
): { ret: string; args: string[] } | undefined {
  if (bits !== 64) return undefined;
  if (arch === "arm" || arch === "arm64") {
    return {
      ret: "x0",
      args: Array.from({ length: 16 }, (_, i) => `x${i}`),
    };
  }
  if (arch === "x86") {
    return {
      ret: "rax",
      args: ["rax", "rbx", "rcx", "rdi", "rsi", "r8", "r9", "r10", "r11"],
    };
  }
  return undefined;
}

/** Only established runtime machine-word prototypes; aggregate layouts remain explicit. */
export function goRuntimePrototype(
  raw: string,
): { ret: string; args: Array<{ name: string; type: string }> } | undefined {
  const name = goSymbolName(raw).replace(/\.abi(?:0|internal)$/i, "");
  const signatures: Record<string, [string, string[]]> = {
    "runtime.printlock": ["void", []],
    "runtime.printunlock": ["void", []],
    "runtime.printnl": ["void", []],
    "runtime.printsp": ["void", []],
    "runtime.printint": ["void", ["int64_t"]],
    "runtime.printuint": ["void", ["uint64_t"]],
    "runtime.printbool": ["void", ["bool"]],
    "runtime.printpointer": ["void", ["uintptr_t"]],
    // A Go string is a pointer and a byte length, never a NUL-terminated C string.
    "runtime.printstring": ["void", ["uintptr_t", "uintptr_t"]],
    "runtime.gopanic": ["void", ["uintptr_t", "uintptr_t"]],
    // Bounds operands live in per-PC metadata, not ABIInternal argument slots.
    "runtime.panicBounds": ["void", []],
    "runtime.newobject": ["uintptr_t", ["uintptr_t"]],
    "runtime.convT": ["uintptr_t", ["void *", "void *"]],
    "runtime.convTnoptr": ["uintptr_t", ["void *", "void *"]],
    "internal/bytealg.IndexByteString": ["int64_t", [
      "uintptr_t",
      "int64_t",
      "uint8_t",
    ]],
    "runtime.cmpstring": ["int64_t", [
      "uintptr_t",
      "int64_t",
      "uintptr_t",
      "int64_t",
    ]],
    "runtime.memmove": ["void", ["uintptr_t", "uintptr_t", "uintptr_t"]],
    "runtime.memclrNoHeapPointers": ["void", ["uintptr_t", "uintptr_t"]],
  };
  const sig = signatures[name];
  return sig
    ? {
      ret: sig[0],
      args: sig[1].map((type, i) => ({ name: `arg${i + 1}`, type })),
    }
    : undefined;
}

/** Remove a verified compiler stack-split retry edge before loop and argument analysis. */
export function recoverGoStackSplit(
  cfg: FunctionCFG,
  entry: number,
  functionAt: (addr: number) => GoFunctionFact | undefined,
): FunctionCFG {
  const head = cfg.blocks.find((b) => b.addr === entry);
  if (!head || head.succs.length !== 2 || head.ops.length > 6) return cfg;
  const assembly = head.ops.map((op) => (op.opcode ?? "").replace(/\s+/g, " "));
  const armGuard = /^ldr x16, \[x28, (?:0x10|16)\]$/.test(assembly[0]) &&
    assembly.some((op) => /^cmp (?:sp|x17), x16$/.test(op)) &&
    (!assembly.includes("cmp x17, x16") ||
      assembly.some((op) => /^sub x17, sp, /.test(op))) &&
    assembly.slice(0, -1).every((op) =>
      /^(?:ldr x16, \[x28, (?:0x10|16)\]|cmp (?:sp|x17), x16|sub x17, sp, (?:0x[0-9a-f]+|\d+))$/
        .test(op)
    ) && /^b\.ls /.test(assembly.at(-1) ?? "");
  const x86Guard = assembly.some((op) => /^cmp (?:rsp|r12), /.test(op)) &&
    (!assembly.some((op) => /^cmp r12, /.test(op)) ||
      assembly.some((op) => /^lea r12, /.test(op))) &&
    assembly.slice(0, -1).every((op) =>
      /^(?:cmp (?:rsp|r12), (?:qword )?\[r14 \+ (?:0x10|16)\]|lea r12, \[rsp - (?:0x[0-9a-f]+|\d+)\])$/
        .test(op)
    ) && /^(?:jbe|jna) /.test(assembly.at(-1) ?? "");
  if (!armGuard && !x86Guard) return cfg;
  for (const target of head.succs) {
    const slow = cfg.blocks.find((b) => b.addr === target);
    if (!slow || slow.succs.length !== 1 || slow.succs[0] !== entry) continue;
    const calls = slow.ops.filter((op) =>
      /^(?:bl|call)\b/.test(op.opcode ?? "")
    );
    if (calls.length !== 1) continue;
    const call = calls[0];
    const name = typeof call.jump === "number"
      ? functionAt(call.jump)?.name
      : undefined;
    if (
      !/^runtime\.morestack(?:_noctxt)?(?:\.abi0)?$/.test(
        goSymbolName(name ?? ""),
      )
    ) {
      continue;
    }
    const spills = new Set<string>();
    const allowed = slow.ops.every((op) => {
      const text = op.opcode ?? "";
      if (armGuard) {
        const match =
          /^(strh?|ldrh|ldrs[bhw]|strb|ldr|ldrb) [wx](\d+), (\[sp, (?:0x[\da-f]+|\d+)\])$/
            .exec(text);
        if (match) {
          const [, mnemonic, reg, address] = match;
          const width = /[bh]$/.exec(mnemonic)?.[0] ??
            (text.includes(" w") || mnemonic === "ldrsw" ? "w" : "x");
          const key = width + reg + address;
          if (mnemonic.startsWith("st")) {
            if (op.addr >= call.addr || spills.has(key)) return false;
            spills.add(key);
            return true;
          }
          return op.addr > call.addr && spills.delete(key);
        }
      }
      return /^(?:mov|strb?|ldrb?|stp|ldp|stur|ldur|b|bl|call|jmp|nop)\b/.test(
        text,
      );
    });
    if (!allowed || spills.size) continue;
    if (
      slow.ops.some((op) =>
        // Multi-byte x86 NOPs have a memory-shaped operand but never read it.
        !/^nop\b/.test(op.opcode ?? "") &&
        (op.opcode ?? "").includes("[") &&
        !/\[(?:sp|rsp)(?:[, +\]-])/.test(op.opcode ?? "")
      )
    ) continue;
    if (
      cfg.blocks.some((b) =>
        b !== head && b !== slow && b.succs.includes(target)
      )
    ) continue;
    const body = head.succs.find((s) => s !== target)!;
    return {
      ...cfg,
      blocks: cfg.blocks.filter((b) => b !== slow).map((b) =>
        b === head
          ? { ...b, ops: [], succs: [body], jump: body, fail: undefined }
          : b
      ),
    };
  }
  return cfg;
}

import { EsilParser } from "../r2/esil.ts";
import { AssignExpression, RegisterExpression } from "../ir/IR.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";

/** A void runtime call kills the result register; a later explicit write restores it. */
export function goReturnsVoid(
  cfg: FunctionCFG,
  entry: number,
  arch: ArchModel,
  functionAt: (addr: number) => GoFunctionFact | undefined,
): boolean {
  const result = arch.returnValueRegisters()[0];
  if (!result) return false;
  const parser = new EsilParser(
    arch.getRegisterSizes(),
    arch.programCounterName(),
  );
  const prove = (addr: number, seen: Set<number>): boolean => {
    if (seen.has(addr)) return false;
    const block = cfg.blocks.find((b) => b.addr === addr);
    if (!block) return false;
    seen = new Set([...seen, addr]);
    for (const op of [...block.ops].reverse()) {
      if (/^(?:call|bl|blr)\b/.test(op.opcode ?? "")) {
        const name = op.jump === undefined
          ? undefined
          : functionAt(op.jump)?.name;
        return !!name && goRuntimePrototype(name)?.ret === "void";
      }
      if (
        parser.parseAll(op.esil ?? "", op.addr).some((e) =>
          e instanceof AssignExpression &&
          e.dst instanceof RegisterExpression &&
          arch.sameRegister(e.dst.register.name, result)
        )
      ) return false;
    }
    if (addr === entry) return false;
    const preds = cfg.blocks.filter((b) => b.succs.includes(addr));
    return preds.length > 0 && preds.every((b) => prove(b.addr, seen));
  };
  const returns = cfg.blocks.filter((b) =>
    /^(?:ret|retq)\b/.test(b.ops.at(-1)?.opcode ?? "")
  );
  return returns.length > 0 && returns.every((b) => prove(b.addr, new Set()));
}
