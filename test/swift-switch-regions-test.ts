import {
  biasedTableBlocks,
  block,
  call,
  dispatch,
  fallthroughBlocks,
  maskedTableBlocks,
  op,
  rangeBlocks,
  render,
  ret,
  sparseBlocks,
  store,
  tableBlocks,
} from "./fixtures/swift-cfg.ts";
import { GlobalConfig } from "../src/utils/Config.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("error");
GlobalConfig.set("lang", "swift");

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

{
  const masked = maskedTableBlocks();
  const result = render(masked, "swift", "probe", () => "04000c04");
  if (
    !result.code.includes("switch (x19 & 7)") ||
    !result.code.includes("case 0, 3:") ||
    result.code.includes("case 4:") || result.diagnostics.length
  ) throw Error(result.code);
}

for (const min of [10, -2]) {
  for (const inplace of [true, false]) {
    const blocks = biasedTableBlocks(min, inplace);
    const result = render(blocks, "swift", "probe", () => "04000c04");
    expectBody(
      result.code,
      result.diagnostics,
      `
      switch x19 {
        case ${min}, ${min + 3}: alpha()
        case ${min + 1}: beta()
        case ${min + 2}: break
        default: other()
      }
      finish()
      return
    `,
    );
    // The biased value can itself be live in an arm.
    blocks[2] = block([
      store(0x1040, inplace ? "x19" : "x1"),
      call(0x1044, "beta"),
    ], 0x1070);
    const live = render(blocks, "swift", "probe", () => "04000c04");
    if (
      !live.code.includes("case 0, 3:") ||
      !live.code.includes(min < 0 ? "&+" : "&-") ||
      !live.code.includes(".pointee =")
    ) throw Error(live.code);
  }
}

for (const reported of [false, true]) {
  const { code, diagnostics } = render(
    tableBlocks(reported),
    "swift",
    "probe",
    () => "04000c04",
  );
  expectBody(
    code,
    diagnostics,
    `
    switch x19 {
      case 0, 3: alpha()
      case 1: beta()
      case 2: break
      default: other()
    }
    finish()
    return
  `,
  );
  for (const hex of reported ? ["0400", "00000c04"] : ["0400"]) {
    const partial = render(tableBlocks(reported), "swift", "probe", () => hex);
    if (
      partial.code.includes("switch ") ||
      !partial.code.includes("__reflow_control_indirect_jump(x21") ||
      !partial.diagnostics.some((d) =>
        d.includes("unresolved control flow") && d.includes("0x1018")
      )
    ) throw Error(partial.code);
  }
}

// Compact halfword offsets count instructions. Doubleword offsets can
// point backwards, including through a zero-extended W index.
for (const width of [2, 8]) {
  for (const reported of [false, true]) {
    const blocks = tableBlocks(reported, width === 8);
    const table = blocks[1];
    if (table.rawSwitchOp) table.rawSwitchOp.dsize = width;
    table.ops[2] = width === 2
      ? op(
        0x1010,
        "load",
        "ldrh w22, [x8, x19, lsl 1]",
        "1,x19,<<,x8,+,[2],w22,=",
      )
      : op(
        0x1010,
        "load",
        "ldr x22, [x8, w19, uxtw 3]",
        "3,w19,<<,x8,+,[8],x22,=",
      );
    const bytes = width === 2
      ? "040000000c000400"
      : "f0ffffffffffffffe0ffffffffffffff1000000000000000f0ffffffffffffff";
    const run = (hex: string) =>
      render(
        blocks,
        "swift",
        "probe",
        (addr, n) => addr === 0x4000 && n === 4 * width ? hex : "",
      );
    const { code, diagnostics } = run(bytes);
    expectBody(
      code,
      diagnostics,
      `
      switch x19 {
        case 0, 3: alpha()
        case 1: beta()
        case 2: break
        default: other()
      }
      finish()
      return
    `,
    );
    if (table.rawSwitchOp) table.rawSwitchOp.cases!.pop();
    const partial = run(bytes.slice(0, -2 * width));
    if (
      partial.code.includes("switch ") ||
      !partial.code.includes("__reflow_control_indirect_jump(x21") ||
      !partial.diagnostics.some((d) => d.includes("0x1018"))
    ) throw Error(partial.code);
  }
}

