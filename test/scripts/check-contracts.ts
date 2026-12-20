// Run from the repository root with deno run --allow-read --allow-run test/scripts/check-contracts.ts
import type { Contract } from "../../src/verify/Contract.ts";
const inc = "hex://00040011c0035fd6";
const ret = "hex://c0035fd6";
const decoder = new TextDecoder();
async function check(
  name: string,
  file: string,
  spec: Contract | string,
  status: number,
  expected: string,
  address = "0",
) {
  const result = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--allow-read",
      "--allow-run=r2,radius2",
      "src/verify/main.ts",
      file,
      address,
      typeof spec === "string" ? spec : JSON.stringify(spec),
    ],
  }).output();
  const text = decoder.decode(result.stdout) + decoder.decode(result.stderr);
  if (result.code !== status || !text.includes(expected)) {
    throw Error(name + " got " + result.code + " " + text);
  }
  console.log("PASS", name);
}
await check(
  "increment",
  inc,
  "examples/contracts/increment.json",
  0,
  "PROVED returns",
);
await check(
  "signed maximum",
  "hex://1f00016b00c0811ac0035fd6",
  "examples/contracts/maximum.json",
  0,
  "PROVED independent",
);
await check(
  "real Mach-O",
  "test/bin/swift/swift-basics-darwin-arm64",
  { bits: 64, returns: "0" },
  0,
  "PROVED",
  "0x100000cd4",
);
await check(
  "wraparound",
  inc,
  { bits: 32, expects: ["w0 > in.w0"] },
  1,
  "ffffffff",
);
await check(
  "zero extension",
  inc,
  { bits: 64, returns: "(x0 + 1) & 0xffffffff" },
  0,
  "PROVED",
);
await check(
  "64-bit add",
  "hex://00040091c0035fd6",
  { bits: 64, returns: "x0 + 1" },
  0,
  "PROVED",
);
await check(
  "branch skips add",
  "hex://4000003400040011c0035fd6",
  { bits: 32, returns: "w0 + 1" },
  1,
  "REFUTED",
);
await check(
  "controlled add",
  "hex://4100003400040011c0035fd6",
  { bits: 32, independent: [{ source: "w1", sink: "w0" }] },
  1,
  "other",
);
await check(
  "both copies constrained",
  "hex://4100003400040011c0035fd6",
  {
    bits: 32,
    requires: ["w1 != 0"],
    independent: [{ source: "w1", sink: "w0" }],
  },
  0,
  "PROVED",
);
await check(
  "cancelled dependency",
  "hex://2000014ac0035fd6",
  { bits: 32, returns: "0", independent: [{ source: "w1", sink: "w0" }] },
  0,
  "PROVED independent",
);
await check(
  "contradiction",
  ret,
  { bits: 32, requires: ["w0 != w0"], returns: "1" },
  2,
  "unsatisfiable",
);
await check(
  "bad width",
  ret,
  { bits: 32, returns: "x0" },
  2,
  "invalid register",
);
await check(
  "bad sort",
  ret,
  { bits: 32, expects: ["w0"] },
  2,
  "INCONCLUSIVE",
);
await check(
  "loop",
  "hex://00000014",
  { bits: 32, returns: "0" },
  2,
  "INCONCLUSIVE",
);
await check(
  "memory",
  "hex://000040f9c0035fd6",
  { bits: 64, returns: "x0" },
  2,
  "unsupported instruction",
);
await check(
  "SP",
  "hex://e0030091c0035fd6",
  { bits: 64, returns: "x0" },
  2,
  "SP operand",
);

const abs = "hex://1f0000714a000054e003004bc0035fd6";
await check(
  "signed conditional branch",
  abs,
  { bits: 32, requires: ["w0 != 0x80000000"], expects: ["w0 s>= 0"] },
  0,
  "PROVED",
);
await check(
  "minimum signed integer",
  abs,
  { bits: 32, expects: ["w0 s>= 0"] },
  1,
  "80000000",
);
await check(
  "missing compare",
  "hex://00c0811ac0035fd6",
  { bits: 32, returns: "w0" },
  2,
  "without a modeled CMP",
);
await check(
  "invalid postcondition",
  ret,
  { bits: 32, expects: ["w0 == 0) (check-sat)"] },
  2,
  "INCONCLUSIVE",
);
