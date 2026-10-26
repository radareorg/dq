import { GoCodeGenerator } from "../../../src/codegen/GoCodeGenerator.ts";
import {
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../../../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../../../src/ir/IR.ts";
import { recoverGoRuntime } from "../../../src/semantics/GoRuntime.ts";

/** Execute recovered operations against ordinary Go strings and overlapping slices. */
export function goRuntimeFixture(): string {
  const r: [number, number] = [1, 2], integer = TypeInfo.integer(64);
  const pointer = TypeInfo.pointer(new TypeInfo("byte", 8));
  const c = (value: number | string) => new ConstExpr(r, value);
  const ref = (name: string, type = integer) => new VarRefExpr(r, name, type);
  const runtime = (name: string, args: ExprNode[] = []) =>
    new CallExpr(r, name, args);
  const statement = (name: string, args: ExprNode[] = []) =>
    new ExprStmtNode(r, runtime(name, args));
  const fn = (name: string, args: string[], expr: CallExpr, returns = true) =>
    new FunctionNode(
      r,
      "fixture." + name,
      {
        name,
        parameters: args.map((name) => ({
          name,
          type: name === "n" ? integer : pointer,
        })),
        returnType: returns ? integer : new TypeInfo("void", 0),
      } as any,
      new BlockNode(r, [
        returns ? new ReturnNode(r, expr) : new ExprStmtNode(r, expr),
      ]),
    );
  const functions = [
    fn(
      "search",
      ["p", "n"],
      runtime("internal/bytealg.IndexByteString", [
        ref("p", pointer),
        ref("n"),
        c(37),
      ]),
    ),
    fn(
      "compare",
      [],
      runtime("runtime.cmpstring", [
        c("λ\0abcTAIL"),
        c(6),
        c("λ\0abdTAIL"),
        c(6),
      ]),
    ),
    fn(
      "zero",
      ["p", "n"],
      runtime("runtime.memclrNoHeapPointers", [ref("p", pointer), ref("n")]),
      false,
    ),
    fn(
      "move",
      ["dst", "src", "n"],
      runtime("runtime.memmove", [
        ref("dst", pointer),
        ref("src", pointer),
        ref("n"),
      ]),
      false,
    ),
    new FunctionNode(
      r,
      "fixture.line",
      { parameters: [], returnType: new TypeInfo("void", 0) } as any,
      new BlockNode(r, [
        statement("runtime.printlock"),
        statement("runtime.printint", [c(7)]),
        statement("runtime.printsp"),
        statement("runtime.printbool", [c(1)]),
        statement("runtime.printnl"),
        statement("runtime.printunlock"),
      ]),
    ),
  ];
  const gen = new GoCodeGenerator();
  for (const fn of functions) recoverGoRuntime(fn, {} as any);
  return 'package main\nimport ("strings"; "unsafe")\n' +
    functions.map((fn) => gen.generateFunction(fn)).join("\n") + String.raw`
func main() {
  s := "λ\x00a%tail"
  if search(unsafe.StringData(s), int64(len(s))) != 4 || compare() >= 0 { panic("string recovery") }
  b := []byte("abcdef")
  move(&b[1], &b[0], 5)
  if string(b) != "aabcde" { panic("overlapping copy") }
  zero(&b[1], 3)
  if string(b) != "a\x00\x00\x00de" { panic("clear") }
  zero(nil, 0)
  move(nil, nil, 0)
  line()
}
`;
}
