import { ArchModel } from "../src/arch/ArchUtils.ts";
import { shareConstantReturns } from "../src/structurer/SharedTailCall.ts";
import {
  AssignmentNode,
  type AstNode,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  IfNode,
  LabelNode,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import {
  exposeStatusReturns,
  shareReturnGuard,
  shareTailCall,
} from "../src/structurer/SharedTailCall.ts";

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

for (const mode of ["same", "other", "scope", "empty", "else", "update"]) {
  const r: [number, number] = [0, 4], v = (s: string) => new VarRefExpr(r, s);
  const early = new ReturnNode(r, v(mode === "other" ? "other" : "result"));
  const guard = new IfNode(r, v("skip"), new BlockNode(r, [early]));
  if (mode === "else") guard.elseBlock = new BlockNode(r, []);
  const work = mode === "scope"
    ? new VariableDeclNode(r, "result", TypeInfo.integer(32))
    : new AssignmentNode(
      r,
      v(mode === "update" ? "result" : "tmp"),
      v("value"),
    );
  const tail = new ReturnNode(r, v("result"));
  const arm = new BlockNode(r, [
    guard,
    ...(mode === "empty" ? [] : [work]),
    tail,
  ]);
  const root = new IfNode(r, v("failed"), arm);
  const before = root.toString();
  shareReturnGuard([root]);
  if (mode === "same" || mode === "update") {
    if (
      arm.statements.length !== 2 || arm.statements[1] !== tail ||
      guard.thenBlock.statements[0] !== work ||
      !guard.condition.toString().includes("!skip")
    ) throw Error(root.toString());
  } else if (root.toString() !== before) throw Error(mode);
}

for (const mode of ["same", "different", "synthetic", "other", "scope"]) {
  const r: [number, number] = [0, 4], v = (s: string) => new VarRefExpr(r, s);
  const early = new ReturnNode(
    r,
    new ConstExpr(r, mode === "different" ? 8 : 7),
  );
  early.synthetic = mode === "synthetic";
  const set = new AssignmentNode(r, v("a"), v("b"));
  const work = new ExprStmtNode(r, new CallExpr(r, "update", []));
  const guard = new IfNode(r, v("choose"), new BlockNode(r, [set, early]));
  if (mode === "other") guard.elseBlock = new BlockNode(r, []);
  const end = new ReturnNode(r, new ConstExpr(r, 7));
  const body = new BlockNode(r, [
    guard,
    mode === "scope"
      ? new VariableDeclNode(r, "a", TypeInfo.integer(32))
      : work,
    end,
  ]);
  const before = body.toString();
  shareConstantReturns(body.statements);
  if (
    mode === "same"
      ? body.statements.length !== 2 ||
        guard.thenBlock.statements.length !== 1 ||
        guard.elseBlock?.statements[0] !== work || body.statements[1] !== end
      : before !== body.toString()
  ) throw Error(mode);
}

for (
  const mode of [
    "same",
    "different",
    "label",
    "indirect",
    "synthetic",
    "other",
    "empty",
  ]
) {
  const r: [number, number] = [4, 8], v = (s: string) => new VarRefExpr(r, s);
  const early = new ReturnNode(r, v("result"));
  const assign = new AssignmentNode(r, v("result"), v("saved"));
  const branch = new IfNode(r, v("skip"), new BlockNode(r, [assign, early]));
  const work = new ExprStmtNode(r, new CallExpr(r, "log", []));
  const copy = new AssignmentNode(
    r,
    v(mode === "other" ? "elsewhere" : "result"),
    v(mode === "different" ? "different" : "saved"),
  );
  if (mode === "indirect") copy.indirectStore = true;
  if (mode === "synthetic") early.synthetic = true;
  const tail = new ReturnNode(r, v("result"));
  const list: AstNode[] = [branch, copy, tail];
  if (mode !== "empty") list.splice(1, 0, work);
  if (mode === "label") list.splice(2, 0, new LabelNode(r, "entry"));
  const before = list.map((x) => x.toString()).join();
  shareReturnGuard(list);
  if (
    mode === "same"
      ? (list.length !== 3 || list[1] !== copy || list[2] !== tail ||
        branch.thenBlock.statements[0] !== work ||
        branch.condition.toString() !== "(!skip)")
      : before !== list.map((x) => x.toString()).join()
  ) throw Error(mode);
}

for (
  const mode of ["distinct", "same", "missing", "wide", "unknown", "indirect"]
) {
  const r: [number, number] = [0, 4], v = () => new VarRefExpr(r, "status");
  const code = (n: number) => new AssignmentNode(r, v(), new ConstExpr(r, n));
  const ret = new ReturnNode(r, v());
  if (mode === "unknown") ret.markUnknownValue();
  const last = code(mode === "wide" ? 0x100000000 : mode === "same" ? 0 : 2);
  last.indirectStore = mode === "indirect";
  const success = new BlockNode(r, [
    new ExprStmtNode(r, new CallExpr(r, "release", [])),
    code(0),
  ]);
  const fail = new BlockNode(r, mode === "missing" ? [] : [last]);
  const branch = new IfNode(r, new VarRefExpr(r, "ok"), success, fail);
  const body = [
    new VariableDeclNode(r, "status", TypeInfo.integer(32)),
    branch,
    ret,
  ];
  exposeStatusReturns(body);
  if (
    mode === "distinct"
      ? body.length !== 2 || !(fail.statements[0] instanceof ReturnNode) ||
        !/release.*return 0/s.test(branch.toString())
      : body.at(-1) !== ret || success.statements[1] instanceof ReturnNode
  ) throw Error(mode);
}

for (const mode of ["same", "different", "declaration"]) {
  const r: [number, number] = [0, 4], v = (s: string) => new VarRefExpr(r, s);
  const finish = (arg = "file") =>
    new ReturnNode(r, new CallExpr(r, "finish", [v(arg)]));
  const act = (name: string) => new ExprStmtNode(r, new CallExpr(r, name, []));
  const early = new IfNode(
    r,
    v("a"),
    new BlockNode(r, [
      act("early"),
      finish(mode === "different" ? "other" : "file"),
    ]),
  );
  const list: AstNode[] = [
    early,
    ...(mode === "declaration"
      ? [new VariableDeclNode(r, "local", TypeInfo.integer(32))]
      : []),
    new IfNode(r, v("skip"), new BlockNode(r, [finish()])),
    new IfNode(r, v("log"), new BlockNode(r, [act("trace")])),
    new IfNode(r, v("b"), new BlockNode(r, [act("second"), finish()])),
    act("last"),
    finish(),
  ];
  shareTailCall(list);
  const text = new BlockNode(r, list).toString();
  if (
    text.split("finish(").length !== (mode === "same" ? 2 : 3) ||
    !/early.*!skip.*trace.*second.*last.*return finish/s.test(text)
  ) throw Error(mode + text);
}

for (const mode of ["same", "different", "distinct site", "empty"]) {
  const r: [number, number] = [0, 4], v = (s: string) => new VarRefExpr(r, s);
  const finish = () => new ReturnNode(r, new CallExpr(r, "finish", []));
  const release = (other = false) =>
    new ExprStmtNode(
      other && mode === "distinct site" ? [8, 12] : r,
      new CallExpr(r, "release", [
        v(other && mode === "different" ? "other" : "file"),
      ]),
    );
  const guard = new IfNode(
    r,
    new CallExpr(r, "enabled", []),
    new BlockNode(r, [
      ...(mode === "empty"
        ? []
        : [new ExprStmtNode(r, new CallExpr(r, "record", []))]),
      release(),
      finish(),
    ]),
  );
  const list: AstNode[] = [guard, release(true), finish()];
  shareTailCall(list);
  const text = new BlockNode(r, list).toString();
  if (
    text.split("release(").length !== (mode === "same" ? 2 : 3) ||
    text.split("enabled(").length !== 2 || text.split("finish(").length !== 2 ||
    mode === "same" && !/record.*\}.*release.*return finish/s.test(text)
  ) throw Error(mode + text);
}

for (const mode of ["unrelated", "read alias", "write alias"]) {
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [],
    reg_info: [
      { name: "x8", offset: 0, size: 64 },
      { name: "w8", offset: 0, size: 32 },
      { name: "x9", offset: 64, size: 64 },
      { name: "w9", offset: 64, size: 32 },
    ],
  });
  const r: [number, number] = [0, 4], v = (s: string) => new VarRefExpr(r, s);
  const finish = () => new ReturnNode(r, new CallExpr(r, "finish", [v("x8")]));
  const copy = () => new AssignmentNode(r, v("x8"), v("x9"));
  const guard = new IfNode(r, v("skip"), new BlockNode(r, [copy(), finish()]));
  const list: AstNode[] = [
    guard,
    copy(),
    new AssignmentNode(
      r,
      v(mode === "write alias" ? "w9" : "dest"),
      v(mode === "read alias" ? "w8" : "other"),
    ),
    finish(),
  ];
  shareTailCall(list, arch);
  const text = new BlockNode(r, list).toString();
  if (text.split("x8 = x9").length !== (mode === "unrelated" ? 2 : 3)) {
    throw Error(mode + text);
  }
}
