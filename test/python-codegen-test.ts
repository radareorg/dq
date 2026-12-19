import {
  AddrRange,
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  ConstExpr,
  ContinueNode,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { PythonCodeGenerator } from "../src/codegen/PythonCodeGenerator.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const range: AddrRange = [0, 1];
const constant = (value: number | string) => new ConstExpr(range, value);
const ref = (name: string) => new VarRefExpr(range, name);
const block = (...statements: BlockNode["statements"]) =>
  new BlockNode(range, statements);
const caseOf = (label: number | string, ...body: BlockNode["statements"]) =>
  new SwitchCase(range, label, block(...body));
const fn = (name: string, body: BlockNode, parameters: string[] = ["x"]) =>
  new FunctionNode(range, name, {
    name,
    returnType: { name: "int" },
    parameters: parameters.map((name) => ({ name, type: { name: "int" } })),
  } as any, body);

const simple = fn(
  "simple",
  block(
    new SwitchNode(range, ref("x"), [
      caseOf(1, new ReturnNode(range, constant(10))),
      caseOf("default", new ReturnNode(range, constant(20))),
    ]),
  ),
);
const generator = new PythonCodeGenerator();
const simpleCode = generator.generateFunction(simple);
assert("switch preserves case body", simpleCode.includes("return 10"));
assert("switch preserves default body", simpleCode.includes("return 20"));

const ret = (value: ExprNode) => new ReturnNode(range, value);
const assign = (name: string, value: ExprNode) =>
  new AssignmentNode(range, ref(name), value);
const binary = (op: BinaryOperator, left: ExprNode, right: ExprNode) =>
  new BinaryExpr(range, op, left, right);
const add = (name: string, value: number) =>
  assign(name, binary(BinaryOperator.Add, ref(name), constant(value)));
const call = (name: string, ...args: ExprNode[]) =>
  new CallExpr(range, name, args);
const record = (value: number) =>
  new ExprStmtNode(range, call("record", constant(value)));
const stop = () => new BreakNode(range);
const next = () => new ContinueNode(range);
const switchOn = (value: ExprNode, ...cases: SwitchCase[]) =>
  new SwitchNode(range, value, cases);
const loop = (
  type: LoopType,
  body: BlockNode,
  condition?: ExprNode,
  init?: AssignmentNode,
  iter?: AssignmentNode,
) => new LoopNode(range, type, init, condition, iter, body);
const less = (name: string, value: number) =>
  binary(BinaryOperator.Lt, ref(name), constant(value));
const equal = (name: string, value: number) =>
  binary(BinaryOperator.Eq, ref(name), constant(value));

assert(
  "standalone case preserves its body",
  generator.generateStatement(caseOf(1, ret(constant(7))), 0).includes(
    "return 7",
  ),
);
const fixtures = [simple];
fixtures.push(fn(
  "aliases",
  block(
    switchOn(
      ref("x"),
      caseOf(1),
      caseOf(2, ret(ref("switch_value"))),
      caseOf("default", ret(constant(0))),
    ),
  ),
  ["x", "switch_value"],
));
fixtures.push(fn(
  "fallthrough",
  block(
    switchOn(
      call("choose", ref("x")),
      caseOf(0),
      caseOf(1, record(1)),
      caseOf("default", record(2)),
      caseOf(3, record(3), stop()),
      caseOf(4, record(4)),
    ),
    ret(constant(99)),
  ),
));
fixtures.push(fn(
  "conditional_break",
  block(
    switchOn(
      ref("x"),
      caseOf(
        1,
        new IfNode(range, ref("y"), block(block(stop()), record(90))),
        record(1),
      ),
      caseOf("default", record(2)),
    ),
    record(3),
  ),
  ["x", "y"],
));
fixtures.push(fn(
  "nested",
  block(
    switchOn(
      ref("x"),
      caseOf(
        1,
        switchOn(
          ref("y"),
          caseOf(2, record(2), stop()),
          caseOf("default", record(4)),
        ),
        record(3),
        stop(),
      ),
      caseOf("default", record(5)),
    ),
  ),
  ["x", "y"],
));
fixtures.push(fn(
  "loop_in_switch",
  block(
    switchOn(
      ref("x"),
      caseOf(
        1,
        loop(LoopType.While, block(record(1), stop()), constant(1)),
        record(2),
        stop(),
      ),
      caseOf("default", record(3)),
    ),
  ),
));
fixtures.push(fn(
  "while_switch",
  block(
    assign("i", constant(0)),
    loop(
      LoopType.While,
      block(
        add("i", 1),
        switchOn(
          ref("i"),
          caseOf(1, record(1), next()),
          caseOf(2, record(2), stop()),
          caseOf("default", record(3)),
        ),
        record(4),
      ),
      less("i", 3),
    ),
  ),
  [],
));
fixtures.push(fn(
  "for_switch",
  block(
    loop(
      LoopType.For,
      block(
        new ExprStmtNode(range, call("bounded", ref("i"))),
        switchOn(
          ref("i"),
          caseOf(1, next()),
          caseOf("default", record(1), stop()),
        ),
        record(2),
      ),
      less("i", 3),
      assign("i", constant(0)),
      add("i", 1),
    ),
  ),
  [],
));
fixtures.push(fn(
  "do_switch",
  block(
    loop(
      LoopType.DoWhile,
      block(
        record(1),
        switchOn(constant(0), caseOf(0, next())),
        record(99),
      ),
      call("condition"),
    ),
  ),
  [],
));
const forIn = loop(
  LoopType.ForIn,
  block(
    switchOn(ref("i"), caseOf(1, next()), caseOf("default", record(2), stop())),
    record(3),
  ),
);
forIn.iterationVariable = ref("i");
forIn.iterable = ref("xs");
fixtures.push(fn("for_in_switch", block(forIn), ["xs"]));
fixtures.push(fn("empty_switch", block(switchOn(call("choose", ref("x"))))));
fixtures.push(
  fn("no_default", block(switchOn(ref("x"), caseOf(1, record(1))))),
);
fixtures.push(
  fn(
    "string_case",
    block(
      switchOn(
        ref("x"),
        caseOf("hello", ret(constant(1))),
        caseOf("default", ret(constant(2))),
      ),
    ),
  ),
);
fixtures.push(fn(
  "empty_suites",
  block(
    switchOn(
      ref("x"),
      caseOf(1),
      caseOf("default", new LabelNode(range, "comment_only")),
    ),
    new IfNode(
      range,
      ref("x"),
      block(),
      block(new LabelNode(range, "also_empty")),
    ),
    loop(LoopType.While, block(), constant(0)),
  ),
));
fixtures.push(fn(
  "hygienic",
  block(
    switchOn(ref("x"), caseOf(1, record(1), stop())),
    ret(
      binary(
        BinaryOperator.Add,
        ref("__reflow_switch_0_value"),
        ref("__reflow_switch_1_index"),
      ),
    ),
  ),
  ["x", "__reflow_switch_0_value", "__reflow_switch_1_index"],
));
fixtures.push(fn(
  "hygienic_call",
  block(
    switchOn(call("__reflow_switch_0_value"), caseOf(1, ret(constant(7)))),
  ),
  [],
));
const code = fixtures.map((fixture) => generator.generateFunction(fixture))
  .join("\n");
assert(
  "switch selector is evaluated once in emitted code",
  code.split("choose(x)").length - 1 === 2,
);
assert(
  "independent cases use ordinary if/else without switch bookkeeping",
  simpleCode.includes("if switch_value == 1:") &&
    !/break|__reflow_/.test(simpleCode),
);
assert(
  "empty suites contain pass",
  generator.generateFunction(fixtures.find((f) => f.name === "empty_suites")!)
    .includes("pass"),
);

// The unit runner grants read-only permissions. Run this file with
// --allow-run=python3 as well to execute the generated control flow.
const permission = await Deno.permissions.query({
  name: "run",
  command: "python3",
});
if (permission.state === "granted") {
  const script = `
import signal
signal.alarm(5)
events = []
choices = 0
conditions = 0
iterations = 0
def record(value): events.append(value)
def choose(value):
    global choices
    choices += 1
    return value
def condition():
    global conditions
    conditions += 1
    return conditions < 3
def bounded(value):
    global iterations
    iterations += 1
    assert iterations < 10, 'for continue skipped iteration'
def __reflow_switch_0_value(): return 1
${code}
assert simple(1) == 10 and simple(9) == 20
assert aliases(1,7) == aliases(2,7) == 7 and aliases(3,7) == 0
for value, expected in [(0,[1,2,3]),(1,[1,2,3]),(3,[3]),(4,[4]),(9,[2,3])]:
    events.clear()
    assert fallthrough(value) == 99
    assert events == expected, (value, events)
assert choices == 5
for y, expected in [(1,[3]),(0,[1,2,3])]:
    events.clear()
    conditional_break(1,y)
    assert events == expected, events
for y, expected in [(2,[2,3]),(0,[4,3])]:
    events.clear()
    nested(1,y)
    assert events == expected, events
events.clear()
loop_in_switch(1)
assert events == [1,2], events
events.clear()
while_switch()
assert events == [1,2,4,3,4], events
events.clear()
for_switch()
assert events == [1,2,1,2] and iterations == 3, (events, iterations)
events.clear()
do_switch()
assert events == [1,1,1] and conditions == 3, (events, conditions)
events.clear()
for_in_switch([0,1,2])
assert events == [2,3,2,3], events
events.clear()
empty_switch(1)
assert choices == 6 and events == []
no_default(9)
assert events == []
assert string_case('hello') == 1 and string_case('other') == 2
empty_suites(0)
empty_suites(1)
assert hygienic(1,20,30) == 50
assert hygienic_call() == 7
`;
  const result = new Deno.Command("python3", {
    args: ["-c", script],
    stdout: "piped",
    stderr: "piped",
  }).outputSync();
  assert(
    `generated Python control flow executes: ${
      new TextDecoder().decode(result.stderr)
    }`,
    result.success,
  );
} else {
  console.log("SKIP Python execution (requires --allow-run=python3)");
}
