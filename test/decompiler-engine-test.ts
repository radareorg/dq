import { decompileFunction } from "../src/engine/Decompiler.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import type { R2Pipe } from "../src/r2pipe.ts";
import { createRenderer } from "../src/codegen/Renderers.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import {
  type IRBasicBlock,
  IRFunction,
  IRInstruction,
  IROpcode,
  TypeInfo,
} from "../src/ir/IR.ts";
import { Logger } from "../src/utils/Logger.ts";
import { ScriptSession } from "../src/api/Script.ts";
import { ConstExpr } from "../src/ast/HighLevelAST.ts";

Logger.setLevel("ERROR");
const commands: string[] = [];
function unexpected(): never {
  throw Error("unexpected radare2 operation");
}
const pipe: R2Pipe = {
  fload: unexpected,
  cmdAt: unexpected,
  cmdj: unexpected,
  call: unexpected,
  callAt: unexpected,
  callj: unexpected,
  plugin: unexpected,
  unload: unexpected,
  cmd(command: string) {
    commands.push(command);
    if (command === "drpj") {
      return JSON.stringify({
        alias_info: [{ role_str: "R0", reg: "x0" }],
        reg_info: [{ name: "x0", size: 64, offset: 0, type_str: "gpr" }],
      });
    }
    return "[]";
  },
  log() {
    throw Error("engine printed output");
  },
};
Object.assign(globalThis, { r2: pipe });
const client = new Radare2Client();
const ir = new IRFunction("example", 0x1000, new TypeInfo("void", 0));
ir.addInstruction(new IRInstruction(0x1000, 0x1004, IROpcode.Ret, []), 0x1000);
const result = decompileFunction(ir, client);
if (
  result.ir !== ir || result.ast.name !== "example" ||
  !(result.snapshots instanceof Map)
) throw Error("missing pipeline artifacts");
const code = result.renderer.generateFunction(result.ast);
if (!code.includes("example(")) throw Error(code);
if (commands.some((command) => /^(?:afn|afs|afvt|CCu)\s/.test(command))) {
  throw Error("engine exported metadata");
}
for (
  const [alias, canonical] of [["kt", "kotlin"], ["cs", "csharp"], [
    "c++",
    "cpp",
  ]]
) {
  if (
    createRenderer(alias, client).constructor !==
      createRenderer(canonical, client).constructor
  ) throw Error(`renderer alias ${alias}`);
}
if (
  createRenderer("constructor", client).constructor.name !== "CCodeGenerator"
) throw Error("inherited renderer factory accepted");
console.log("PASS engine returns artifacts without printing or exporting");

function emit(block: IRBasicBlock, disasm: string, opcode = IROpcode.Assign) {
  const addr = block.endAddr;
  const inst = new IRInstruction(
    addr,
    addr + (opcode === IROpcode.CJmp ? 2 : 1),
    opcode,
  );
  inst.disasm = disasm;
  block.addInstruction(inst);
  return inst;
}

{
  const fn = new IRFunction("countdown", 0x100);
  const pre = fn.createBlock(0x100);
  const body = fn.createBlock(0x102);
  const exit = fn.createBlock(0x109);
  pre.addSuccessor(body);
  body.addSuccessor(body);
  body.addSuccessor(exit);
  emit(pre, "ldc.i4.2");
  emit(pre, "stloc.0");
  for (const op of ["ldloc.0", "ldc.i4.1", "sub", "stloc.0", "ldloc.0"]) {
    emit(body, op);
  }
  const branch = emit(body, "brtrue.s 0x102", IROpcode.CJmp);
  branch.jump = body.addr;
  branch.fail = exit.addr;
  emit(exit, "ret", IROpcode.Ret);
  const result = decompileFunction(fn, client, "csharp");
  const code = result.renderer.generateFunction(result.ast);
  if (
    result.loops[0]?.counter !== 0 || !code.includes("l0 != 0") ||
    code.split("l0 - 1").length !== 2
  ) throw Error(code);
  console.log(
    "PASS C# loop tests the updated local without a second decrement",
  );
}

for (const readBeforeTest of [false, true]) {
  const fn = new IRFunction("scan", 0x100);
  const body = fn.createBlock(0x100);
  const exit = fn.createBlock(0x110);
  body.addSuccessor(body);
  body.addSuccessor(exit);
  emit(body, "call Example.Step():void", IROpcode.Call);
  emit(body, "call Example.Next():bool", IROpcode.Call);
  const store = emit(body, "stloc.0");
  if (readBeforeTest) {
    emit(body, "ldloc.0");
    emit(body, "call Example.Consume(bool:done):void", IROpcode.Call);
  }
  emit(body, "ldloc.0");
  const branch = emit(body, "brtrue.s 0x100", IROpcode.CJmp);
  branch.jump = body.addr;
  branch.fail = exit.addr;
  emit(exit, "ret", IROpcode.Ret);
  const result = decompileFunction(fn, client, "csharp");
  const code = result.renderer.generateFunction(result.ast);
  if (
    branch.sourceCondition?.toString() !== "(l0 != 0)" ||
    code.split("Example.Next()").length !== 2
  ) throw Error(code);
  if (readBeforeTest) {
    if (
      branch.expandedCondition ||
      !/l0 = Example\.Next\(\);\s+Example\.Consume\(l0\);/.test(code)
    ) throw Error(code);
  } else if (
    branch.expandedCondition?.producer !== store.addr ||
    !code.includes("while (Example.Next())")
  ) throw Error(code);
}
console.log(
  "PASS C# loop consumes the condition producer once and respects earlier reads",
);

