import {
  AssignmentNode,
  type AstNode,
  BlockNode,
  CallExpr,
  ExprStmtNode,
  IfNode,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { shareTailCall } from "../src/structurer/SharedTailCall.ts";

for (
  const mode of [
    "same",
    "read",
    "write",
    "call",
    "other argument",
    "other target",
  ]
) {
  const r: [number, number] = [0, 4], v = (s: string) => new VarRefExpr(r, s);
  const copy = () => new AssignmentNode(r, v("x"), v("y"));
  const finish = (arg: string, addr: number) => {
    const call = new CallExpr(r, "finish", [v(arg)]);
    call.targetAddr = addr;
    return new ReturnNode(r, call);
  };
  const guard = new IfNode(
    r,
    v("ready"),
    new BlockNode(r, [copy(), finish("x", 20)]),
  );
  const stmts: AstNode[] = [
    ...["x", "y"].map((s) => new VariableDeclNode(r, s, TypeInfo.integer(32))),
    guard,
    new ExprStmtNode(r, new CallExpr(r, "prepare", [])),
    copy(),
    mode === "call"
      ? new ExprStmtNode(r, new CallExpr(r, "update", []))
      : new AssignmentNode(
        r,
        v(mode === "write" ? "y" : "z"),
        v(mode === "read" ? "x" : "a"),
      ),
    finish(
      mode === "other argument" ? "z" : "x",
      mode === "other target" ? 24 : 20,
    ),
  ];
  shareTailCall(stmts);
  const code = new BlockNode(r, stmts).toString();
  if (mode.startsWith("other")) {
    if (code.split("finish(").length !== 3) throw Error(mode + code);
  } else if (
    code.split("finish(").length !== 2 ||
    (guard.elseBlock === undefined) !== (mode === "same") ||
    (mode === "same" &&
      !/!ready.*prepare.*\}.*x = y;.*return finish/s.test(code))
  ) throw Error(mode + code);
}
