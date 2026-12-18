// Feed synthetic ARM64 decoder facts through the decompiler. The Swift
// driver defines the live-in registers and instruments the external calls.
import {
  block,
  call,
  dispatch,
  op,
  render,
  ret,
  store,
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
  names.push("alpha", "beta", "gamma", "other", "extra");
  return `
var x19 = 0, x21 = 0, x22 = 0
var events = [String]()
struct Output {
    var pointee = -1 {
        didSet { events.append("store " + String(pointee)) }
    }
}
var x8 = Output()
${names.map((name) => `func ${name}() { events.append("${name}") }`).join("\n")}

${code}

let first = [["alpha", "extra"], ["beta", "extra"], ["gamma"], ["alpha", "extra"], ["other"]]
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
        }
    }
}
`;
}
