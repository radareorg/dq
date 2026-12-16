// Release-specific addresses. The driver checks both binary hashes first.
import { swiftWitnesses } from "../../src/r2/SwiftWitnesses.ts";
import { swiftSymbolInfo } from "../../src/semantics/SwiftDemangler.ts";

const controls = [
  [0x1000629f4, "AppPickerTab.body"],
  [0x1000c7a14, "MediaPickerGallery.body"],
  [0x10028b83c, "PollFormContent.body"],
  [0x10059fbc8, "DiguesFontScale.id / rawValue"],
  [0x1008844e0, "ChatFolderColor.id / rawValue"],
  [0x100005ac8, "Shared id / rawValue"],
  [0x1007eff04, "PollOption / PollVoter id"],
  [0x10059d1ac, "DiguesFontScale.allCases"],
  [0x100910584, "PowerFeature.rawValue"],
  [0x100910660, "PowerFeature.allCases"],
  [0x10090eb20, "NightRule.encode"],
  [0x10090eadc, "NightRule.init"],
  [0x10090eb70, "NightRule.hash"],
  [0x1007ab474, "BotCommand.hash"],
  [0x1007ab438, "BotCommand.hashValue"],
  [0x100880cec, "ChatFolder.hash"],
  [0x100881848, "ChatFolderTabId.id"],
  [0x10092f5d0, "PollOption.encode"],
  [0x10092f5a4, "PollOption.init"],
  [0x100071e90, "Constant true, surviving symbol"],
  [0x10004cec8, "Shared byte equality"],
  [0x10059d148, "DiguesFontScale equality"],
  [0x1009dafd4, "StorageUsage equality"],
  [0x1008bb098, "BubbleCornerRadii equality"],
  [0x1007ec5f4, "ComposerMode equality"],
  [0x1009e0eb8, "StorageUsage derived, no witness"],
] as const;

