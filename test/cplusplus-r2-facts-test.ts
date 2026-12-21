import { MetadataContext } from "../src/r2/MetadataContext.ts";
// C++ facts imported from radare2's semantic classes plus RTTI/vtables.

import { Radare2Client } from "../src/r2/Radare2Client.ts";

const commands: string[] = [];
const pipe = {
  fload: () => "",
  cmd(command: string) {
    const key = command.trim();
    commands.push(key);
    if (key === "ij") {
      return JSON.stringify({ bin: { lang: "c++", arch: "arm", bits: 64 } });
    }
    if (/^afsj @ 0x17[0-5]0$/.test(key)) {
      const slots = key.endsWith("10")
        ? ["x0"]
        : key.endsWith("20")
        ? ["x0", "x2"]
        : ["x0", "x1"];
      return JSON.stringify({
        ret: key.endsWith("50") ? "int" : null,
        args: slots.map((cc, i) => ({
          name: `arg${i + 1}`,
          type: "int64_t",
          cc,
        })),
      });
    }
    if (/^afcrj @ 0x17[0-5]0$/.test(key)) {
      return JSON.stringify({ ret: "x0", args: ["x0", "x1", "x2"] });
    }
    if (key === "afsj @ 0x1200") {
      return JSON.stringify({
        name: "sym.Rectangle.Rectangle",
        ret: "void",
        args: [
          { name: "arg0", type: "int64_t", cc: "x0" },
          { name: "arg1", type: "int64_t", cc: "x1" },
          { name: "arg2", type: "int64_t", cc: "x2" },
        ],
      });
    }
    if (key === "afcrj @ 0x1200") {
      return JSON.stringify({ ret: "x0", args: ["x0", "x1", "x2"] });
    }
    if (key === "icj") {
      return JSON.stringify([
        {
          classname: "Shape",
          lang: "c++",
          methods: [
            {
              addr: 0x1100,
              name: "area(int) const",
              flags: ["protected const virtual"],
            },
            { addr: 0x1110, name: "create(int)", flags: ["private static"] },
          ],
        },
        {
          classname: "Rectangle",
          lang: "c++",
          fields: [
            { name: "width", type: "int", offset: 8 },
            { name: "height", type: "int", offset: 12 },
          ],
          methods: [
            {
              addr: 0x1200,
              name: "Rectangle(int, int)",
              flags: "constructor",
            },
            {
              addr: 0x1210,
              name: "area(int) const",
              flags: "virtual const",
            },
            {
              addr: 0x1220,
              name: "tag(int) const",
              flags: "virtual const",
            },
          ],
        },
      ]);
    }
    if (key === "avrj @ 0x3200") {
      return JSON.stringify([{
        type: "__vmi_class_type_info",
        name: "Concrete",
        class_vtable: 0x3200,
        base_classes: [{ type_desc_addr: 0x3400, flags: 2 }, {
          type_desc_addr: 0x3500,
          flags: 3,
        }, { type_desc_addr: 0x3600, flags: 0x1802 }],
      }]);
    }
    if (key === "isj. @ 0x3600") {
      return JSON.stringify({ vaddr: 0x3600, demname: "typeinfo for Writer" });
    }
    if (key === "isj. @ 0x3400") {
      return JSON.stringify({
        vaddr: 0x3400,
        demname: "typeinfo for Abstract",
      });
    }
    if (key === "aclj") {
      return JSON.stringify([
        {
          name: "Concrete",
          bases: [{ name: "Secondary", offset: 16 }],
          vtables: [{ addr: 0x3200, offset: 0 }, { addr: 0x3300, offset: 16 }, {
            addr: 0x3380,
            offset: 24,
          }],
        },
        {
          name: "Shape",
          vtables: [{ addr: 0x3000, offset: 0 }],
          methods: [{
            addr: 0x1100,
            vtable_offset: 16,
            vtable_addr: 0x3000,
          }],
        },
        {
          name: "Rectangle",
          bases: [{ name: "Shape", offset: 0 }],
          vtables: [
            { addr: 0x3100, offset: 0 },
            { addr: 0x3120, offset: 16 },
          ],
          methods: [
            {
              addr: 0x1230,
              vtable_offset: 0,
              vtable_addr: 0x3100,
            },
            {
              addr: 0x1210,
              vtable_offset: 16,
              vtable_addr: 0x3100,
            },
            {
              addr: 0x1220,
              vtable_offset: 16,
              vtable_addr: 0x3120,
            },
            {
              addr: 0x1230,
              vtable_offset: 0,
              vtable_addr: 0x3120,
            },
          ],
        },
      ]);
    }
    if (key === "isj") {
      return JSON.stringify([
        {
          vaddr: 0x1700,
          rawname: "__ZN6Buffer5clearEb",
          demname: "Buffer::clear(bool)",
        },
        {
          vaddr: 0x1710,
          rawname: "__ZN4util4copyEi",
          demname: "util::copy(int)",
        },
        {
          vaddr: 0x1720,
          rawname: "__ZN4util4skipEi",
          demname: "util::skip(int)",
        },
        {
          vaddr: 0x1730,
          rawname: "__ZN4util4pairE4Pair",
          demname: "util::pair(Pair)",
        },
        {
          vaddr: 0x1740,
          rawname: "__ZN6Buffer6createEi",
          demname: "Buffer::create(int)",
          flags: ["public static"],
        },
        {
          vaddr: 0x1750,
          rawname: "__ZN4util5typedEi",
          demname: "util::typed(int)",
        },
        {
          vaddr: 0x1800,
          name: "imp._ZNSt3__113basic_istreamIcNS_11char_traitsIcEEErsERi",
          demname:
            "std::__1::basic_istream<char, std::__1::char_traits<char> >::operator>>(int&)",
        },
        {
          vaddr: 0x1600,
          classname: "Point",
          rawname: "__ZN5PointaSERKS_",
          demname: "Point::operator=(Point const&)",
        },
        {
          vaddr: 0x1610,
          classname: "Point",
          rawname: "__ZNK5PointeqERKS_",
          demname: "Point::operator==(Point const&) const",
        },
        {
          vaddr: 0x1500,
          name: "_$s6Digues9NightRuleV7isNight6minuteSbSi_tF",
          demname: "Digues.NightRule.isNight(minute: Swift.Int) -> Swift.Bool",
          classname: "Digues.NightRule",
        },
        {
          vaddr: 0x1400,
          name: "imp._Znaj",
          flagname: "sym.imp.operator_new___unsigned_int_",
          demname: "operator new[](unsigned int)",
          is_imported: true,
        },
        {
          vaddr: 0x1410,
          name: "imp._ZnajRKSt9nothrow_t",
          flagname: "sym.imp.operator_new___unsigned_int__std_nothrow_t_const_",
          demname: "operator new[](unsigned int, std::nothrow_t const&)",
          is_imported: true,
        },
        {
          vaddr: 0x1200,
          rawname: "__ZN9RectangleC1Eii",
          demname: "Rectangle::Rectangle(int, int)",
          classname: "Rectangle",
          flags: ["constructor"],
        },
        {
          vaddr: 0x1210,
          rawname: "__ZNK9Rectangle4areaEi",
          demname: "Rectangle::area(int) const",
          classname: "Rectangle",
        },
        {
          vaddr: 0x1220,
          rawname: "__ZNK9Rectangle3tagEi",
          demname: "Rectangle::tag(int) const",
          classname: "Rectangle",
        },
        {
          vaddr: 0x1230,
          rawname: "__ZN9RectangleD1Ev",
          demname: "Rectangle::~Rectangle()",
          classname: "Rectangle",
          flags: ["destructor"],
        },
      ]);
    }
    if (key === "CCj") return "[]";
    return "";
  },
};

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const client = new Radare2Client(new MetadataContext(pipe));
const area = client.getCPlusPlusFunctionAt(0x1100);
const factory = client.getCPlusPlusFunctionAt(0x1110);
assert(
  "packed method attributes retain C++ access and dispatch without a vtable",
  area?.isVirtual === true && area.flags.includes("protected") &&
    factory?.isStatic === true &&
    factory.flags.includes("private") && !factory.isVirtual,
);
assert(
  "Swift symbols with a class are not C++ functions",
  client.getCPlusPlusFunctionAt(0x1500) === undefined &&
    client.findCPlusPlusFunction("Digues.NightRule.isNight") === undefined,
);
assert(
  "operator names from a forwarding stub keep their exact punctuation",
  client.findCPlusPlusFunction("sym.Point::operator==")?.addr === 0x1610 &&
    client.findCPlusPlusFunction("Point::operator=")?.addr === 0x1600 &&
    client.findCPlusPlusFunction("Point::operator!=") === undefined,
);
const input =
  "std::__1::basic_istream<char, std::__1::char_traits<char> >::operator>>";
