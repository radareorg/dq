// Exercise the actual command adapter, including cleanup after script failures.
import { parseSpecTargets } from "./harness/spec.ts";
let dispatch: (command: string) => boolean;
const output: string[] = [];
const commands: string[] = [];
const errors: string[] = [];
const scripts: Record<string, string> = {
  "script with spaces.js":
    `pdq.on("ast", ({ast}) => { ast.name = "display_only"; });`,
  "args script.js": "pdq.setRenderer(() => JSON.stringify(pdq.args));",
  "a -- b.js": "pdq.setRenderer(() => JSON.stringify(pdq.args));",
  "batch report.js": `
    const names = [];
    pdq.on("beforeRender", ({ ast }) => {
      if (ast.name === pdq.args[0]) throw Error("stop batch");
      names.push(ast.name);
    });
    pdq.setSummary(({ count }) => JSON.stringify([count, names, pdq.args]));
  `,
  "conflict.js": 'pdq.setRenderer(() => "x"); pdq.setSummary(() => "y");',
  "bad-summary.js": 'pdq.setSummary(() => Promise.resolve("oops"));',
  "failing.js": `pdq.on("beforeRender", () => { throw Error("stop here"); });`,
  "recursive.js": `pdq.r2.cmd("pdq");`,
  "default.js": `pdq.setRenderer(({renderDefault}) => renderDefault());`,
  "bare.js":
    `pdq.setRenderer(({renderDefault}) => renderDefault({includes:false}));`,
  "report.js": `pdq.setRenderer(() => "my report");`,
  "invalid-export.js": `pdq.exportMetadata = "false";`,
};
const op = { addr: 0x1000, size: 4, type: "ret", opcode: "ret", esil: "" };
let overlapping = false;
let color = "0";
const targets: Record<string, number> = {
  "$$": 0x1000,
  first: 0x1000,
  second: 0x2000,
  third: 0x3000,
};
(globalThis as any).r2 = {
  unload() {},
  plugin(_type: string, create: () => { call: typeof dispatch }) {
    dispatch = create().call;
  },
  fload(path: string) {
    if (!(path in scripts)) throw Error(`missing ${path}`);
    return scripts[path];
  },
  log(message: string) {
    output.push(message);
  },
  cmd(command: string) {
    commands.push(command);
    if (command.startsWith("pdq")) {
      dispatch(command);
      return "";
    }
    if (command === "aflc") return "3";
    if (command.startsWith("?v ")) {
      const expr = command.slice(3);
      return String(
        targets[expr] ?? (/^0x[0-9a-f]+$/i.test(expr) ? Number(expr) : 0),
      );
    }
    if (command === "e scr.color") return color;
    if (command.startsWith("%")) return "";
    if (command === "aflj" || command.startsWith("afij @ ")) {
      const functions = [
        { name: "example", addr: 0x1000, size: overlapping ? 0x3000 : 4 },
        { name: "other", addr: 0x2000, size: 4 },
        { name: "third", addr: 0x3000, size: 4 },
      ];
      const address = Number(command.split("@ ")[1]);
      return JSON.stringify(
        command === "aflj"
          ? functions
          : functions.filter((f) =>
            address >= f.addr && address < f.addr + f.size
          ),
      );
    }
    const addr = parseInt(command.match(/@ 0x([0-9a-f]+)/)?.[1] ?? "1000", 16);
    if (command.startsWith("agfj")) {
      return JSON.stringify([{
        blocks: [{ addr, size: 4, ops: [{ ...op, addr }] }],
      }]);
    }
    if (command.startsWith("pdfj")) {
      return JSON.stringify({ ops: [{ addr, disasm: "ret" }] });
    }
    if (command.startsWith("aoj")) return JSON.stringify([{ ...op, addr }]);
    if (command === "drpj") {
      return JSON.stringify({
        alias_info: [{ role_str: "R0", reg: "x0" }],
        reg_info: [{ name: "x0", size: 64, offset: 0, type_str: "gpr" }],
      });
    }
    return "[]";
  },
};
const originalError = console.error;
console.error = (message: unknown) => {
  errors.push(String(message));
};
try {
  await import("../src/main.ts");
  const run = (command: string) => {
    output.length = commands.length = errors.length = 0;
    dispatch(command);
    return output.join("\n");
  };
  if (!run('pdq. "script with spaces.js"').includes("display_only(")) {
    throw Error("script path or AST modification failed");
  }
  if (commands.some((command) => /^(?:afn|afs|afvt|CCu)\s/.test(command))) {
    throw Error("script exported metadata");
  }
  if (
    run('pdq. args script.js -- exit 7 "two words" "" --') !==
      JSON.stringify(["exit", "7", "two words", "", "--"]) ||
    run('pdq. "a -- b.js" -- 0') !== '["0"]' ||
    run("pdq. args script.js") !== "[]"
  ) throw Error("lost script arguments or leaked a previous invocation");
  run('pdq. args script.js -- "unfinished');
  if (!errors.length || commands.some((cmd) => cmd.startsWith("agfj"))) {
    throw Error("malformed arguments reached analysis");
  }
  run("pdq. invalid-export.js");
  if (commands.some((command) => command.startsWith("afn "))) {
    throw Error("export requires an explicit boolean true");
  }
  if (!run("pdq").includes("example(")) throw Error("script hooks leaked");
  for (const mode of ["default", "false", "safe", "preview", "invalid"]) {
    if (mode !== "default") {
      run("pdqe.export=" + mode);
      run("pdq");
    }
    if (commands.some((cmd) => /^(?:afn|afs|afvt|CCu)\s/.test(cmd))) {
      throw Error("unexpected metadata write");
    }
  }
  run("pdqe.export=force");
  run("pdq");
  if (!commands.some((command) => command.startsWith("afs "))) {
    throw Error("explicit force stopped exporting");
  }
  if (
    run("pdq. failing.js") ||
    !errors.some((error) => error.includes("failing.js: beforeRender @ 0x1000"))
  ) throw Error("failed script emitted code or lost error context");
  if (commands.some((command) => command.startsWith("afn "))) {
    throw Error("failed script exported metadata");
  }
  if (!run("pdq").includes("example(")) {
    throw Error("failure retained invocation state");
  }
  if (!run("pdq. recursive.js").includes("Recursive pdq invocation")) {
    throw Error("recursion was not rejected");
  }
  const json = JSON.parse(run("pdqj"));
  if (!json.code.includes("example(")) throw Error("codemeta output regressed");
  if (
    json.lineAddresses.length !== json.code.trimEnd().split("\n").length ||
    json.lineAddresses[0] !== null || json.lineAddresses.at(-1) !== null ||
    !json.lineAddresses.includes("0x1000")
  ) throw Error("missing statement addresses: " + JSON.stringify(json));
  const assembly = run("pdqa");
  if (
    !assembly.includes("example(") || !/\|\s+ret\s+\|/.test(assembly) ||
    assembly.includes("other(")
  ) {
    throw Error("pdqa must compare the current function with its assembly");
  }
  if (!run("pdqa 0x2000").includes("other(")) {
    throw Error("pdqa ignored its target");
  }
  const offsets = run("pdqo");
  if (!offsets.includes("0x1000 ") || offsets.includes(" | ")) {
    throw Error("pdqo output regressed");
  }
  if (
    run('pdql. "batch report.js" third first 0x3001 -- "two words"') !==
      '[2,["third","example"],["two words"]]' ||
    run('pdql. "batch report.js"') !== '[3,["example","other","third"],[]]' ||
    run("pdql. report.js first second") !== "my report\nmy report"
  ) throw Error("batch state, targets, arguments or output isolation failed");
  for (
    const [command, message] of [
      ['pdql. "batch report.js" first second -- other', "stop batch"],
      ["pdql. conflict.js", "only one renderer"],
      ["pdql. bad-summary.js first", "summary"],
    ]
  ) {
    if (run(command) || !errors.some((e) => e.includes(message))) {
      throw Error(
        "expected batch failure without partial output: " + command + errors,
      );
    }
  }
  if (run('pdql. "batch report.js" second') !== '[1,["other"],[]]') {
    throw Error("failed batch leaked state");
  }
  const all = run("pdql");
  if (
    !all.includes("example(") || !all.includes("other(") ||
    !all.includes("third(") || all.includes(" | ")
  ) {
    throw Error("pdql did not retain all-functions decompilation");
  }
  const selected = run("pdql 0x2001 0x1000 0x2000");
  if (
    selected.indexOf("other(") < 0 ||
    selected.indexOf("other(") > selected.indexOf("example(") ||
    selected.includes("third(") ||
    (selected.match(/other\(/g) ?? []).length !== 1 ||
    commands.some((command) => command === "aflj")
  ) {
    throw Error(
      "selected functions lost order, deduplication or shared discovery",
    );
  }
  const three = run("pdql third first second");
  if (!/third\([\s\S]*example\([\s\S]*other\(/.test(three)) {
    throw Error("pdql did not resolve three named targets in order");
  }
  if (!run("pdql first missing").includes("Cannot resolve 'missing'")) {
    throw Error("unknown flags were accepted");
  }
  if (commands.some((command) => /^(?:afn|agfj)\s/.test(command))) {
    throw Error("an invalid name list partially decompiled or exported");
  }
  if (
    run("pdql 0x1000 0xdead") ||
    !errors.some((error) =>
      error.includes(
        "No analyzed function contains 0xdead; run af or aaa first",
      )
    )
  ) {
    throw Error("unknown function addresses were accepted");
  }
  if (commands.some((command) => /^(?:afn|agfj)\s/.test(command))) {
    throw Error("an invalid address list partially decompiled or exported");
  }
  overlapping = true;
  if (!run("pdql second").includes("other(")) {
    throw Error("a containing function took precedence over an exact entry");
  }
  overlapping = false;
  // The fixture contains just RET, with no producer for the result.
  // Text commands prepend the diagnostic. JSON carries it separately.
  const diagnostic =
    "/* reflow: unknown values (0x1000); output may be incomplete */";
  function source(text: string) {
    if (!text.startsWith(diagnostic + "\n")) {
      throw Error("missing return diagnostic: " + text);
    }
    return text.slice(diagnostic.length + 1);
  }
  const plain = run("pdq");
  const parsed = JSON.parse(run("pdqj"));
  if (
    !source(plain).includes(
      'return __reflow_unknown_value("undefined return value", 4096);',
    ) ||
    parsed.code !== source(plain) || parsed.diagnostics?.[0] !== diagnostic
  ) {
    throw Error("bare RET must not supply a literal result");
  }
  if (
    !run("pdqe").includes("includes = false") ||
    run("pdqe.includes=?") !== "true\nfalse" || plain.includes("#include")
  ) throw Error("renderer headers must be opt-in and discoverable");
  const once = run("pdqc");
  if (
    !source(once).startsWith("#include <stdint.h>\n#include <stdlib.h>") ||
    !source(once).endsWith("\n\n" + source(plain)) || run("pdq") !== plain
  ) throw Error("pdqc must enable headers for one call only");
  if (
    !run("pdqe").includes("recompile = false") ||
    run("pdqe.recompile=?") !== "true\nfalse" ||
    !run("pdqe?").includes("pdqe.recompile=true")
  ) throw Error("C recompilation must be opt-in and discoverable");
  run("pdqe.recompile=true");
  color = "1";
  const batch = run("pdql first second");
  color = "0";
  const firstExport = commands.findIndex((cmd) => /^(?:afn|afs) /.test(cmd));
  const secondAnalysis = commands.findIndex((cmd) =>
    cmd.startsWith("agfj") && cmd.includes("0x2000")
  );
  if (secondAnalysis < 0 || firstExport <= secondAnalysis) {
    throw Error(
      "C batch export can rename a helper before its caller is recovered",
    );
  }
  if (
    (batch.match(/#include <stdint.h>/g) ?? []).length !== 1 ||
    !batch.includes("other(") || run("pdqe.includes") !== "includes = false" ||
    run("pdqe.casts") !== "casts = false"
  ) throw Error("recompile must emit plain C without changing other settings");
  run("pdqe.lang=csharp");
  if (run("pdq").includes("using System;")) {
    throw Error("C recompilation enabled imports in another renderer");
  }
  run("pdqe.lang=c");
  run("pdqe.recompile=false");
  if (run("pdq") !== plain) throw Error("C recompilation leaked into pdq");
  run("pdqe.includes=true");
  if (
    run("pdq") !== once || run("pdqc") !== once ||
    JSON.parse(run("pdqj")).code !== source(once) ||
    run("pdq. default.js") !== source(once) ||
    run("pdq. bare.js") !== source(plain) ||
    run("pdq. report.js") !== "my report"
  ) {
    throw Error(
      "default source and custom reports lost their renderer settings",
    );
  }
  if (
    (run("pdql first second").match(/#include <stdint.h>/g) ?? []).length !== 1
  ) {
    throw Error("batch output repeated an identical header");
  }
  const withIncludes = JSON.parse(run("pdqj"));
  if (
    !withIncludes.lineAddresses.slice(-json.lineAddresses.length).every((
      a: unknown,
      i: number,
    ) => a === json.lineAddresses[i]) ||
    withIncludes.lineAddresses.slice(0, -json.lineAddresses.length).some((
      a: unknown,
    ) => a !== null)
  ) throw Error("headers shifted statement addresses");
  const located = source(run("pdqo"));
  const columns = source(run("pdqa"));
  if (
    !/^\s+#include/.test(located) || !located.endsWith(source(offsets)) ||
    !/^ +\| +\| #include/.test(columns) || !columns.endsWith(source(assembly))
  ) throw Error("file directives changed instruction addresses");
  run("pdqe.lang=csharp");
  if (
    !source(run("pdqc")).startsWith("using System;") ||
    run("pdq").includes("#include")
  ) {
    throw Error("pdqc and pdq must use the selected renderer");
  }
  run("pdqe.includes=false");
  if (run("pdq").includes("using System;")) {
    throw Error("disabling imports failed");
  }
  run("pdqe.includes=true");
  run("pdqe.lang=json");
  if (JSON.parse(run("pdqc")).root.name !== "example") {
    throw Error("pdqc decorated structured output");
  }
  const structured = JSON.parse(run("pdqa"));
  if (
    structured.root.name !== "example" ||
    commands.some((command) => command.startsWith("pdfj"))
  ) {
    throw Error("pdqa decorated machine-readable output");
  }
  const jsonList = run("pdql second first");
  if (
    (jsonList.match(/"kind": "reflow-ast"/g) ?? []).length !== 2 ||
    jsonList.indexOf('"name": "other"') > jsonList.indexOf('"name": "example"')
  ) {
    throw Error("selected structured output changed shape or order");
  }
  run("pdqe.lang=sexp");
  if (!run("pdqc").startsWith("(")) throw Error("pdqc decorated S-expressions");
  const { Decompiler } = await import("../src/api/index.ts");
  const engine = new Decompiler(undefined, "c");
  commands.length = 0;
  if ([...engine.decompileMany([])].length || commands.length) {
    throw Error("an empty API selection performed analysis");
  }
  const visited: number[] = [];
  const iterator = engine.decompileMany([0x3000, 0x1000], {
    ir: ({ ir }) => {
      visited.push(ir.addr);
    },
  });
  if (commands.length) {
    throw Error("creating an iterator eagerly lifted functions");
  }
  if (
    iterator.next().value?.ast.name !== "third" ||
    commands.some((command) =>
      command.startsWith("agfj") && command.includes("0x1000")
    )
  ) {
    throw Error("reading one result lifted unrequested bodies");
  }
  if (
    iterator.next().value?.ast.name !== "example" || !iterator.next().done ||
    visited.join(",") !== [0x3000, 0x1000].join(",")
  ) {
    throw Error("API selection lost function order or hooks");
  }
  if (
    commands.some((command) => command === "aflj") ||
    commands.some((command) => command.startsWith("afn "))
  ) {
    throw Error("API selection repeated discovery or exported metadata");
  }
  if (engine.decompileAt(0x2000).ast.name !== "other") {
    throw Error("the single-function API regressed");
  }
  if (
    parseSpecTargets(["main", "sym.helper+4", 4096]).join(" ") !==
      "main sym.helper+4 4096"
  ) {
    throw Error("integration targets did not preserve names and addresses");
  }
  for (const invalid of [["main;pdq"], ["main @ 0"], ["main|pdq"], "main"]) {
    let rejected = false;
    try {
      parseSpecTargets(invalid);
    } catch {
      rejected = true;
    }
    if (!rejected) throw Error("invalid integration targets were accepted");
  }
} finally {
  console.error = originalError;
}
console.log(
  "PASS command modes, batch selection, lazy API iteration and script isolation",
);
