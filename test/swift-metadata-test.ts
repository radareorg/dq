// Swift metadata distinguishes verified offset zero from unavailable layouts.

export {};

const pair = [
  { name: "isa", type: "Swift.Int", offset: 0 },
  { name: "y", type: "Swift.Int", offset: 8 },
];
function record(name: string, addr: number, fields = pair) {
  return {
    classname: "Cases." + name,
    lang: "swift",
    attr: ["struct"],
    fields,
    methods: [{ name: "read()", addr }],
  };
}

const classes = [
  record("Overlay", 0x3700, [pair[0], { ...pair[1], offset: 0 }]),
  {
    classname: "Cases.Conflict",
    lang: "swift",
    fields: [{ name: "flag", offset: 8 }],
    methods: [{ name: "read()", addr: 0x3600 }],
  },
  {
    classname: "Conflict",
    lang: "objc",
    fields: [{ name: "flag", offset: 16 }],
  },
  record("Pair", 0x3000),
  record("RepeatedField", 0x3100, [...pair, pair[0]]),
  record("First", 0x3200, [{ ...pair[0], offset: 8 }, pair[1]]),
  record("First", 0x3200),
  record("Last", 0x3300),
  record("Last", 0x3300, [{ ...pair[0], offset: 8 }, pair[1]]),
  record("Partial", 0x3400, [pair[0]]),
  record("Partial", 0x3400, [pair[1]]),
  record("Left", 0x3500),
  record("Right", 0x3500, [{ ...pair[0], name: "right" }, pair[1]]),
  ...[
    ["Valid", "isa", "last"],
    ["Repeated", "first", "first"],
    ["Missing", "first", undefined],
    ["Collision", "first", "second"],
    ["Collision", "second", "first"],
  ].map(([name, ...keys]) => ({
    classname: "Cases." + name,
    lang: "swift",
    attr: ["enum"],
    fields: keys.map((name) => ({ name })),
  })),
  {
    classname: "Cases.Unknown",
    lang: "swift",
    attr: ["enum"],
    fields: [{ name: "first" }, { name: "second", type: "?" }],
  },
  {
    classname: "A.Mode",
    lang: "swift",
    attr: ["enum"],
    fields: [{ name: "red", addr: 0x2100 }],
  },
  {
    classname: "B.Mode",
    lang: "swift",
    attr: ["struct"],
    fields: [{ name: "blue", offset: 0 }],
  },
  { classname: "Mode", lang: "objc", fields: [{ name: "other", offset: 24 }] },
  {
    classname: "BridgeBox",
    lang: "objc",
    fields: [{ name: "tag", offset: 16 }],
  },
  {
    classname: "Samples.BridgePoint",
    lang: "swift",
    fields: [
      { name: "unresolved", type: "Swift.Int" },
      { name: "x", type: "Swift.Int32", offset: 0 },
      { name: "y", type: "Swift.Int32", offset: 4 },
      { name: "negative", offset: -1 },
      { name: "fractional", offset: 1.5 },
      { name: "unsafe", offset: Number.MAX_SAFE_INTEGER + 1 },
      { name: "text", offset: "0" },
    ],
    methods: [{ name: "readX()", addr: 0x1000 }],
  },
  {
    classname: "Samples.BridgeBox",
    lang: "swift",
    fields: [{ name: "value", type: "Value" }, { name: "tag", type: "UInt8" }],
    methods: [{ name: "readValue()", addr: 0x2000 }],
  },
];
(globalThis as any).r2 = {
  cmd(command: string) {
    return command.trim() === "icj" ? JSON.stringify(classes) : "[]";
  },
};

