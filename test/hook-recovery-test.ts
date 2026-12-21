// A hook that only inspects must leave built-in recovery enabled.
import { decompileFunction } from "../src/engine/Decompiler.ts";
import type { PipelineHooks } from "../src/engine/Hooks.ts";
import { ScriptSession } from "../src/api/Script.ts";
import type { R2Pipe } from "../src/r2pipe.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { IRFunction, IRInstruction, IROpcode, TypeInfo } from "../src/ir/IR.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");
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
    if (command === "drpj") {
      return JSON.stringify({
        alias_info: [{ role_str: "R0", reg: "x0" }],
        reg_info: [
          { name: "x0", size: 64, offset: 0, type_str: "gpr" },
          { name: "w0", size: 32, offset: 0, type_str: "gpr" },
        ],
      });
    }
    return "[]";
  },
  log: unexpected,
};
Object.assign(globalThis, { r2: pipe });

class RustClient extends Radare2Client {
  override getRustSource(_addr: number) {
    return {
      signature: {
        name: "other",
        ret: "Option<core::num::nonzero::NonZero<u32>>",
        args: [{ name: "a", type: "u32" }],
      },
    } as ReturnType<Radare2Client["getRustSource"]>;
  }
}

function decompile(hooks?: PipelineHooks): string {
  const ir = new IRFunction("other", 0x1000, new TypeInfo("void", 0));
  const ret = new IRInstruction(0x1000, 0x1004, IROpcode.Ret, []);
  ret.disasm = "ret";
  ir.addInstruction(ret, 0x1000);
  const result = decompileFunction(ir, new RustClient(), "rust", hooks);
  return result.renderer.generateFunction(result.ast);
}

function assert(name: string, condition: boolean, detail = ""): void {
  if (!condition) throw Error(`${name}\n${detail}`);
}

const recovered = (code: string) => code.includes("NonZero::new(a)");
const plain = decompile();
assert("the fixture exercises Rust leaf recovery", recovered(plain), plain);
const inspect = () => {};
assert(
  "read-only ir and ast hooks keep recovery",
  decompile({ ir: inspect, ast: inspect, readOnly: true }) === plain,
);
assert(
  "an unmarked ast hook still disables recovery",
  !recovered(decompile({ ast: inspect })),
);

function script(source: string): PipelineHooks {
  return new ScriptSession("test.js", source, pipe).hooks;
}
assert(
  "scripts declare read-only hooks per registration",
  decompile(script(`
    pdq.on("ir", () => {}, { readOnly: true });
    pdq.on("ast", () => {}, { readOnly: true });
  `)) === plain,
);
assert(
  "one rewriting hook makes the script rewriting",
  !recovered(decompile(script(`
    pdq.on("ir", () => {}, { readOnly: true });
    pdq.on("ast", () => {});
  `))),
);
assert(
  "beforeRender hooks do not affect recovery",
  decompile(script(`pdq.on("beforeRender", () => {});`)) === plain,
);
console.log("hook recovery: ok");
