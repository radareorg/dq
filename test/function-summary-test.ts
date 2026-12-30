import { functionAttributes } from "../src/analysis/FunctionAttributes.ts";
import { pruneNonReturningCalls } from "../src/analysis/FunctionSummary.ts";
import {
  IRFunction,
  IRInstruction,
  IROpcode,
  UnknownValueExpression,
} from "../src/ir/IR.ts";
import type { SignatureArgument } from "../src/r2/RadareInterface.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { Logger } from "../src/utils/Logger.ts";
Logger.setLevel("error");
function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(name);
  console.log(`PASS ${name}`);
}
let attrs = "NV", os = "darwin";
const commands: string[] = [];
const client = new Radare2Client(
  new MetadataContext({
    fload: () => "",
    cmd(command) {
      commands.push(command);
      // Changing platform represents a different binary and invalidates ij.
      if (command.startsWith("obj;")) return os;
      if (command.startsWith("afij @")) {
        return JSON.stringify([{ name: "stop", addr: 0x2000, size: 8, attrs }]);
      }
      if (command === "afcfj log") {
        return JSON.stringify([{
          return: "int",
          args: [{ type: "int" }, tail],
        }]);
      }
      if (command === "afcfj empty") return '[{"return":"int","args":[]}]';
      if (command === "ij") {
        return JSON.stringify({ bin: { arch: "arm", bits: 64, os } });
      }
      return "[]";
    },
  }),
);
const summary = client.getFunctionSummary(0x2000)!;
assert(
  "summary combines terminal, variadic and Darwin ABI facts",
  summary.doesNotReturn && summary.variadic && summary.variadicOnStack === true,
);
for (let i = 0; i < 100; i++) client.getFunctionSummary(0x2000);
assert(
  "summary lookups are constant-cost cached metadata",
  commands.filter((c) => c.startsWith("afij")).length === 1 &&
    !commands.some((c) => /^(?:agfj|afiaj|aeafj)/.test(c)),
);
assert(
  "an interior address cannot borrow a containing function's contract",
  client.getFunctionSummary(0x2004) === undefined,
);
attrs = "";
os = "linux";
client.invalidateMetadata();
assert(
  "mutations clear inherited terminal facts",
  client.getFunctionSummary(0x2000)?.doesNotReturn === false,
);
attrs = "V";
client.invalidateMetadata();
assert(
  "Linux ARM64 unnamed arguments do not use Darwin stack rules",
  client.getFunctionSummary(0x2000)?.variadicOnStack === false,
);
os = "";
client.invalidateMetadata();
assert(
  "missing platform data leaves the variadic ABI unknown",
  client.getFunctionSummary(0x2000)?.variadicOnStack === undefined,
);

function graph(conditional = false) {
  const fn = new IRFunction("caller", 0x1000);
  const call = new IRInstruction(0x1000, 0x1004, IROpcode.Call);
  call.callSummary = summary;
  if (conditional) {
    call.conditionalCall = new UnknownValueExpression(
      "call condition",
      call.addr,
    );
  }
  fn.addInstruction(call, 0x1000);
  fn.addInstruction(new IRInstruction(0x1004, 0x1008, IROpcode.Ret), 0x1000);
  fn.addInstruction(new IRInstruction(0x1010, 0x1014, IROpcode.Ret), 0x1010);
  fn.addEdge(0x1000, 0x1010);
  return fn;
}
const terminal = graph();
pruneNonReturningCalls(terminal);
assert(
  "noreturn cuts instructions and normal successor edges",
  terminal.entryBlock.instructions.length === 1 &&
    terminal.entryBlock.successors.size === 0 &&
    !terminal.basicBlocks.has(0x1010),
);
const conditional = graph(true);
pruneNonReturningCalls(conditional);
assert(
  "conditional calls retain their normal continuation",
  conditional.entryBlock.instructions.length === 2 &&
    conditional.basicBlocks.has(0x1010),
);
const handler = graph();
handler.exceptionHandlers = [{
  index: 0,
  from: 0x1000,
  to: 0x1004,
  handler: 0x1010,
  filter: 0,
}];
pruneNonReturningCalls(handler);
assert(
  "noreturn does not discard exception handlers",
  handler.basicBlocks.has(0x1010),
);
const alternate = graph();
alternate.addEdge(0x1020, 0x1000);
alternate.addEdge(0x1020, 0x1010);
alternate.entryBlock = alternate.basicBlocks.get(0x1020)!;
alternate.addr = 0x1020;
pruneNonReturningCalls(alternate);
assert(
  "alternate incoming paths retain a shared continuation",
  alternate.basicBlocks.has(0x1010),
);
const opaque = graph();
opaque.entryBlock.instructions[0].unlifted = ["unknown"];
pruneNonReturningCalls(opaque);
assert(
  "partial lifting cannot prove a terminal call",
  opaque.entryBlock.instructions.length === 2,
);
const call = new IRInstruction(0, 1, IROpcode.Call);
call.callTarget = "log";
call.callSummary = summary;
const recovery = new CallArgRecovery(client);
let tail: SignatureArgument;
for (
  tail of [{ name: "...", type: "" }, { type: "..." }, {
    type: { name: "..." },
  }]
) {
  client.invalidateMetadata();
  const params = recovery.callParameters(call);
  assert(
    "variadic markers leave one fixed argument and an untyped tail",
    params?.types.length === 1 && params.types[0] === "int" &&
      !params.takesNoArguments,
  );
}
call.callTarget = "empty";
assert(
  "a variadic summary overrides an empty parameter list",
  recovery.callParameters(call)?.takesNoArguments === false,
);

for (const mode of ["terminal", "normal", "other", "unknown"]) {
  let queries = 0;
  const name = "sym.imp.terminate";
  const imports = new Radare2Client(
    new MetadataContext({
      fload: () => "",
      cmd(command) {
        if (command.startsWith("afij @")) {
          return JSON.stringify([{ name, addr: 0x3000, size: 12, attrs: "" }]);
        }
        if (command.startsWith("afsj @")) {
          queries++;
          return JSON.stringify({
            name: mode === "other" ? "sym.imp.another" : name,
            noreturn: mode === "unknown" ? undefined : mode !== "normal",
          });
        }
        return "[]";
      },
    }),
  );
  const imported = imports.getFunctionSummary(0x3000);
  assert(
    "use the resolved import signature only at its matching entry " + mode,
    imported?.doesNotReturn === (mode === "terminal") &&
      imported === imports.getFunctionSummary(0x3000) && queries === 1,
  );
}
