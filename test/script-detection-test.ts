import { ast, ir, Radare2Client } from "../src/api/index.ts";
import type { Decompilation, R2Pipe } from "../src/api/index.ts";
import { ScriptSession } from "../src/api/Script.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { Logger } from "../src/utils/Logger.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { ReachingDefsPass } from "../src/passes/ReachingDefsPass.ts";

Logger.setLevel("ERROR");
const range: [number, number] = [0x1000, 0x1004];
const pipe = {} as R2Pipe;
pipe.cmd = () => "[]";
Object.assign(globalThis, { r2: pipe });
const client = new Radare2Client();
client.getRegisterProfile = () => ({
  alias_info: [],
  reg_info: [{ name: "rcx", size: 64, offset: 0, type_str: "gpr" }],
});
function report(
  name: string,
  fn = new ir.IRFunction("subject", range[0]),
  nodes: ast.AstNode[] = [],
) {
  const session = new ScriptSession(
    name,
    Deno.readTextFileSync(
      new URL(`../examples/scripts/${name}.js`, import.meta.url),
    ),
    pipe,
  );
  const result: Decompilation = {
    ir: fn,
    ast: new ast.FunctionNode(range, "subject", {
      kind: ir.TypeKind.Function,
      name: "subject",
      parameters: [],
      returnType: { kind: ir.TypeKind.Primitive, name: "void" },
    }, new ast.BlockNode(range, nodes)),
    r2: client,
    language: "c",
    snapshots: new Map(),
    loops: [],
    diagnostics: [],
    renderer: new CCodeGenerator(),
  };
  session.hooks.ir?.(result);
  result.snapshots = new ReachingDefsPass(ArchModel.fromRadare2(client))
    .analyze(fn);
  session.hooks.ast?.(result);
  const output = session.render(result)!;
  if (output.format !== "json") throw Error("detector did not return JSON");
  return JSON.parse(output.code);
}

const constant = (value: number | bigint) =>
  new ir.ConstantExpression(new ir.IRConstant(value, 64));
const register = (name: string) =>
  new ir.RegisterExpression(new ir.IRRegister(name, 64));
const binary = (op: string, divisor: ir.IRExpression) =>
  new ir.BinaryOpExpression(op, constant(10), divisor);
const fn = new ir.IRFunction("subject", range[0]);
const expressions = [
  binary(ir.BinaryOperator.Div, constant(0)),
  binary(ir.BinaryOperator.SDiv, constant(0n)),
  binary(ir.BinaryOperator.Mod, register("wzr")),
  binary(
    ir.BinaryOperator.SMod,
    new ir.BinaryOpExpression(
      ir.BinaryOperator.SignExt,
      register("xzr"),
      constant(32),
    ),
  ),
  binary(ir.BinaryOperator.Div, constant(2)),
  binary(ir.BinaryOperator.Div, register("unknown")),
  binary(ir.BinaryOperator.Add, constant(0)),
  binary(ir.BinaryOperator.Div, new ir.MemoryExpression(new ir.IRMemoryRef())),
];
expressions.forEach((expr, index) => {
  const address = range[0] + index * 4;
  fn.addInstruction(
    new ir.IRInstruction(address, address + 4, ir.IROpcode.Assign, [], expr),
    range[0],
  );
});
const rcx = register("rcx");
fn.addInstruction(
  new ir.IRInstruction(
    0x1020,
    0x1024,
    ir.IROpcode.Assign,
    [rcx.register],
    new ir.AssignExpression(rcx, constant(0)),
  ),
  range[0],
);
fn.addInstruction(
  new ir.IRInstruction(
    0x1024,
    0x1028,
    ir.IROpcode.Div,
    [],
    binary(ir.BinaryOperator.Div, register("rcx")),
  ),
  range[0],
);
// A frozen earlier read must not inherit rcx's current known zero value.
for (const [index, marker] of ["entry", "readAt"].entries()) {
  const earlier = register("rcx");
  if (marker === "entry") earlier.register.entry = true;
  else earlier.register.readAt = 0x1000;
  const address = 0x1028 + index * 4;
  fn.addInstruction(
    new ir.IRInstruction(
      address,
      address + 4,
      ir.IROpcode.Div,
      [],
      binary(ir.BinaryOperator.Div, earlier),
    ),
    range[0],
  );
}
// Multiple lifted divisions in one instruction produce one finding.
fn.basicBlocks.get(range[0])!.instructions[0].exprs = [
  expressions[0],
  binary(ir.BinaryOperator.Div, constant(-0)),
];
const opaque = new ir.IRInstruction(0x1100, 0x1104, ir.IROpcode.Invalid);
opaque.exprs = [
  new ir.UnknownEffectExpression("unsupported instruction"),
  binary(ir.BinaryOperator.Div, constant(0)),
];
fn.addInstruction(opaque, range[0]);
const findings = report("detect-zero-division", fn).findings;
const expected = ["division", "division", "remainder", "remainder"].map(
  (operation, index) => ({
    address: `0x${(range[0] + index * 4).toString(16)}`,
    operation,
  }),
);
expected.push({ address: "0x1024", operation: "division" });
if (JSON.stringify(findings) !== JSON.stringify(expected)) {
  throw Error(`wrong zero-divisor findings: ${JSON.stringify(findings)}`);
}

const literal = (value: number | string) => new ast.ConstExpr(range, value);
const call = (name: string, ...args: ast.ExprNode[]) =>
  new ast.CallExpr(range, name, args);
const indirect = call("X", literal(1), literal(7));
indirect.callee = new ast.VarRefExpr(range, "pointer");
const calls = [
  call("X", literal(1), literal(7)),
  call("wrapper", call("X", literal(2), literal(7))),
  call("other", literal(1), literal(7)),
  call("x", literal(1), literal(7)),
  call("X", literal(7), literal(1)),
  call("X", literal(1)),
  call("X", literal(1), literal("other")),
  call("X", literal(1), literal("7")),
  call("X", literal(1), new ast.VarRefExpr(range, "Y")),
  indirect,
];
const matches = report(
  "match-call-argument",
  undefined,
  calls.map((expr) => new ast.ExprStmtNode(range, expr)),
).matches;
if (
  matches.length !== 2 ||
  matches.some((item: { target: string }) => item.target !== "X")
) {
  throw Error(`wrong second-argument matches: ${JSON.stringify(matches)}`);
}
if (
  report("detect-zero-division").findings.length ||
  report("match-call-argument").matches.length
) throw Error("empty functions retained findings from an earlier invocation");
console.log(
  "PASS detection examples reject unknown values and indirect callees",
);
