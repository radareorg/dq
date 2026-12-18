import { objectiveCMethodEncodings } from "../src/r2/ObjectiveCMethods.ts";
import { objectiveCSignature } from "../src/semantics/ObjectiveCSignature.ts";

function check(ok: unknown, what: string) {
  if (!ok) throw new Error(what);
}

const selector = "blend:scale:with:weight:";
const encoding = "d44@0:8q16d24@32f40";
const signature = objectiveCSignature(selector, encoding);
check(
  signature?.result.name === "double" &&
    signature.parameters.map((p) => p.register).join(",") === "x2,d0,x3,s1",
  "separate register banks",
);
check(
  objectiveCSignature("save:", 'v24@0:8r@"File"16')?.result.name === "void",
  "qualified pointer",
);
check(
  objectiveCSignature("check:", "B@:^i")?.result.name === "bool",
  "pointer without offsets",
);
for (
  const bad of [
    "v@:",
    "v@:ii",
    "v@i:",
    "i@:v",
    "i@:{Pair=qq}",
    "i@:d?",
    "v@:d16 ",
  ]
) {
  check(!objectiveCSignature("take:", bad), "unsupported layout " + bad);
}
check(
  !objectiveCSignature("a:b:c:d:e:f:g:", "v@:iiiiiii"),
  "stack arguments stay raw",
);

// Two unrelated classes implement the same selector. The first uses a
// rebased selref and the second a direct, backwards relative name pointer.
const memory = new Uint8Array(0x600);
const view = new DataView(memory.buffer);
const put = (at: number, n: number) => view.setUint32(at, n, true);
const string = (at: number, value: string) =>
  memory.set(new TextEncoder().encode(value + "\0"), at);
const sections = [
  { name: "__TEXT.__text", vaddr: 0x100, size: 16 },
  { name: "__TEXT.__objc_methname", vaddr: 0x200, size: 64 },
  { name: "__TEXT.__objc_methlist", vaddr: 0x300, size: 40 },
  { name: "__DATA.__objc_selrefs", vaddr: 0x400, size: 16 },
  { name: "__TEXT.__objc_methtype", vaddr: 0x500, size: 128 },
];
string(0x200, selector);
string(0x500, encoding);
for (const [i, p] of [0x300, 0x314].entries()) {
  put(p, i ? 0xc000000c : 0x8000000c);
  put(p + 4, 1);
  put(p + 8, (i ? 0x200 : 0x400) - (p + 8));
  put(p + 12, 0x500 - (p + 12));
  put(p + 16, 0x100 + 4 * i - (p + 16));
}
const lookup = () =>
  objectiveCMethodEncodings(
    sections,
    (at, n) =>
      Array.from(
        memory.slice(at, at + n),
        (v) => v.toString(16).padStart(2, "0"),
      ).join(""),
    (at) => at === 0x400 ? 0x200 : undefined,
  ).get(selector);
check(lookup() === encoding, "matching implementations");
sections[2].size = 44;
memory.copyWithin(0x318, 0x314, 0x328);
put(0x314, 0);
put(0x320, 0x200 - 0x320);
put(0x324, 0x500 - 0x324);
put(0x328, 0x104 - 0x328);
check(lookup() === encoding, "aligned list after a single method");
string(0x540, "v44@0:8q16d24@32f40");
put(0x324, 0x540 - 0x324);
check(lookup() === null, "conflicting types");
put(0x324, 0x200 - 0x324);
check(lookup() === null, "out-of-section type pointer");
put(0x31c, 0xffffffff);
check(lookup() === undefined, "invalid method count");
