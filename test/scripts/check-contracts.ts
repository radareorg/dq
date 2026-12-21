// Run from the repository root with deno run --allow-read --allow-run test/scripts/check-contracts.ts
import { logicalMask } from "../../src/verify/IntegerIR.ts";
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
  if (Deno.args[0] && !new RegExp(Deno.args[0]).test(name)) return;
  const result = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--allow-read",
      "--allow-run=r2,radius2",
      "src/verify/main.ts",
      ...(typeof spec === "string" && spec.startsWith("--infer ")
        ? ["--infer", file, address, spec.split(" ")[1]]
        : [
          file,
          address,
          typeof spec === "string" ? spec : JSON.stringify(spec),
        ]),
    ],
  }).output();
  const text = decoder.decode(result.stdout) + decoder.decode(result.stderr);
  if (result.code !== status || !text.includes(expected)) {
    throw Error(name + " got " + result.code + " " + text);
  }
  console.log("PASS", name);
}
await check(
  "logical repeated mask",
  "hex://e09f00b2c0035fd6",
  { bits: 64, returns: "0xff00ff00ff00ff" },
  0,
  "PROVED returns",
);
await check(
  "logical rotated mask",
  "hex://e00301b2c0035fd6",
  { bits: 64, returns: "0x8000000080000000" },
  0,
  "PROVED returns",
);
// Enumerate all N:immr:imms encodings, including reserved values that
// radare2 may reject before the contract checker sees the instruction.
if (!Deno.args[0] || new RegExp(Deno.args[0]).test("logical masks")) {
  for (const bits of [32, 64]) {
    const masks = new Set<bigint>();
    let valid = 0;
    for (let imm = 0; imm < 8192; imm++) {
      const word = (bits === 64 ? 0x92000000 : 0x12000000) | (imm << 10);
      try {
        masks.add(logicalMask(word));
        valid++;
      } catch (e) {
        if (
          !(e instanceof Error) || !e.message.startsWith("reserved logical")
        ) throw e;
      }
    }
    if (
      valid !== (bits === 64 ? 7680 : 3648) ||
      masks.size !== (bits === 64 ? 5334 : 1302)
    ) {
      throw Error(
        `unexpected ${bits}-bit masks: ${valid} encodings, ${masks.size} values`,
      );
    }
    console.log("PASS logical masks", bits);
  }
}
await check(
  "logical movk",
  "hex://0001a872c0035fd6",
  { bits: 32, returns: "(w0 & 65535) | 0x40080000" },
  0,
  "PROVED returns",
);
await check(
  "logical bic",
  "hex://0000210ac0035fd6",
  { bits: 32, returns: "w0 & (w1 ^ 0xffffffff)" },
  0,
  "PROVED returns",
);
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
  { bits: 64, returns: "sp" },
  0,
  "PROVED returns",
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