const { Radare2Client } = await import("../src/r2/Radare2Client.ts");
const { swiftEnumCases } = await import("../src/semantics/SwiftLayout.ts");
const { swiftDirectValue } = await import("../src/semantics/SwiftDirect.ts");
const { Structurer } = await import("../src/analysis/Structurer.ts");
const { CCodeGenerator } = await import("../src/codegen/CCodeGenerator.ts");
const {
  AssignExpression,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
} = await import("../src/ir/IR.ts");

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const client = new Radare2Client();
const facts = client.getClassFacts();
const red = facts.find((c) => c.name === "A.Mode")!.fields[0];
assert(
  "a field descriptor address is not a storage offset",
  red.swiftRecord === 0x2100 && red.offset === undefined,
);
assert(
  "a Swift case named isa keeps its tag",
  swiftEnumCases(facts, "Cases.Valid")?.join() === "isa,last",
);
for (const name of ["Repeated", "Missing", "Collision", "Unknown"]) {
  assert(
    "decline ambiguous enum " + name,
    !swiftEnumCases(facts, "Cases." + name),
  );
}
assert(
  "qualified names and kinds survive duplicate basenames",
  facts.find((c) => c.name === "A.Mode")?.swiftKind === "enum" &&
    facts.find((c) => c.name === "B.Mode")?.swiftKind === "struct" &&
    facts.filter((c) => c.name.endsWith(".Mode")).every((c) =>
      c.fields.length === 1
    ),
);
assert(
  "an unambiguous ObjC duplicate supplies offsets",
  facts.find((c) => c.name === "Samples.BridgeBox")?.fields.find((f) =>
    f.name === "tag"
  )?.offset === 16,
);
const point = client.getClassFacts().find((fact) =>
  fact.name.endsWith("BridgePoint")
)!;
assert(
  "explicit zero field offset survives icj import",
  point.fields[1].offset === 0,
);
assert(
  "nonzero field offset survives icj import",
  point.fields[2].offset === 4,
);
assert(
  "missing field offsets remain unknown",
  point.fields[0].offset === undefined,
);
assert(
  "invalid field offsets are ignored",
  point.fields.slice(3).every((field) => field.offset === undefined),
);

const metadata = {
  getClassFacts: () => client.getClassFacts(),
  getCallConventionRegs: () => ({ args: ["x0"], ret: "x0", self: "x20" }),
  getRegisterProfile: () => ({
    alias_info: [{ role_str: "A0", reg: "x0" }, { role_str: "R0", reg: "x0" }],
    reg_info: [
      { name: "x0", size: 64, offset: 0 },
      { name: "x20", size: 64, offset: 1280 },
    ],
  }),
};

function recoverField(
  addr: number,
  offset: number,
  base = "x20",
  object?: string,
): string {
  const fn = new IRFunction("read_field", addr, TypeInfo.integer(32));
  if (object) fn.attributes = { ...fn.attributes, module: "Cases", object };
  fn.addInstruction(
    new IRInstruction(
      addr,
      addr + 4,
      IROpcode.Assign,
      [],
      new AssignExpression(
        new RegisterExpression(new IRRegister("x0", 64)),
        new MemoryExpression(
          new IRMemoryRef(new IRRegister(base, 64), offset, undefined, 1, 32),
        ),
      ),
    ),
    addr,
  );
  fn.addInstruction(new IRInstruction(addr + 4, addr + 8, IROpcode.Ret), addr);
  return new CCodeGenerator().generateFunction(
    new Structurer(metadata as any).structure(fn),
  );
}

assert(
  "verified zero offset recovers self.x after an unresolved field",
  recoverField(0x1000, 0).includes("return self.x;"),
);
assert(
  "verified nonzero offset recovers self.y",
  recoverField(0x1000, 4).includes("return self.y;"),
);
assert(
  "generic fields without runtime offsets do not guess self.value or self.tag",
  !/self\.(value|tag)/.test(recoverField(0x2000, 0)),
);
assert(
  "unmatched offsets remain memory accesses",
  !recoverField(0x1000, 8).includes("self."),
);
assert(
  "verified struct layout preserves a Swift field named isa",
  swiftDirectValue("Pair", "Cases", facts)?.fields[0].name === "isa" &&
    recoverField(0x3000, 0).includes("return self.isa;"),
);
for (
  const [i, name] of ["RepeatedField", "First", "Last", "Partial"].entries()
) {
  assert(
    "decline merged struct layout " + name,
    !swiftDirectValue(name, "Cases", facts) &&
      !recoverField(0x3100 + i * 0x100, 8).includes("self."),
  );
}
assert(
  "a shared implementation does not select the first receiver",
  !recoverField(0x3500, 0).includes("self."),
);

assert(
  "conflicting field offsets do not pick the first declaration",
  !recoverField(0x3600, 8).includes("self.flag"),
);
assert(
  "the first argument is not Swift self",
  !recoverField(0x3000, 0, "x0").includes("self."),
);
assert(
  "only an agreeing declaration can name a receiver field",
  recoverField(0x3000, 8, "x20", "Pair").includes("self.y") &&
    !recoverField(0x3000, 8, "x20", "Other").includes("self."),
);
assert(
  "a shared offset cannot identify one object field",
  !recoverField(0x3700, 0).includes("self."),
);
console.log("swift-metadata: all assertions passed");
