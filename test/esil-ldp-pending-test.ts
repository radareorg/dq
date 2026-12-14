// arm64 `ldp` pushes both loads before writing either register. Values whose
// inputs the next register write cannot change stay inline (no
// `esil_value_*` temporaries in every epilogue); overlapping ones are still
// captured so `ldp x9, x8, [x8]` reads the old base for both loads.
import { AssignExpression, RegisterExpression } from "../src/ir/IR.ts";
import { EsilParser } from "../src/r2/esil.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const parser = new EsilParser(
  new Map([
    ["x8", 64],
    ["x9", 64],
    ["x21", 64],
    ["x22", 64],
    ["sp", 64],
    ["fp", 64],
    ["lr", 64],
  ]),
);
const temporaries = (esil: string) =>
  parser.parseAll(esil).filter((effect) =>
    effect instanceof AssignExpression &&
    effect.dst instanceof RegisterExpression &&
    effect.dst.register.temporary
  ).length;

assert(
  "ldp x22, x21, [sp, 0x30] needs no temporary",
  temporaries("48,sp,+,[8],8,48,sp,+,+,[8],x21,=,x22,=") === 0,
);
assert(
  "ldp x29, x30, [sp, 0x50] needs no temporary",
  temporaries("80,sp,+,[8],8,80,sp,+,+,[8],lr,=,fp,=") === 0,
);
assert(
  "ldp x8, x9, [x8] writes x9 first and needs no temporary",
  temporaries("0,x8,+,[8],8,0,x8,+,+,[8],x9,=,x8,=") === 0,
);
assert(
  "ldp x9, x8, [x8] still captures the load of the old base",
  temporaries("0,x8,+,[8],8,0,x8,+,+,[8],x8,=,x9,=") === 1,
);
console.log("esil-ldp-pending: all assertions passed");
