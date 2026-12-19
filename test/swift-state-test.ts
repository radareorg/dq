import { resolveSwiftStateSetters } from "../src/semantics/SwiftState.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignmentNode,
  type AstNode,
  CallExpr,
  ConstExpr,
  ReturnNode,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRConstant,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
} from "../src/ir/IR.ts";

const reg = new RegisterExpression(new IRRegister("input", 32));
const store = new IRMemoryRef(
  new IRRegister("top", 64),
  0,
  undefined,
  1,
  1,
  undefined,
  "bytes",
);
const set = (addr: number, n: number) =>
  new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(reg, new ConstantExpression(new IRConstant(n, 32))),
  );
const insts = [
  new IRInstruction(
    0,
    4,
    IROpcode.Assign,
    [],
    new AssignExpression(reg, new MemoryExpression(new IRMemoryRef())),
  ),
  set(4, 1),
  new IRInstruction(
    8,
    12,
    IROpcode.Assign,
    [],
    new AssignExpression(new MemoryExpression(store), reg),
  ),
  set(12, 0),
  new IRInstruction(16, 20, IROpcode.Call),
];
function recover() {
  const body: AstNode[] = [
    new ReturnNode(
      [16, 20],
      new CallExpr([16, 20], "State.wrappedValue.setter", []),
    ),
  ];
  resolveSwiftStateSetters(body, insts, new ArchModel(), () => "_enabled");
  return body;
}
const [write, ret] = recover();
if (
  !(write instanceof AssignmentNode && write.value instanceof ConstExpr &&
    write.value.value === 1 && ret instanceof ReturnNode && !ret.expr)
) throw Error("the byte at the store must survive later writes");
store.size = 8;
if (recover()[0] instanceof AssignmentNode) {
  throw Error("an eight-byte store cannot prove a Bool");
}
store.size = 1;
insts[3] = new IRInstruction(12, 16, IROpcode.Call);
if (recover()[0] instanceof AssignmentNode) throw Error("unrelated call");
insts[3].callTarget = "sym.___swift_instantiateConcreteTypeFromMangledName";
if (!(recover()[0] instanceof AssignmentNode)) throw Error("metadata lookup");
console.log("PASS state setters sample the stored byte");
