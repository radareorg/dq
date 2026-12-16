// Release-specific checks for the two files verified by compare-swift-digues.
export async function witnessCounts(symbolized: string, stripped: string) {
  const nm = await new Deno.Command("nm", {
    args: ["-n", await Deno.realPath(symbolized)],
  }).output();
  if (!nm.success) throw Error(new TextDecoder().decode(nm.stderr));
  // TW is a conformance entry. TWTm is an implementation alias.
  const names = new TextDecoder().decode(nm.stdout);
  const bytes = await Deno.readFile(stripped);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = new Set<number>();
  const targets = new Map<number, number>();
  const hops = [0, 0, 0];
  const pattern = /^([\da-f]+) [tT] _\$s6Digues\S+SQAASQ2eeoiySbx_xtFZTW$/gm;
  for (const [, addr] of names.matchAll(pattern)) {
    let at = parseInt(addr, 16) - 0x100000000;
    entries.add(at);
    // Count only an unconditional B as the first instruction. A wrapper
    // loading registers or making a copy has a different calling sequence.
    let depth = 0;
    for (;;) {
      if (at < 0x4000 || at >= 0x154f24c || at % 4 || depth > 2) {
        throw Error("Unexpected witness chain at " + addr);
      }
      const op = view.getUint32(at, true);
      if (op >>> 26 !== 0b000101) break;
      at += (op << 6) >> 4;
      depth++;
    }
    hops[depth]++;
    targets.set(at, (targets.get(at) ?? 0) + 1);
  }
  console.log("Digues Equatable", {
    symbols: hops.reduce((a, b) => a + b),
    entries: entries.size,
    hops,
    targets: targets.size,
    byteEquality: targets.get(0x4cec8),
  });
}

// Keep each function body and parameter types intact. Rename the operator
// or address to a callable free function. The stripped return type is Int32.
function recovered(listings: Map<number, string>, addr: number, name: string) {
  const fn = listings.get(addr)?.match(
    /^( *)(?:static )?func [^(]+(\([^\n]+ -> (Bool|Int32) \{\n[\s\S]*?^\1\})/m,
  );
  if (!fn) throw Error("No Swift comparison for " + name);
  return {
    code: "func " + name + fn[2],
    result: fn[3] === "Bool" ? "expected" : "(expected ? 1 : 0)",
  };
}

export async function checkEquality(
  listings: Map<number, string>,
  label: string,
  dir: string,
) {
  const storage = recovered(listings, 0x1009e0eb8, "compareStorage");
  const radii = recovered(listings, 0x1008bb098, "compareRadii");
  // Extract only the stored fields. Exclude the app's computed properties,
  // methods and initializer so Swift can synthesize memberwise constructors.
  const source = new URL("../../test-digues/source/", import.meta.url);
  async function fields(
    file: string,
    start: number,
    end: number,
    count: number,
  ) {
    const lines = (await Deno.readTextFile(new URL(file, source))).split("\n");
    const fields = lines.slice(start - 1, end).filter((line) =>
      /^ +(?:public )?(?:var|let) \w+: (?:Int64|CGFloat)(?: = 0)?$/.test(line)
    );
    if (fields.length !== count) throw Error("Unexpected fields in " + file);
    return fields.join("\n");
  }
  const integers = await fields(
    "Digues/Settings/DataStorageView.swift",
    283,
    289,
    6,
  );
  const doubles = await fields("Shared/Design/BubbleShape.swift", 65, 68, 4);
  // Check only the width predicates in the mixed String?/CGFloat record.
  // The String fallback call is still duplicated in the full listing.
  const peer = listings.get(0x1005cdf78) ?? "";
  const loads = peer.match(/var d[89]: Double = .+/g);
  const widths = Array.from(
    peer.matchAll(/x0 = \(\((.+ == .+)\) \? 1 : 0\)/g),
    (m) => m[1],
  );
  const declaration = (await Deno.readTextFile(
    new URL("Digues/Info/PeerInfoScreen.swift", source),
  )).match(
    /struct PhotoRequest: Equatable \{ let path: String\?; let width: CGFloat \}/,
  )?.[0];
  if (!declaration || loads?.length !== 2 || widths.length !== 3) {
    throw Error("Unexpected PhotoRequest source or width predicates");
  }
  const swift = `
import Foundation
struct StorageUsage: Equatable {
${integers}
}
struct BubbleCornerRadii: Hashable {
${doubles}
}
${storage.code}
${radii.code}
func usage(_ x: [Int64]) -> StorageUsage {
    StorageUsage(media: x[0], voice: x[1], files: x[2], apps: x[3],
                 messages: x[4], cache: x[5])
}
func corners(_ x: [Double]) -> BubbleCornerRadii {
    BubbleCornerRadii(topLeft: x[0], topRight: x[1], bottomLeft: x[2], bottomRight: x[3])
}
var checks = 0
let base: [Int64] = [.min, -2, 0, 1, 123, .max]
for mask in 0..<64 {
    let other = base.enumerated().map { i, value in value ^ Int64((mask >> i) & 1) }
    let expected = usage(base) == usage(other)
    var a = base.map(UInt64.init(bitPattern:))
    var b = other.map(UInt64.init(bitPattern:))
    precondition(compareStorage(&a, &b) == ${storage.result})
    checks += 1
}
func check(_ x: [Double], _ y: [Double]) {
    let expected = corners(x) == corners(y)
    var a = x
    var b = y
    precondition(compareRadii(&a, &b) == ${radii.result})
    checks += 1
}
let start = [1.0, 2.0, 3.0, 4.0]
for mask in 0..<16 {
    check(start, start.enumerated().map { i, value in value + Double((mask >> i) & 1) })
}
for i in 0..<4 {
    for (a, b) in [(0.0, -0.0), (Double.nan, Double.nan),
                   (Double.infinity, Double.infinity), (Double.infinity, -Double.infinity)] {
        var x = start
        var y = start
        x[i] = a
        y[i] = b
        check(x, y)
    }
}
${declaration}
for (a,b) in [(0.0, -0.0), (Double.nan, Double.nan), (2,2), (1,2),
              (Double.infinity, Double.infinity), (Double.infinity, -Double.infinity)] {
    let arg1: [UInt64] = [0, 0, a.bitPattern]
    let arg2: [UInt64] = [0, 0, b.bitPattern]
    ${loads.join("\n    ")}
    let expected = PhotoRequest(path: nil, width: a) == PhotoRequest(path: nil, width: b)
    for result in [${widths.join(", ")}] {
        precondition(result == expected)
        checks += 1
    }
}
print(checks)
`;
  const file = dir + "/" + label + ".swift";
  await Deno.writeTextFile(file, swift);
  const result = await new Deno.Command("swift", {
    args: ["-module-cache-path", dir + "/modules", "-suppress-warnings", file],
    signal: AbortSignal.timeout(120000),
  }).output();
  if (
    !result.success || new TextDecoder().decode(result.stdout).trim() !== "114"
  ) {
    throw Error(
      label + " comparison failed\n" + new TextDecoder().decode(result.stderr),
    );
  }
  console.log(
    "PASS " + label + " Swift equality (64 storage, 32 radii, 18 width checks)",
  );
}
