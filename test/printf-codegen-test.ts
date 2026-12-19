import { formatArguments, FormatSlot } from "../src/semantics/Printf.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import {
  BinaryExpr,
  CallExpr,
  ConstExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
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

const bits = new ConstExpr(range, 0x3ff8000000000000n);
bits.doubleValue = 1.5;
const raw = "4609434218613702656 /* 1.5 */";
for (const casts of [false, true]) {
  GlobalConfig.set("casts", casts);
  check(
    new CallExpr(range, "reloc.printf", [literal("%f %lld"), bits, bits]),
    `reloc_printf("%f %lld", 1.5, ${casts ? "(long long)" : ""}${raw})`,
  );
  check(
    new CallExpr(range, "scanf", [literal("%lf"), bits]),
    `scanf("%lf", ${raw})`,
  );
  check(
    new CallExpr(range, "printf", [literal("%Lf"), bits]),
    `printf("%Lf", ${raw})`,
  );
  const indirect = new CallExpr(range, "printf", [literal("%f"), bits]);
  indirect.callee = variable("callback");
  check(indirect, `callback("%f", ${raw})`);
}
const one = new ConstExpr(range, 0x3ff0000000000000n);
one.doubleValue = 1;
const sum = new BinaryExpr(range, BinaryOperator.Add, one, variable("x"));
sum.floating = true;
check(
  new CallExpr(range, "printf", [literal("%g"), sum]),
  'printf("%g", (1.0 + x))',
);
sum.floating = false;
check(
  new CallExpr(range, "f", [sum]),
  "f((4607182418800017408 /* 1.0 */ + x))",
);
console.log("PASS only floating consumers select the decoded double");
check(
  new CallExpr(range, "printf", [
    literal("%f %g %a"),
    new ConstExpr(range, 0n),
    new ConstExpr(range, 0),
    new ConstExpr(range, -0),
  ]),
  'printf("%f %g %a", 0.0, 0.0, -0.0)',
);
