// Synthetic decoder facts only. Run the same pipeline as pdq, including
// dataflow, region recovery, late cleanup, and Swift rendering.
import { IRBuilder } from "../../src/analysis/IRBuilder.ts";
import { decompileFunction } from "../../src/engine/Decompiler.ts";
import type {
  BasicBlockInfo,
  InstructionInfo,
} from "../../src/r2/RadareInterface.ts";
export const op = (
  addr: number,
  type: string,
  opcode: string,
  esil = "",
): InstructionInfo => ({ addr, size: 4, type, opcode, esil });
export const block = (
  ops: InstructionInfo[],
  jump?: number,
  fail?: number,
): BasicBlockInfo => ({
  addr: ops[0].addr,
  size: ops.length * 4,
  ops,
  jump,
  fail,
  succs: [],
});
export const ret = (addr: number) => op(addr, "ret", "ret");
export const trap = (addr: number) => op(addr, "trap", "brk 7", "0,7,TRAP");
export function render(
  blocks: BasicBlockInfo[],
  language = "swift",
  name = "probe",
  readHex?: (address: number, size: number) => string,
) {
  const host: any = {
    readHex,
    isDartSnapshot: () => false,
    getRegisterProfile: () => ({
      alias_info: [["A0", "x0"], ["A1", "x1"], ["R0", "x0"], ["PC", "pc"], [
        "SP",
        "sp",
      ]]
        .map(([role_str, reg]) => ({ role_str, reg })),
      reg_info: [
        "x0",
        "x1",
        "x2",
        "x8",
        "x19",
        "x21",
        "x22",
        "pc",
        "sp",
        "vf",
        "zf",
      ].map((
        name,
        i,
      ) => ({
        name,
        size: name.endsWith("f") ? 1 : 64,
        offset: i * 64,
        type_str: "gpr",
      })),
    }),
    getFunctions: () => [{
      addr: 0x1000,
      size: Math.max(...blocks.map((b) => b.addr + (b.size ?? 0))) - 0x1000,
      callconv: "native",
      name,
    }],
    getFunctionSignature: () => ({
      ret: "void",
      args: [],
      reflowExactSignature: true,
    }),
    getFunctionCFG: () => ({ blocks }),
    getFunctionVars: () => [],
    getComments: () => [],
    getStrings: () => [],
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
  };
  const ir = new IRBuilder(host, language).buildIRForFunctionAt(0x1000)!;
  const result = decompileFunction(ir, host, language);
  const code = result.renderer.generateFunction(result.ast);
  return { ...result, code };
}

export function dispatch(
  addr: number,
  reg: string,
  targets: number[],
  defaultAddr?: number,
) {
  const b = block([op(addr, "ujmp", "br " + reg, reg + ",pc,=")]);
  b.switchOp = {
    addr,
    minVal: 0,
    maxVal: targets.length - 1,
    defaultAddr,
    cases: targets.map((jump, value) => ({
      addr: addr + 0x1000 + value * 4,
      value,
      jump,
    })),
  };
  return b;
}

export const store = (addr: number, reg: string) =>
  op(addr, "store", "str " + reg + ", [x8]", reg + ",x8,=[8]");
export const call = (addr: number, name: string) => ({
  ...op(addr, "call", "bl sym.imp." + name),
  jump: 0x9000 + addr,
});

// Cases 0 and 3 share an entry. They do work before entering case 1.
// The default exits before the second switch.
export function fallthroughBlocks(reverse: boolean) {
  const [alpha, beta] = reverse ? [0x1020, 0x1010] : [0x1010, 0x1020];
  return [
    dispatch(0x1000, "x21", [alpha, beta, 0x1030, alpha], 0x1040),
    block([call(alpha, "alpha")], beta),
    block([call(beta, "beta")], 0x1050),
    block([call(0x1030, "gamma")], 0x1050),
    block([call(0x1040, "other"), ret(0x1044)]),
    block([call(0x1050, "extra")], 0x1060),
    dispatch(0x1060, "x22", [0x1070, 0x1080], 0x1090),
    block([store(0x1070, "x19"), ret(0x1074)]),
    block([store(0x1080, "x21"), ret(0x1084)]),
    block([store(0x1090, "x22"), ret(0x1094)]),
  ];
}