const extraction = client.getCallableSignature(input, 0x1800);
assert(
  "stream extraction retains this and the output reference without passing >> to r2",
  extraction?.args?.length === 2 && extraction.args[0].name === "this" &&
    extraction.args[1].type === "int&" &&
    !commands.some((command) => command.includes(">>")),
);
const allocation = client.getCPlusPlusFunctionAt(0x1400);
assert(
  "ELF imports with imp-prefixed mangled names retain C++ facts",
  allocation?.name === "operator new[]" &&
    allocation.parameterTypes[0] === "unsigned int",
);
const allocationSignature = client.getCallableSignature(
  "sym.imp.operator_new___unsigned_int_",
);
assert(
  "overloaded C++ callees use their exact target address and separate cache entries",
  client.getCallableSignature("operator new[]", 0x1400)?.args?.length === 1 &&
    client.getCallableSignature("operator new[]", 0x1410)?.args?.length === 2 &&
    client.getCallableSignature("operator new[]", 0x1400)?.args?.length === 1,
);
assert(
  "C++ call arity uses demangled parameters instead of stale argument registers",
  allocationSignature?.args?.length === 1 &&
    allocationSignature.args[0].type === "unsigned int",
);
const classes = client.getClassFacts();
assert(
  "Itanium RTTI restores omitted primary and secondary bases and skips virtual bases",
  classes.find((c) => c.name === "Concrete")?.bases.map((b) =>
    b.name + "@" + b.offset
  ).join() === "Secondary@16,Abstract@0,Writer@24",
);
const rectangle = classes.find((fact) => fact.name === "Rectangle");
assert(
  "semantic class fields and RTTI inheritance are merged",
  rectangle?.fields.some((field) =>
        field.name === "width" && field.type === "int" && field.offset === 8
      ) === true && rectangle.bases[0]?.name === "Shape",
);
assert(
  "vtable addresses, subobjects, and virtual slots remain machine facts",
  rectangle?.vtables[0]?.addr === 0x3100 &&
    rectangle.methods.find((method) => method.addr === 0x1210)
        ?.vtableOffset === 16 &&
    rectangle.methods.find((method) => method.addr === 0x1210)
        ?.vtableAddr === 0x3100 &&
    rectangle.methods.find((method) => method.addr === 0x1210)
        ?.vtableBaseOffset === 0 &&
    rectangle.methods.find((method) => method.addr === 0x1220)
        ?.vtableBaseOffset === 16,
);
assert(
  "shared thunks retain one fact per owning vtable",
  rectangle?.methods.filter((method) => method.addr === 0x1230).length === 2 &&
    rectangle.methods.filter((method) => method.addr === 0x1230)
        .map((method) => method.vtableBaseOffset).join(",") === "0,16",
);

