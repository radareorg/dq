// Build and strip only the synthetic program in our temporary directory.
if (Deno.build.os !== "darwin" || Deno.build.arch !== "aarch64") {
  throw Error("The Swift metadata check requires Darwin ARM64");
}
const tmp = Deno.makeTempDirSync({ prefix: "r2dq-metadata-" });
const plugin = Deno.env.get("PLUGIN") ??
  new URL("../../r2dq.r2.js", import.meta.url).pathname;
const swift = Deno.env.get("SWIFTC") ?? "swiftc";
const options = ["-module-name", "Cases", "-module-cache-path", tmp + "/cache"];
function run(exe: string, ...args: string[]) {
  const result = new Deno.Command(exe, { cwd: tmp, args }).outputSync();
  const output = new TextDecoder().decode(result.stdout);
  if (!result.success) {
    throw Error(
      exe + " failed\n" + output + new TextDecoder().decode(result.stderr),
    );
  }
  return output;
}

const model = `
protocol Score {
    var count: Int { get }
    func score(_ x: Int) -> Int
}
struct Packet: Score {
    let tag: UInt8
    let count: Int
    let kind: UInt16
    @inline(never) func score(_ x: Int) -> Int { count &+ x }
}
struct Narrow {
    let tag: UInt8
    let value: Int16
}
struct Ticket: Identifiable { let id: UInt32 }
struct Code: RawRepresentable { let rawValue: Int32 }
struct Measurement: Identifiable { let id: Float }
struct Samples: Identifiable { let id: [Int16] }
struct Note: Identifiable { let tag: UInt8; let id: String? }
struct Span: Collection {
    let startIndex: Int
    let endIndex: Int
    func index(after i: Int) -> Int { i &+ 1 }
    subscript(position: Int) -> UInt8 { UInt8(truncatingIfNeeded: position) }
}
struct Stream: IteratorProtocol {
    let tag: UInt8
    let item: Int16?
    mutating func next() -> Int16? { item }
}
`;
const hierarchy = `
import Roots
class Dynamic: Parent {
    @inline(never) func first(_ n: Int) -> Int { n &+ 1 }
    @inline(never) func second(_ n: Int) -> Int { n &+ 2 }
}
class FinalChild: Dynamic {
    @inline(never) override func second(_ n: Int) -> Int { n &- 2 }
}
class Base {
    var bias = CommandLine.arguments.count
    @inline(never) func value(_ x: Int) -> Int { x &+ bias }
}
class Child: Base {
    override func value(_ x: Int) -> Int { x &* 2 }
}
`;
const program = model + hierarchy + `
extension Narrow: Identifiable { var id: Int16 { value } }
print(Narrow.self, Ticket.self, Code.self, Measurement.self)
print(Span.self, Stream.self, Samples.self, Note.self)
class Forwarding: Base {
    @inline(never) override func value(_ x: Int) -> Int { super.value(x &+ 1) }
}
@inline(never) func run(_ value: any Score) -> Int { value.score(value.count) }
@inline(never) func call(_ obj: Base, _ x: Int) -> Int { obj.value(x) }
@inline(never) func dispatch(_ obj: Dynamic, _ x: Int) -> Int { obj.second(x) }
let x = CommandLine.arguments.count
print(dispatch(x > 1 ? FinalChild() : Dynamic(), x))
print(run(Packet(tag: 9, count: x, kind: 8)), call(x > 1 ? Child() : Base(), x))
print(call(Forwarding(), x))
`;

