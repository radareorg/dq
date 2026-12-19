import { recoverStackArguments } from "../src/analysis/StackArguments.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  IRConstant,
  IRExpression,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
  UnaryOpExpression,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import { linuxSocketcall } from "../src/semantics/LinuxSyscalls.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw Error(name);
  console.log(`PASS ${name}`);
}
const arch = ArchModel.fromRegisterProfile({
  alias_info: [{ role_str: "SP", reg: "esp" }],
  reg_info: ["esp", "eax", "ebx", "ecx", "edx", "esi"].map((name, i) => ({
    name,
    size: 32,
    offset: i * 32,
    type_str: "gpr",
  })).concat([{ name: "ax", size: 16, offset: 32, type_str: "gpr" }]),
});
const c = (n: number) => new ConstantExpression(new IRConstant(n, 32));
const r = (name: string) => new RegisterExpression(new IRRegister(name, 32));
const add = (expr: IRExpression, offset: number) =>
  new BinaryOpExpression(BinaryOperator.Add, expr, c(offset));
const mem = (offset: number, bits = 32, base = "esp") =>
  new MemoryExpression(
    new IRMemoryRef(new IRRegister(base, 32), offset, undefined, 1, bits),
  );
let addr = 0x1000;
function effects(...exprs: IRExpression[]): IRInstruction {
  const inst = new IRInstruction(
    addr++,
    addr,
    IROpcode.Assign,
    [],
    exprs[exprs.length - 1],
  );
  inst.exprs = exprs;
  return inst;
}
const assign = (name: string, value: IRExpression) =>
  effects(new AssignExpression(r(name), value));
const store = (offset: number, value: IRExpression, bits = 32, base = "esp") =>
  effects(new AssignExpression(mem(offset, bits, base), value));
const push = (value: IRExpression) =>
  effects(
    new AssignExpression(mem(-4), value),
    new AssignExpression(r("esp"), add(r("esp"), -4)),
  );
const vector =
  () => [push(c(0)), push(c(1)), push(c(2)), assign("ecx", r("esp"))];
const recover = (insts: IRInstruction[], count = 3) =>
  recoverStackArguments(insts, {
    register: "ecx",
    count,
    offset: 0,
    stride: 4,
  }, arch);
const literals = (values: IRExpression[] | undefined) =>
  values?.map((v) =>
    v instanceof ConstantExpression ? Number(v.constant.value) : undefined
  ).join(",");

assert("push vector has stable slots", literals(recover(vector())) === "2,1,0");
{
  const sum = (left: IRExpression) =>
    new BinaryOpExpression(
      BinaryOperator.Add,
      left,
      c(47),
      integerSemantics(8),
    );
  for (const left of [c(250), r("esi")]) {
    const args = recover([
      ...vector(),
      assign("esi", c(250)),
      store(4, sum(left)),
    ]);
    assert(
      "the addition wraps at eight bits before the 32-bit store: " + left,
      literals(args) === "2,41,0",
    );
  }
  for (
    const fp of [
      new ConstantExpression(new IRConstant(41, 32, TypeInfo.float(32))),
      new UnaryOpExpression(UnaryOperator.Neg, c(41), undefined, 32),
      new BinaryOpExpression(BinaryOperator.Add, c(40), c(1), undefined, 32),
      new BinaryOpExpression(
        BinaryOperator.Sub,
        r("esi"),
        r("esi"),
        undefined,
        32,
      ),
    ]
  ) {
    assert(
      "floating values cannot supply integer slots: " + fp,
      !recover([...vector(), store(4, fp)]),
    );
  }
}
assert(
  "explicit stack stores recover",
  literals(recover([
    store(0, c(2)),
    store(4, c(1)),
    store(8, c(0)),
    assign("ecx", r("esp")),
  ])) === "2,1,0",
);
assert(
  "missing slot rejects complete expansion",
  !recover([push(c(0)), push(c(2)), assign("ecx", r("esp"))]),
);
assert(
  "overlapping partial store kills word",
  !recover([...vector(), store(5, c(0), 8)]),
);
assert(
  "misaligned overlapping word kills slots",
  !recover([...vector(), store(2, c(0))]),
);
assert(
  "unknown aliasing store kills vector",
  !recover([...vector(), store(0, c(9), 32, "edx")]),
);
assert(
  "nonoverlapping store preserves vector",
  literals(recover([...vector(), store(12, c(99))])) === "2,1,0",
);
assert(
  "complete overwrite replaces word",
  literals(recover([...vector(), store(4, c(5))])) === "2,5,0",
);
assert(
  "word storage truncates",
  literals(recover([...vector(), store(4, c(-1))])) === "2,4294967295,0",
);
assert(
  "address-indexed store is not proven",
  !recover([
    ...vector(),
    effects(
      new AssignExpression(
        new MemoryExpression(
          new IRMemoryRef(
            new IRRegister("esp", 32),
            0,
            new IRRegister("edx", 32),
            1,
            32,
          ),
        ),
        c(9),
      ),
    ),
  ]),
);