const conditional = "hex://4000003400040011c0035fd6";
await check(
  "guarded site and joined paths",
  conditional,
  "examples/contracts/at.json",
  0,
  "PROVED at 0x8 before",
);
await check(
  "joined path violation",
  conditional,
  { bits: 32, at: [{ address: 8, before: ["w0 == in.w0 + 1"] }] },
  1,
  "REFUTED at 0x8 before",
);
await check(
  "taken path at join",
  conditional,
  { bits: 32, at: [{ address: 8, before: ["w0 == in.w0"] }] },
  1,
  "REFUTED at 0x8 before",
);
await check(
  "unreachable under precondition",
  conditional,
  {
    bits: 32,
    requires: ["w0 == 0"],
    at: [{ address: 4, before: ["w0 != 0"] }],
  },
  2,
  "unreachable under requires",
);
await check(
  "missing instruction",
  inc,
  { bits: 32, at: [{ address: 8, after: ["w0 == 0"] }] },
  2,
  "no instruction reached",
);
await check(
  "after ret",
  ret,
  { bits: 32, at: [{ address: 0, after: ["w0 == 0"] }] },
  2,
  "cannot check after RET",
);
await check(
  "misaligned site",
  inc,
  { bits: 32, at: [{ address: 2, before: ["w0 == 0"] }] },
  2,
  "invalid at assertion",
);
await check(
  "empty site",
  inc,
  { bits: 32, at: [{ address: 0, before: [] }] },
  2,
  "invalid at assertion",
);
await check(
  "after branch observes both outcomes",
  conditional,
  { bits: 32, at: [{ address: 0, after: ["w0 != 0"] }] },
  1,
  "REFUTED at 0x0 after",
);
await check(
  "intermediate value overwritten",
  "hex://0004001100008052c0035fd6",
  { bits: 32, at: [{ address: 0, after: ["w0 == in.w0 + 1"] }], returns: "0" },
  0,
  "PROVED at 0x0 after",
);
await check(
  "memory aliases",
  "hex://010000f9400040f9c0035fd6",
  {
    bits: 64,
    memory: ["x0", "x2"],
    requires: ["x0 == x2"],
    returns: "x1",
    expects: ["m1 == in.x1"],
  },
  0,
  "PROVED returns",
);
await check(
  "outside declared cells",
  "hex://000440f9c0035fd6",
  { bits: 64, memory: ["x0"], returns: "m0" },
  2,
  "outside declared memory",
);
await check(
  "load offset",
  "hex://000440f9c0035fd6",
  { bits: 64, memory: ["x0 + 8"], returns: "m0" },
  0,
  "PROVED returns",
);
await check(
  "write refutation",
  "hex://010000f9c0035fd6",
  { bits: 64, memory: ["x0"], expects: ["m0 == in.m0"] },
  1,
  "REFUTED",
);
await check(
  "ABI stack save",
  "hex://ff4300d1f30300f9f30300aaf30340f9ff430091c0035fd6",
  { bits: 64, memory: ["sp - 16"], abi: "aapcs64", expects: ["m0 == in.x19"] },
  0,
  "PROVED preserve",
);
await check(
  "ABI stack imbalance",
  "hex://ff4300d1c0035fd6",
  { bits: 64, abi: "aapcs64" },
  1,
  "REFUTED preserve",
);
await check(
  "ABI clobber",
  "hex://f30300aac0035fd6",
  { bits: 32, abi: "aapcs64" },
  1,
  "REFUTED preserve",
);
const countdown = "hex://6000003400040051e0ffff35c0035fd6";
const counter = {
  address: 4,
  maxVisits: 4,
  invariant: ["w0 > 0", "w0 <= in.w0"],
};
await check(
  "loop terminates",
  countdown,
  { bits: 32, requires: ["w0 <= 4"], loops: [counter], returns: "0" },
  0,
  "PROVED returns 0",
);
await check(
  "loop bound fails",
  countdown,
  { bits: 32, requires: ["w0 <= 5"], loops: [counter], returns: "0" },
  2,
  "loop visit bound exceeded",
);
await check(
  "loop invariant fails later",
  countdown,
  {
    bits: 32,
    requires: ["w0 == 4"],
    loops: [{ ...counter, invariant: ["w0 == 4"] }],
  },
  1,
  "REFUTED at 0x4",
);
const caller = "hex://e9031eaa03000094fe0309aac0035fd600040011c0035fd6";
const helper = { address: 16, requires: ["w0 < 10"], returns: "w0 + 1" };
await check(
  "callee return",
  caller,
  { bits: 32, requires: ["w0 < 10"], calls: [helper], returns: "w0 + 1" },
  0,
  "PROVED call 0x10 returns",
);
await check(
  "callee precondition",
  caller,
  { bits: 32, calls: [helper] },
  1,
  "REFUTED call 0x10 requires",
);
await check(
  "callee false summary",
  caller,
  { bits: 32, calls: [{ address: 16, returns: "w0" }] },
  1,
  "REFUTED call 0x10 returns",
);
await check(
  "callee undeclared",
  caller,
  { bits: 32, returns: "w0" },
  2,
  "undeclared direct call",
);
await check(
  "callee bad link",
  "hex://e9031eaa03000094fe0309aac0035fd61e0080d2c0035fd6",
  { bits: 32, calls: [helper] },
  2,
  "different address",
);
await check(
  "RV64 addi",
  "hex://1305150067800000",
  {
    arch: "rv64",
    bits: 64,
    returns: "x10 + 1",
    independent: [{ source: "x11", sink: "x10" }],
  },
  0,
  "PROVED independent",
);
await check(
  "RV64 signed immediate",
  "hex://1305f5ff67800000",
  { arch: "rv64", bits: 64, returns: "x10 - 1" },
  0,
  "PROVED returns",
);
await check(
  "RV64 zero",
  "hex://1305100067800000",
  { arch: "rv64", bits: 64, returns: "1", expects: ["x0 == 0"] },
  0,
  "PROVED expects",
);
await check(
  "RV64 refute",
  "hex://1305150067800000",
  { arch: "rv64", bits: 64, returns: "x10" },
  1,
  "REFUTED",
);
await check(
  "RV64 unsupported",
  "hex://0335050067800000",
  { arch: "rv64", bits: 64, returns: "0" },
  2,
  "unsupported RV64",
);
await check(
  "infer increment",
  inc,
  "--infer aarch64",
  0,
  '"returns":"(w0 + 1)"',
);
await check(
  "infer composition",
  "hex://0004001100040011c0035fd6",
  "--infer aarch64",
  0,
  "((w0 + 1) + 1)",
);
await check(
  "infer RV64",
  "hex://1305150067800000",
  "--infer rv64",
  0,
  "(x10 + 1)",
);
await check(
  "infer zero branch",
  conditional,
  "--infer aarch64",
  0,
  "((w0 == 0) ? w0 : (w0 + 1))",
);
const frame = "hex://fd7bbfa9fd03009103000094fd7bc1a8c0035fd600040091c0035fd6";
const saved: Contract = {
  bits: 64,
  abi: "aapcs64",
  memory: ["sp - 16", "sp - 8"],
  calls: [{ address: 20, returns: "x0 + 1" }],
  returns: "x0 + 1",
};
await check("paired frame and call", frame, saved, 0, "PROVED preserve");
await check(
  "paired frame missing slot",
  frame,
  { ...saved, memory: ["sp - 16"] },
  2,
  "outside declared memory",
);
await check(
  "paired swapped restore",
  "hex://fd7bbfa9fe77c1a8c0035fd6",
  { bits: 64, abi: "aapcs64", memory: ["sp - 16", "sp - 8"] },
  1,
  "REFUTED preserve",
);
await check(
  "RV64 x31 source",
  "hex://13850f0067800000",
  { arch: "rv64", bits: 64, returns: "x31" },
  0,
  "PROVED returns",
);
await check(
  "RV64 stack alias",
  "hex://1305010067800000",
  { arch: "rv64", bits: 64, returns: "sp" },
  0,
  "PROVED returns",
);
await check(
  "unknown architecture",
  inc,
  { arch: "bad", bits: 32, returns: "w0" } as unknown as Contract,
  2,
  "unsupported architecture",
);
const swap = "hex://e80300aae00301aae10308aa02000014";
const tail = { target: "0x14", args: ["x1", "x0"] };
await check("tail inference", swap, "--infer aarch64", 0, '"args":["x1","x0"]');
await check("tail replay", swap, { bits: 64, tail }, 0, "PROVED tail 0x14");
await check(
  "tail wrong destination",
  swap,
  { bits: 64, tail: { ...tail, target: 24 } },
  1,
  "REFUTED tail",
);
await check(
  "tail wrong order",
  swap,
  { bits: 64, tail: { ...tail, args: ["x0", "x1"] } },
  1,
  "REFUTED tail",
);
await check(
  "tail cannot claim result",
  swap,
  { bits: 64, tail, returns: "x1" },
  2,
  "invalid tail",
);
await check(
  "tail rejects ordinary return",
  ret,
  { bits: 64, tail },
  2,
  "expected a direct tail branch",
);
await check(
  "tail changed link",
  "hex://fe0300aa04000014",
  { bits: 64, tail: { ...tail, args: ["x0"] } },
  1,
  "REFUTED tail",
);