try {
  // The parent lives in an independently updatable module. Its size is
  // unknown while the subclass and dispatch wrapper are compiled.
  Deno.writeTextFileSync(
    tmp + "/Parent.swift",
    "open class Parent { public init() {} }",
  );
  run(
    swift,
    "-module-name",
    "Roots",
    "-module-cache-path",
    tmp + "/cache",
    "-enable-library-evolution",
    "-emit-module",
    "-emit-library",
    "Parent.swift",
    "-Xlinker",
    "-install_name",
    "-Xlinker",
    "@loader_path/libRoots.dylib",
    "-o",
    "libRoots.dylib",
  );
  options.push("-I", ".", "-L", ".", "-lRoots");
  Deno.writeTextFileSync(tmp + "/Layout.swift", program);
  run(swift, ...options, "-O", "Layout.swift", "-o", "layout");
  const symbols = run("nm", "-n", "layout").split("\n");
  function address(pattern: RegExp) {
    const matches = symbols.filter((line) => pattern.test(line));
    if (matches.length !== 1) throw Error("Expected one " + pattern);
    return "0x" + matches[0].split(" ")[0];
  }
  const getter = address(/PacketV.*countSivgTW$/);
  const method = address(/PacketV.*scoreyS2iFTW$/);
  const base = address(/BaseC5valueyS2iF$/);
  const child = address(/ChildC5valueyS2iF$/);
  const caller = address(/Cases4callySiAA4BaseC_SitF$/);
  const forwarding = address(/ForwardingC5valueyS2iF$/);
  const narrow = address(/NarrowV.*2id2IDQzvgTW$/);
  const ticket = address(/TicketV.*2id2IDQzvgTW$/);
  const code = address(/CodeV.*8rawValue.*QzvgTW$/);
  const measurement = address(/MeasurementV.*2id2IDQzvgTW$/);
  const samples = address(/SamplesV.*2id2IDQzvgTW$/);
  const note = address(/NoteV.*2id2IDQzvgTW$/);
  const start = address(/SpanV.*10startIndex.*QzvgTW$/);
  const end = address(/SpanV.*8endIndex.*QzvgTW$/);
  const stream = address(/StreamV.*4next7ElementQzSgyFTW$/);
  const second = address(/7DynamicC6secondyS2iF$/);
  const childSecond = address(/10FinalChildC6secondyS2iF$/);
  const dispatch = address(/Cases8dispatchySiAA7DynamicC_SitF$/);
  run("strip", "-o", "stripped", "layout");
  function decompile(file: string, apply: boolean, ...targets: string[]) {
    return run(
      Deno.env.get("R2") ?? "r2",
      "-NN",
      "-e",
      "scr.color=0",
      "-e",
      "bin.relocs.apply=" + apply,
      "-i",
      plugin,
      "-qc",
      "aaa;pdqe.lang=swift;pdqe.recompile=true;pdql " + targets.join(" "),
      file,
    );
  }
  const named = decompile("layout", true, caller);
  const virtual = named.match(/^func call\([^}]+\}/m)?.[0];
  if (!virtual?.includes("return arg1.value(arg2)")) throw Error(named);
  const parent = decompile("layout", true, forwarding);
  const override = parent.match(/func value\([^}]+\}/)?.[0];
  if (!override?.includes("return super.value(")) throw Error(parent);
  for (const apply of [false, true]) {
    const dynamic = decompile("layout", apply, dispatch);
    const wrapper = dynamic.match(/^func dispatch\([^}]+\}/m)?.[0];
    if (!wrapper?.includes("return arg1.second(arg2)")) throw Error(dynamic);
    const output = decompile(
      "stripped",
      apply,
      getter,
      method,
      base,
      child,
      caller,
      narrow,
      ticket,
      code,
      measurement,
      samples,
      note,
      start,
      end,
      stream,
      second,
      childSecond,
      dispatch,
    );
    const slot = output.match(/Vtable Cases\.Base\[(\d+)\]/)?.[1];
    const relative = output.match(/Vtable Cases\.Dynamic\[relative (\d+)\]/)
      ?.[1];
    if (
      !slot || output.includes("arg1.value(") ||
      !relative || output.includes("arg1.second(") ||
      !output.includes(
        "Vtable Cases.FinalChild[relative " + relative +
          "] overrides Cases.Dynamic",
      ) ||
      !output.includes(
        "Vtable Cases.Child[" + slot + "] overrides Cases.Base",
      ) ||
      !output.includes(
        "Cases.Packet : Cases.Score [slot 1, instance getter]",
      ) ||
      !output.includes("Cases.Packet : Cases.Score [slot 2, instance method]")
    ) {
      throw Error("Missing stripped identities\n" + output);
    }
    const bodies = [model, hierarchy, virtual, wrapper];
    function stored(owner: string, type: string, field: string) {
      const matches = [...output.matchAll(
        /^func (func_[a-f0-9]+)\(_ value: Cases\.(\w+)\) -> ([^\n{]+) \{\n([^}]+)\}/gm,
      )].filter((m) =>
        m[2] === owner && m[3] === type &&
        m[4].trim() === "return value." + field
      );
      if (matches.length !== 1) throw Error(output);
      const [match] = matches;
      bodies.push(match[0]);
      return match[1];
    }
    const count = stored("Packet", "Int", "count");
    const unsigned = stored("Ticket", "UInt32", "id");
    const raw = stored("Code", "Int32", "rawValue");
    const float = stored("Measurement", "Float", "id");
    const array = stored("Samples", "[Int16]", "id");
    const optional = stored("Note", "String?", "id");
    const lower = stored("Span", "Int", "startIndex");
    const upper = stored("Span", "Int", "endIndex");
    const next = stored("Stream", "Int16?", "item");
    const padded = output.match(/^extension Cases\.Narrow \{[^}]+\}\s*\}/m);
    if (
      !padded?.[0].includes("var id: Int16") ||
      !padded[0].includes("return self.value")
    ) throw Error(output);
    bodies.push(padded[0]);
    Deno.writeTextFileSync(
      tmp + "/Recovered.swift",
      bodies.join("\n") + `
class Forwarding: Base {
    override ${override}
}
for n in [Int.min, -1234, 0, 100, Int.max] {
    let base = Base()
    let forwarding = Forwarding()
    precondition(call(base, n) == (n &+ base.bias))
    precondition(call(Child(), n) == (n &* 2))
    precondition(call(forwarding, n) == (n &+ 1 &+ forwarding.bias))
    precondition(dispatch(Dynamic(), n) == (n &+ 2))
    precondition(dispatch(FinalChild(), n) == (n &- 2))
    let packet = Packet(tag: 7, count: n, kind: 123)
    let witness: any Score = packet
    precondition(${count}(packet) == witness.count)
    let signed = Int32(truncatingIfNeeded: n)
    let bits = UInt32(bitPattern: signed)
    precondition(${unsigned}(Ticket(id: bits)) == bits)
    precondition(${raw}(Code(rawValue: signed)) == signed)
}
for n in [Int16.min, -7, 0, Int16.max] {
    precondition(Narrow(tag: 42, value: n).id == n)
}
for bits in [UInt32(0), 0x80000000, 0x7f800000, 0x7fc00042] {
    let sample = Measurement(id: Float(bitPattern: bits))
    precondition(${float}(sample).bitPattern == bits)
}
for range in [0..<0, -2..<3, 10..<11] {
    let span = Span(startIndex: range.lowerBound, endIndex: range.upperBound)
    precondition(${lower}(span) == span.startIndex && ${upper}(span) == span.endIndex)
}
for item in [nil, Int16.min, 0, Int16.max] {
    var stream = Stream(tag: 9, item: item)
    precondition(${next}(stream) == stream.next())
}
for text in [nil, "", "🦊", String(repeating: "text", count: 40)] {
    precondition(${optional}(Note(tag: 11, id: text)) == text)
}
for values: [Int16] in [[], [0], [.min, 42, .max]] {
    precondition(${array}(Samples(id: values)) == values)
}
`,
    );
    run(swift, ...options, "Recovered.swift", "-o", "recovered");
    run(tmp + "/recovered");
    console.log(
      "PASS stripped Swift getter and override with bin.relocs.apply=" + apply,
    );
  }
} finally {
  Deno.removeSync(tmp, { recursive: true });
}
