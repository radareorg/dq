export {};
const queries: string[] = [];
let nativeDelay: unknown = 1;
let blockDelay: unknown = undefined;
let nativeSize = 4;
let nativeBytes = "01000000";
let hintBase: number | undefined = 10;
(globalThis as any).r2 = {
  cmd(command: string) {
    queries.push(command);
    if (command.startsWith("agfj")) {
      return JSON.stringify([{
        blocks: [{
          addr: 4096,
          size: 4,
          ops: [{
            addr: 4096,
            size: 4,
            bytes: "01000000",
            type: "cjmp",
            delay: blockDelay,
          }],
        }],
      }]);
    }
    if (command.startsWith("aoj")) {
      return JSON.stringify([{
        addr: 4096,
        size: nativeSize,
        bytes: nativeBytes,
        delay: nativeDelay,
        immbase: hintBase,
        nword: 0,
        opex: { operands: [{ type: "imm", value: 8192 }] },
      }]);
    }
    return "[]";
  },
};
const { Radare2Client } = await import("../src/r2/Radare2Client.ts");
function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
for (
  const [provided, expected] of [[1, 1], [0, 0], [-1, undefined], [
    "1",
    undefined,
  ], [1.5, undefined]]
) {
  nativeDelay = provided;
  const cfg = new Radare2Client().getFunctionCFG(4096);
  assert(
    `existing structured merge validates delay ${provided}`,
    cfg.blocks[0].ops[0].delay === expected,
  );
}
nativeDelay = 1;
blockDelay = 0;
assert(
  "agfj explicit no-delay overrides aoj delay without truthiness loss",
  new Radare2Client().getFunctionCFG(4096).blocks[0].ops[0].delay === 0,
);
assert(
  "immediate hint survives the existing structured merge",
  new Radare2Client().getFunctionCFG(4096).blocks[0].ops[0].immbase === 10,
);
hintBase = undefined;
assert(
  "removing a hint leaves no cached presentation evidence",
  new Radare2Client().getFunctionCFG(4096).blocks[0].ops[0].immbase ===
    undefined,
);
assert(
  "delay metadata reuses the existing per-function structured query",
  queries.filter((q) => q.startsWith("aoj")).length === 8 &&
    !queries.some((q) => q.startsWith("aoj 1 ")),
);

blockDelay = undefined;
nativeDelay = 1;
nativeSize = 8;
assert(
  "structured merge rejects a different instruction size",
  new Radare2Client().getFunctionCFG(4096).blocks[0].ops[0].delay === undefined,
);
nativeSize = 4;
nativeBytes = "81000000";
assert(
  "structured merge rejects different instruction bytes",
  new Radare2Client().getFunctionCFG(4096).blocks[0].ops[0].delay === undefined,
);