async function output(command: string, args: string[], input?: string) {
  const child = new Deno.Command(command, {
    args,
    stdin: input === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const result = child.output();
  if (input !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(input));
    await writer.close();
  }
  const { success, stdout, stderr } = await result;
  if (!success) {
    throw Error(command + " failed\n" + new TextDecoder().decode(stderr));
  }
  return new TextDecoder().decode(stdout);
}

// Diagnostic for the pinned image only. Its local chained pointers have
// image offsets in the low word. Check every owner against the type map.
function associatedTypes(
  view: DataView,
  base: number,
  section: { vaddr: number; size: number },
  classes: { addr: number; classname: string; lang: string }[],
  imports: Map<number, string>,
) {
  const local = new Map(
    classes.filter((c) => c.lang === "swift").map((c) => [c.addr, c.classname]),
  );
  const ptr = (at: number) => at + view.getInt32(at, true);
  function context(at: number) {
    const tag = view.getUint8(at);
    if ((tag !== 1 && tag !== 2) || view.getUint8(at + 5) !== 0) return;
    const dest = ptr(at + 1);
    return tag === 1 ? local.get(base + dest) : imports.get(base + dest) ??
      local.get(base + view.getUint32(dest, true));
  }
  function text(at: number) {
    let s = "";
    while (view.getUint8(at) && s.length < 64) {
      s += String.fromCharCode(view.getUint8(at++));
    }
    return s;
  }
  const types = new Map([
    ["Si", "Int"],
    ["SS", "String"],
    ["$s10Foundation4UUIDVMn", "UUID"],
    ["$s12CoreGraphics7CGFloatVMn", "CGFloat"],
    ["$ss6UInt16VMn", "UInt16"],
  ]);
  const result = new Map<string, string>();
  let descriptors = 0, records = 0;
  const end = section.vaddr - base + section.size;
  for (let d = section.vaddr - base; d < end;) {
    const n = view.getUint32(d + 8, true),
      stride = view.getUint32(d + 12, true);
    if (stride !== 8 || d + 16 + n * stride > end) {
      throw Error("unexpected associated types");
    }
    descriptors++;
    records += n;
    const owner = context(ptr(d)), proto = text(ptr(d + 4));
    for (let i = 0; i < n; i++) {
      const record = d + 16 + stride * i;
      const name = text(ptr(record));
      const path = proto === "$ss12IdentifiableP" && name === "ID"
        ? "Swift.Identifiable.id.getter"
        : proto === "$sSY" && name === "RawValue"
        ? "Swift.RawRepresentable.rawValue.getter"
        : undefined;
      if (!owner?.startsWith("Digues.") || !path) continue;
      const start = ptr(record + 4);
      const raw = context(start) ?? text(start);
      const type = types.get(raw) ??
        (raw.startsWith("Digues.") ? raw : undefined);
      if (!type) throw Error("unresolved " + owner + "." + name);
      result.set(owner + "." + path, type);
    }
    d += 16 + n * stride;
  }
  console.log("Associated types", {
    descriptors,
    records,
    ID: [...result.keys()].filter((k) => k.endsWith(".id.getter")).length,
    RawValue: [...result.keys()].filter((k) =>
      k.endsWith(".rawValue.getter")
    ).length,
  });
  return result;
}

export async function inspectWitnesses(
  symbolized: string,
  stripped: string,
  dir: string,
  getters = false,
) {
  const raw = await output("r2", [
    "-NNq",
    "-e",
    "scr.color=0",
    "-c",
    "iSj",
    "-c",
    "icj",
    "-c",
    "irj",
    stripped,
  ]);
  const [sections, classes, relocs] = raw.trim().split("\n").map((line) =>
    JSON.parse(line)
  );
  const imports = new Map<number, string>();
  const rebases = new Map<number, number>();
  for (const { vaddr, name, addend, type, ntype } of relocs) {
    if (!name && type === "SET_64" && ntype === 0 && addend) {
      rebases.set(vaddr, addend);
    }
    if (name && !imports.has(vaddr)) imports.set(vaddr, name);
  }
  const bytes = await Deno.readFile(stripped);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const base = 0x100000000;
  const index = swiftWitnesses(
    sections,
    () => classes,
    (at, n) => bytes.subarray(at - base, at - base + n),
    (slot) => imports.get(slot),
    (slot) => rebases.get(slot),
  );
  const assoc = associatedTypes(
    view,
    base,
    sections.find((s: { name: string }) =>
      s.name.endsWith(".__swift5_assocty")
    ),
    classes,
    imports,
  );
  // Only now obtain names from the full binary. Check the addresses against
  // nm, owner/requirement paths against Apple's demangler, and labels separately.
  const nm = await output("nm", ["-n", await Deno.realPath(symbolized)]);
  const rows = Array.from(nm.matchAll(/^([\da-f]+) [tT] (_\$s\S+TW)$/gm));
  const demangled = (await output(
    "swift",
    ["demangle", "--compact"],
    rows.map((m) => m[2] + "\n").join(""),
  )).trimEnd().split("\n");
  if (rows.length !== demangled.length) {
    throw Error("unexpected demangle output");
  }
  const full = new Map<number, { name: string; key?: string }[]>();
  rows.forEach(([, hex, name], i) => {
    const address = parseInt(hex, 16);
    const entries = full.get(address) ?? [];
    const symbol = swiftSymbolInfo(name);
    entries.push({
      // Compare nominal paths after dropping private file IDs and abstract
      // generic parameters. Keep local scopes and extension contexts visible.
      name: demangled[i].replace(/\(([\w$]+) in _[0-9A-F]{32}\)/g, "$1")
        .replace(/<[A-Z](?:, [A-Z])*>/g, "")
        .replace(/^protocol witness for (static )?/, ""),
      key: symbol && symbol.path.join(".") + "|" + symbol.labels.join("_"),
    });
    full.set(address, entries);
  });
  const totals = new Map<
    string,
    { rows: number; addresses: Set<number>; branches: Set<number> }
  >();
  const report = [
    "address\towner\trequirement\tbranch\tApple path match\tr2dq path and labels match\tassociated result",
  ];
  const getterTargets = new Map<number, string>();
  const wrappers = new Map<number, string>();
  let matched = 0, apple = 0, shared = 0, supported = 0;
  const results = new Map<number, Set<string>>();
  let associatedRows = 0;
  const appAddresses = new Set<number>();
  for (const [at, witnesses] of index) {
    const symbols = full.get(at);
    if (!symbols) throw Error("Missing TW at " + at.toString(16));
    if (witnesses.length > 1) shared++;
    const op = view.getUint32(at - base, true);
    const branch = op >>> 26 === 5 ? at + ((op << 6) >> 4) : undefined;
    for (
      const { owner, member, requirement: r, associatedResult } of witnesses
    ) {
      const path = r.path.join(".");
      const key = owner + "." + member + "|" + r.labels.join("_");
      const same = symbols.some((s) => s.key === key);
      const confirmed = symbols.some((s) =>
        s.name.includes(
          " in conformance " + owner + " : " + r.owner + " in ",
        ) &&
        s.name.startsWith(path) && /[ (:<]/.test(s.name[path.length] ?? "")
      );
      matched += Number(same);
      apple += Number(confirmed);
      const associated = assoc.get(owner + "." + path);
      if (associated) {
        if (
          getters &&
          associatedResult !== (associated === owner ? "Self" : associated)
        ) {
          throw Error(
            "Associated type mismatch for " + owner + "." + member +
              " (use radare2 with irj addends)",
          );
        }
        getterTargets.set(at, owner + "." + member);
        associatedRows++;
        const types = results.get(at) ?? new Set<string>();
        types.add(associated);
        results.set(at, types);
      }
      report.push(
        [
          at.toString(16),
          owner,
          path,
          branch?.toString(16),
          confirmed,
          same,
          associated,
        ]
          .join("\t"),
      );
      if (!owner.startsWith("Digues.")) continue;
      supported++;
      appAddresses.add(at);
      const counts = totals.get(path) ??
        { rows: 0, addresses: new Set<number>(), branches: new Set<number>() };
      counts.rows++;
      counts.addresses.add(at);
      if (branch) {
        counts.branches.add(at);
        if (path === "Swift.Equatable.==") {
          wrappers.set(
            at,
            witnesses.length > 1
              ? "Shared equality " + at.toString(16)
              : owner + ".==",
          );
        }
      }
      totals.set(path, counts);
    }
  }
  await Deno.writeTextFile(dir + "/witnesses.tsv", report.join("\n") + "\n");
  console.log("Verified TW records", {
    records: report.length - 1,
    addresses: index.size,
    shared,
    apple,
    matched,
    Digues: supported,
    DiguesAddresses: appAddresses.size,
  });
  console.log("Associated result types", {
    rows: associatedRows,
    addresses: results.size,
    conflicting: [...results.values()].filter((v) => v.size > 1).length,
  });
  for (
    const [at, type] of [[0x10059fbc8, "CGFloat"], [0x1008844e0, "String"], [
      0x1007eff04,
      "String",
    ]] as const
  ) {
    if (results.get(at)?.size !== 1 || !results.get(at)?.has(type)) {
      throw Error("Unexpected ID type for " + at.toString(16));
    }
  }
  console.log("Digues requirement\trows\taddresses\tstart with B");
  for (const [k, v] of [...totals].sort()) {
    console.log([k, v.rows, v.addresses.size, v.branches.size].join("\t"));
  }
  if (wrappers.size !== 19) {
    throw Error("Unexpected number of Digues equality wrappers");
  }
  const targets = getters
    ? [...getterTargets]
    : [...[...wrappers].sort(([a], [b]) => a - b), ...controls];
  async function check(label: string, bodies: Map<number, string>) {
    let indirect = 0, named = 0, aliases = 0;
    for (const [at, body] of bodies) {
      const forwarded = body.includes("(lhs, rhs)") &&
        body.includes("-> Bool") && body.includes("return ");
      if (wrappers.has(at) !== forwarded) {
        throw Error(
          "Unexpected forwarding for " + at.toString(16) + "\n" + body,
        );
      }
      if (body.includes("reflow_control_indirect_jump(")) indirect++;
      if (body.includes("protocol witnesses")) aliases++;
      else if (body.includes("// Witness for ")) named++;
    }
    console.log(label, { forwarded: wrappers.size, indirect, named, aliases });
    if (label !== "stripped") return;
    if (named !== 36 || aliases !== 7) {
      throw Error("Unexpected witness coverage");
    }
    // Run each recovered body against a probe that distinguishes the
    // arguments by order. Verify its callee independently from the B encoding.
    const probes = new Set<string>(),
      functions: string[] = [],
      checks: string[] = [];
    for (const at of wrappers.keys()) {
      const op = view.getUint32(at - base, true);
      const callee = "func_" + (at + ((op << 6) >> 4)).toString(16);
      const name = "func_" + at.toString(16);
      const body = bodies.get(at)!;
      const decl = body.match(
        /^( *)(?:static )?func (==|func_[\da-f]+)(\([^\n]+ -> Bool \{\n[\s\S]*?^\1\})/m,
      );
      if (
        !decl || (decl[2] !== "==" && decl[2] !== name) ||
        decl[3].trim().split("\n")[1].trim() !==
          "return " + callee + "(lhs, rhs)"
      ) throw Error("Wrong target for " + name);
      // Supply a free function name for member operators, keeping the
      // parameter list and body. Shared addresses already have this name.
      functions.push("func " + name + decl[3]);
      probes.add(
        "func " + callee +
          "(_ a: UnsafeRawPointer, _ b: UnsafeRawPointer) -> Bool { a.load(as: UInt8.self) < b.load(as: UInt8.self) }",
      );
      checks.push(
        "precondition(" + name + "(a, b))",
        "precondition(!" + name + "(b, a))",
      );
    }
    const source = [
      ...probes,
      ...functions,
      "[UInt8(0), UInt8(1)].withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in",
      "let a = bytes.baseAddress!, b = a.advanced(by: 1)",
      ...checks,
      "}",
    ].join("\n");
    const file = dir + "/forwarding.swift";
    await Deno.writeTextFile(file, source);
    await output("swift", ["-module-cache-path", dir + "/cache", file]);
    console.log(
      "PASS " + checks.length +
        " forwarding checks against argument-order probes",
    );
  }
  return { targets, check };
}
