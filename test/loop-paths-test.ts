import {
  AssignmentNode,
  BlockNode,
  ConstExpr,
  ContinueNode,
  IfNode,
  LoopNode,
  LoopType,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { recoverLoopPaths } from "../src/structurer/LoopPaths.ts";
const r: [number, number] = [1, 2];
const v = (name: string) => new VarRefExpr(r, name);
for (
  const mode of [
    "same",
    "different exit",
    "different update",
    "positive",
    "indirect",
  ]
) {
  const exit = (second = false) =>
    new BlockNode(r, [
      new AssignmentNode(
        r,
        v("result"),
        v(second && mode === "different exit" ? "b" : "a"),
      ),
      new ReturnNode(r, v("result")),
    ]);
  const latch = (early = false) => {
    const set = new AssignmentNode(
      r,
      v("cursor"),
      v(early && mode === "different update" ? "other" : "next"),
    );
    if (mode === "indirect") set.indirectStore = true;
    return new BlockNode(r, [set, new ContinueNode(r)]);
  };
  const inner = new IfNode(
    r,
    v("done"),
    mode === "positive" ? exit(true) : latch(),
    mode === "positive" ? latch() : exit(true),
  );
  const tail = new IfNode(r, v("stop"), exit(), new BlockNode(r, [inner]));
  const loop = new LoopNode(
    r,
    LoopType.While,
    undefined,
    new ConstExpr(r, 1),
    undefined,
    new BlockNode(r, [
      new IfNode(r, v("skip"), latch(true)),
      new AssignmentNode(r, v("a"), v("value")),
      tail,
    ]),
  );
  recoverLoopPaths([loop]);
  const text = loop.toString();
  const count = (name: string) => text.split(name).length - 1;
  if (mode === "different exit") {
    if (count("return") !== 2 || count("continue") !== 2) throw Error(text);
  } else if (
    count("return") !== 1 ||
    !text.includes(mode === "positive" ? "stop || done" : "stop || (!done)") ||
    count("cursor") !==
      (mode === "indirect" || mode === "different update" ? 2 : 1)
  ) throw Error(text);
}
