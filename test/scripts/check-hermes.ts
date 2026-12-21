import { loadSpec } from "../harness/spec.ts";

const base = "bin/callable-hermes/callable-hermes";
const targets = ["plain", "method", "bound", "constructor"].map((name) =>
  loadSpec(base + "-" + name + ".yaml").function
);
const plugin = Deno.env.get("PLUGIN") ?? "../r2dq.r2.js";
const result = await new Deno.Command(Deno.env.get("R2") ?? "r2", {
  args: [
    "-q",
    "-e",
    "scr.color=false",
    ...(/\.(so|dylib)$/.test(plugin) ? ["-c", "L " + plugin] : ["-i", plugin]),
    "-c",
    "aaa;pdqe.lang=js > /dev/null;pdql " + targets.join(" "),
    base + ".hbc",
  ],
}).output();
const decode = new TextDecoder();
const source = decode.decode(result.stdout);
if (!result.success || !source.includes("function invokePlain(")) {
  throw Error(
    "Hermes recovery failed. Check hbc.arch and hbc.bin.\n" +
      decode.decode(result.stderr),
  );
}
const probe = `
const receiver={transform};
let calls=0;
function transform(x){
  "use strict";
  if(arguments.length!==1)throw Error("argument count");
  calls++;
  return [this,x];
}
let constructed=0;
function Box(x){
  if(new.target!==Box || arguments.length!==1)throw Error("constructor target");
  constructed++;
  this.value=x;
  return x;
}
for(const x of [undefined,null,0,-0,NaN,"",receiver]){
  const box=invokeConstructor(Box,x);
  if(x===receiver?box!==receiver:!(box instanceof Box && Object.is(box.value,x)))throw Error("constructor result");
  for(const [result,expected] of [
    [invokePlain(transform,x),undefined],
    [invokeMethod(receiver,x),receiver],
    [invokeBound(transform,null,x),null],
    [invokeBound(transform,0,x),0]
  ])if(result[0]!==expected || !Object.is(result[1],x))throw Error("receiver or argument changed");
}
if(calls!==28 || constructed!==7)throw Error("call count");
`;
for (const code of [await Deno.readTextFile(base + ".js"), source]) {
  const check = await new Deno.Command("node", {
    args: ["-e", code + "\n" + probe],
    stderr: "inherit",
  }).output();
  if (!check.success) throw Error("Hermes callable semantics");
}
console.log("PASS Hermes plain, method, bound and constructor calls");
