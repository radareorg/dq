import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(name);
  console.log(`PASS ${name}`);
}
const commands: string[] = [];
const state = {
  attrs: "NSTLK",
  callconv: "dyncc:rax:rdi!T0",
  ret: "void",
  args: [] as any[],
};
const client = new Radare2Client(
  new MetadataContext({
    fload: () => "",
    cmd(command) {
      commands.push(command);
      if (command.startsWith("afij")) {
        return JSON.stringify([{
          name: "sample",
          addr: 0x1000,
          size: 4,
          attrs: state.attrs,
          calltype: state.callconv,
        }]);
      }
      if (command.startsWith("afsj")) {
        return JSON.stringify({
          name: "sample",
          ret: state.ret,
          args: state.args,
          callconv: state.callconv,
        });
      }
      if (command.startsWith("afs ")) {
        state.ret = "int";
        state.args = [{ name: "value", type: "int" }, {
          name: "...",
          type: "",
        }];
        state.attrs = "";
        state.callconv = "amd64";
      }
      if (command.startsWith("afc ")) {
        state.callconv = command.split(" ")[1];
        state.attrs += "M";
      }
      if (command.startsWith("afia= ")) {
        state.attrs = command.split(" ")[1] + "M";
      }
      return "[]";
    },
  }),
);
const signature = {
  name: "sample",
  ret: "int",
  args: [{ name: "value", type: "int" }, { name: "...", type: "..." }],
};
client.setFunctionSignature(0x1000, signature);
assert(
  "signature export restores explicit calling conventions",
  state.callconv === "dyncc:rax:rdi!T0",
);
assert(
  "signature export preserves writable attributes",
  ["N", "S", "T", "L", "K"].every((flag) => state.attrs.includes(flag)),
);
assert(
  "export does not attempt to set computed attributes",
  !commands.filter((c) => c.startsWith("afia=")).some((c) =>
    /[PVERM]/.test(c.split(" ")[1])
  ),
);
assert(
  "variadic export emits one unnamed sentinel",
  commands.some((c) => c === "afs int sample(int value, ...) @ 0x1000"),
);
const before = commands.filter((c) => /^(?:afs |afc |afia=)/.test(c)).length;
client.setFunctionSignature(0x1000, signature);
assert(
  "repeating a variadic export performs no writes",
  commands.filter((c) => /^(?:afs |afc |afia=)/.test(c)).length === before,
);
