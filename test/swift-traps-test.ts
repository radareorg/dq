// Synthetic decoder facts only. Run the same pipeline as pdq, including
// dataflow, region recovery, late cleanup, and Swift rendering.
import { CFGNormalizer } from "../src/analysis/CFGNormalizer.ts";
import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { decompileFunction } from "../src/engine/Decompiler.ts";
import { JSONCodeGenerator } from "../src/codegen/StructuredCodeGenerator.ts";
import {
  ConditionalEffectExpression,
  IROpcode,
  SystemEffectExpression,
  UnimplementedExpression,
  UnknownEffectExpression,
  UnknownValueExpression,
} from "../src/ir/IR.ts";
import type {
  BasicBlockInfo,
  InstructionInfo,
} from "../src/r2/RadareInterface.ts";
import { GlobalConfig } from "../src/utils/Config.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("error");
GlobalConfig.set("lang", "swift");
function check(value: unknown, name: string, output = ""): asserts value {
  if (!value) throw new Error(name + "\n" + output);
  console.log("PASS " + name);
}

const op = (
  addr: number,
  type: string,
  opcode: string,
  esil = "",
): InstructionInfo => ({ addr, size: 4, type, opcode, esil });
const block = (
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
const ret = (addr: number) => op(addr, "ret", "ret");
const trap = (addr: number) => op(addr, "trap", "brk 7", "0,7,TRAP");
function render(blocks: BasicBlockInfo[], language = "swift") {
  const host: any = {
    isDartSnapshot: () => false,
    getRegisterProfile: () => ({
      alias_info: [["A0", "x0"], ["A1", "x1"], ["R0", "x0"], ["PC", "pc"], [
        "SP",
        "sp",
      ]]
        .map(([role_str, reg]) => ({ role_str, reg })),
      reg_info: ["x0", "x1", "x2", "x8", "x19", "pc", "sp", "vf", "zf"].map((
        name,
        i,
      ) => ({
        name,
        size: name.endsWith("f") ? 1 : 64,
        offset: i * 64,
        type_str: "gpr",
      })),
    }),
    getFunctions:
      () => [{ addr: 0x1000, size: 0x40, callconv: "native", name: "probe" }],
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

const decoded = new CFGNormalizer({
  getOpsAt: () => [op(0x1010, "ill", "ud2"), ret(0x1014)],
}).normalize({
  blocks: [
    block([{
      ...op(0x1000, "cjmp", "b.vs 0x1010"),
      jump: 0x1010,
      fail: 0x1004,
    }]),
    block([ret(0x1004)]),
  ],
});
check(
  decoded.blocks[0].succs.length === 2 &&
    decoded.blocks[2].ops.length === 1 && !decoded.blocks[2].succs.length,
  "instruction-level edges materialize exactly one trap",
);

for (const taken of [true, false]) {
  const branch = taken ? "vs" : "vc";
  const { ir, code, diagnostics } = render([
    block(
      [
        op(
          0x1000,
          "add",
          "adds x0, x0, x1",
          "x1,-1,*,x0,==,63,$o,vf,:=,x1,x0,+,x0,=",
        ),
        op(
          0x1004,
          "cjmp",
          "b." + branch + " 0x1010",
          (taken ? "vf" : "vf,!") + ",?{,0x1010,pc,:=,}",
        ),
      ],
      0x1010,
      0x1008,
    ),
    block([taken ? ret(0x1008) : trap(0x1008)]),
    block([taken ? trap(0x1010) : ret(0x1010)]),
  ]);
  const exit = ir.basicBlocks.get(taken ? 0x1010 : 0x1008)!;
  const stop = exit.instructions[0];
  check(
    ir.entryBlock.successors.size === 2 &&
      exit.predecessors.has(ir.entryBlock) &&
      !exit.successors.size && stop.opcode === IROpcode.Trap &&
      stop.expr instanceof SystemEffectExpression && stop.expr.terminates &&
      !stop.unlifted && !diagnostics.length,
    "overflow trap is a known exit on " + branch,
    code,
  );
  check(
    /addingReportingOverflow.*\.overflow[\s\S]*if overflow_\w+ \{\s*fatalError\("trap 7"\)/
      .test(code) &&
      !/\bvf\b|return 0|reflow_branch/.test(code),
    "guard reads the pre-add inputs on " + branch,
    code,
  );
}
{
  const { code, ir } = render([
    block([op(0x1000, "cjmp", "cbz x0, 0x1010")], 0x1010, 0x1004),
    block([ret(0x1004)]),
    block([trap(0x1010), ret(0x1014)], 0x1004),
  ]);
  const exit = ir.basicBlocks.get(0x1010)!;
  check(
    exit.instructions.length === 1 && !exit.successors.size &&
      /if .*== 0.*\{\s*fatalError/.test(code),
    "a zero guard with no ESIL uses the decoded predicate and ends at brk",
    code,
  );
}
{
  const { code } = render([
    block(
      [
        op(0x1000, "cmp", "cmp x0, x1", "x1,x0,==,$z,zf,:=,64,$b,!,cf,:="),
        op(0x1004, "cjmp", "b.hs 0x1010", "cf,?{,0x1010,pc,:=,}"),
      ],
      0x1010,
      0x1008,
    ),
    block([ret(0x1008)]),
    block([trap(0x1010)]),
  ]);
  check(
    /UInt64\(truncatingIfNeeded: x0\) >= UInt64\(truncatingIfNeeded: x1\)/.test(
      code,
    ) &&
      code.includes('fatalError("trap 7")'),
    "unsigned bounds guard reinterprets signed inputs without an earlier conversion trap",
    code,
  );
}
for (const esil of ["", "1,x2,=,0,GOTO"]) {
  const { ir, code, diagnostics, ast } = render([
    block([op(0x1000, "cjmp", "mystery 0x1010", esil)], 0x1010, 0x1004),
    block([ret(0x1004)]),
    block([trap(0x1010)]),
  ]);
  const inst = ir.entryBlock.instructions[0];
  check(
    inst.expr instanceof ConditionalEffectExpression &&
      inst.expr.condition instanceof UnknownValueExpression &&
      code.includes("__reflow_unknown_value") && code.includes("fatalError") &&
      diagnostics.some((d) =>
        d.includes("unknown values") && d.includes("0x1000")
      ),
    "absent predicate keeps both successors " + esil,
    code,
  );
  if (esil) {
    check(
      inst.exprs?.[0] instanceof UnknownEffectExpression &&
        code.includes("__reflow_unknown_effect") &&
        !code.includes("x2 = 1") &&
        JSON.parse(new JSONCodeGenerator().generateFunction(ast)).root
          .diagnostics.length,
      "partial ESIL is quarantined alongside the branch and reported in JSON",
      code,
    );
  }
}
{
  const { ir, code, diagnostics } = render([block([
    op(0x1000, "mov", "mov x19, 5", "5,x19,="),
    op(0x1004, "store", "str x1, [x2]"),
    op(0x1008, "store", "str x19, [x8]", "x19,x8,=[8]"),
    ret(0x100c),
  ])]);
  check(
    ir.entryBlock.instructions[1].expr instanceof UnimplementedExpression &&
      code.includes("__reflow_unknown_effect") && code.includes("str x1") &&
      diagnostics.some((d) =>
        d.includes("unknown effects") && d.includes("0x1004")
      ) &&
      !code.includes(".pointee = 5"),
    "missing store ESIL blocks propagation",
    code,
  );
}
{
  const { code, diagnostics } = render([
    block([op(0x1000, "jmp", "b 0x5000")], 0x5000),
  ]);
  check(
    code.includes('__reflow_branch(to: "label_5000")') &&
      !code.includes("__reflow_label") &&
      !code.includes("return") && diagnostics.some((d) => d.includes("0x5000")),
    "an external branch without a body cannot fall through to a made-up label",
    code,
  );
}
{
  const { code, diagnostics } = render([block([op(0x1000, "ujmp", "br x8")])]);
  check(
    code.includes("__reflow_control_indirect_jump(x8)") &&
      !code.includes("return") &&
      diagnostics.some((d) => d.includes("unresolved control flow")),
    "missing indirect transfer lift is an explicit terminal",
    code,
  );
}
{
  const dispatch = block([op(0x1000, "ujmp", "br x8", "x8,pc,=")]);
  dispatch.switchOp = {
    addr: 0x1000,
    minVal: 0,
    maxVal: 1,
    cases: [{ addr: 0x2000, value: 0, jump: 0x1010 }, {
      addr: 0x2004,
      value: 1,
      jump: 0x1020,
    }],
  };
  const { code, diagnostics } = render([
    dispatch,
    block([trap(0x1010)]),
    block([ret(0x1020)]),
  ]);
  check(
    code.includes(
      '__reflow_control_indirect_jump(x8, targets: ["label_1010", "label_1020"])',
    ) && code.includes('__reflow_label("label_1010")') &&
      code.includes("fatalError") &&
      diagnostics.some((d) => d.includes("unresolved control flow")),
    "unstructured switch keeps its dispatch and trap",
    code,
  );
  dispatch.ops[0].esil = "1,x2,=,0,GOTO";
  const failed = render([
    dispatch,
    block([trap(0x1010)]),
    block([ret(0x1020)]),
  ]);
  check(
    failed.code.includes("__reflow_unknown_effect") &&
      failed.code.includes("__reflow_control_indirect_jump") &&
      failed.code.includes('__reflow_label("label_1020")') &&
      !failed.code.includes("x2 = 1"),
    "failed dispatch retains opaque effects and named targets",
    failed.code,
  );
}
{
  const { code, ir } = render([
    block(
      [op(0x1000, "cjmp", "cbz x0, 0x1020", "x0,!,?{,0x1020,pc,:=,}")],
      0x1020,
      0x1004,
    ),
    block(
      [op(0x1004, "cjmp", "cbz x1, 0x1020", "x1,!,?{,0x1020,pc,:=,}")],
      0x1020,
      0x1008,
    ),
    block([ret(0x1008)]),
    block([trap(0x1020)]),
  ]);
  check(
    ir.basicBlocks.get(0x1020)?.predecessors.size === 2 &&
      (code.match(/fatalError/g) ?? []).length === 2,
    "both guards on a shared trap survive",
    code,
  );
}
{
  function arc(on: boolean) {
    GlobalConfig.set("elide.arc", on ? "true" : "false");
    return render([
      block(
        [
          { ...op(0x1000, "call", "bl sym.imp.swift_release"), jump: 0x9000 },
          op(0x1004, "cjmp", "cbz x1, 0x1010", "x1,!,?{,0x1010,pc,:=,}"),
        ],
        0x1010,
        0x1008,
      ),
      block([ret(0x1008)]),
      block([trap(0x1010)]),
    ]);
  }
  const visible = arc(false), elided = arc(true);
  check(
    visible.code.includes("swift_release") &&
      !elided.code.includes("swift_release") &&
      visible.code.slice(visible.code.indexOf("if ")) ===
        elided.code.slice(elided.code.indexOf("if ")) &&
      visible.ir.entryBlock.successors.size === 2 &&
      elided.ir.entryBlock.successors.size === 2,
    "ARC visibility has no effect on a guard",
    visible.code + elided.code,
  );
}
{
  const dispatch = block([op(0x1000, "ujmp", "br x8", "x8,pc,=")]);
  dispatch.switchOp = {
    addr: 0x1000,
    minVal: 0,
    maxVal: 1,
    defaultAddr: 0x1040,
    cases: [{ addr: 0x2000, value: 0, jump: 0x1010 }, {
      addr: 0x2004,
      value: 1,
      jump: 0x1030,
    }],
  };
  const clean = render([
    dispatch,
    block([trap(0x1010)]),
    block([ret(0x1030)]),
    block([ret(0x1040)]),
  ]);
  check(
    clean.code.includes("switch ") && !clean.code.includes("indirect_jump") &&
      /case 0:\s*fatalError\("trap 7"\)\s*case 1:/.test(clean.code),
    "a structured terminal switch consumes its dispatch and never falls through a trap",
    clean.code,
  );
  for (const extra of [0x1020, 0x1050]) {
    const store = (addr: number, reg: string) =>
      op(addr, "store", "str " + reg + ", [x8]", reg + ",x8,=[8]");
    const { code, diagnostics } = render([
      dispatch,
      block([store(0x1010, "x0")], extra),
      block([store(extra, "x19")], 0x1060),
      block([store(0x1030, "x1")], 0x1060),
      block([store(0x1040, "x2")], 0x1060),
      block([ret(0x1060)]),
    ]);
    check(
      code.includes("__reflow_control_indirect_jump") &&
        /label_1010"\)\s+\(x8\).pointee = x0\s+\(x8\).pointee = x19\s+return/
          .test(code) &&
        /label_1030"\)\s+\(x8\).pointee = x1\s+return/.test(code) &&
        /label_1040"\)\s+\(x8\).pointee = x2\s+return/.test(code) &&
        (code.match(/\.pointee = x19/g) ?? []).length === 1 &&
        diagnostics.length,
      "a multi-block arm retains its extra store and target at " +
        extra.toString(16),
      code,
    );
  }
}