const start = "hex://7f2303d5fd7bbfa9fd030091f40301aaf30300aac0035fd6";
const prologue = { before: "0x14", saves: { x20: "x1", x19: "w0" } };
await check("prologue inference", start, "--infer aarch64", 0, '"x19":"x0"');
await check(
  "prologue saved args",
  start,
  { bits: 64, prologue },
  0,
  "w19 = in.w0",
);
await check(
  "prologue swapped",
  start,
  { bits: 64, prologue: { ...prologue, saves: { x20: "x0" } } },
  1,
  "REFUTED prologue",
);
await check(
  "prologue rejects load",
  start.replace("f40301aa", "000040f9"),
  { bits: 64, prologue },
  2,
  "unsupported prologue",
);
await check(
  "prologue rejects return claim",
  start,
  { bits: 64, prologue, returns: "x0" },
  2,
  "standalone",
);

await check(
  "infer signed select",
  "hex://1f00016b00c0811ac0035fd6",
  "--infer aarch64",
  0,
  "((w0 s> w1) ? w0 : w1)",
);
await check(
  "infer signed branch",
  "hex://1f00016b4c000054e003012ac0035fd6",
  "--infer aarch64",
  0,
  "((w0 s> w1) ? w0 : w1)",
);
await check(
  "infer loop fails",
  "hex://00000035c0035fd6",
  "--infer aarch64",
  2,
  "cannot infer",
);
const compareRegion =
  "hex://283040f90a1940f9093040f92b1940f95f010beb6d00005420008052c0035fd66a00005400008012c0035fd6c0035fd6";
