#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
import { TypeInfo } from "../../src/ir/IR.ts";
import { GlobalConfig } from "../../src/utils/Config.ts";
// Synthesized instruction samples, never rebuilt over committed test binaries.
import { EsilParser } from "../../src/r2/esil.ts";
import { ExprMapper } from "../../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../../src/structurer/StackSlot.ts";
import { CCodeGenerator } from "../../src/codegen/CCodeGenerator.ts";
import {
  BlockNode,
  FunctionNode,
  ReturnNode,
} from "../../src/ast/HighLevelAST.ts";
import { integerSemantics } from "../../src/ir/IntegerSemantics.ts";
GlobalConfig.set("casts", true);

const plugin = new URL("../../dq.r2.js", import.meta.url).pathname;
const directory = await Deno.makeTempDir({
  prefix: "reflow-integer-semantics-",
});
const decoder = new TextDecoder();
async function run(command: string, args: string[]): Promise<string> {
  const result = await new Deno.Command(command, {
    args,
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(30000),
  }).output();
  const output = decoder.decode(result.stdout);
  if (!result.success) {
    throw Error(`${decoder.decode(result.stderr)}\n${output}`);
  }
  return output;
}
interface Sample {
  name: string;
  bytes?: string;
  recompile?: boolean;
  compact?: boolean;
  dce?: boolean;
  singleReturn?: boolean;
  arch?: "arm";
  esil?: string;
  operandBits?: number;
  arithmeticBits?: number;
  addressBits?: number;
  bits: 32 | 64;
  args: string;
  expected: string;
}
const samples: Sample[] = [
  // The branch reads only the selected low register even when the ABI
  // argument is declared as a full word. Include nonzero high bits.
  ...([
    ["test_byte", "4084ff", 8],
    ["test_word", "6685ff", 16],
    ["test_dword", "85ff", 32],
    ["compare_byte", "4080ff00", 8],
  ] as const).map(([name, compare, width]) => ({
    name,
    bytes: compare + "7406b801000000c331c0c3",
    compact: true,
    bits: 32 as const,
    args: "uint64_t a, uint64_t b",
    expected: `(uint${width}_t)a != 0`,
  })),
  {
    name: "add_carry",
    // Save a, set CF on a+b, then compute a+b+CF.
    bytes: "89f801f711f0c3",
    bits: 32,
    args: "uint32_t a, uint32_t b",
    expected:
      "(uint32_t)a + (uint32_t)b + (((uint64_t)(uint32_t)a + (uint32_t)b) >> 32)",
  },
  {
    name: "add_carry64",
    bytes: "4889f84801f74811f0c3",
    bits: 64,
    args: "uint64_t a, uint64_t b",
    expected: "a + b + (a + b < a)",
  },
  {
    name: "partial_carry",
    // SETB updates AL. The return still reads bits 8..31 of the old EAX.
    bytes: "89f801f70f92c0c3",
    bits: 32,
    args: "uint32_t a, uint32_t b",
    expected:
      "((uint32_t)a & ~255u) | (((uint64_t)(uint32_t)a + (uint32_t)b) >> 32)",
  },
  {
    name: "add_carry_chain",
    // The middle ADC adds UINT32_MAX and the first carry.
    bytes: "89f801f783d0ff11f0c3",
    bits: 32,
    args: "uint32_t a, uint32_t b",
    expected:
      "(uint32_t)a - 1u + (((uint64_t)(uint32_t)a + (uint32_t)b) >> 32) + (uint32_t)b + ((uint32_t)a != 0)",
  },
  {
    name: "sub_borrow",
    bytes: "89f829f719f0c3",
    bits: 32,
    args: "uint32_t a, uint32_t b",
    expected: "(uint32_t)a - (uint32_t)b - ((uint32_t)a < (uint32_t)b)",
  },
  {
    name: "sub_borrow_chain",
    bytes: "89f829f783d8ff19f0c3",
    bits: 32,
    args: "uint32_t a, uint32_t b",
    expected:
      "(uint32_t)a + 1u - ((uint32_t)a < (uint32_t)b) - (uint32_t)b - ((uint32_t)a != UINT32_MAX)",
  },
  {
    name: "arm_add_carry",
    arch: "arm",
    bytes: "0200012b0000011ac0035fd6",
    bits: 32,
    args: "uint32_t a, uint32_t b",
    expected:
      "(uint32_t)a + (uint32_t)b + (((uint64_t)(uint32_t)a + (uint32_t)b) >> 32)",
  },
  {
    name: "arm_sub_borrow",
    arch: "arm",
    bytes: "0200016b0000015ac0035fd6",
    bits: 32,
    args: "uint32_t a, uint32_t b",
    expected: "(uint32_t)a - (uint32_t)b - ((uint32_t)a < (uint32_t)b)",
  },
  // Jump over two bytes on x86 or one instruction on ARM. The carry
  // consumer starts a separate basic block in each case.
  ...[
    ["cross_add", "89f801f7eb02909011f0c3"],
    ["cross_sub", "89f829f7eb02909019f0c3"],
    ["arm_cross_add", "0200012b020000141f2003d50000011ac0035fd6"],
    ["arm_cross_sub", "0200016b020000141f2003d50000015ac0035fd6"],
  ].map(([name, bytes]): Sample => ({
    name,
    bytes,
    arch: name.startsWith("arm") ? "arm" : undefined,
    bits: 32,
    args: "uint32_t a, uint32_t b",
    expected: name.endsWith("sub")
      ? "(uint32_t)a - (uint32_t)b - ((uint32_t)a < (uint32_t)b)"
      : "(uint32_t)a + (uint32_t)b + (((uint64_t)(uint32_t)a + (uint32_t)b) >> 32)",
  })),
  {
    name: "overflow_branch",
    bytes: "01f7700331c0c3b801000000c3",
    bits: 32,
    args: "uint32_t a, uint32_t b",
    expected:
      "(int64_t)(int32_t)a + (int32_t)b < INT32_MIN || (int64_t)(int32_t)a + (int32_t)b > INT32_MAX",
  },
  {
    name: "sub_overflow",
    bytes: "29f70f90c00fb6c0c3",
    bits: 32,
    args: "uint32_t a, uint32_t b",
    expected:
      "(int64_t)(int32_t)a - (int32_t)b < INT32_MIN || (int64_t)(int32_t)a - (int32_t)b > INT32_MAX",
  },
  {
    name: "empty_diamond",
    // The branch and both jumps converge without changing the result.
    singleReturn: true,
    bytes: "89f885ff7402eb04eb02909001f0c3",
    bits: 32,
    args: "uint32_t a, uint32_t b",
    expected: "a+b",
  },
  {
    name: "dead_copy_chain",
    // The W1 -> W9 -> W10 chain is dead. W1 still contributes to W0.
    arch: "arm",
    bytes: "ff4300d1e903012aea03092a0000010bff430091c0035fd6",
    bits: 32,
    args: "uint32_t a, uint32_t b",
    expected: "a+b",
    dce: true,
  },
  {
    name: "branch_array",
    // The two arms store {b, i} and {i, b}. Both return array[i].
    bytes: "554889e583e70185f67408897df88975fceb068975f8897dfc8b44bdf85dc3",
    recompile: true,
    bits: 32,
    args: "uint32_t a, uint32_t b",
    expected: "(uint32_t)b ? (a & 1 ? b : 0) : (a & 1)",
  },
  {
    name: "signed_spill",
    // Store both inputs, compare eax against the second spill, jge.
    bytes:
      "554889e5897dfc8975f88b45fc3b45f87d088b45fc8945f4eb068b45f88945f48b45f45dc3",
    bits: 32,
    args: "int32_t a, int32_t b",
    expected: "(int32_t)a < (int32_t)b ? a : b",
  },
  {
    name: "signed_memory",
    // cmp dword [rbp - 4], 0; jle. The ESIL immediate has 64 bits.
    bytes:
      "554889e5897dfc8975f8837dfc007e11837df8007e0b8b45fc0345f88945f4eb0731c08945f4eb008b45f45dc3",
    bits: 32,
    args: "int32_t a, int32_t b",
    expected: "(int32_t)a > 0 && (int32_t)b > 0 ? a + b : 0",
  },
  {
    name: "test_cmovle",
    // mov eax, edi; test edi, edi; cmovle eax, esi; ret
    bytes: "89f885ff0f4ec6c3",
    bits: 32,
    args: "int32_t a, int32_t b",
    expected: "(int32_t)a <= 0 ? b : a",
  },
  {
    name: "add32",
    bytes: "89f801f0c3",
    bits: 32,
    args: "int32_t a, int32_t b",
    expected: "a + b",
  },
  {
    name: "add64",
    bytes: "4889f84801f0c3",
    bits: 64,
    args: "int64_t a, int64_t b",
    expected: "a + b",
  },
  {
    name: "mul16",
    bytes: "6689f8660fafc60fb7c0c3",
    bits: 32,
    args: "uint16_t a, uint16_t b",
    expected: "(uint16_t)((uint16_t)a * (uint64_t)(uint16_t)b)",
  },
  {
    name: "shl32",
    bytes: "89f889f1d3e0c3",
    bits: 32,
    args: "int32_t a, uint32_t b",
    expected: "(uint32_t)a << (b & 31)",
  },
  {
    name: "sar32",
    bytes: "89f889f1d3f8c3",
    bits: 32,
    args: "int32_t a, uint32_t b",
    expected:
      "((uint32_t)a >> (b & 31)) | (((uint32_t)a & 0x80000000u) && (b & 31) ? (UINT32_MAX << (32 - (b & 31))) : 0)",
  },
  {
    name: "rol32",
    bytes: "89f889f1d3c0c3",
    bits: 32,
    args: "uint32_t a, uint32_t b",
    expected:
      "((uint32_t)a << (b & 31)) | ((uint32_t)a >> ((32 - (b & 31)) & 31))",
  },
  {
    name: "shr64",
    bytes: "4889f889f148d3e8c3",
    bits: 64,
    args: "int64_t a, uint32_t b",
    expected: "a >> (b & 63)",
  },
  {
    name: "neg32",
    bytes: "89f8f7d8c3",
    bits: 32,
    args: "int32_t a, uint32_t b",
    expected: "0 - a",
  },
  {
    name: "signed_less",
    bytes: "39f70f9cc00fb6c0c3",
    bits: 32,
    args: "int32_t a, int32_t b",
    expected: "(int32_t)a < (int32_t)b",
  },
  {
    name: "unsigned_less",
    bytes: "39f70f92c00fb6c0c3",
    bits: 32,
    args: "int32_t a, int32_t b",
    expected: "(uint32_t)a < (uint32_t)b",
  },
];
samples.push(
  {
    name: "esil_sar_literal32",
    esil: "b,0x80000000,ASR",
    addressBits: 32,
    bits: 64,
    args: "uint64_t a, uint64_t b",
    expected: "b >= 64 ? UINT64_MAX : (uint64_t)((int64_t)INT32_MIN >> b)",
  },
  {
    name: "mul_const_low64",
    bytes: "48b8ffffffffffffffff48b9ffffffffffffffff48f7e1c3",
    bits: 64,
    args: "uint64_t a, uint64_t b",
    expected: "1",
  },
  {
    name: "mul_chain_high64",
    bytes: "4889f848f7e648f7e64889d0c3",
    bits: 64,
    args: "uint64_t a, uint64_t b",
    expected: "((__uint128_t)(uint64_t)(a * b) * b) >> 64",
  },
  {
    name: "compact_mul_high64",
    compact: true,
    bytes: "4889f848f7e64889d0c3",
    bits: 64,
    args: "uint64_t a, uint64_t b",
    expected: "((__uint128_t)a * b) >> 64",
  },
  {
    name: "signed_remainder_mask",
    compact: true,
    arch: "arm",
    bytes:
      "c1aa8a52a1aaaa72017c219b21fc60d3217c804b2104010b0000014b010080d2c0035fd6",
    bits: 32,
    args: "int32_t a, int32_t b",
    expected: "(int32_t)a % 3",
  },
  {
    name: "compact_smull",
    compact: true,
    arch: "arm",
    bytes: "207c209bc0035fd6",
    bits: 64,
    args: "int32_t a, int32_t b",
    expected: "(int64_t)(int32_t)a * (int32_t)b",
  },
  {
    name: "compact_umull",
    compact: true,
    arch: "arm",
    bytes: "207ca09bc0035fd6",
    bits: 64,
    args: "uint32_t a, uint32_t b",
    expected: "(uint64_t)(uint32_t)a * (uint32_t)b",
  },
  {
    name: "mul_high64",
    bytes: "4889f848f7e64889d0c3",
    bits: 64,
    args: "uint64_t a, uint64_t b",
    expected: "((__uint128_t)a * b) >> 64",
  },
  {
    name: "esil_shl64",
    esil: "b,a,<<",
    bits: 64,
    args: "uint64_t a, uint64_t b",
    expected: "b >= 64 ? 0 : a << b",
  },
  {
    name: "esil_shr64",
    esil: "b,a,>>",
    bits: 64,
    args: "uint64_t a, uint64_t b",
    expected: "b >= 64 ? 0 : a >> b",
  },
  {
    name: "esil_sar32",
    esil: "b,a,ASR",
    operandBits: 32,
    bits: 64,
    args: "uint64_t a, uint64_t b",
    expected:
      "b >= 64 ? ((int32_t)a < 0 ? UINT64_MAX : 0) : (uint64_t)((int64_t)(int32_t)a >> b)",
  },
  {
    name: "esil_rol32",
    esil: "b,a,ROL",
    operandBits: 32,
    bits: 64,
    args: "uint64_t a, uint64_t b",
    expected:
      "((uint64_t)(uint32_t)a << (b % 32)) | ((uint64_t)(uint32_t)a >> ((32 - b % 32) % 32))",
  },
  {
    name: "esil_sdiv64",
    esil: "b,a,~/",
    bits: 64,
    args: "uint64_t a, uint64_t b",
    expected: "b ? (uint64_t)((__int128)(int64_t)a / (__int128)(int64_t)b) : 0",
  },
  {
    name: "esil_smod64",
    esil: "b,a,~%",
    bits: 64,
    args: "uint64_t a, uint64_t b",
    expected: "b ? (uint64_t)((__int128)(int64_t)a % (__int128)(int64_t)b) : 0",
  },
  {
    name: "sized_mul16",
    esil: "b,a,*",
    operandBits: 16,
    arithmeticBits: 16,
    bits: 64,
    args: "uint64_t a, uint64_t b",
    expected: "(uint16_t)((uint64_t)(uint16_t)a * (uint16_t)b)",
  },
);
function esilCode(sample: Sample): string {
  const lift = new EsilParser(
    new Map([["a", sample.operandBits ?? 64], ["b", 64], [
      "pc",
      sample.addressBits ?? 64,
    ]]),
  )
    .liftAll(sample.esil!);
  if (!lift.complete || lift.effects.length !== 1) {
    throw Error(`incomplete ${sample.name}`);
  }
  const expression = lift.effects[0];
  if (sample.arithmeticBits) {
    expression.integer = integerSemantics(sample.arithmeticBits);
  }
  const mapped = new ExprMapper({
    currentInsts: [],
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => [],
  }).mapExpr(expression);
  const type = TypeInfo.integer(64, false);
  type.signed = false;
  return new CCodeGenerator().generateFunction(
    new FunctionNode([0, 0], sample.name, {
      name: sample.name,
      returnType: type,
      parameters: ["a", "b"].map((name) => ({ name, type })),
    }, new BlockNode([0, 0], [new ReturnNode([0, 0], mapped)])),
  );
}
const failures: string[] = [];
try {
  for (const sample of samples) {
    if (Deno.args.length && !Deno.args.includes(sample.name)) continue;
    try {
      const signature = `uint${sample.bits}_t ${sample.name}(${sample.args})`;
      const code = sample.esil
        ? esilCode(sample)
        : await run(Deno.env.get("R2") || "r2", [
          "-NN",
          "-w",
          "-n",
          "-a",
          sample.arch ?? "x86",
          "-b",
          "64",
          "-e",
          "scr.color=0",
          "-i",
          plugin,
          "-c",
          `pdqe.casts=${!sample.compact} > /dev/null` +
          (sample.dce ? ";pdqe.passes=ConstProp,DCE > /dev/null" : "") +
          (sample.recompile ? ";pdqe.recompile=true > /dev/null" : ""),
          "-qc",
          `wx ${sample.bytes};af;afc ${
            sample.arch ? "arm64" : "amd64"
          };afs ${signature};pdq`,
          "malloc://128",
        ]);
      if (sample.singleReturn && code.match(/\breturn\b/g)?.length !== 1) {
        throw Error(`expected one common return in ${sample.name}\n${code}`);
      }
      await Deno.writeTextFile(
        `${directory}/${sample.name}.c`,
        `
#include <stdint.h>
#include <stdbool.h>
#include <stdio.h>
#define UT32_MAX UINT32_MAX
#define UT64_MAX UINT64_MAX
${code}
int main(void) {
  const uint64_t edges[] = {0,1,15,16,31,32,63,64,65,255,32768,65535,0x7fffffff,0x80000000,0xffffffff,INT64_MAX,UINT64_C(0x8000000000000000),UINT64_MAX};
  uint64_t random = 0x531e8u;
  for (unsigned i = 0; i < 274; i++) {
    random = random * UINT64_C(6364136223846793005) + 1;
    uint64_t a = i < 18 ? edges[i] : random;
    for (unsigned j = 0; j < 18; j++) {
      uint64_t b = edges[j];
      uint${sample.bits}_t expected = (uint${sample.bits}_t)(${sample.expected});
      uint${sample.bits}_t actual = ${sample.name}(a, b);
      if (actual != expected) {
        fprintf(stderr, "${sample.name}: a=%llx b=%llx expected=%llx actual=%llx\\n", (unsigned long long)a, (unsigned long long)b, (unsigned long long)expected, (unsigned long long)actual);
        return 1;
      }
    }
  }
  return 0;
}
`,
      );
      for (const optimization of ["-O0", "-O2", "-O3"]) {
        const executable = `${directory}/${sample.name}${optimization}`;
        await run(Deno.env.get("CC") || "cc", [
          "-std=c99",
          optimization,
          "-fsanitize=undefined",
          "-fno-sanitize-recover=all",
          "-Werror=int-conversion",
          "-Werror=pointer-to-int-cast",
          "-Werror=int-to-pointer-cast",
          `${directory}/${sample.name}.c`,
          "-o",
          executable,
        ]);
        await run(executable, []);
        console.log(
          `PASS ${sample.name} ${optimization}: 4932 executions with UBSan`,
        );
      }
    } catch (error) {
      failures.push(sample.name);
      console.error(`FAIL ${sample.name}: ${error}`);
    }
  }
} finally {
  await Deno.remove(directory, { recursive: true });
}
if (failures.length) throw Error(`failed: ${failures.join(", ")}`);