// A signed partition followed by sparse equality checks. One path reaches
// the default through a direct branch, two keys share the same call.
export function sparseBlocks(reverse = false, change = "") {
  const reuse = change.startsWith("reuse");
  const [low, high, last, right] = reverse
    ? [0x1080, 0x1060, 0x1040, 0x1020]
    : [0x1020, 0x1040, 0x1060, 0x1080];
  const test = (at: number, n: number, yes: number, no: number, cc = "eq") => {
    const reg = at === high && change === "selector" ? "x21" : "x19";
    const ops = [];
    if (at === high && change === "call") ops.push(call(at, "effect"));
    if (at === high && change === "overwrite") {
      ops.push(op(at, "mov", "mov x19, x21", "x21,x19,="));
    }
    const cmp = at + 4 * ops.length;
    const cond = cc === "gt"
      ? "vf,nf,^,!,zf,!,&"
      : cc === "hs"
      ? "cf"
      : cc === "ne"
      ? "zf,!"
      : "zf";
    if (at === high && reuse) {
      if (change === "reuse-call") ops.push(call(at, "effect"));
    } else {ops.push(
        op(
          cmp,
          "cmp",
          "cmp " + reg + ", " + n,
          n + "," + reg + ",==,$z,zf,:=,64,$b,!,cf,:=",
        ),
      );}
    ops.push(
      op(
        at + 4 * ops.length,
        "cjmp",
        "b." + cc + " 0x" + yes.toString(16),
        cond + ",?{," + yes + ",pc,:=,}",
      ),
    );
    return block(ops, yes, no);
  };
  return [
    reuse
      ? test(0x1000, 40, high, low, "hs")
      : test(0x1000, 39, high, low, "gt"),
    test(low, 1, 0x1100, last),
    test(last, 5, change === "reuse-join" ? high : 0x1140, 0x1110, "ne"),
    test(high, 40, 0x1120, right),
    test(right, 128, 0x1100, 0x10a0),
    block([op(0x10a0, "jmp", "b 0x1140", "0x1140,pc,:=")], 0x1140),
    block([call(0x1100, "alpha")], 0x1150),
    block([call(0x1110, "beta")], 0x1150),
    block([call(0x1120, "gamma")], 0x1150),
    block([call(0x1140, "other")], 0x1150),
    block([call(0x1150, "finish"), ret(0x1154)]),
  ];
}

// An unsigned guard excludes negative inputs before a signed partition.
// The three values 2...4 all reach the same body without equality tests.
export function rangeBlocks(reg: "x19" | "w19", reverse = false) {
  const [low, high] = reverse ? [0x1040, 0x1020] : [0x1020, 0x1040];
  const test = (
    at: number,
    limit: number,
    cc: string,
    cond: string,
    yes: number,
    no: number,
  ) =>
    block(
      [
        op(
          at,
          "cmp",
          `cmp ${reg}, ${limit}`,
          `${limit},${reg},==,$z,zf,:=,${reg === "w19" ? 32 : 64},$b,!,cf,:=`,
        ),
        op(
          at + 4,
          "cjmp",
          `b.${cc} 0x${yes.toString(16)}`,
          `${cond},?{,${yes},pc,:=,}`,
        ),
      ],
      yes,
      no,
    );
  return [
    test(0x1000, 7, "hi", "zf,!,cf,&", 0x10a0, low),
    test(low, 2, "lo", "cf,!", 0x1070, high),
    test(high, 5, "lt", "vf,nf,^", 0x1080, 0x1060),
    test(0x1060, 6, "eq", "zf", 0x1090, 0x10a0),
    block([call(0x1070, "alpha")], 0x10b0),
    block([call(0x1080, "beta")], 0x10b0),
    block([call(0x1090, "gamma")], 0x10b0),
    block([call(0x10a0, "other")], 0x10b0),
    block([call(0x10b0, "finish"), ret(0x10b4)]),
  ];
}

