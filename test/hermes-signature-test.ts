// Hermes function-header metadata is a source signature, not a native CC.

export {};

const commands: string[] = [];
(globalThis as any).r2 = {
  cmd: (command: string) => {
    const key = command.trim();
    commands.push(key);
    if (key === "afsj @ 0x1000") {
      return JSON.stringify({
        name: "sym.func_7_0x1000",
        ret: "int32_t",
        args: [{ name: "arg0", type: "int32_t", cc: "r0" }],
      });
    }
    if (key === "ij") {
      return JSON.stringify({ bin: { arch: "hbc", bintype: "hermes" } });
    }
    if (key === "isj. @ 0x1000") {
      return JSON.stringify({
        name: "sym.worker_0x1000",
        cc_arg_count: 3,
        ret_count: 1,
        flags: ["async"],
      });
    }
    if (key === "CCj") return "[]";
    return "";
  },
};

const { Radare2Client } = await import("../src/r2/Radare2Client.ts");

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const signature = new Radare2Client().getFunctionSignature(0x1000);
assert(
  "Hermes symbol names become source function names",
  signature.reflowDisplayName === "worker",
);
assert(
  "implicit this is excluded from source arity",
  signature.args.length === 2,
);
assert(
  "Hermes arguments use source names without fake register storage",
  signature.args[0].name === "param0" &&
    signature.args[1].name === "param1" &&
    signature.args.every((arg: any) =>
      arg.cc === undefined && arg.ref === undefined
    ),
);
assert(
  "Hermes return counts produce dynamic source returns",
  signature.ret === "dynamic",
);
assert(
  "Hermes signatures select the semantic mapper",
  signature.reflowJavaScriptVm === "hermes",
);
assert(
  "Hermes function flags preserve source modifiers",
  signature.reflowAsync === true && signature.reflowGenerator === false,
);
assert(
  "Hermes metadata lookup is address-specific",
  commands.includes("isj. @ 0x1000"),
);
