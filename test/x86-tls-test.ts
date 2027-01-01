import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { CPlusPlusCodeGenerator } from "../src/codegen/CPlusPlusCodeGenerator.ts";
import {
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
} from "../src/ir/IR.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { threadPointerReads } from "../src/semantics/X86Tls.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";

function host(variant: string) {
  const commands: Record<string, string> = {
    ij: JSON.stringify({
      bin: {
        arch: "x86",
        bits: 64,
        class: variant === "x32" ? "ELF32" : "ELF64",
        os: variant === "other OS" ? "windows" : "linux",
        bintype: variant === "raw" ? "raw" : "elf",
      },
    }),
    "e asm.arch": variant === "decoder" ? "arm" : "x86",
    "e asm.bits": variant === "compat" ? "32" : "64",
    ilj: JSON.stringify(variant === "no libc" ? [] : ["libc.so.6"]),
  };
  return new Radare2Client(
    new MetadataContext({
      cmd: (command) => commands[command] ?? "",
      fload: () => "",
    }),
  );
}

for (
  const variant of [
    "word",
    "byte",
    "halfword",
    "dword",
    "negative",
    "zero",
    "x32",
    "compat",
    "other OS",
    "decoder",
    "no libc",
    "raw",
    "gs",
    "index",
    "different offset",
    "width",
    "write",
    "segmented",
    "no decode",
    "wrfsbase",
    "selector",
    "syscall",
    "wrong base",
    "masked",
    "partial",
    "unaligned",
    "text",
  ]
) {
  const bytes = variant === "byte"
    ? 1
    : variant === "halfword"
    ? 2
    : variant === "dword"
    ? 4
    : 8;
  const disp = variant === "negative"
    ? -16
    : variant === "zero"
    ? 0
    : variant === "unaligned"
    ? 7
    : 40;
  const ref = new IRMemoryRef(
    new IRRegister(variant === "wrong base" ? "gs" : "fs", 64),
    disp,
    undefined,
    1,
    bytes,
    undefined,
    "bytes",
  );
  if (variant === "masked") ref.addressMask = 0xffffffff;
  const load = new MemoryExpression(ref);
  const i = new IRInstruction(
    4,
    8,
    IROpcode.Assign,
    [],
    load,
    undefined,
    "mov",
  );
  i.operandSource = variant === "text" ? "text" : "opex";
  if (variant === "partial") i.unlifted = ["unknown"];
  if (variant !== "no decode") {
    i.opex = {
      operands: [{
        type: "mem",
        segment: variant === "gs" ? "gs" : "fs",
        base: variant === "segmented" ? "rdx" : undefined,
        index: variant === "index" ? "rdi" : undefined,
        disp: variant === "different offset" ? disp + 8 : disp,
        rw: variant === "write" ? 2 : 1,
        size: variant === "width" ? 4 : bytes,
      }],
    };
  }
  const insts = [i];
  if (["wrfsbase", "selector", "syscall"].includes(variant)) {
    const change = new IRInstruction(
      8,
      12,
      IROpcode.Invalid,
      [],
      undefined,
      undefined,
      variant === "selector" ? "mov" : variant,
    );
    if (variant === "selector") {
      change.opex = { operands: [{ type: "reg", value: "fs", rw: 2 }] };
    }
    insts.push(change);
  }
  const mapper = new ExprMapper({
    currentInsts: insts,
    getArgRegisters: () => [],
    localVarMap: new StackSlotNameMap(),
    threadPointerReads: threadPointerReads(insts, host(variant)),
  });
  const selected = ["word", "byte", "halfword", "dword", "negative", "zero"]
    .includes(
      variant,
    );
  for (const gen of [new CCodeGenerator(), new CPlusPlusCodeGenerator()]) {
    for (const casts of [false, true]) {
      gen.casts = casts;
      const text = gen.generateExpression(mapper.mapExpr(load), 0);
      if (selected) {
        if (
          !text.includes("__builtin_thread_pointer()") ||
          !text.includes("(uintptr_t)") ||
          !text.includes(`uint${bytes * 8}_t *`) ||
          disp &&
            !text.replace("+ -", "- ").includes(
              (disp < 0 ? "- " : "+ ") + Math.abs(disp),
            )
        ) throw Error(variant + " " + text);
      } else if (text.includes("__builtin_thread_pointer")) {
        throw Error(variant + " " + text);
      }
      if (
        gen.generateExpression(mapper.mapExpr(load, true), 0).includes(
          "__builtin_thread_pointer",
        )
      ) throw Error("changed a store");
    }
  }
  console.log("PASS AMD64 TLS", variant);
}
