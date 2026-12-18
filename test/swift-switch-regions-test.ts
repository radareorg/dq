import { block, op, render, ret } from "./fixtures/swift-cfg.ts";
import { GlobalConfig } from "../src/utils/Config.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("error");
GlobalConfig.set("lang", "swift");

function dispatch(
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

const store = (addr: number, reg: string) =>
  op(addr, "store", "str " + reg + ", [x8]", reg + ",x8,=[8]");
const call = (addr: number, name: string) => ({
  ...op(addr, "call", "bl sym.imp." + name),
  jump: 0x9000 + addr,
});

// Compare complete bodies, including the relative order and multiplicity
// of stores, calls and exits. Whitespace is a renderer choice.
function expectBody(
  code: string,
  diagnostics: readonly string[],
  body: string,
) {
  const compact = (s: string) => s.replace(/\s+/g, " ").trim();
  if (
    diagnostics.length ||
    compact(code) !== compact("func probe() { " + body + " }")
  ) {
    throw Error(diagnostics.join("\n") + "\n" + code);
  }
}

for (const extra of [0x1020, 0x1050]) {
  const { code, diagnostics } = render([
    dispatch(0x1000, "x8", [0x1010, 0x1030], 0x1040),
    block([store(0x1010, "x0")], extra),
    block([store(extra, "x19")], 0x1060),
    block([store(0x1030, "x1")], 0x1060),
    block([store(0x1040, "x2")], 0x1060),
    block([ret(0x1060)]),
  ]);
  expectBody(
    code,
    diagnostics,
    `
    switch x8 {
      case 0: (x8).pointee = x0 (x8).pointee = x19
      case 1: (x8).pointee = x1
      default: (x8).pointee = x2
    }
    return
  `,
  );
}

{
  const { code, diagnostics } = render([
    dispatch(0x1000, "x8", [0x1010, 0x1020, 0x1030, 0x1010], 0x1040),
    block([call(0x1010, "alpha")], 0x1050),
    block([call(0x1020, "beta")], 0x1050),
    block([call(0x1030, "gamma")], 0x1060),
    block([call(0x1040, "other")], 0x1060),
    block([call(0x1050, "extra")], 0x1060),
    block([call(0x1060, "finish"), ret(0x1064)]),
  ]);
  expectBody(
    code,
    diagnostics,
    `
    switch x8 {
      case 0: fallthrough
      case 3: alpha() extra()
      case 1: beta() extra()
      case 2: gamma()
      default: other()
    }
    finish()
    return
  `,
  );
}
for (const complete of [true, false]) {
  const { code, diagnostics } = render([
    dispatch(0x1000, "x8", [0x1010, 0x1020], 0x1030),
    block([call(0x1010, "alpha")], 0x1040),
    block([call(0x1020, "beta")], 0x1040),
    block([call(0x1030, "other")], 0x1040),
    dispatch(0x1040, "x19", [0x1050, 0x1060], complete ? 0x1070 : undefined),
    block([store(0x1050, "x0"), ret(0x1054)]),
    block([store(0x1060, "x1"), ret(0x1064)]),
    ...(complete ? [block([store(0x1070, "x2"), ret(0x1074)])] : []),
  ]);
  if (complete) {
    expectBody(
      code,
      diagnostics,
      `
      var x0: Int64
      switch x8 {
        case 0: x0 = alpha()
        case 1: x0 = beta()
        default: x0 = other()
      }
      switch x19 {
        case 0: (x8).pointee = x0 return
        case 1: (x8).pointee = x1 return
        default: (x8).pointee = x2 return
      }
    `,
    );
  } else if (
    !code.includes("switch x8") ||
    code.includes("switch x19") ||
    !code.includes(
      '__reflow_control_indirect_jump(x19, targets: ["label_1050", "label_1060"])',
    ) ||
    !code.includes('__reflow_label("label_1050")') ||
    !code.includes('__reflow_label("label_1060")') ||
    !diagnostics.some((d) => d.includes("unresolved control flow"))
  ) {
    throw Error(code);
  }
}

{
  const { code, diagnostics } = render([
    dispatch(0x1000, "x8", [0x1010, 0x1020], 0x1030),
    dispatch(0x1010, "x19", [0x1040, 0x1050], 0x1060),
    block([call(0x1020, "other"), ret(0x1024)]),
    block([ret(0x1030)]),
    block([call(0x1040, "alpha"), ret(0x1044)]),
    block([call(0x1050, "beta"), ret(0x1054)]),
    block([call(0x1060, "gamma"), ret(0x1064)]),
  ]);
  expectBody(
    code,
    diagnostics,
    `
    switch x8 {
      case 0:
        switch x19 {
          case 0: alpha() return
          case 1: beta() return
          default: gamma() return
        }
      case 1: other() return
      default: return
    }
  `,
  );
}
{
  const { code, diagnostics } = render([
    dispatch(0x1000, "x8", [0x1010, 0x1020], 0x1030),
    block(
      [op(0x1010, "cjmp", "cbz x1, 0x1050", "x1,!,?{,0x1050,pc,:=,}")],
      0x1050,
      0x1014,
    ),
    block([call(0x1014, "alpha")], 0x1040),
    block([call(0x1020, "other")], 0x1040),
    block([call(0x1030, "beta")], 0x1040),
    block(
      [
        call(0x1040, "step"),
        op(0x1044, "cjmp", "cbnz x19, 0x1000", "x19,?{,0x1000,pc,:=,}"),
      ],
      0x1000,
      0x1048,
    ),
    block([ret(0x1048)]),
    block([call(0x1050, "gamma")], 0x1040),
  ]);
  expectBody(
    code,
    diagnostics,
    `
    repeat {
      switch x8 {
        case 0: if (x1 == 0) { gamma() } else { alpha() }
        case 1: other()
        default: beta()
      }
      step()
    } while (x19 != 0)
    return
  `,
  );
}
{
  const { code, diagnostics } = render([
    block(
      [op(0x1000, "cjmp", "cbz x1, 0x1050", "x1,!,?{,0x1050,pc,:=,}")],
      0x1050,
      0x1004,
    ),
    dispatch(0x1004, "x8", [0x1010, 0x1020], 0x1030),
    block([call(0x1010, "alpha")], 0x1000),
    block([call(0x1020, "other")], 0x1040),
    block([call(0x1030, "beta")], 0x1040),
    block([call(0x1040, "step")], 0x1000),
    block([ret(0x1050)]),
  ]);
  expectBody(
    code,
    diagnostics,
    `
    while (x1 != 0) {
      switch x8 {
        case 0: alpha()
        case 1: other() step()
        default: beta() step()
      }
    }
    return
  `,
  );
}

// A common continuation does not establish an implicit default. A
// repeated label naming different blocks is not a valid Swift switch.
for (const missing of [true, false]) {
  const jump = dispatch(
    0x1000,
    "x8",
    [0x1010, 0x1020],
    missing ? undefined : 0x1030,
  );
  if (!missing) jump.switchOp!.cases[1].value = 0;
  const { code, diagnostics } = render([
    jump,
    block([call(0x1010, "alpha")], 0x1030),
    block([call(0x1020, "beta")], 0x1030),
    block([ret(0x1030)]),
  ]);
  if (
    code.includes("switch ") ||
    !code.includes("__reflow_control_indirect_jump") ||
    !code.includes("alpha()") || !code.includes("beta()") ||
    !diagnostics.some((d) => d.includes("unresolved control flow"))
  ) throw Error(code);
}