const early = {
  from: "0x10",
  until: "0x2c",
  cases: [{ when: "x10 s> x11", w0: 1 }, { when: "x10 s< x11", w0: -1 }],
};
await check(
  "early infer",
  compareRegion,
  "--infer aarch64",
  0,
  '"when":"x10 s> x11"',
);
await check(
  "early verify",
  compareRegion,
  { bits: 64, early },
  0,
  "PROVED early returns",
);
await check(
  "early wrong result",
  compareRegion,
  {
    bits: 64,
    early: { ...early, cases: [{ when: "x10 s> x11", w0: 2 }, early.cases[1]] },
  },
  1,
  "Registers at 0x10",
);
await check(
  "early wrong continuation",
  compareRegion,
  { bits: 64, early: { ...early, cases: early.cases.slice(0, 1) } },
  1,
  "REFUTED",
);
await check(
  "early rejects mixed scope",
  compareRegion,
  { bits: 64, early, returns: "x0" },
  2,
  "standalone",
);

// Relocate the example to a raw image. Keep the two backwards branches to
// shared constant-return blocks and the final pointer permutation.
const flowBytes =
  "hex://283040f90a1940f9093040f92b1940f95f010beb6d00005420008052c0035fd66a00005400008012c0035fd6081d40f9291d40f91f0109eb0cffff544bffff546800009008b10091080140b91f0100710800819a2900809a00a1019121a1019102000014";