const constructor = client.getCPlusPlusFunctionAt(0x1200);
assert(
  "constructors retain a canonical class-qualified source signature",
  constructor?.qualifiedName === "Rectangle::Rectangle" &&
    constructor.parameterTypes.join(",") === "int,int" &&
    constructor.isConstructor,
);

const signature = client.getFunctionSignature(0x1200);
if (!signature?.args?.length) {
  throw Error("Missing C++ constructor arguments");
}
assert(
  "C++ signatures replace ABI-width guesses with source parameter types",
  signature.args.map((arg) => arg.type).join("|") ===
    "Rectangle *|int|int",
);
assert(
  "C++ parameter locations remain real calling-convention registers",
  signature.args.map((arg) => arg.cc).join(",") === "x0,x1,x2" &&
    !signature.args.some((arg) => /^arg\d+$/.test(String(arg.cc))),
);
assert(
  "the implicit receiver is explicit only in machine facts",
  signature.args[0].name === "this" &&
    signature.args.slice(1).map((arg) => arg.name).join(",") ===
      "arg1,arg2",
);
assert(
  "runtime class recovery uses structured r2 commands",
  commands.includes("icj") && commands.includes("aclj") &&
    commands.includes("isj"),
);

const inferred = client.getFunctionSignature(0x1700);
assert(
  "a symbol without a class record can still have an implicit receiver",
  inferred?.args?.map((a) => `${a.name}:${a.type}@${a.cc}`).join() ===
    "this:Buffer *@x0,arg1:bool@x1",
);
for (
  const [index, reason] of [
    "ordinary namespace function",
    "sparse slots",
    "split aggregate",
    "static method",
    "declared signature",
  ].entries()
) {
  const ordinary = client.getFunctionSignature(0x1710 + index * 16);
  assert(
    "preserve " + reason,
    ordinary?.reflowCPlusPlusInstance === false &&
      ordinary.args?.length === 1 && ordinary.args[0].name !== "this",
  );
}

const shared = new Radare2Client(
  new MetadataContext({
    fload: () => "",
    cmd(command: string) {
      if (command === "icj") {
        return JSON.stringify(["Alpha", "Beta"].map((classname) => ({
          classname,
          lang: "c++",
          methods: [{
            addr: 0x7770,
            name: classname + "::" + classname + "()",
            flags: ["constructor"],
          }],
        })));
      }
      if (command === "isj") {
        return JSON.stringify([{
          vaddr: 0x7770,
          type: "FUNC",
          demname: "Alpha::Alpha()",
          name: "_ZN5AlphaC1Ev",
        }]);
      }
      return "[]";
    },
  } as any),
);
assert(
  "shared constructors retain named owners without guessing a receiver by address",
  shared.findCPlusPlusFunction("Alpha::Alpha")?.owner === "Alpha" &&
    shared.findCPlusPlusFunction("Beta::Beta")?.owner === "Beta" &&
    !shared.getCPlusPlusFunctionAt(0x7770),
);

console.log("cplusplus-r2-facts: all assertions passed");
