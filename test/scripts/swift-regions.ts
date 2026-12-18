// Feed synthetic ARM64 decoder facts through the decompiler. The Swift
// driver defines the live-in registers and instruments the external calls.
import {
  biasedTableBlocks,
  block,
  call,
  dispatch,
  fallthroughBlocks,
  maskedTableBlocks,
  op,
  rangeBlocks,
  render,
  ret,
  sparseBlocks,
  store,
  tableBlocks,
  tableBytes,
} from "../fixtures/swift-cfg.ts";
import { GlobalConfig } from "../../src/utils/Config.ts";
import { Logger } from "../../src/utils/Logger.ts";

export function swiftRegionProgram(): string {
  Logger.setLevel("error");
  GlobalConfig.set("lang", "swift");
  const names = Array.from({ length: 8 }, (_, bit) => "flag" + bit);
  const flags = names.flatMap((name, bit) => {
    const at = 0x1000 + bit * 8;
    const target = "0x" + (at + 8).toString(16);
    return [
      block(
        [op(
          at,
          "cjmp",
          `tbz x19, ${bit}, ${target}`,
          `x19,${1 << bit},&,!,?{,${target},pc,:=,}`,
        )],
        at + 8,
        at + 4,
      ),
      block([call(at + 4, name)], at + 8),
    ];
  });
  const { code, diagnostics } = render([
    ...flags,
    dispatch(0x1040, "x21", [0x1050, 0x1060, 0x1070, 0x1050], 0x1080),
    block([call(0x1050, "alpha")], 0x1090),
    block([call(0x1060, "beta")], 0x1090),
    block([call(0x1070, "gamma")], 0x10a0),
    block([call(0x1080, "other")], 0x10a0),
    block([call(0x1090, "extra")], 0x10a0),
    dispatch(0x10a0, "x22", [0x10b0, 0x10c0], 0x10d0),
    block([store(0x10b0, "x19"), ret(0x10b4)]),
    block([store(0x10c0, "x21"), ret(0x10c4)]),
    block([store(0x10d0, "x22"), ret(0x10d4)]),
  ]);
  if (diagnostics.length) throw Error(diagnostics.join("\n") + "\n" + code);
  // The condition reads the previous call result. Case 1 bypasses both
  // updates and leaves the loop through the same exit as a zero result.
  const loop = render(
    [
      block([call(0x1000, "begin")], 0x1004),
      block(
        [op(0x1004, "cjmp", "cbz x0, 0x1050", "x0,!,?{,0x1050,pc,:=,}")],
        0x1050,
        0x1008,
      ),
      dispatch(0x1008, "x21", [0x1010, 0x1050], 0x1030),
      block([call(0x1010, "advance")], 0x1004),
      block([call(0x1030, "skip")], 0x1004),
      block([call(0x1050, "finish"), ret(0x1054)]),
    ],
    "swift",
    "loopProbe",
  );
  if (loop.diagnostics.length) {
    throw Error(loop.diagnostics.join("\n") + "\n" + loop.code);
  }
  names.push("alpha", "beta", "gamma", "other", "extra", "finish");
  const mixed = [false, true].map((reverse, i) => {
    const fn = render(fallthroughBlocks(reverse), "swift", "mixed" + i);
    if (fn.diagnostics.length || !fn.code.includes("fallthrough")) {
      throw Error(fn.code);
    }
    return fn.code;
  });
  const sparse = ["", "reuse"].flatMap((change, j) =>
    [false, true].map((reverse, i) => {
      const fn = render(
        sparseBlocks(reverse, change),
        "swift",
        "sparse" + (2 * j + i),
      );
      if (fn.diagnostics.length || !fn.code.includes("case 1, 128:")) {
        throw Error(fn.code);
      }
      return fn.code;
    })
  );
  const tables = new Map<string, string>();
  const masked = render(
    maskedTableBlocks(),
    "swift",
    "masked",
    () => "04000c04",
  );
  if (masked.diagnostics.length) throw Error(masked.code);
  const biased = [10, -2].flatMap((min, i) =>
    [false, true].map((inplace, j) => {
      const fn = render(
        biasedTableBlocks(min, inplace),
        "swift",
        "biased" + (2 * i + j),
        () => "04000c04",
      );
      if (fn.diagnostics.length || !fn.code.includes("case " + min + ", ")) {
        throw Error(fn.code);
      }
      return fn.code;
    })
  );
  const ranges = (["x19", "w19"] as const).flatMap((reg, i) =>
    [false, true].map((reverse) => {
      const fn = render(
        rangeBlocks(reg, reverse),
        "swift",
        "range" + (2 * i + Number(reverse)),
      );
      if (fn.diagnostics.length || !fn.code.includes("case 2, 3, 4:")) {
        throw Error(fn.code);
      }
      return fn.code;
    })
  );
  for (const signed of [false, true]) {
    for (const reported of [false, true]) {
      for (const earlyJoin of [false, true]) {
        const bytes = tableBytes(signed, earlyJoin);
        const name = "table" + tables.size;
        const fn = render(
          tableBlocks(reported, signed, earlyJoin),
          "swift",
          name,
          (addr, size) =>
            addr === 0x4000 && size === bytes.length / 2 ? bytes : "",
        );
        if (fn.diagnostics.length || !fn.code.includes("case 0, 3:")) {
          throw Error(fn.code);
        }
        tables.set(name, fn.code);
      }
    }
  }
  return `
var x19 = 0, x21 = 0, x22 = 0
var w19: Int32 = 0
var events = [String]()
struct Output {
    var pointee = -1 {
        didSet { events.append("store " + String(pointee)) }
    }
}
var x8 = Output()
${names.map((name) => `func ${name}() { events.append("${name}") }`).join("\n")}

func begin() -> Int64 { Int64(x19) }
func advance() -> Int64 { events.append("advance"); return Int64(x19 - events.count) }
func skip() -> Int64 { events.append("skip"); return Int64(x19 - events.count) }

${code}
${loop.code}
${mixed.join("\n")}
${sparse.join("\n")}
${ranges.join("\n")}
${biased.join("\n")}
${masked.code}
${[...tables.values()].join("\n")}

for key in [Int.min, Int.max] + Array(-16...16) {
    x19 = key
    let expected = [0: ["alpha"], 1: ["beta"], 2: [], 3: ["alpha"]][key & 7] ?? ["other"]
    events.removeAll()
    masked()
    precondition(events == expected + ["finish"])
}

for key in [Int.min, -3, -2, -1, 0, 1, 2, 9, 10, 11, 12, 13, 14, Int.max] {
    x19 = key
    for (min, runs) in [(10, [biased0, biased1]), (-2, [biased2, biased3])] {
        let expected = [min: ["alpha"], min + 1: ["beta"], min + 2: [], min + 3: ["alpha"]][key] ?? ["other"]
        for run in runs {
            events.removeAll()
            run()
            precondition(events == expected + ["finish"])
        }
    }
}

for key in [Int.min, -1, 0, 1, 2, 3, 4, Int.max] {
    x19 = key
    let expected = [0: ["alpha"], 1: ["beta"], 2: [], 3: ["alpha"]][key] ?? ["other"]
    for run in [${[...tables.keys()].join(", ")}] {
        events.removeAll()
        run()
        precondition(events == expected + ["finish"])
    }
}

for key in [Int.min, -1, 0, 1, 2, 4, 5, 6, 38, 39, 40, 41, 127, 128, 129, Int.max] {
    x19 = key
    let expected = [1: "alpha", 128: "alpha", 5: "beta", 40: "gamma"][key] ?? "other"
    for run in [sparse0, sparse1, sparse2, sparse3] {
        events.removeAll()
        run()
        precondition(events == [expected, "finish"])
    }
}

for key in [Int(Int32.min), -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, Int(Int32.max)] {
    x19 = key
    w19 = Int32(key)
    let expected = (0...1).contains(key) ? "alpha" : (2...4).contains(key) ? "beta" : key == 6 ? "gamma" : "other"
    for run in [range0, range1, range2, range3] {
        events.removeAll()
        run()
        precondition(events == [expected, "finish"])
    }
}

for n in [0, 1, 4] {
    for selector in 0..<3 {
        x19 = n
        x21 = selector
        events.removeAll()
        loopProbe()
        let expected = Array(repeating: selector == 0 ? "advance" : "skip", count: selector == 1 ? 0 : n)
        precondition(events == expected + ["finish"])
    }
}

let first = [["alpha", "extra"], ["beta", "extra"], ["gamma"], ["alpha", "extra"], ["other"]]
let prefix = [["alpha", "beta"], ["beta"], ["gamma"], ["alpha", "beta"]]
for mask in 0..<256 {
    let bits = (0..<8).filter { mask & (1 << $0) != 0 }.map { "flag" + String($0) }
    for a in 0..<5 {
        for b in 0..<3 {
            x19 = mask
            x21 = a
            x22 = b
            events.removeAll()
            probe()
            let store = "store " + String([mask, a, b][b])
            precondition(events == bits + first[a] + [store])
            for run in [mixed0, mixed1] {
                events.removeAll()
                run()
                precondition(events == (a == 4 ? ["other"] : prefix[a] + ["extra", store]))
            }
        }
    }
}
`;
}
