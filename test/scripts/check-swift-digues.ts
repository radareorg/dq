// Optional checks for the local binaries described in doc/swift-digues.md.
// The app addresses are specific to the release compared in that report.
const root = new URL("../../", import.meta.url);
const fixture = new URL("test-digues/plan/night.s", root);
const plugin = new URL("r2dq.r2.js", root).pathname;
const [symbolized, stripped] = Deno.args;
if (Deno.args.length !== 0 && Deno.args.length !== 2) {
  throw Error(
    "expected either no arguments or the symbolized and stripped executables",
  );
}

function check(label: string, ok: boolean) {
  if (!ok) throw Error(label);
  console.log("PASS " + label);
}
async function run(command: string, args: string[], input?: string) {
  const process = new Deno.Command(command, {
    args,
    stdin: input ? "piped" : "null",
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(180000),
  }).spawn();
  if (input) {
    const writer = process.stdin.getWriter();
    await writer.write(new TextEncoder().encode(input));
    await writer.close();
  }
  const { success, stdout, stderr } = await process.output();
  if (!success) throw Error(new TextDecoder().decode(stderr));
  return new TextDecoder().decode(stdout);
}

function addresses(dir: URL): string[] {
  const found: string[] = [];
  for (const entry of Deno.readDirSync(dir)) {
    if (entry.isDirectory) {
      found.push(...addresses(new URL(entry.name + "/", dir)));
    }
    const addr = entry.name.match(/^(0x[a-f0-9]+)_.*\.pdq\.c$/);
    if (entry.isFile && addr) found.push(addr[1]);
  }
  return found;
}

async function decompile(path: string, addrs: string[], app = false) {
  const commands = ["pdqe.lang=swift; pdqe.color=false"];
  if (!app) commands.push(...addrs.map((a) => "af @ " + a));
  for (const a of addrs) {
    commands.push(
      "?e BEGIN-" + a + (app ? "; af @ " + a : "") + "; pdq @ " + a +
        "; ?e END-" + a,
    );
  }
  const output = await run("r2", [
    "-NN",
    "-q",
    "-e",
    "scr.color=0",
    "-i",
    plugin,
    ...(!app ? ["-e", "bin.relocs.apply=true"] : []),
    ...commands.flatMap((c) => ["-c", c]),
    path,
  ]);
  const bodies = new Map<string, string>();
  for (
    const [, addr, body] of output.matchAll(
      /^BEGIN-(0x[\da-f]+)\n([\s\S]*?)^END-\1$/gm,
    )
  ) {
    if (/\bfunc /.test(body)) bodies.set(addr, body);
  }
  check(
    "all " + addrs.length + " bodies in " + path.split("/").pop(),
    addrs.every((a) => bodies.has(a)),
  );
  check(
    "no raw flags, unresolved jumps or ESIL placeholders",
    !/\b(nf|vf|zf|cf)\b|goto label|esil_value_|reflow_esil_/.test(output),
  );
  return (addr: string) => bodies.get(addr)!;
}

// Only feed the known local example to the Swift interpreter. Supply a
// receiver declaration and test data, leaving the recovered method intact.
const bytes = await Deno.readFile(fixture);
const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
check(
  "matching Night executable",
  Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("") ===
    "40b2525200adc64c17847335310800fa2183e1b6bf7cd0b1ec08fe4c97c77d0f",
);
const addrs = [
  ...new Set(addresses(new URL("test-digues/decompiled/arm64/night.s/", root))),
].sort();
check("44 saved fixture addresses", addrs.length === 44);
const night = await decompile(fixture.pathname, addrs);
check("typed threshold", night("0x100004144").includes("return 0.25"));
check(
  "shared entry keeps all eight aliases",
  night("0x10000414c").match(/\/\/ _\$s/g)?.length === 8,
);
check(
  "complete initializer",
  night("0x100004498").includes(
    "NightRule(trigger: nil, start: 1320, end: 420, threshold: 0.25)",
  ),
);
const total = night("0x1000042b0");
check("total tests the updated count", total.includes("while (x9 != 0)"));
check(
  "unread loads before testing and decrements outside the append path",
  /repeat .*x24 = \(x23\)\.pointee.*if \(x24 >= 1\).*\.pointee = x24\s+\}\s+x22 = \(x22 - 1\)\s+\} while \(x22 != 0\)/s
    .test(night("0x1000041cc")),
);

