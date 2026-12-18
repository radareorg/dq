// Compare the original and decompiled wrappers with observable callees.
// Only the synthetic library built below is passed to the decompiler.
if (Deno.build.os !== "darwin" || Deno.build.arch !== "aarch64") {
  throw Error("The Swift error check requires Darwin ARM64");
}
const tmp = Deno.makeTempDirSync({ prefix: "r2dq-errors-" });
const swift = Deno.env.get("SWIFTC") ?? "swiftc";
const plugin = Deno.env.get("PLUGIN") ??
  new URL("../../r2dq.r2.js", import.meta.url).pathname;
const flags = ["-module-name", "Cases", "-module-cache-path", tmp + "/cache"];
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
const callees = `
public enum Failure: Error { case negative, empty }
public var events: [Int] = []
@inline(never) public func note(_ n: Int) { events.append(n) }
@inline(never) public func checked(_ x: Int) throws -> Int {
    note(100)
    if x < 0 { throw Failure.negative }
    return x &+ 7
}
@inline(never) public func typed(_ x: Int) throws(Failure) -> Int {
    note(200)
    if x < 0 { throw .negative }
    if x == 0 { throw .empty }
    return x &+ 3
}
@inline(never) public func pair(_ x: Int, adding y: Int) throws -> Int {
    note(y)
    if x < 0 { throw Failure.negative }
    return x &+ y
}
public var seed = 0
@inline(never) public func noArgs() throws -> Int {
    if seed < 0 { throw Failure.negative }
    return seed
}
@inline(never) public func perform(_ x: Int) throws {
    if x < 0 { throw Failure.negative }
    note(x)
}
`;
const wrappers = `
@inline(never) public func relay(_ x: Int) throws -> Int { try checked(x) }
@inline(never) public func relayPair(_ x: Int, extra y: Int) throws -> Int {
    try pair(x, adding: y)
}
@inline(never) public func relayNone() throws -> Int { try noArgs() }
@inline(never) public func relayVoid(_ x: Int) throws { try perform(x) }
@inline(never) public func bumped(_ x: Int) throws -> Int { try checked(x) &+ 1 }
@inline(never) public func twice(_ x: Int) throws -> Int { try checked(checked(x)) }
@inline(never) public func typedRelay(_ x: Int) throws(Failure) -> Int { try typed(x) }
@inline(never) public func tidy(_ x: Int) throws -> Int {
    defer { note(11) }
    return try checked(x)
}
@inline(never) public func caught(_ x: Int) -> Int {
    do { return try checked(x) } catch { return -1 }
}
@inline(never) public func both(_ x: Int) -> Int {
    do { let y = try checked(x); note(1); return y }
    catch { note(2); return 42 }
}
@inline(never) public func optional(_ x: Int) -> Int? { try? checked(x) }
@inline(never) public func maybe(_ x: Int) -> Int? { try? typed(x) }
@inline(never) public func fallback(_ x: Int) -> Int {
    do { return try typed(x) } catch { return -1 }
}
@inline(never) public func reason(_ x: Int) -> Int {
    do { return try typed(x) }
    catch {
        switch error {
        case .negative: return -5
        case .empty: return -6
        }
    }
}
`;
const driver = `
func observe<T>(_ f: (Int) throws -> T, _ x: Int) {
    events.removeAll()
    do { print(x, try f(x), events) }
    catch { print(x, error, events) }
}
let typedWrapper: (Int) throws(Failure) -> Int = typedRelay
for x in [Int.min, -1, 0, 1, 99, Int.max - 7, Int.max - 6, Int.max] {
    observe(relay, x)
    observe({ try relayPair($0, extra: 17) }, x)
    seed = x
    observe({ _ in try relayNone() }, x)
    observe(relayVoid, x)
    observe(bumped, x)
    observe(twice, x)
    observe(typedWrapper, x)
    observe(tidy, x)
    observe(caught, x)
    observe(both, x)
    observe(optional, x)
    observe(maybe, x)
    observe(fallback, x)
    observe(reason, x)
}
`;
try {
  Deno.writeTextFileSync(tmp + "/Errors.swift", callees + wrappers);
  run(
    swift,
    ...flags,
    "-O",
    "-emit-library",
    "Errors.swift",
    "-o",
    "errors.dylib",
  );
  const symbols = run("nm", "-n", "errors.dylib").split("\n");
  const targets = [...wrappers.matchAll(/public func (\w+)\(/g)].map(
    ([, name]) => {
      const prefix = "_$s5Cases" + name.length + name;
      const matches = symbols.filter((s) =>
        s.includes(prefix) && s.endsWith("F")
      );
      if (matches.length !== 1) {
        throw Error("Expected one definition of " + name);
      }
      return "0x" + matches[0].split(" ")[0];
    },
  );
  function execute(source: string, opt: string) {
    Deno.writeTextFileSync(tmp + "/Main.swift", callees + source + driver);
    run(swift, ...flags, opt, "Main.swift", "-o", "program");
    return run(tmp + "/program");
  }
  const expected = execute(wrappers, "-O");
  if (expected.trim().split("\n").length !== 8 * targets.length) {
    throw Error(expected);
  }
  for (const apply of [false, true]) {
    const output = run(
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
      "errors.dylib",
    );
    const functions = output.match(/^func \w+\(.*?^\}/gms);
    if (
      functions?.length !== targets.length ||
      output.includes("unresolved Swift error path") ||
      !output.includes("defer {") ||
      !output.includes("try? checked(") || !output.includes("} catch {") ||
      !output.includes("try? typed(") || !output.includes("switch error {")
    ) throw Error(output);
    for (const opt of ["-Onone", "-O"]) {
      const actual = execute(functions.join("\n"), opt);
      if (actual !== expected) {
        throw Error(output + "\nExpected\n" + expected + "\nGot\n" + actual);
      }
      console.log(
        "PASS Swift errors, " + opt + ", relocations " + apply + " (" +
          targets.length + " wrappers, 8 inputs)",
      );
    }
  }
} finally {
  Deno.removeSync(tmp, { recursive: true });
}