const source = [
  push(r("eax")),
  push(c(1)),
  push(c(2)),
  assign("ecx", r("esp")),
];
assert(
  "unmodified scalar can use live register",
  (recover(source)?.[2] as RegisterExpression).register.name === "eax",
);
assert(
  "rewritten scalar is not resurrected",
  !recover([...source, assign("eax", c(7))]),
);
assert(
  "partial register overwrite invalidates scalar",
  !recover([...source, assign("ax", c(7))]),
);
assert(
  "copy preserves scalar after original rewrite",
  (recover([
    ...source,
    assign("esi", r("eax")),
    assign("eax", c(7)),
  ])?.[2] as RegisterExpression).register.name === "esi",
);
assert(
  "conditional register write kills scalar",
  !recover([
    ...source,
    effects(
      new ConditionalEffectExpression(r("edx"), [
        new AssignExpression(r("eax"), c(7)),
      ], []),
    ),
  ]),
);
assert(
  "conditional memory write kills slot",
  !recover([
    ...vector(),
    effects(
      new ConditionalEffectExpression(r("edx"), [
        new AssignExpression(mem(4), c(7)),
      ], []),
    ),
  ]),
);
assert(
  "conditional unrelated write preserves vector",
  literals(recover([
    ...vector(),
    effects(
      new ConditionalEffectExpression(r("edx"), [
        new AssignExpression(r("eax"), c(7)),
      ], []),
    ),
  ])) === "2,1,0",
);
const opaque = effects(new UnknownEffectExpression("test", [], ""));
assert("opaque effect invalidates vector", !recover([...vector(), opaque]));
assert(
  "new vector can be proven after barrier",
  literals(recover([opaque, ...vector()])) === "2,1,0",
);
const gate = effects(new UnknownEffectExpression("syscall", [], ""));
gate.syscallClobbers = ["eax"];
assert("kernel gate invalidates vector memory", !recover([...vector(), gate]));
const call = new IRInstruction(addr++, addr, IROpcode.Call);
assert("call invalidates vector memory", !recover([...vector(), call]));
const pendingPointer = [
  assign("edx", add(r("esp"), 16)),
  push(c(16)),
  push(r("edx")),
  push(c(7)),
  assign("ecx", r("esp")),
  assign("edx", c(0)),
];
assert(
  "stored pointer rebases to live stack",
  recover(pendingPointer)?.[1].toString() === "(esp + 28)",
);
assert(
  "selector table validates range",
  !linuxSocketcall(0) && !linuxSocketcall(21) && !linuxSocketcall(1.5),
);
for (
  const [selector, name, count] of [[1, "socket", 3], [2, "bind", 3], [
    11,
    "sendto",
    6,
  ], [20, "sendmmsg", 4]] as const
) {
  assert(
    `selector ${selector}`,
    linuxSocketcall(selector)?.join() === `${name},${count}`,
  );
}
const hinted = c(0x100007f);
hinted.constant.integerFormat = { base: 32, bits: 32 };
assert(
  "vector constants preserve hints",
  (recover([...vector(), store(0, hinted)])?.[0] as ConstantExpression).constant
    .integerFormat?.base === 32,
);
assert(
  "bounded suffix loses old definitions",
  !recover([...vector(), ...Array.from({ length: 256 }, () => effects())]),
);

