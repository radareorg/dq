// Optional macOS ARM64 check. Use an existing ADI checkout and its matching
// executable. Resolve witness addresses on every run so rebuilds can move them.
const [root, build, binary] = Deno.args;
if (!root || !["Release", "Debug"].includes(build) || Deno.args.length > 3) {
  throw Error("Usage: check-swift-adi.ts ../ADI Release|Debug [executable]");
}
const path = await Deno.realPath(
  binary ?? root + "/.build/out/Products/" + build + "/ADI",
);
const plugin = new URL("../../r2dq.r2.js", import.meta.url).pathname;
const dir = await Deno.makeTempDir({ prefix: "adi-swift-" });
console.log("ADI " + build + " listings in " + dir);
async function run(command: string, args: string[]) {
  const result = await new Deno.Command(command, {
    args,
    signal: AbortSignal.timeout(180000),
  }).output();
  if (!result.success) {
    throw Error(
      command + " failed\n" + new TextDecoder().decode(result.stderr),
    );
  }
  return new TextDecoder().decode(result.stdout);
}

const enums = {
  RegionKind: "AddressScale",
  DebugPhase: "DebugSession",
  DebugPane: "DockLayout",
  DockSite: "DockLayout",
  AccessFilter: "MemberReferences",
  Subview: "Models",
  "TypeDraft.Tab": "TypeDraft",
  "VariableReference.Access": "VariableReference",
};
const fields = {
  FunctionInfo: "Models",
  BasicBlock: "Models",
  Instruction: "Models",
  TypeTarget: "DecompilerTypes",
  DebugValue: "DebugSession",
};
const listings = new Map<string, string>();
const nm = await run("nm", ["-n", path]);
const symbols = Array.from(
  nm.matchAll(/^([\da-f]+) [tT] (_\$s3ADI\S+vgTW)$/gm),
);
if (!symbols.length) throw Error("Missing ADI getter witnesses");
const names =
  (await run("swift", ["demangle", "--compact", ...symbols.map((s) => s[2])]))
    .trimEnd().split("\n");
if (names.length !== symbols.length) throw Error("Unexpected demangler output");
const targets = new Map<string, string>();
for (const [i, name] of names.entries()) {
  const match = name.match(
    /^protocol witness for Swift\.(RawRepresentable\.rawValue|Identifiable\.id)\.getter : A\.\w+ in conformance ADI\.([\w.]+) : Swift\.\w+ in ADI$/,
  );
  if (!match) continue;
  const [, member, owner] = match;
  const wanted = member === "Identifiable.id"
    ? build === "Release" && Object.hasOwn(fields, owner)
    : Object.hasOwn(enums, owner);
  if (!wanted) continue;
  if (targets.has(owner)) throw Error("Ambiguous getter for " + owner);
  targets.set(owner, "0x" + symbols[i][1]);
}
const commands = [
  "pdqe.lang=swift; pdqe.color=false",
  ...Array.from(
    targets,
    ([owner, at]) =>
      "?e BEGIN-" + owner + "; af @ " + at + "; pdq @ " + at + "; ?e END-" +
      owner,
  ),
];
const output = await run("r2", [
  "-NN",
  "-q",
  "-e",
  "scr.color=0",
  "-e",
  "bin.relocs.apply=true",
  "-i",
  plugin,
  ...commands.flatMap((c) => ["-c", c]),
  path,
]);
await Deno.writeTextFile(dir + "/pdq.txt", output);
for (
  const [, owner, body] of output.matchAll(
    /^BEGIN-([\w.]+)\n([\s\S]*?)^END-\1$/gm,
  )
) {
  listings.set(owner, body);
}

const source = (file: string) =>
  Deno.readTextFile(root + "/Sources/ADI/" + file + ".swift");
const swift: string[] = [];
const checks: string[] = [];
function property(owner: string, declaration: string) {
  const body = listings.get(owner) ?? "";
  const header = "extension ADI." + owner + " {";
  if (!body.includes(header) || !body.includes("var " + declaration + " {")) {
    throw Error("Missing " + declaration + " for " + owner + "\n" + body);
  }
  const alias = "Recovered_" + owner.replaceAll(".", "_");
  swift.push(body.replace(header, "extension " + alias + " {"));
  return alias;
}

// Let Swift synthesize the reference rawValue from the source declarations.
// Preserve each emitted switch, including the labels and both String words.
for (const [owner, file] of Object.entries(enums)) {
  const name = owner.split(".").at(-1);
  const decl = (await source(file)).split("enum " + name + ": String");
  if (decl.length !== 2) throw Error("Missing or ambiguous enum " + owner);
  const rows = decl[1].match(/^[^{]*\{\s*((?:[ \t]*case [^\n]+\n)+)/)?.[1];
  if (!rows) throw Error("Missing cases for " + owner);
  const keys = rows.trim().split(/\n/).flatMap((row) =>
    row.trim().slice(5).split(",")
  ).map((item) => {
    const token = item.trim().match(/^(\w+)(?: = "[\w ./-]+")?$/);
    if (!token) throw Error("Unexpected enum item " + item);
    return token[1];
  });
  const alias = property(owner, "rawValue: String");
  const original = "Source_" + alias;
  swift.push(
    "enum " + original + ": String {\n" + rows + "}",
    "enum " + alias + " { case " + keys.join(", ") + " }",
  );
  for (const key of keys) {
    const suffix = "." + key + ".rawValue";
    checks.push(
      "precondition(" + alias + suffix + " == " + original + suffix + ")",
    );
  }
}
const enumCases = checks.length;
if (build === "Release") {
  for (const [owner, file] of Object.entries(fields)) {
    const decl = (await source(file)).split("struct " + owner + ":")[1]?.split(
      /^}/m,
    )[0];
    const id = decl?.match(/^    var id: (UInt64|String) \{ (\w+) \}$/m);
    if (!id) throw Error("Missing field getter " + owner);
    const [, type, key] = id;
    const alias = property(owner, "id: " + type);
    swift.push("struct " + alias + " { let " + key + ": " + type + " }");
    const values = type === "String"
      ? ['""', '"αβγ"', '"more than fifteen bytes"']
      : ["0", "0x8000000000000000", "UInt64.max"];
    for (const value of values) {
      checks.push(
        "precondition(" + alias + "(" + key + ": " + value + ").id == " +
          value + ")",
      );
    }
  }
}
const file = dir + "/getters.swift";
await Deno.writeTextFile(file, [...swift, ...checks].join("\n"));
await run("swift", ["-module-cache-path", dir + "/cache", file]);
console.log(
  "PASS ADI " + build + " (" + enumCases + " enum cases, " +
    (checks.length - enumCases) + " field checks)",
);