for (const reverse of [false, true]) {
  const mixed = render(fallthroughBlocks(reverse));
  expectBody(
    mixed.code,
    mixed.diagnostics,
    `
    switch x21 {
      case 0, 3: alpha() fallthrough
      case 1: beta()
      case 2: gamma()
      default: other() return
    }
    extra()
    switch x22 {
      case 0: (x8).pointee = x19 return
      case 1: (x8).pointee = x21 return
      default: (x8).pointee = x22 return
    }
  `,
  );
  for (const reg of ["x19", "w19"] as const) {
    const ranged = render(rangeBlocks(reg, reverse));
    expectBody(
      ranged.code,
      ranged.diagnostics,
      `
      switch ${reg} {
        case 0, 1: alpha()
        case 2, 3, 4: beta()
        case 6: gamma()
        default: other()
      }
      finish()
      return
    `,
    );
  }
  const { code, diagnostics } = render(sparseBlocks(reverse));
  expectBody(
    code,
    diagnostics,
    `
    switch x19 {
      case 1, 128: alpha()
      case 5: beta()
      case 40 /* '(' */: gamma()
      default: other()
    }
    finish()
    return
  `,
  );
  // The second branch reuses the first comparison on the taken edge,
  // even when an unrelated comparison immediately precedes it in memory.
  const shared = render(sparseBlocks(reverse, "reuse"));
  if (shared.code !== code || shared.diagnostics.length) {
    throw Error(shared.code);
  }
  for (
    const change of [
      "selector",
      "call",
      "overwrite",
      "reuse-call",
      "reuse-join",
    ]
  ) {
    const changed = render(sparseBlocks(reverse, change)).code;
    if (
      changed.includes("switch ") ||
      change.endsWith("call") && changed.match(/effect\(\)/g)?.length !== 1 ||
      change === "selector" && !changed.includes("x21") ||
      change === "overwrite" && !changed.includes("x21")
    ) throw Error(changed);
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
      case 0, 3: alpha() extra()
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

// An incomplete third dispatch must not prevent recovery of the first
// two. Their joins are the next dispatch and both have nontrivial arms.
{
  const { code, diagnostics } = render([
    dispatch(0x1000, "x8", [0x1010, 0x1020], 0x1030),
    block([call(0x1010, "alpha")], 0x1018),
    block([call(0x1018, "extra")], 0x1040),
    block([call(0x1020, "beta")], 0x1040),
    block([call(0x1030, "gamma")], 0x1040),
    dispatch(0x1040, "x19", [0x1050, 0x1060], 0x1070),
    block([call(0x1050, "north")], 0x1080),
    block([call(0x1060, "south")], 0x1080),
    block([call(0x1070, "east")], 0x1080),
    dispatch(0x1080, "x21", [0x1090, 0x10a0]),
    block([ret(0x1090)]),
    block([ret(0x10a0)]),
  ]);
  if (
    !/switch x8 .*alpha\(\).*extra\(\).*switch x19 .*north\(\).*south\(\).*east\(\).*__reflow_control_indirect_jump\(x21/s
      .test(code) ||
    !diagnostics.some((d) => d.includes("0x1080"))
  ) throw Error(code);
}

// A long continuation should stay outside the switch.
{
  const { code, diagnostics } = render([
    dispatch(0x1000, "x8", [0x1010, 0x1020], 0x1030),
    block([call(0x1010, "alpha")], 0x1018),
    block([call(0x1018, "extra")], 0x1040),
    block([call(0x1020, "beta")], 0x1040),
    block([call(0x1030, "gamma")], 0x1040),
    ...Array.from(
      { length: 150 },
      (_, i) => block([store(0x1040 + 4 * i, "x19")], 0x1044 + 4 * i),
    ),
    block([ret(0x1040 + 4 * 150)]),
  ]);
  if (
    diagnostics.length || (code.match(/pointee = x19/g) ?? []).length !== 150 ||
    !/switch x8 .*alpha\(\).*extra\(\).*case 1:.*beta\(\).*default:.*gamma\(\)\s+}\s+\(x8\).pointee/s
      .test(code)
  ) throw Error(code);
}

// A two-entry cycle has no natural loop header. Only dispatch the cycle,
// keeping the recovered table or sparse tree on either side.
for (const sparse of [false, true]) {
  for (const reverse of [false, true]) {
    const [left, right] = reverse ? [0x1170, 0x1160] : [0x1160, 0x1170];
    const cond = (at: number, reg: string, yes: number, no: number) =>
      block(
        [
          op(
            at,
            "cjmp",
            `cbz ${reg}, 0x${yes.toString(16)}`,
            `${reg},!,?{,${yes},pc,:=,}`,
          ),
        ],
        yes,
        no,
      );
    const first = sparse ? sparseBlocks(reverse).slice(0, -1) : [
      dispatch(0x1000, "x21", [0x1010, 0x1020], 0x1030),
      block([call(0x1010, "alpha")], 0x1014),
      block([call(0x1014, "extra")], 0x1150),
      block([call(0x1020, "beta")], 0x1150),
      block([call(0x1030, "gamma")], 0x1150),
    ];
    const graph = [
      ...first,
      cond(0x1150, "x1", right, left),
      cond(left, "x2", right, 0x1180),
      cond(right, "x19", left, 0x1180),
      dispatch(0x1180, "x22", [0x1190, 0x11a0], 0x11b0),
      block([store(0x1190, "x19"), ret(0x1194)]),
      block([store(0x11a0, "x21"), ret(0x11a4)]),
      block([store(0x11b0, "x22"), ret(0x11b4)]),
    ];
    const structured = render(graph);
    if (
      structured.diagnostics.length || structured.code.includes("__reflow_") ||
      !/switch x(19|21)[\s\S]*while \(flowState != 0\)[\s\S]*switch x22/.test(
        structured.code,
      ) ||
      structured.code.match(/switch /g)?.length !== 2 ||
      !["x1", "x2", "x19"].every((reg) =>
        structured.code.includes(reg + " == 0") ||
        structured.code.includes(reg + " != 0")
      )
    ) throw Error(structured.code);
    GlobalConfig.set("gotos", true);
    const { code, diagnostics } = render(graph);
    GlobalConfig.set("gotos", "auto");
    if (
      code.match(/switch /g)?.length !== 2 ||
      code.includes("__reflow_control_indirect_jump") ||
      !code.includes(sparse ? "case 1, 128:" : "extra()") ||
      !code.includes("switch x22") ||
      !["1160", "1170"].every((addr) =>
        code.includes(`__reflow_label("label_${addr}")`) &&
        code.includes(`__reflow_branch(to: "label_${addr}")`) &&
        diagnostics.some((d) => d.includes("0x" + addr))
      )
    ) throw Error(code);
  }
}

// An unresolved branch also targets a case body. Preserve the addressable
// target and both transfers instead of moving the shared code into a case.
{
  const { code, diagnostics } = render([
    dispatch(0x1000, "x19", [0x1010, 0x1020]),
    dispatch(0x1010, "x8", [0x1020, 0x1030], 0x1040),
    block([call(0x1020, "shared"), ret(0x1024)]),
    block([ret(0x1030)]),
    block([ret(0x1040)]),
  ]);
  if (
    !diagnostics.length || !code.includes('__reflow_label("label_1020")') ||
    code.includes("switch x8") || (code.match(/shared\(\)/g) ?? []).length !== 1
  ) throw Error(code);
}

{
  const graph = [
    block(
      [op(0x1000, "cjmp", "cbz x19, 0x1050", "x19,!,?{,0x1050,pc,:=,}")],
      0x1050,
      0x1004,
    ),
    dispatch(0x1004, "x21", [0x1010, 0x1050], 0x1030),
    block([call(0x1010, "alpha")], 0x1000),
    block([call(0x1030, "beta")], 0x1000),
    block([call(0x1050, "finish"), ret(0x1054)]),
  ];
  const { code, diagnostics } = render(graph);
  expectBody(
    code,
    diagnostics,
    `
    loop_1000: while (x19 != 0) {
      switch x21 {
        case 0: alpha() continue
        case 1: break loop_1000
        default: beta() continue
      }
    }
    finish()
    return
  `,
  );
  // A plain switch break must also leave the enclosing option loop.
  const js = render(graph, "js");
  if (
    js.diagnostics.length || !/switch \(x21\)/.test(js.code) ||
    /flowState|goto |__reflow/.test(js.code)
  ) throw Error(js.code);
  const run = new Function(
    "x19",
    "x21",
    `
    const calls = [];
    let remaining = 2;
    function check() {
      if (--remaining < 0) throw Error("switch failed to exit the loop");
      return true;
    }
    function alpha() { calls.push("alpha"); x19 = 0; }
    function beta() { calls.push("beta"); x19 = 0; }
    function finish() { calls.push("finish"); }
    ${js.code.replace("while (", "while (check() && ")}
    probe();
    return calls.join(" ");
  `,
  );
  if (
    run(0, 0) !== "finish" || run(1, 0) !== "alpha finish" ||
    run(1, 1) !== "finish" || run(1, 2) !== "beta finish"
  ) throw Error(js.code);
}
