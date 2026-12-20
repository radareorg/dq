import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import type { R2Pipe } from "../src/r2pipe.ts";
import { Logger } from "../src/utils/Logger.ts";
Logger.setLevel("error");
const commands: string[] = [];
const client = new Radare2Client(
  new MetadataContext({
    cmd(command: string) {
      commands.push(command);
      return command.startsWith("?v ") ? "-60" : "[]";
    },
  } as R2Pipe),
);
const lookups: [string, (address: number) => unknown][] = [
  ["function", (address) => client.getFunctionAt(address)],
  ["incoming calls", (address) => client.getIncomingDirectCallsAt(address)],
  ["disassembly", (address) => client.getFunctionDisassembly(address)],
  ["instructions", (address) => client.getOpsAt(address, 1)],
  ["bytes", (address) => client.readBytes(address, 4)],
  ["hex", (address) => client.readHex(address, 4)],
  ["pointers", (address) => client.readPointerTable(address, 4, 1)],
  ["signature", (address) => client.getFunctionSignature(address)],
  ["calling convention", (address) => client.getCallConventionRegs(address)],
  ["ESIL inputs", (address) => client.getEsilFunctionAccess(address)],
  ["variables", (address) => client.getFunctionVars(address)],
  ["string", (address) => client.getStringAt(address)],
  ["empty string", (address) => client.getStringAt(address, 0)],
  ["DEX string", (address) => client.getDexStringAt(address)],
  ["CFString", (address) => client.getCFStringAt(address)],
  ["selector", (address) => client.getObjCSelectorAt(address)],
  ["Java method", (address) => client.getJavaMethodAt(address)],
  ["C# method", (address) => client.getCSharpMethodAt(address)],
  ["C++ method", (address) => client.getCPlusPlusFunctionAt(address)],
  ["stub", (address) => client.resolveStubTarget(address)],
  ["name", (address) => client.getNameAt(address)],
  ["flag", (address) => client.getFlagAt(address)],
  ["Dart pool", (address) => client.resolveDartPoolRef(address)],
];
for (
  const address of [
    -60,
    -62,
    -47,
    -92,
    -58,
    -124,
    NaN,
    Infinity,
    -Infinity,
    0.5,
    Number.MAX_SAFE_INTEGER + 1,
  ]
) {
  for (const [name, lookup] of lookups) {
    commands.length = 0;
    lookup(address);
    if (commands.length) {
      throw Error(`${name} queried invalid address ${address}: ${commands}`);
    }
  }
  commands.length = 0;
  let rejected = false;
  try {
    client.getFunctionCFG(address);
  } catch (error) {
    rejected = error instanceof RangeError;
  }
  if (!rejected || commands.length) {
    throw Error(`CFG queried invalid address ${address}`);
  }
}
console.log("PASS invalid scalar values never become r2 address queries");
for (const count of [-1, 0, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
  commands.length = 0;
  client.readBytes(0x1000, count);
  client.readHex(0x1000, count);
  client.readPointerTable(0x1000, 4, count);
  client.getOpsAt(0x1000, count);
  if (commands.length) throw Error(`invalid count ${count}: ${commands}`);
}
commands.length = 0;
client.readBytes(Number.MAX_SAFE_INTEGER, 2);
client.readHex(Number.MAX_SAFE_INTEGER, 2);
client.readPointerTable(Number.MAX_SAFE_INTEGER, 4, 1);
for (const length of [-1, 0.5, NaN, Infinity]) {
  client.getStringAt(0x1000, length);
}
if (commands.length) throw Error(`invalid lengths reached r2: ${commands}`);
for (const address of [0, 0x1000, 0x106e8, 0xffffffff]) {
  commands.length = 0;
  client.readBytes(address, 1);
  if (commands[0] !== `pxj 1 @ 0x${address.toString(16)}`) {
    throw Error(`valid address ${address} rejected`);
  }
}
if (client.resolveAddress("negative") !== null) {
  throw Error("negative seek expression accepted as an address");
}
console.log(
  "PASS read lengths and ranges are validated; firmware zero and 32-bit addresses remain valid",
);

// Client adapters are also used by scripts: the lifter itself should never
// mistake a signed arithmetic result for a string pointer.
const { IRBuilder } = await import("../src/analysis/IRBuilder.ts");
const invalidStrings: number[] = [];
const host: any = {
  getRegisterProfile: () => ({
    alias_info: [{ role_str: "PC", reg: "pc" }],
    reg_info: ["pc", "r1", "pred"].map((name, index) => ({
      name,
      size: name === "pred" ? 1 : 32,
      offset: index * 32,
      type_str: "gpr",
    })),
  }),
  getFunctions: () => [{ name: "negative", addr: 0x1000, size: 12 }],
  getFunctionCFG: () => ({
    blocks: [{
      addr: 0x1000,
      succs: [],
      ops: [
        {
          addr: 0x1000,
          size: 4,
          type: "mov",
          opcode: "mov 0, r1",
          esil: "0,r1,=",
        },
        {
          addr: 0x1004,
          size: 4,
          type: "sub",
          opcode: "sub 60, r1",
          esil: "60,r1,-,r1,=",
        },
        {
          addr: 0x1008,
          size: 4,
          type: "mov",
          opcode: "add 0, 1, pred",
          esil: "0,1,+,pred,=",
        },
      ],
    }],
  }),
  getFunctionVars: () => [],
  getComments: () => [],
  getStrings: () => [],
  getStructsJson: () => [],
  getEnumsJson: () => ({}),
  getStringAt: (address: number) => {
    if (address < 0 || address === 1) invalidStrings.push(address);
    return null;
  },
};
const ir = new IRBuilder(host).buildIRForFunctionAt(0x1000);
const { AssignExpression, ConstantExpression } = await import(
  "../src/ir/IR.ts"
);
const write = ir?.basicBlocks.get(0x1000)?.instructions.at(-1)?.expr;
if (
  !(write instanceof AssignExpression &&
    write.src instanceof ConstantExpression &&
    write.src.constant.size === 1 && write.src.constant.value === 1)
) throw Error("lost predicate width");
if (invalidStrings.length) {
  throw Error(
    `lifter queried negative or one-bit values as strings: ${invalidStrings}`,
  );
}
console.log(
  "PASS negative and one-bit folded constants remain scalars at the lifting boundary",
);

{
  let calls = 0;
  const facts = new Radare2Client(
    new MetadataContext({
      cmd() {
        return JSON.stringify(
          [
            { I: ["a"], W: [] },
            { I: "a" },
            { I: ["a"], W: [false] },
            [],
          ][calls++],
        );
      },
    } as R2Pipe),
  );
  const access = facts.getEsilFunctionAccess(1);
  if (
    access?.I?.[0] !== "a" || access.W?.length !== 0 || access.R !== undefined
  ) throw Error("missing and empty access lists differ");
  for (const address of [2, 3, 4, 2]) {
    if (facts.getEsilFunctionAccess(address) !== null) {
      throw Error("malformed register list accepted");
    }
  }
  if (calls !== 4) throw Error("invalid access facts were fetched twice");
}
