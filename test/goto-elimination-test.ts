import {
  type AstNode,
  BlockNode,
  BreakNode,
  CallExpr,
  ConstExpr,
  ContinueNode,
  ExprStmtNode,
  FunctionNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  TryNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { someAst } from "../src/ast/AstTraversal.ts";
import { TypeKind } from "../src/ir/IRTypes.ts";
import { eliminateGotos } from "../src/structurer/GotoElimination.ts";
import { createRenderer, gotoStrategy } from "../src/codegen/Renderers.ts";
import { GlobalConfig } from "../src/utils/Config.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { JavaScriptCodeGenerator } from "../src/codegen/JavaScriptCodeGenerator.ts";
import { generateLocatedFunction } from "../src/codegen/LineAddresses.ts";

const range: [number, number] = [1, 100];
const block = (...body: AstNode[]) => new BlockNode(range, body);
const call = (name: string) => new CallExpr(range, name, []);
const run = (name: string) => new ExprStmtNode(range, call(name));
const label = (id: number) =>
  new LabelNode([id, id], "label_" + id.toString(16));
const jump = (id: number) => new GotoNode(range, id);
const when = (name: string, ...body: AstNode[]) =>
  new IfNode(range, call(name), block(...body));
const fn = (...body: AstNode[]) =>
  new FunctionNode(range, "probe", {
    name: "probe",
    kind: TypeKind.Function,
    returnType: { name: "void" },
    parameters: [],
  }, block(...body));
function check(ok: boolean, msg: string) {
  if (!ok) throw Error(msg);
}
const js = new JavaScriptCodeGenerator(false);
function render(node: FunctionNode, scopes = true) {
  eliminateGotos(node, scopes);
  const code = js.generateFunction(node);
  check(
    !someAst(node.body, (n) => n instanceof GotoNode || n instanceof LabelNode),
    code,
  );
  eliminateGotos(node, scopes);
  check(js.generateFunction(node) === code, code);
  return code;
}

// Execute the emitted JavaScript with a finite script of expected effects.
// Wrong fallthrough, repeated tests and missed iterations change the trace.
function execute(code: string, events: string) {
  const queue = events.split(" ");
  const names = [...new Set(queue.map((e) => e.split("=")[0]))];
  const callbacks = names.map((name) => () => {
    const [expected, value] = (queue.shift() ?? "").split("=");
    check(name === expected, "unexpected call " + name + " in " + code);
    return Number(value ?? 0);
  });
  const result = new Function(...names, code + "\nreturn probe();")(
    ...callbacks,
  );
  check(!queue.length, events + "\n" + code);
  return result;
}

{
  const node = fn(
    when("test", run("yes"), jump(20)),
    run("no"),
    label(20),
    run("finish"),
  );
  const code = render(node);
  check(
    code.includes("else") && !code.includes("flowState") &&
      !code.includes("break"),
    code,
  );
  execute(code, "test=1 yes finish");
  execute(code, "test=0 no finish");
}
{
  const node = fn(
    label(10),
    run("step"),
    when("retry", jump(10)),
    run("finish"),
  );
  const code = render(node);
  check(code.includes("do {") && !code.includes("flowState"), code);
  execute(code, "step retry=1 step retry=0 finish");
}
{
  const guarded = new TryNode(
    range,
    block(label(10), run("step"), when("retry", jump(10))),
    undefined,
    undefined,
    block(run("cleanup")),
  );
  const code = render(fn(guarded, run("finish")));
  check(code.includes("do {") && !code.includes("flowState"), code);
  execute(code, "step retry=1 step retry=0 cleanup finish");

  // An entry from outside the handler cannot use the same rewrite.
  const unsafe = fn(
    when("skip", jump(10)),
    new TryNode(
      range,
      block(run("start"), label(10), run("step"), when("retry", jump(10))),
      undefined,
      undefined,
      block(run("cleanup")),
    ),
  );
  const before = js.generateFunction(unsafe);
  eliminateGotos(unsafe, true);
  check(js.generateFunction(unsafe) === before, before);
}

// Crossing skips. The first target lies inside the second skip, so nested
// lexical exits are needed. Keep the initializer on the path that ran it.
function crossing() {
  return fn(
    when("first", jump(20)),
    when("second", jump(30)),
    new VariableDeclNode(range, "v", { name: "int32_t" }, call("work")),
    label(20),
    run("middle"),
    label(30),
    new ReturnNode(range, new VarRefExpr(range, "v")),
  );
}
for (const scopes of [true, false]) {
  const code = render(crossing(), scopes);
  check(scopes === code.includes("break done"), code);
  check(execute(code, "first=0 second=0 work=9 middle") === 9, code);
  execute(code, "first=1 middle");
  execute(code, "first=0 second=1");
}

// Two external entries, both cycle directions, and a live local named
// like the dispatcher. No test should run on the other entry path.
const cycle = () =>
  fn(
    new VariableDeclNode(
      range,
      "flowState",
      { name: "int32_t" },
      new ConstExpr(range, 42),
    ),
    when("startRight", jump(30)),
    label(20),
    run("left"),
    when("leave", jump(40)),
    label(30),
    run("right"),
    when("again", jump(20)),
    label(40),
    run("finish"),
    new ReturnNode(range, new VarRefExpr(range, "flowState")),
  );
{
  const node = cycle();
  const code = render(node);
  check(code.includes("while") && code.includes("flowState2"), code);
  check(
    execute(
      code,
      "startRight=1 right again=1 left leave=0 right again=0 finish",
    ) === 42,
    code,
  );
  check(execute(code, "startRight=0 left leave=1 finish") === 42, code);
  const located = generateLocatedFunction(js, node);
  check(
    located.code === code &&
      located.addrs?.length === code.trimEnd().split("\n").length,
    code,
  );
}

// Entry into the second arm bypasses both the test and the prefix.
{
  const code = render(
    fn(
      when("skip", jump(30)),
      new IfNode(
        range,
        call("choose"),
        block(run("left")),
        block(run("prefix"), label(30), run("right")),
      ),
      run("finish"),
    ),
  );
  execute(code, "skip=1 right finish");
  execute(code, "skip=0 choose=0 prefix right finish");
  execute(code, "skip=0 choose=1 left finish");
}

// An unmatched selector must leave the switch without running the case.
{
  const code = render(fn(
    when("enter", jump(30)),
    new SwitchNode(range, call("select"), [
      new SwitchCase(range, 1, block(run("prefix"), label(30), run("body"))),
    ]),
    run("finish"),
  ));
  execute(code, "enter=0 select=9 finish");
  execute(code, "enter=0 select=1 prefix body finish");
  execute(code, "enter=1 body finish");
}

// A continue in a switch must still run the for step. Entering the case
// by label must skip the loop header, selector and earlier case effects.
{
  const code = render(
    fn(
      when("enter", jump(30)),
      new LoopNode(
        range,
        LoopType.For,
        run("init"),
        call("test"),
        run("step"),
        block(
          new SwitchNode(range, call("select"), [
            new SwitchCase(range, 1, block(run("one"))),
            new SwitchCase(
              range,
              2,
              block(
                run("two"),
                label(30),
                run("body"),
                new ContinueNode(range),
              ),
            ),
            new SwitchCase(
              range,
              "default",
              block(run("other"), new BreakNode(range)),
            ),
          ]),
          run("after"),
        ),
      ),
      run("finish"),
    ),
  );
  execute(code, "enter=1 body step test=0 finish");
  execute(
    code,
    "enter=0 init test=1 select=1 one two body step test=1 select=0 other after step test=0 finish",
  );
}
{
  const indirect = call("unknown");
  indirect.branchTargets = [20];
  const node = fn(
    new ExprStmtNode(range, indirect),
    jump(20),
    label(20),
    run("body"),
    jump(50),
  );
  const before = js.generateFunction(node);
  eliminateGotos(node, true);
  check(
    js.generateFunction(node) === before,
    "indirect or missing target was moved",
  );
}
const client = new Radare2Client(
  new MetadataContext({ cmd: () => "[]", fload: () => "" }),
);
for (
  const lang of [
    "swift",
    "java",
    "javascript",
    "dart",
    "rust",
    "python",
    "kotlin",
    "vala",
  ]
) {
  check(!!gotoStrategy(lang), lang);
  const renderer = createRenderer(lang, client);
  const node = cycle();
  const scopes = gotoStrategy(lang) === "scoped";
  eliminateGotos(node, scopes);
  const code = renderer.generateFunction(node);
  check(
    !/goto |__reflow_branch|__reflow_label|flowState2.*smi 0x/.test(code) &&
      code.includes("flowState2"),
    code,
  );
  const skips = crossing();
  eliminateGotos(skips, scopes);
  const text = renderer.generateFunction(skips);
  check(!/goto |__reflow_|unsupported|while /.test(text), text);
  check(/break '?done/.test(text) === scopes, text);
}
for (const lang of ["c", "cpp", "objc", "csharp", "go", "json", "sexp"]) {
  check(!gotoStrategy(lang), lang);
}
GlobalConfig.set("gotos", false);
check(gotoStrategy("c") === "portable", "opt in");
GlobalConfig.set("gotos", true);
check(!gotoStrategy("swift"), "opt out");
