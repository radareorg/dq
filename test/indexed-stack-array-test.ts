import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  MemExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { IRFunction, TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator as Op } from "../src/ir/IRTypes.ts";
import { recoverIndexedStackArray } from "../src/structurer/IndexedStackArray.ts";

function recover(
  mask: number,
  weak = true,
  source = "stack",
  stride = 4,
  branch?: string,
  inclusive?: number,
) {
  const range: [number, number] = [4, 8];
  const word = TypeInfo.integer(32, false);
  const ir = new IRFunction("example", 4);
  const body = new BlockNode(range);
  const fn = new FunctionNode(range, "example", {
    name: "example",
    returnType: word,
    parameters: [],
  }, body);
  const ref = (s: string) => new VarRefExpr(range, s);
  const num = (n: number) => new ConstExpr(range, n);
  const frame = new VariableDeclNode(
    range,
    "frame",
    TypeInfo.integer(64),
    ref(source),
  );
  frame.weakType = true;
  const arch = ArchModel.fromRegisterProfile({
    reg_info: [{ name: "stack", offset: 0, size: 64 }, {
      name: "frame",
      offset: 64,
      size: 64,
    }],
    alias_info: [{ role_str: "SP", reg: "stack" }, {
      role_str: "BP",
      reg: "frame",
    }],
  });
  body.statements.push(
    branch ? new AssignmentNode(range, ref("frame"), ref(source)) : frame,
  );
  for (let i = 0; i < 4; i++) {
    const name = "cell" + i;
    ir.localVarFacts.push({
      name,
      kind: "local",
      source: "afvj",
      confidence: "high",
      storage: {
        kind: "stack",
        base: "frame",
        baseRole: "frame",
        offset: i * 4 - 16,
        width: 32,
      },
    });
    const decl = new VariableDeclNode(
      range,
      name,
      word,
      branch ? undefined : num(i),
    );
    decl.weakType = weak;
    body.statements.push(decl);
  }
  const index = new BinaryExpr(range, Op.And, ref("key"), num(mask));
  const address = new BinaryExpr(
    range,
    Op.Add,
    new BinaryExpr(
      range,
      Op.Add,
      ref("frame"),
      new BinaryExpr(range, Op.Mul, index, num(stride)),
    ),
    num(-16),
  );
  const access = new MemExpr(range, address, word);
  if (branch) {
    const store = (i: number) =>
      new AssignmentNode(
        range,
        new VarRefExpr(range, "cell" + i, word),
        num(i),
      );
    const yes = new BlockNode(range, [store(0), store(1), store(2), store(3)]);
    const no = new BlockNode(range, [store(3), store(2), store(1), store(0)]);
    if (branch === "missing") no.statements.pop();
    if (branch === "narrow") {
      (no.statements[0] as AssignmentNode).target.typeInfo = TypeInfo.integer(
        16,
      );
    }
    if (branch === "reset") {
      no.statements.unshift(
        new AssignmentNode(range, ref("frame"), ref("stack")),
      );
    }
    if (branch === "early") no.statements = [new ReturnNode(range, num(0))];
    if (branch === "read") {
      no.statements.unshift(new AssignmentNode(range, ref("x"), ref("cell0")));
    }
    body.statements.push(
      new IfNode(range, ref("key"), yes, no),
      new ReturnNode(range, access),
    );
  } else body.statements.push(new AssignmentNode(range, access, num(7)));
  if (inclusive !== undefined) {
    const index = () => ref("i");
    const address = new BinaryExpr(
      range,
      Op.Add,
      new BinaryExpr(
        range,
        Op.Add,
        ref("frame"),
        new BinaryExpr(range, Op.Mul, index(), num(4)),
      ),
      num(-16),
    );
    body.statements.push(
      new VariableDeclNode(range, "i", word, num(0)),
      new LoopNode(
        range,
        LoopType.While,
        undefined,
        new BinaryExpr(range, Op.Le, index(), num(inclusive)),
        undefined,
        new BlockNode(range, [
          new AssignmentNode(range, new MemExpr(range, address, word), num(7)),
          new AssignmentNode(
            range,
            index(),
            new BinaryExpr(range, Op.Add, index(), num(1)),
          ),
        ]),
      ),
    );
  }
  const before = body.toString();
  recoverIndexedStackArray(fn, ir, arch, branch ? body.statements : undefined);
  if (before === body.toString()) return false;
  const decl = body.statements[0];
  if (!(decl instanceof VariableDeclNode) || decl.typeInfo.arraySize !== 4) {
    throw Error("wrong array extent");
  }
  return true;
}
if (
  !recover(3) || recover(7) || recover(3, false) || recover(3, true, "other") ||
  recover(3, true, "stack", 8)
) throw Error("unsafe array recovery");

for (const variant of ["both", "missing", "narrow", "reset", "early", "read"]) {
  const ok = recover(3, true, "stack", 4, variant);
  if (ok !== (variant === "both" || variant === "early")) {
    throw Error("wrong join proof for " + variant);
  }
}

if (
  !recover(3, true, "stack", 4, undefined, 3) ||
  recover(3, true, "stack", 4, undefined, 4)
) {
  throw Error("the inclusive loop extent must agree with the masked index");
}
