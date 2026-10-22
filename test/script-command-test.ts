// Exercise the actual command adapter, including cleanup after script failures.
export {};
let dispatch: (command: string) => boolean;
const output: string[] = [];
const commands: string[] = [];
const errors: string[] = [];
const scripts: Record<string, string> = {
  "script with spaces.js":
    `pdq.on("ast", ({ast}) => { ast.name = "display_only"; });`,
  "failing.js": `pdq.on("beforeRender", () => { throw Error("stop here"); });`,
  "recursive.js": `pdq.r2.cmd("pdq");`,
  "invalid-export.js": `pdq.exportMetadata = "false";`,
};
const op = { addr: 0x1000, size: 4, type: "ret", opcode: "ret", esil: "" };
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
    if (command === "aflc") return "2";
    if (command === "?v $$") return "4096";
    if (command === "?v 0x2000") return "8192";
    if (command === "e scr.color") return "0";
    if (command.startsWith("%")) return "";
    if (command === "aflj") {
      return JSON.stringify([
        { name: "example", addr: 0x1000, size: 4 },
        { name: "other", addr: 0x2000, size: 4 },
      ]);
    }
    const addr = command.includes("0x2000") ? 0x2000 : 0x1000;
    if (command.startsWith("agfj")) {
      return JSON.stringify([{
        blocks: [{ addr, size: 4, ops: [{ ...op, addr }] }],
      }]);
    }
    if (command.startsWith("pdfj")) {
      return JSON.stringify({ ops: [{ addr, disasm: "ret" }] });
    }
    if (command.startsWith("aoj")) return JSON.stringify([op]);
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
  run("pdq. invalid-export.js");
  if (commands.some((command) => command.startsWith("afn "))) {
    throw Error("export requires an explicit boolean true");
  }
  if (!run("pdq").includes("example(")) throw Error("script hooks leaked");
  if (!commands.some((command) => command.startsWith("afn "))) {
    throw Error("ordinary pdq stopped exporting");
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
  const all = run("pdql");
  if (
    !all.includes("example(") || !all.includes("other(") || all.includes(" | ")
  ) {
    throw Error("pdql did not retain all-functions decompilation");
  }
  run("pdqe.lang=json");
  const structured = JSON.parse(run("pdqa"));
  if (
    structured.root.name !== "example" ||
    commands.some((command) => command.startsWith("pdfj"))
  ) {
    throw Error("pdqa decorated machine-readable output");
  }
} finally {
  console.error = originalError;
}
console.log(
  "PASS script command paths, isolation, export control, errors and reentrancy",
);
