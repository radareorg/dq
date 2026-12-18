import { Radare2Client } from "../src/r2/Radare2Client.ts";

const commands: string[] = [];
const responses: Record<string, string> = {
  asj: JSON.stringify([
    { name: "socket", num: 41, args: 3, sargs: "ixx domain type protocol" },
    { name: "getpid", num: 39, args: 0, sargs: "" },
    { name: "missing_arity", num: 42 },
    { name: "invalid", num: 43, args: -1 },
  ]),
  tccj: JSON.stringify({
    wrongsyscall: { ret: "wrong", args: ["wrong"] },
    custom: {
      ret: "v0",
      args: ["a0", "a1", "a2", "a3"],
      argn: "^",
      error: "a3",
    },
  }),
  "e anal.syscc": "custom",
  "e asm.bits": "32",
  "e asm.os": "linux",
  "arn SP": "sp",
  tcck:
    "cc.custom.argn=stack\ncc.custom.shadow=16\ncc.custom.clobber=v0,v1,a3\n",
};
(globalThis as any).r2 = {
  cmd(command: string) {
    commands.push(command);
    if (!(command in responses)) throw Error(`unexpected command: ${command}`);
    return responses[command];
  },
};
function assert(name: string, ok: boolean) {
  if (!ok) throw Error(name);
  console.log(`PASS ${name}`);
}
responses.drpj = JSON.stringify({
  alias_info: [{ role_str: "PC", reg: "pc" }],
});
const cil = new Radare2Client();
assert(
  "a missing SN role is normal on CIL",
  cil.getSyscallNumberRegister() === undefined,
);
responses.drpj = JSON.stringify({
  alias_info: [{ role_str: "SN", reg: "rax" }],
});
assert(
  "reads SN from the profile",
  new Radare2Client().getSyscallNumberRegister() === "rax",
);
assert("does not query an unavailable alias", !commands.includes("arn SN"));
commands.length = 0;
const client = new Radare2Client();
assert(
  "syscall arity comes from JSON",
  client.getSyscallInfo(41)?.argCount === 3,
);
assert(
  "format metadata survives",
  client.getSyscallInfo(41)?.formats === "ixx",
);
assert(
  "argument names survive",
  client.getSyscallInfo(41)?.argumentNames?.[2] === "protocol",
);
assert("zero arity is valid", client.getSyscallInfo(39)?.argCount === 0);
assert(
  "missing or invalid arity is not guessed",
  !client.getSyscallInfo(42) && !client.getSyscallInfo(43),
);
assert("unknown syscall stays unknown", !client.getSyscallInfo(999));
assert(
  "table is queried once",
  commands.filter((c) => c === "asj").length === 1,
);
assert(
  "unsafe syscall numbers rejected",
  !client.getSyscallInfo(NaN) && !client.getSyscallInfo(-1),
);
const cc = client.getSyscallConvention();
assert(
  "explicit convention wins",
  cc.returnRegister === "v0" && cc.argRegisters.join() === "a0,a1,a2,a3",
);
assert(
  "stack shadow and word size retained",
  cc.stack?.offset === 16 && cc.stack.stride === 4 &&
    cc.stack.register === "sp",
);
client.getSyscallArgRegisters();
client.createArchModel();
assert(
  "function and syscall conventions share one database query",
  commands.filter((c) => c === "tcck").length === 1,
);
assert(
  "convention is cached",
  commands.filter((c) => c === "tccj").length === 1,
);

assert(
  "kernel writes and error flag are exposed",
  cc.clobberedRegisters?.join() === "v0,v1,a3" && cc.errorRegister === "a3",
);

responses.tccj = "{}";
responses["e anal.syscc"] = "";
responses["arn R0"] = "eax";
assert(
  "missing syscall ABI does not assume C argument roles",
  new Radare2Client().getSyscallArgRegisters().length === 0,
);
