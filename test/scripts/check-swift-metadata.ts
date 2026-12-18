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
`;
const hierarchy = `
class Base {
    @inline(never) func value(_ x: Int) -> Int { x &+ 2 }
}
class Child: Base {
    override func value(_ x: Int) -> Int { x &* 2 }
}
`;
const program = model + hierarchy + `
@inline(never) func run(_ value: any Score) -> Int { value.score(value.count) }
@inline(never) func call(_ obj: Base, _ x: Int) -> Int { obj.value(x) }
let x = CommandLine.arguments.count
print(run(Packet(tag: 9, count: x, kind: 8)), call(x > 1 ? Child() : Base(), x))
`;

try {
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
  for (const apply of [false, true]) {
    const output = decompile(
      "stripped",
      apply,
      getter,
      method,
      base,
      child,
      caller,
    );
    const slot = output.match(/Vtable Cases\.Base\[(\d+)\]/)?.[1];
    if (
      !slot || output.includes("arg1.value(") ||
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
    const recovered = output.match(
      /^func (func_[a-f0-9]+)\(_ value: Cases\.Packet\) -> Int \{\n[^}]+\}/m,
    );
    if (!recovered?.[0].includes("return value.count")) throw Error(output);
    Deno.writeTextFileSync(
      tmp + "/Recovered.swift",
      model + hierarchy + virtual + "\n" + recovered[0] + `
for n in [Int.min, -1234, 0, 100, Int.max] {
    precondition(call(Base(), n) == (n &+ 2))
    precondition(call(Child(), n) == (n &* 2))
    let packet = Packet(tag: 7, count: n, kind: 123)
    let witness: any Score = packet
    precondition(${recovered[1]}(packet) == witness.count)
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