const cache = await Deno.makeTempDir({ prefix: "r2dq-night-" });
try {
  const code = `enum Night {
  struct NightRule {
    enum Trigger { case schedule, brightness }
    let trigger: Trigger?
    let start, end: Int
    let threshold: Double
  }
}
${night("0x100004150")}
func test(_ trigger: Night.NightRule.Trigger?, _ start: Int, _ end: Int, _ threshold: Double = 0.4) -> Night.NightRule {
  Night.NightRule(trigger: trigger, start: start, end: end, threshold: threshold)
}
for (start, end) in [(1320, 420), (420, 1320), (600, 600)] {
  let rule = test(.schedule, start, end)
  for t in 0..<1440 {
    let want = start <= end ? (start..<end).contains(t) : (t >= start || t < end)
    precondition(rule.isNight(minute: t, brightness: nil, wasNight: false) == want)
  }
}
let rule = test(.brightness, 0, 0)
precondition(rule.isNight(minute: 0, brightness: 0.41, wasNight: false) == false)
precondition(rule.isNight(minute: 0, brightness: 0.41, wasNight: true) == true)
precondition(rule.isNight(minute: 0, brightness: 0.4, wasNight: false) == false)
precondition(rule.isNight(minute: 0, brightness: nil, wasNight: true) == nil)
precondition(test(nil, 0, 0).isNight(minute: 0, brightness: 0, wasNight: false) == nil)
precondition(test(.brightness, 0, 0, 0.99).isNight(minute: 0, brightness: 1, wasNight: true) == false)
// Simulate the fixture's array header and indexed loads. Any extra,
// out-of-order or out-of-bounds element access fails the test.
typealias Int64 = Int
var elements = [Int]()
var reads = 0
extension Int {
  var pointee: Int {
    if self == 16 { return elements.count }
    precondition(self == 32 + reads * 8)
    defer { reads += 1 }
    return elements[reads]
  }
}
${total}
for values in [[], [5], [1,2], [3,-1,0,4]] {
  elements = values
  reads = 0
  precondition(values.total(0) == values.reduce(0, +))
  precondition(reads == values.count)
}
print("passed")
`;
  check(
    "isNight executes 4,326 cases and total reads each element once in four arrays",
    (await run("swift", [
      "-module-cache-path",
      cache,
      "-suppress-warnings",
      "-",
    ], code)).trim() === "passed",
  );
} finally {
  await Deno.remove(cache, { recursive: true });
}

if (symbolized && stripped) {
  const targets = [
    "0x10083f688",
    "0x1008b37d4",
    "0x10091034c",
    "0x10090ed68",
    "0x10090e0a0",
    "0x10090dcd4",
    "0x10087083c",
    "0x1008708a4",
  ];
  const app = await decompile(symbolized, targets, true);
  const shown = app("0x10083f688");
  check(
    "shown preserves empty, match and fallback results",
    /-> Int\?.*return nil.*repeat .*return x0.*while .*return \(x9 - 1\)/s.test(
      shown,
    ),
  );
  const unread = app("0x1008b37d4");
  check(
    "unread tests row and mute state before accumulating the fresh count",
    unread.match(/\.getEnumTag\(/g)?.length === 1 &&
      /\.getEnumTag\(\).*x23 \+ 141.*x9 = \(var_\w+ \+ \(\(x23 \+ 128\)\)\.pointee\).*return x9/s
        .test(unread),
  );
  check(
    "PowerSaving recovers the case and negated Boolean",
    /Set.contains.*\.backgroundUpdates.*return \(!self\._isActive\)/s.test(
      app("0x10091034c"),
    ),
  );
  const date = app("0x10090e0a0");
  check(
    "date initializes the indirect Date on both paths",
    date.includes("-> Date") && date.includes("var result: Date") &&
      date.match(/\.initializeWithTake\(\(&result\)/g)?.length === 2 &&
      date.includes("return result"),
  );
  const apply = app("0x10090dcd4");
  check(
    "applyNightRule retains the schedule and brightness paths",
    /minute >= .*?\|\| .*?minute < .*?&& .*?minute </.test(apply) &&
      /brightness != nil.*0\.03.*d0 > \(brightness \?\? 0\)/s.test(apply),
  );
  check(
    "the playback getter returns the Double field",
    /-> Double.*return self\._value/s.test(app("0x10087083c")),
  );
  const cycle = app("0x1008708a4");
  check(
    "the playback setter receives a floating value and its key",
    cycle.includes("d0 < 2") &&
      /\.setDouble\(d\d+, forKey: .*"playbackSpeed"/.test(cycle),
  );

  const bare = await decompile(stripped, targets, true);
  check(
    "no fabricated error parameters or extensions in stripped methods",
    targets.every((a) => !/\berror:|^extension /m.test(bare(a))),
  );
  for (const body of [app, bare]) {
    const minute = body("0x10090ed68");
    check(
      "two Calendar.Component witness calls",
      minute.match(
        /valueWitnesses\(Calendar\.Component\.self\)\.destructiveInjectEnumTag\(/g,
      )?.length === 2,
    );
    check(
      "hour and minute are each read once, with the hour product saved before minute",
      minute.match(/\.hour\.getter\(/g)?.length === 1 &&
        minute.match(/\.minute\.getter\(/g)?.length === 1 &&
        /\.hour\.getter\(\).*x19 = .*hour_\w+ \?\? 0\) << 6\) - \(\(hour_\w+ \?\? 0\) << 2.*\.minute\.getter\(\).*x0 = \(x19 \+ \(minute_\w+ \?\? 0\)\).*return x0/s
          .test(minute),
    );
  }
}
