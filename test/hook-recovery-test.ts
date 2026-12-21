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
// Metadata stays cached across hooks unless the script issues a command.
class CountingClient extends RustClient {
  invalidations = 0;
  override invalidateMetadata(): void {
    this.invalidations++;
    super.invalidateMetadata();
  }
}
function invalidations(source: string, render = false): number {
  const session = new ScriptSession("test.js", source, pipe);
  const ir = new IRFunction("other", 0x1000, new TypeInfo("void", 0));
  ir.addInstruction(
    new IRInstruction(0x1000, 0x1004, IROpcode.Ret, []),
    ir.addr,
  );
  const client = new CountingClient();
  const result = decompileFunction(ir, client, "rust", session.hooks);
  if (render) session.render(result);
  return client.invalidations;
}
assert(
  "hooks and renderers without commands keep the metadata cache",
  invalidations(
    `
    pdq.on("ir", () => {}); pdq.on("ast", () => {});
    pdq.on("beforeRender", () => {}); pdq.setRenderer(() => "");
  `,
    true,
  ) === 0,
);
assert(
  "each host command through pdq.r2 refreshes the metadata",
  invalidations(
    `pdq.on("ast", () => { pdq.r2.cmd("afn x"); pdq.r2.cmd("?e"); });`,
  ) ===
    2,
);
assert(
  "the r2 name in a script is the tracked host",
  invalidations(`pdq.on("ir", () => { r2.cmd("afij"); });`) === 1 &&
    invalidations(`pdq.setRenderer(() => r2.cmd("?e"));`, true) === 1,
);
assert(
  "commands during setup need no refresh",
  invalidations(`r2.cmd("?e");`) === 0,
);
{
  // Programmatic hooks may use a host handle the engine cannot observe.
  const ir = new IRFunction("other", 0x1000, new TypeInfo("void", 0));
  ir.addInstruction(
    new IRInstruction(0x1000, 0x1004, IROpcode.Ret, []),
    ir.addr,
  );
  const client = new CountingClient();
  decompileFunction(ir, client, "rust", { ir: () => {}, ast: () => {} });
  assert(
    "the engine refreshes once after each untracked hook",
    client.invalidations === 2,
    String(client.invalidations),
  );
}
console.log("hook recovery: ok");
