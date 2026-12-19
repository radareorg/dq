// radare2 6.2.7, libr/esil/esil_ops.c at 95aae51c80.
// Run with --allow-read --allow-run and a path to esil_ops.c to audit a
// checkout and live ae???j as well. CI needs neither the C sources nor r2.
import { EsilParser } from "../src/r2/esil.ts";
import { RegisterExpression, UnknownEffectExpression } from "../src/ir/IR.ts";

const p = new EsilParser(
  new Map([["pc", 64], ["x0", 64], ["v0", 128], ["v0l", 64], ["v0h", 64]]),
  "pc",
  false,
  undefined,
  () => "little",
);
const tested = new Set<string>();
// These probes check dispatch with the handler's actual operands. Arithmetic,
// ordering and control-flow results have dedicated semantic tests.
function probe(names: string, program: (token: string) => string) {
  for (const token of names.split(" ")) {
    if (tested.has(token)) throw Error("duplicate " + token);
    tested.add(token);
    const esil = program(token);
    const result = p.liftAll(esil);
    if (!result.complete) throw Error(esil + " " + result.effects);
    if (/^[A-Z]/.test(token) && p.parse(token) instanceof RegisterExpression) {
      throw Error("operator became a register " + token);
    }
  }
}

probe(
  "+ - * / % ~/ ~% & | ^ << >> LSL LSR ASR ROL ROR < <= > >= ~ CLZ L* F+ F- F* F/ F== F!= F< F<= FSCALE",
  (op) => "8,x0," + op,
);
probe(
  "= := += -= *= /= %= ^= |= &= <<= >>= ~= =[*] [*]",
  (op) => op.includes("[") ? "x0,1,pc," + op : "8,x0," + op,
);
probe(
  "! != ++ -- ++= --= POPCNT -F CEIL FLOOR ROUND SQRT LOG2 LOG2P1 EXP2 EXP2M1 NAN I2D U2D D2I D2U POP NUM DUP CLEAR",
  (op) => "x0," + op,
);
probe("D2F F2D", (op) => "32,x0," + op);
probe("D2IS D2US", (op) => "x0,32," + op);
probe("F*+ ROT", (op) => "1,2,x0," + op);
probe("SWAP", (op) => "1,x0," + op);
probe("==", (op) => "1,x0," + op);
probe("$s $c $b $o", (op) => "1,x0,==,31," + op);
probe("$p $z", (op) => "1,x0,==," + op);
probe("?{ }{ }", () => "x0,?{,1,}{,0,}");
probe("BREAK", () => "1,x0,=,BREAK,TODO");
probe("GOTO", () => "3,GOTO,TODO,1,x0,=");
for (const size of [1, 2, 3, 4, 8, 16]) {
  const width = "[" + size + "]";
  probe(width, (op) => "pc," + op);
  probe("=" + width, (op) => (size === 16 ? "v0" : "x0") + ",pc," + op);
  if (size === 3 || size === 16) continue;
  for (const operator of ["+", "-", "*", "/", "%", "^", "|", "&", "<<", ">>"]) {
    probe(operator + "=" + width, (op) => "1,pc," + op);
  }
  for (const operator of ["++", "--"]) {
    probe(operator + "=" + width, (op) => "pc," + op);
  }
}

const context = [
  "TRAP",
  "$",
  "()",
  "$ds",
  "$jt",
  "$js",
  "SETD",
  "SETJT",
  "SETJTS",
];
const unsupported = ["BITS", "STACK", "TODO", "r=", "#!"];
for (const token of [...context, ...unsupported]) {
  const result = p.liftAll("1,x0,=,0,1," + token);
  if (
    result.complete ||
    !(result.effects[0] instanceof UnknownEffectExpression) ||
    !result.unliftedTokens.includes(token)
  ) throw Error(token);
}
const stock = new Set([...tested, ...context, ...unsupported]);
if (stock.size !== 166) throw Error("stock inventory size " + stock.size);
if (Deno.args[0]) {
  const source = Deno.readTextFileSync(Deno.args[0]).split(
    "bool r_esil_setup_ops(",
  ).at(-1)!;
  const registered = new Set(
    [...source.matchAll(/^(?!\s*\/\/).*?\bOP(?:2|D)?\s*\("([^"]+)"/gm)].map(
      (m) => m[1],
    ),
  );
  const live = new Deno.Command("r2", { args: ["-NN", "-qc", "ae???j", "-"] })
    .outputSync();
  if (!live.success) throw Error("ae???j failed");
  const rows: { name: string }[] = JSON.parse(
    new TextDecoder().decode(live.stdout),
  );
  const names = new Set(rows.map((op) => op.name));
  const missing = [...registered].filter((op) =>
    !stock.has(op) || !names.has(op)
  );
  const stale = [...stock].filter((op) => !registered.has(op));
  if (missing.length || stale.length) {
    throw Error("missing " + missing + " stale " + stale);
  }
  console.log(
    "Additional live operators",
    [...names].filter((op) => !registered.has(op)).sort(),
  );
}
console.log(
  "PASS stock ESIL dispatch",
  tested.size,
  "probed,",
  context.length,
  "context dependent,",
  unsupported.length,
  "unsupported",
);
