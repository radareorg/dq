#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
// Replay into a new analysis of the same instruction bytes.
const plugin = new URL("../../r2dq.r2.js", import.meta.url).pathname;
async function run(bytes: string, ...commands: string[]) {
  const result = await new Deno.Command(Deno.env.get("R2") || "r2", {
    args: [
      "-NN",
      "-q",
      "-a",
      "x86",
      "-b",
      "64",
      "-e",
      "scr.color=0",
      "-i",
      plugin,
      "-c",
      "wx " + bytes + ";af",
      ...commands.flatMap((c) => ["-c", c]),
      "malloc://512",
    ],
    signal: AbortSignal.timeout(30000),
  }).output();
  const out = new TextDecoder().decode(result.stdout);
  const err = new TextDecoder().decode(result.stderr);
  if (!result.success || /ERROR:/.test(err)) throw Error(err + "\n" + out);
  return out;
}
async function replay(bytes: string, setup: string, inspect: string) {
  const script = await run(bytes, setup, "pdq*");
  const file = await Deno.makeTempFile({ suffix: ".r2" });
  try {
    await Deno.writeTextFile(file, script);
    return await run(bytes, ". " + file, inspect);
  } finally {
    await Deno.remove(file);
  }
}
const read = "8b05fe000000c3";
const point = '"td struct Point { int x; int y; };"';
const linked = await run(
  read,
  point,
  "tl Point = 0x100",
  "pdq*",
  "avgj",
  "pdqe.export.analysis=true",
  "pdqe.export=false",
  "pdq",
  "avgj",
  "pdqe.export=true",
  "pdq",
  "pdq",
  "avgj",
);
if (
  linked.match(/^\[\]$/gm)?.length !== 2 ||
  linked.match(/"name":"global_100"/g)?.length !== 1 ||
  !linked.includes("return global_100.y;")
) throw Error(linked);
const restored = await replay(
  read,
  point + " ;avg Point point @ 0x100",
  "avgj;pdq",
);
if (!restored.includes("return point.y;")) throw Error(restored);
const union = await replay(
  "8b05fa000000c3",
  '"td union Word { int i; char b; };" ;avg Word word @ 0x100',
  "pdq",
);
if (!union.includes("return word.i;")) throw Error(union);
const color = await replay(
  "b802000000c3",
  '"td enum Color { Red=1, Blue=2 };" ;ahie Color;ahr 2;ahF 32',
  "ahj;pdq",
);
if (
  !color.includes("return Blue;") || !color.includes('"ret":2') ||
  !color.includes('"stackframe":32')
) throw Error(color);
console.log("PASS analysis replay, export gates and repeated export");

const frame = "554889e5897dfc8b45fc5dc3";
const references = await replay(
  frame,
  "afvn sample var_4h;afvbg -4 0x4",
  "afvxj",
);
if (
  !references.includes('"name":"sample","addrs":[4,7]') ||
  !references.includes('"name":"arg1","addrs":[4]')
) throw Error(references);
const filled = await run(
  frame,
  "afvb- var_4h;afvb -4 sample int32_t",
  "pdqe.export.analysis=true",
  "pdq;afvxj;pdq;afvxj",
);
if (
  filled.match(/"name":"sample","addrs":\[7\]/g)?.length !== 2 ||
  filled.match(/"name":"sample","addrs":\[4\]/g)?.length !== 2
) throw Error(filled);
console.log("PASS replayed references and restored missing stack accesses");

const hook = await Deno.makeTempFile({ suffix: ".js" });
try {
  await Deno.writeTextFile(
    hook,
    `
pdq.exportMetadata=true;
pdq.on("ir",({ir})=>{
  const first=ir.basicBlocks.get(ir.addr).instructions[0];
  first.analysisHint={ret:19,stackframe:64,enum:"Missing",nword:0};
  pdq.ir.walkIR(ir,{visitExpression(expr){
    if(expr instanceof pdq.ir.MemoryExpression && expr.memref.offset===256){
      expr.memref.symbol="sample";
      expr.memref.typeInfo=new pdq.ir.TypeInfo("int",32);
    }
  }});
});`,
  );
  const updated = await run(
    "8b05fa000000c3",
    "ahr 5",
    "pdqe.export.analysis=true",
    "pdq. " + hook,
    "ahj;avgj",
  );
  if (
    !updated.includes('"ret":5') || !updated.includes('"stackframe":64') ||
    !updated.includes('"name":"sample"') || updated.includes('"enum":"Missing"')
  ) throw Error(updated);
} finally {
  await Deno.remove(hook);
}
console.log("PASS IR additions preserve an existing return hint");

async function twice(
  bytes: string,
  setup: string,
  expected: string,
  improved: string,
) {
  const output = await run(
    bytes,
    setup,
    "pdqe.export.analysis=true",
    "pdq**;?e START;pdq;?e NEXT;pdq;?e PENDING;pdq**",
  );
  const [preview, first, second, pending] = output.split(
    /^(?:START|NEXT|PENDING)$/m,
  );
  if (
    !preview.includes(expected) || first.includes(improved) ||
    !second.includes(improved) || pending.trim()
  ) throw Error(output);
}
await twice(
  "8b05fa0f0000c3",
  "on malloc://512 0x1000 rw-",
  "axd 0x1000 0x0",
  "return global_1000;",
);
await twice(
  "b840000000ffd0c3",
  "wx c3 @ 0x40;af @ 0x40;afn helper @ 0x40",
  "axC 0x40 0x5",
  "return helper();",
);
const conflict = await run(
  "b840000000ffd0c3",
  "wx c3 @ 0x40;af @ 0x40;axC 0x50 5",
  "pdq**",
);
if (!conflict.includes("conflict") || conflict.includes("axC 0x40")) {
  throw Error(conflict);
}
console.log(
  "PASS analysis preview, conflicting targets and second decompilation",
);
const abi = await run(
  frame,
  "afia+ I;afvr- arg1",
  "pdq*;pdqe.export.analysis=true;pdq;afvxj;?e DONE;pdq**",
);
if (
  !abi.includes("afc amd64 @ 0x0") || !abi.includes("afia+ I @ 0x0") ||
  !abi.includes("afvr rdi arg1") ||
  !abi.includes('"name":"arg1","addrs":[4]') || abi.split("DONE")[1].trim()
) throw Error(abi);
const clobber = await run("31ff89f8c3", "afvr rdi original int", "pdq**");
if (/afvrg \d+ 0x2 /.test(clobber)) throw Error(clobber);
console.log("PASS ABI replay, argument creation and entry register lifetime");
await twice(
  "8b078b570801d0c3",
  "afvt arg1 struct Pair *",
  "unsigned char padding_4[4]",
  "arg1->field_8",
);
await twice(
  "0fb6078b1701d0c3",
  "afvt arg1 union Word *",
  "td union Word",
  "arg1->u8",
);
await twice(
  "83ff020f94c0c3",
  "afvt arg1 enum Color",
  "td enum Color",
  "arg1 == Color_2",
);
const negative = await run(
  "0fb6078b1701d0c3",
  "afvt arg1 struct Word *",
  "pdq**",
);
if (!negative.includes("inconsistent layout") || negative.includes("td ")) {
  throw Error(negative);
}
const hints = await run(
  "554889e54883ec20b8020000004883c4205dc3",
  "pdqe.export.analysis=true",
  "pdq;ahj;?e DONE;pdq**",
);
if (
  !hints.includes('"stackframe":40') || !hints.includes('"ret":2') ||
  hints.split("DONE")[1].trim()
) throw Error(hints);
console.log(
  "PASS inferred records, enum comparisons, frame size and return hints",
);