{
  const fn = new IRFunction("lookup", 0x100);
  const body = fn.createBlock(0x100);
  const load = emit(body, "ldstr str.value");
  const ret = emit(body, "ret", IROpcode.Ret);
  const reader = new Radare2Client();
  const reads: number[] = [];
  reader.getStringAt = (addr) => {
    reads.push(addr);
    return { string: "value" + addr };
  };
  const direct = new Structurer(reader, { sourceLanguage: "cs" });
  const native = new Structurer(reader, { sourceLanguage: "c" });
  const baseline = native.structure(fn).body.toString();
  for (
    const run of [
      () => decompileFunction(fn, reader, "cs").ast,
      () => decompileFunction(fn, reader, "csharp").ast,
      () => direct.structure(fn),
      () => direct.structure(fn, undefined, []),
    ]
  ) {
    load.ptr = 512 + reads.length;
    const before = reads.length;
    const ast = run();
    if (
      reads.length !== before + 1 || reads[before] !== load.ptr ||
      !ast.body.toString().includes(`"value${load.ptr}"`)
    ) {
      throw Error(`stale or repeated CIL recovery: ${reads} ${ast.body}`);
    }
  }
  for (
    const run of [
      () => native.structure(fn),
      () => decompileFunction(fn, reader, "python").ast,
      () =>
        decompileFunction(fn, reader, "c", {
          ir() {
            if (
              ret.sourceReturn !== undefined ||
              load.stackLocalWrite !== undefined
            ) {
              throw Error("the IR hook saw old CIL facts");
            }
          },
        }).ast,
    ]
  ) {
    load.ptr = 600 + reads.length;
    direct.structure(fn);
    const before = reads.length;
    load.ptr++;
    const ast = run();
    if (
      ast.body.toString() !== baseline || reads.length !== before ||
      ret.sourceReturn !== undefined || load.stackLocalWrite !== undefined
    ) throw Error(`stale CIL value after changing language: ${ast.body}`);
  }
  direct.structure(fn);
  load.disasm = "nop";
  direct.structure(fn);
  if (ret.sourceReturn !== undefined || load.stackLocalWrite !== undefined) {
    throw Error("CIL facts survived removal of the last stack instruction");
  }
  console.log(
    "PASS engine and direct structuring recover fresh CIL values once",
  );
}

const script = new ScriptSession(
  "hooks.js",
  `
  const order = [];
  pdq.on("ir", ({ir}) => { order.push("ir"); ir.name = "scripted"; });
  pdq.on("ast", ({ast}) => {
    order.push("ast");
    ast.signature.returnType = pdq.ir.TypeInfo.integer(32);
    ast.body.statements = [new pdq.ast.ReturnNode(ast.addrRange, new pdq.ast.ConstExpr(ast.addrRange, 41))];
  });
  pdq.on("beforeRender", ({ast}) => {
    order.push("typed");
    const value = ast.body.statements[0].expr;
    if (value.typeInfo.name !== "int32_t") throw Error("untyped AST");
    value.value++;
  });
  pdq.on("beforeRender", () => order.push("last"));
  pdq.setRenderer(({renderDefault}) => ({code: order.join(",") + "\\n" + renderDefault(), format: "text"}));
`,
  pipe,
);
if (script.api.ast.ConstExpr !== ConstExpr) {
  throw Error("duplicate AST constructors");
}
const scripted = decompileFunction(ir, client, "c", script.hooks);
const rendered = script.render(scripted)!;
if (
  !rendered.code.startsWith("ir,ast,typed,last\n") ||
  !rendered.code.includes("return 42;")
) throw Error(rendered.code);
if (script.api.exportMetadata) throw Error("scripts export by default");
for (
  const source of [
    `pdq.on("missing", () => {});`,
    `pdq.on("ir", async () => {});`,
    `pdq.setRenderer(() => "a"); pdq.setRenderer(() => "b");`,
  ]
) {
  let failed = false;
  try {
    new ScriptSession("invalid.js", source, pipe);
  } catch (error) {
    failed = String(error).includes("invalid.js: setup");
  }
  if (!failed) throw Error("invalid registration was accepted");
}
const failing = new ScriptSession(
  "failure.js",
  `pdq.on("beforeRender", () => { throw Error("broken"); });`,
  pipe,
);
let failed = false;
try {
  decompileFunction(ir, client, "c", failing.hooks);
} catch (error) {
  failed = String(error).includes("failure.js: beforeRender @ 0x1000: broken");
}
if (!failed) throw Error("hook error lost its context");
const ordinary = decompileFunction(ir, client);
if (ordinary.renderer.generateFunction(ordinary.ast).includes("return 42;")) {
  throw Error("hook leaked into a later invocation");
}
console.log(
  "PASS scoped script hooks, typed mutations, render override and failure isolation",
);
for (
  const hooks of [
    { ir: async () => {} },
    { ast: function* () {} },
    { beforeRender: () => ({ then() {} }) },
  ]
) {
  let rejected = false;
  try {
    decompileFunction(ir, client, "c", hooks);
  } catch (error) {
    rejected = String(error).includes("must be synchronous");
  }
  if (!rejected) {
    throw Error("programmatic API silently accepted an asynchronous hook");
  }
}
