import { recoverFormatWrapper } from "../src/analysis/FormatWrapper.ts";
import {
  AssignmentNode,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import type { R2Pipe } from "../src/r2pipe.ts";

const r: [number, number] = [0, 4], v = (s: string) => new VarRefExpr(r, s);
const c = new ConstExpr(r, 0);
for (
  const mode of [
    "direct",
    "translated",
    "unused",
    "wide",
    "star",
    "bad",
    "different",
    "ambiguous",
    "gap",
    "missing",
    "strong",
    "reuse",
  ]
) {
  const param = {
    name: "x",
    storage: "rsi",
    type: TypeInfo.integer(64),
    weakType: mode !== "strong",
  };
  const parameters = [{
    name: "fmt",
    storage: "rdi",
    type: TypeInfo.integer(64),
  }, param];
  const body = new BlockNode(
    r,
    mode === "translated"
      ? [
        new AssignmentNode(
          r,
          v("temp"),
          new CallExpr(r, "dgettext", [c, v("fmt")]),
        ),
        new ExprStmtNode(
          r,
          new CallExpr(r, "error", [c, c, v("temp"), v("x")]),
        ),
      ]
      : [new ExprStmtNode(r, new CallExpr(r, "printf", [v("fmt"), v("x")]))],
  );
  if (mode === "reuse") {
    body.statements.push(
      new ExprStmtNode(r, new CallExpr(r, "save", [v("x")])),
    );
  }
  const fn = new FunctionNode(r, "wrap", {
    name: "wrap",
    returnType: new TypeInfo("void", 0),
    parameters,
  }, body);
  const client = new Radare2Client(
    new MetadataContext({
      cmd(query: string) {
        if (query.startsWith("abj ")) {
          const end = Number(query.split(" ").at(-1));
          const b = { instrs: [end - 7, end] };
          return JSON.stringify(mode === "ambiguous" ? [b, b] : [b]);
        }
        if (!query.startsWith("aoj 1 ")) throw Error(query);
        const addr = Number(query.split(" ").at(-1));
        return JSON.stringify([{
          addr,
          size: mode === "gap" ? 6 : 7,
          type: "lea",
          ptr: addr + 39,
          opex: {
            operands: [{ type: "reg", value: "rdi" }, {
              type: "mem",
              base: "rip",
              disp: 32,
            }],
          },
        }]);
      },
    } as R2Pipe),
  );
  const second = mode === "wide"
    ? "%ls"
    : mode === "star"
    ? "%*s"
    : mode === "bad"
    ? "%2$s"
    : mode === "different"
    ? "%d"
    : mode === "unused"
    ? "%%"
    : "%.4s";
  recoverFormatWrapper(fn, 0, {
    getCallSetupAt: (a, n) => client.getCallSetupAt(a, n),
    getIncomingDirectCallsAt: (_a, all) => all ? [32, 64] : [],
    getStrings: () => [{ vaddr: 64, string: "[%s]" }, {
      vaddr: mode === "missing" ? 93 : 96,
      string: second,
    }],
  });
  if (
    (param.type.name === "char *") !==
      ["direct", "translated", "unused"].includes(mode)
  ) throw Error(mode);
}
console.log(
  "PASS forwarded format inference requires consistent caller evidence",
);