assert(
  "32-bit wrapped address aliases the original slot",
  literals(recover([
    ...vector(),
    assign("edx", add(r("esp"), 0x100000000)),
    store(0, c(9), 32, "edx"),
  ])) === "9,1,0",
);
assert(
  "32-bit wrapped partial write invalidates the original slot",
  !recover([
    ...vector(),
    assign("edx", add(r("esp"), 0x100000000)),
    store(0, c(9), 8, "edx"),
  ]),
);
assert(
  "store straddling signed-offset boundary invalidates facts",
  !recover([
    ...vector(),
    store(0x8000000a, c(9)),
  ]),
);
const bytes = store(4, c(5));
((bytes.expr as AssignExpression).dst as MemoryExpression).memref.size = 4;
((bytes.expr as AssignExpression).dst as MemoryExpression).memref.sizeUnit =
  "bytes";
assert(
  "byte-sized memory metadata recovers a full word",
  literals(recover([...vector(), bytes])) === "2,5,0",
);
assert(
  "vector slots normalize across the signed-offset boundary",
  literals(recover([
    assign("esp", add(r("esp"), 0x7ffffffc)),
    store(0, c(2)),
    store(4, c(1)),
    store(8, c(0)),
    assign("ecx", r("esp")),
  ])) === "2,1,0",
);
assert(
  "six-slot vectors preserve argument order",
  literals(recover([
    ...Array.from({ length: 6 }, (_, i) => store(i * 4, c(i + 1))),
    assign("ecx", r("esp")),
  ], 6)) === "1,2,3,4,5,6",
);
assert(
  "a seventh complete argument is recoverable",
  literals(recover([
    ...Array.from({ length: 7 }, (_, i) => store(i * 4, c(i))),
    assign("ecx", r("esp")),
  ], 7)) === "0,1,2,3,4,5,6",
);
assert(
  "address wrapping cannot reuse one word for two slots",
  !recoverStackArguments(vector(), {
    register: "ecx",
    offset: 0,
    stride: 0x100000000,
    count: 2,
  }, arch),
);

{
  const wide = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "SP", reg: "frame" }],
    reg_info: [{ name: "frame", size: 64, offset: 0, type_str: "gpr" }],
  });
  const layout = { register: "frame", offset: 8, stride: 16, count: 2 };
  const write = (offset: number, value: bigint, bits = 64) =>
    effects(
      new AssignExpression(
        new MemoryExpression(
          new IRMemoryRef(
            new IRRegister("frame", 64),
            offset,
            undefined,
            1,
            bits,
          ),
        ),
        new ConstantExpression(new IRConstant(value, bits)),
      ),
    );
  const words = [write(8, 1n), write(16, 99n), write(24, 2n)];
  assert(
    "offset and stride skip the leading area and padding",
    literals(recoverStackArguments(words, layout, wide)) === "1,2",
  );
  assert(
    "descending vectors follow argument order",
    literals(recoverStackArguments(words, {
      ...layout,
      offset: 24,
      stride: -16,
    }, wide)) === "2,1",
  );
  const exact = recoverStackArguments(
    [...words, write(8, -1n), write(24, 0x20000000000001n)],
    layout,
    wide,
  );
  assert(
    "64-bit words retain all bits after truncation",
    exact?.[0] instanceof ConstantExpression &&
      exact[0].constant.value === 0xffffffffffffffffn &&
      exact[1] instanceof ConstantExpression &&
      exact[1].constant.value === 0x20000000000001n,
  );
  assert(
    "a partial overwrite invalidates a wide argument",
    !recoverStackArguments([...words, write(12, 0n, 32)], layout, wide),
  );
  for (
    const invalid of [
      { count: 0 },
      { count: Number.MAX_SAFE_INTEGER },
      { stride: 4 },
      { offset: 0.5 },
      { stride: 0 },
      { stride: Infinity },
    ]
  ) {
    assert(
      "invalid or incomplete vectors leave the call intact",
      !recoverStackArguments(words, { ...layout, ...invalid }, wide),
    );
  }
}
