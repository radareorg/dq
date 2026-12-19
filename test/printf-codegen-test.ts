import { formatArguments, FormatSlot } from "../src/semantics/Printf.ts";
import { CallExpr, ConstExpr, VarRefExpr } from "../src/ast/HighLevelAST.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { GlobalConfig } from "../src/utils/Config.ts";

const range: [number, number] = [0, 4];
const c = new CCodeGenerator();
const variable = (name: string) => new VarRefExpr(range, name);
const literal = (text: string) => new ConstExpr(range, text);
const next = new CallExpr(range, "next", []);
function check(call: CallExpr, expected: string) {
  const text = c.generateExpression(call, 0);
  if (text !== expected) throw Error(`expected ${expected}, got ${text}`);
}

const count = new CallExpr(range, "sym.imp.printf", [
  literal("count %d"),
  next,
]);
GlobalConfig.set("casts", false);
check(count, 'printf("count %d", next())');
GlobalConfig.set("casts", true);
check(count, 'printf("count %d", (int)next())');
check(
  new CallExpr(range, "snprintf", [
    variable("buf"),
    variable("size"),
    literal("%% %s %*.*f %ld %llu %zu"),
    ...["s", "w", "p", "f", "l", "u", "n"].map(variable),
  ]),
  'snprintf(buf, size, "%% %s %*.*f %ld %llu %zu", s, (int)w, (int)p, f, (long)l, (unsigned long long)u, (size_t)n)',
);
check(
  new CallExpr(range, "printf", [variable("fmt"), next]),
  "printf(fmt, next())",
);
check(
  new CallExpr(range, "printf", [literal("%1$d"), next]),
  'printf("%1$d", next())',
);
check(
  new CallExpr(range, "scanf", [literal("%d"), variable("p")]),
  'scanf("%d", p)',
);
count.callee = variable("callback");
check(count, 'callback("count %d", next())');
console.log("PASS printf casts follow literal formats on direct calls");

const output = formatArguments("%% %*.*lf %lld %Lf");
if (
  output?.length !== 5 || output[0].integerType !== "int" ||
  output[1].integerType !== "int" || output[2].slot !== FormatSlot.Double ||
  output[3].integerType !== "long long" ||
  output[4].slot !== FormatSlot.LongDouble
) {
  throw Error("printf width, precision, and length consume distinct slots");
}
const input = formatArguments("%*d %% %lf %12[^%] %d", true);
if (
  input?.length !== 3 ||
  input.some((arg) => arg.slot !== FormatSlot.General || arg.integerType)
) {
  throw Error("only unsuppressed scanf destinations consume pointer slots");
}
if (formatArguments("%d %2$f") || formatArguments("%f %", true)) {
  throw Error("unsupported numbering cannot leave a partial slot list");
}