const comparator: Contract = JSON.parse(
  await Deno.readTextFile("examples/contracts/ls-comparator.json"),
);
const flow = comparator.flow!;
flow.tail.target = "0x68";
flow.steps[10] = { read: "0xc02c", bits: 32 };
await check("flow infer", flowBytes, "--infer aarch64", 0, '"target":"0x68"');
await check(
  "flow replay",
  flowBytes,
  comparator,
  0,
  "PROVED all exits, 7 ordered reads, 4 W0 cases",
);
for (
  const [name, from, to] of [
    ["first field", "0a1940f9", "0a1d40f9"],
    ["read width", "0a1940f9", "0a1940b9"],
    ["second field", "081d40f9", "081940f9"],
    ["global address", "08b10091", "08c10091"],
    ["sign", "6d000054", "69000054"],
    ["late comparison", "0cffff54", "0bffff54"],
    ["negative return", "00008012", "20008012"],
    ["select flags", "2900809a", "2910809a"],
    ["tail target", "02000014", "03000014"],
    ["tail offset", "21a10191", "21c10191"],
    ["missing load", "081d40f9", "1f2003d5"],
  ]
) {
  await check(
    "flow refutes " + name,
    flowBytes.replace(from, to),
    comparator,
    1,
    "REFUTED all exits",
  );
}
await check(
  "flow rejects store",
  flowBytes.replace("283040f9", "283000f9"),
  comparator,
  2,
  "unsupported instruction",
);
await check(
  "flow rejects forward reference",
  flowBytes,
  {
    ...comparator,
    flow: {
      ...flow,
      steps: [{ read: "m0", bits: 64 }, ...flow.steps.slice(1)],
    },
  },
  2,
  "undeclared memory cell",
);
await check(
  "flow reversed arguments through temporary",
  "hex://093040f9293140f92a3040f94a3140f93f010aeb6d00005420008052c0035fd66a00005400008012c0035fd6e80300aa20a0019101a10191670f0014",
  "--infer aarch64",
  0,
  '"args":["(x1 + 104)","(x0 + 104)"]',
);
const setupBytes =
  "hex://7f2303d5fd7bbfa9fd030091010000902190009120008052020000941f2003d5c0035fd66674735f7265616400000000";
const callSetup = { at: "0x18", target: "0x20", args: ["0x1", "0x24"] };
await check(
  "call setup infer",
  setupBytes,
  "--infer aarch64",
  0,
  '"args":["0x1","0x24"]',
);
await check(
  "call setup replay",
  setupBytes,
  { bits: 64, callSetup },
  0,
  "PROVED call setup only",
);
await check(
  "call setup wrong target",
  setupBytes,
  { bits: 64, callSetup: { ...callSetup, target: "0x28" } },
  1,
  "REFUTED",
);
await check(
  "call setup wrong address",
  setupBytes,
  { bits: 64, callSetup: { ...callSetup, args: ["0x1", "0x20"] } },
  1,
  "REFUTED",
);
await check(
  "call setup rejects mixed claims",
  setupBytes,
  { bits: 64, callSetup, returns: "x0" },
  2,
  "standalone",
);
await check(
  "call setup rejects earlier branch",
  setupBytes.replace("fd030091", "02000014"),
  { bits: 64, callSetup },
  2,
  "unsupported prologue",
);
const wrapperBytes =
  "hex://7f2303d5fd7bbfa9fd0300910500009420008052fd7bc1a8ff2303d5c0035fd6000000f9c0035fd6";