// Move the common continuation before the default and one case. The
// independently encoded tables exercise offsets on both sides of the base.
export function tableBytes(signed: boolean, earlyJoin: boolean) {
  if (!signed) return earlyJoin ? "0c00040c" : "04000c04";
  return earlyJoin
    ? "10000000e0fffffff0ffffff10000000"
    : "f0ffffffe0ffffff10000000f0ffffff";
}

export function tableBlocks(
  reported: boolean,
  signed = false,
  earlyJoin = false,
) {
  const [alpha, join] = earlyJoin ? [0x1070, 0x1050] : [0x1050, 0x1070];
  const guard = block(
    [
      op(0x1000, "cmp", "cmp x19, 3", "3,x19,==,$z,zf,:=,64,$b,!,cf,:="),
      op(0x1004, "cjmp", "b.hi 0x1060", "zf,!,cf,&,?{,0x1060,pc,:=,}"),
    ],
    0x1060,
    0x1008,
  );
  const table = block([
    op(0x1008, "lea", "adr x8, 0x4000", "0x4000,x8,="),
    op(0x100c, "lea", "adr x21, 0x1040", "0x1040,x21,="),
    op(0x1010, "load", "ldrb w22, [x8, x19]", "x19,x8,+,[1],w22,="),
    op(0x1014, "add", "add x21, x21, x22, lsl 2", "2,x22,<<,x21,+,x21,="),
    op(0x1018, "ujmp", "br x21", "x21,pc,="),
  ]);
  if (signed) {
    table.ops[1] = op(0x100c, "lea", "adr x21, 0x1060", "0x1060,x21,=");
    table.ops[2] = op(
      0x1010,
      "load",
      "ldrsw x22, [x8, x19, lsl 2]",
      "2,x19,<<,x8,+,[4],x22,=",
    );
    table.ops[3] = op(0x1014, "add", "add x21, x21, x22", "x22,x21,+,x21,=");
  }
  if (reported) {
    table.rawSwitchOp = {
      addr: 0x1018,
      defval: 0x1060,
      daddr: 0x4000,
      dsize: signed ? 4 : 1,
      amount: 4,
      cases: [alpha, 0x1040, join, alpha].map((jump, value) => ({
        jump,
        value,
      })),
    };
  }
  return [
    guard,
    table,
    block([call(0x1040, "beta")], join),
    block([call(alpha, "alpha")], join),
    block([call(0x1060, "other")], join),
    block([call(join, "finish"), ret(join + 4)]),
  ];
}

// Normalize to 0...3 before the unsigned bounds check. A reused index
// register and a fresh scratch register have identical dispatch semantics.
export function biasedTableBlocks(min: number, inplace: boolean) {
  const blocks = tableBlocks(true);
  const [guard, table] = blocks;
  const index = inplace ? "x19" : "x1";
  const kind = min < 0 ? "add" : "sub";
  guard.ops = [
    op(
      0x1000,
      kind,
      `${kind} ${index}, x19, ${Math.abs(min)}`,
      `${Math.abs(min)},x19,${min < 0 ? "+" : "-"},${index},=`,
    ),
    op(
      0x1004,
      "cmp",
      `cmp ${index}, 3`,
      `3,${index},==,$z,zf,:=,64,$b,!,cf,:=`,
    ),
    { ...guard.ops[1], addr: 0x1008 },
  ];
  guard.size = 12;
  guard.fail = table.addr = 0x100c;
  table.ops[2] = op(
    0x1010,
    "load",
    `ldrb w22, [x8, ${index}]`,
    `${index},x8,+,[1],w22,=`,
  );
  for (const inst of table.ops) inst.addr += 4;
  table.rawSwitchOp!.addr = 0x101c;
  return blocks;
}

export function maskedTableBlocks() {
  const blocks = biasedTableBlocks(10, true);
  blocks[0].ops[0] = op(0x1000, "and", "and x19, x19, 7", "7,x19,&,x19,=");
  return blocks;
}
