// Benchmark-only QuickJS equivalent of the native dqcfinfo command.
import { functionAttributes } from "../analysis/FunctionAttributes.ts";
import type { R2Pipe } from "../r2pipe.ts";
declare const r2: R2Pipe;

r2.plugin("core", () => ({
  name: "pdqinfo",
  desc: "Benchmark function attributes in QuickJS",
  call(cmd: string) {
    if (cmd !== "pdqinfo") return false;
    const text = r2.cmd("afij").trim();
    const fn = text ? JSON.parse(text)[0] : undefined;
    r2.log(
      fn
        ? JSON.stringify({
          name: fn.name,
          attributes: functionAttributes(fn.attrs ?? ""),
        })
        : "No function at the current seek",
    );
    return true;
  },
}));