const wrapper = { target: "0x20", args: ["w0"], w0: 1 };
await check("wrapper infer", wrapperBytes, "--infer aarch64", 0, '"w0":1');
await check(
  "wrapper normal return",
  wrapperBytes,
  { bits: 32, wrapper },
  0,
  "PROVED wrapper BL",
);
await check(
  "wrapper combined return",
  wrapperBytes.replace("ff2303d5c0035fd6", "ff0f5fd61f2003d5"),
  { bits: 32, wrapper },
  0,
  "PROVED wrapper BL",
);
await check(
  "wrapper wrong target",
  wrapperBytes,
  { bits: 32, wrapper: { ...wrapper, target: "0x28" } },
  1,
  "REFUTED",
);
await check(
  "wrapper wrong arg",
  wrapperBytes,
  { bits: 32, wrapper: { ...wrapper, args: ["w1"] } },
  1,
  "REFUTED",
);
await check(
  "wrapper wrong constant",
  wrapperBytes,
  { bits: 32, wrapper: { ...wrapper, w0: 0 } },
  1,
  "REFUTED",
);
await check(
  "wrapper arbitrary callee output",
  wrapperBytes.replace("20008052", "e003002a"),
  { bits: 32, wrapper },
  1,
  "post-call registers",
);
await check(
  "wrapper damaged frame",
  wrapperBytes.replace("fd7bc1a8", "fd7bc2a8"),
  { bits: 32, wrapper },
  2,
  "unsupported wrapper",
);
await check(
  "wrapper wrong auth key",
  wrapperBytes.replace("ff2303d5", "bf2303d5"),
  { bits: 32, wrapper },
  2,
  "unsupported wrapper",
);
await check(
  "wrapper mixed claims",
  wrapperBytes,
  { bits: 32, wrapper, returns: "1" },
  2,
  "standalone",
);
const dispatchBytes =
  "hex://480000d008210191080140b9490000d029310191290140b90801092a4800003454060014480000d008a10091080140b948000034a70500144f050014";
const dispatch: Contract = {
  bits: 64,
  flow: {
    steps: [
      { read: "0xa048", bits: 32 },
      { read: "0xa04c", bits: 32 },
      { when: "(m0 | m1) != 0", tail: { target: "0x1970", args: ["x0"] } },
      { read: "0xa028", bits: 32 },
      { when: "m2 != 0", tail: { target: "0x16d0", args: ["x0"] } },
    ],
    tail: { target: "0x1574", args: ["x0"] },
  },
};
await check(
  "dispatch inference",
  dispatchBytes,
  "--infer aarch64",
  0,
  '"when":"(m0 | m1) != 0"',
);
await check("dispatch replay", dispatchBytes, dispatch, 0, "PROVED all exits");
for (
  const [name, from, to] of [
    ["first destination", "54060014", "55060014"],
    ["second destination", "a7050014", "a8050014"],
    ["fallback", "4f050014", "4e050014"],
    ["flag polarity", "48000034", "48000035"],
    ["forwarded argument", "0801092a", "0001092a"],
    ["read offset", "08a10091", "08b10091"],
  ]
) {
  await check(
    "dispatch refutes " + name,
    dispatchBytes.replace(from, to),
    dispatch,
    1,
    "REFUTED",
  );
}
const byteWrapper =
  "hex://7f2303d5ff8300d1fd7b01a9fd430091a0f31f38a10700d120008052220080520500009400008052fd7b41a9ff830091ff0f5fd6000000f9c0035fd6";
const writeByte: Contract = {
  bits: 32,
  wrapper: { target: "0x34", args: ["1", "&byte(x0)", "1"], w0: 0 },
};
await check(
  "byte wrapper infer",
  byteWrapper,
  "--infer aarch64",
  0,
  "&byte(x0)",
);
await check("byte wrapper replay", byteWrapper, writeByte, 0, "PROVED wrapper");
for (
  const [name, from, to] of [
    ["source", "a0f31f38", "a1f31f38"],
    ["pointer", "a10700d1", "a10b00d1"],
    ["value", "22008052", "42008052"],
    ["slot", "a0f31f38", "a0e31f38"],
  ]
) {
  await check(
    "byte wrapper wrong " + name,
    byteWrapper.replace(from, to),
    writeByte,
    1,
    "REFUTED",
  );
}
await check(
  "byte wrapper saved slot",
  byteWrapper.replace("a0f31f38", "a0030038"),
  writeByte,
  2,
  "unsupported wrapper",
);
await check(
  "byte wrapper unbalanced SP",
  byteWrapper.replace("ff830091", "ff430091"),
  writeByte,
  2,
  "unsupported wrapper",
);
