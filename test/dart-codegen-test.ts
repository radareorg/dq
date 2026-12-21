// test/dart-codegen-test.ts
// Focused tests for the Dart rendering backend (pdqe.lang=dart), covering the
// two behaviors specific to AOT Flutter snapshots: Small-integer (Smi)
// decoding and Dart type/spelling lowering.

import { DartCodeGenerator } from "../src/codegen/DartCodeGenerator.ts";
import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  MemExpr,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const g = new DartCodeGenerator();
const r: [number, number] = [0, 0];

// Signature: C types lower to Dart spellings; a char** becomes an opaque
// object reference, a plain int stays int.
{
  const fn = new FunctionNode(
    r,
    "main",
    {
      name: "main",
      returnType: { name: "int" },
      parameters: [
        { name: "argc", type: { name: "int" } },
        { name: "argv", type: { name: "char **" } },
      ],
    } as any,
    new BlockNode(r, [new ReturnNode(r, new ConstExpr(r, 0 as any))]),
  );
  const text = g.generateFunction(fn);
  assert(
    "signature lowers C types to Dart",
    text.includes("int main(int argc, Object? argv) {"),
  );
  assert("return renders with semicolon", text.includes("return 0;"));
}

// Smi decoding: a standalone tagged integer shows its logical value with the
// raw machine constant preserved in a comment.
assert(
  "standalone Smi constant is decoded",
  g.generateExpression(new ConstExpr(r, 30 as any)) === "15 /* smi 0x1e */",
);

// A Smi literal in a comparison decodes to its logical value: the tagged
// operand `arg1 <= 0x6` reads as `arg1 <= 3`.
assert(
  "Smi decodes in a comparison operand",
  g.generateExpression(
    new BinaryExpr(
      r,
      BinaryOperator.Le,
      new VarRefExpr(r, "arg1"),
      new ConstExpr(r, 6 as any),
    ),
  ) === "(arg1 <= 3 /* smi 0x6 */)",
);

// Arithmetic operands are ambiguous (byte offsets, pointer math), so their
// constants stay raw rather than being misreported as Smi.
assert(
  "arithmetic addend stays raw",
  g.generateExpression(
    new BinaryExpr(
      r,
      BinaryOperator.Add,
      new VarRefExpr(r, "x0"),
      new ConstExpr(r, 8 as any),
    ),
  ) === "(x0 + 8)",
);

// Compressed-pointer decompression `x + (heap << 32)` renders as decompress().
assert(
  "compressed pointer decompression is recognized",
  g.generateExpression(
    new BinaryExpr(
      r,
      BinaryOperator.Add,
      new VarRefExpr(r, "x1"),
      new BinaryExpr(
        r,
        BinaryOperator.Shl,
        new VarRefExpr(r, "x28"),
        new ConstExpr(r, 32 as any),
      ),
    ),
  ) === "decompress(x1)",
);

// A stack slot at a negative offset reads as subtraction, not `+ -N`.
assert(
  "negative addend renders as subtraction",
  g.generateExpression(
    new MemExpr(
      r,
      new BinaryExpr(
        r,
        BinaryOperator.Add,
        new VarRefExpr(r, "fp"),
        new ConstExpr(r, -32 as any),
      ),
    ),
  ) === "load((fp - 32))",
);

// A shift amount is a bit count, never a Smi: it must stay raw.
assert(
  "shift count is not Smi-decoded",
  g.generateExpression(
    new BinaryExpr(
      r,
      BinaryOperator.Shl,
      new VarRefExpr(r, "x1"),
      new ConstExpr(r, 4 as any),
    ),
  ) === "(x1 << 4)",
);

// A field offset inside a load address is a byte offset, not a Smi.
assert(
  "memory offset is not Smi-decoded",
  g.generateExpression(
    new MemExpr(
      r,
      new BinaryExpr(
        r,
        BinaryOperator.Add,
        new VarRefExpr(r, "x2"),
        new ConstExpr(r, 24 as any),
      ),
    ),
  ) === "load((x2 + 24))",
);

// Pointer arithmetic on a frame/base register keeps offsets raw even outside a
// load (e.g. computing a field address).
assert(
  "base-register offset stays raw",
  g.generateExpression(
    new BinaryExpr(
      r,
      BinaryOperator.Add,
      new VarRefExpr(r, "fp"),
      new ConstExpr(r, 16 as any),
    ),
  ) === "(fp + 16)",
);

// A store through a dereferenced pointer has no Dart lvalue; it renders as an
// explicit memory write.
{
  const store = g.generateStatement(
    new AssignmentNode(
      r,
      new MemExpr(r, new VarRefExpr(r, "x3")),
      new VarRefExpr(r, "x0"),
    ),
    0,
  );
  assert("pointer store renders as store()", store.trim() === "store(x3, x0);");
}

// A raw pointer dereference renders as load().
assert(
  "deref renders as load()",
  g.generateExpression(new MemExpr(r, new VarRefExpr(r, "x4"))) === "load(x4)",
);

// Object-pool loads (`[PP + off]`) resolve to their decoded slot value.
{
  const pool: Record<number, { kind: string; name: string }> = {
    88: { kind: "string", name: "assets/allowed_guesses.txt" },
    1240: { kind: "function", name: "method.WordService.getWordToFind" },
    2640: { kind: "type_arguments", name: "" },
  };
  const gp = new DartCodeGenerator(true, (off) => pool[off]);
  const load = (off: number) =>
    gp.generateExpression(
      new MemExpr(
        r,
        new BinaryExpr(
          r,
          BinaryOperator.Add,
          new VarRefExpr(r, "x27"),
          new ConstExpr(r, off as any),
        ),
      ),
    );
  assert(
    "pool string slot resolves to a literal",
    load(88) === "'assets/allowed_guesses.txt'",
  );
  assert(
    "pool function slot resolves to the method name",
    load(1240) === "WordService.getWordToFind",
  );
  assert(
    "nameless pool slot falls back to load()",
    load(2640) === "load((pp + 2640))",
  );
  assert(
    "non-pool load is unaffected",
    gp.generateExpression(new MemExpr(r, new VarRefExpr(r, "x4"))) ===
      "load(x4)",
  );
}

// Recovered string arguments render as Dart string literals.
assert(
  "string literal uses Dart single-quote spelling",
  g.generateExpression(new ConstExpr(r, "ph0wn" as any)) === "'ph0wn'",
);

// Indirect dispatch through a loaded closure/function pointer.
{
  const indirect = g.generateStatement(
    new ExprStmtNode(r, new CallExpr(r, "x8", [new ConstExpr(r, 0 as any)])),
    0,
  );
  assert(
    "register call target renders as (reg)(...)",
    indirect.includes("(x8)(0);"),
  );
  const named = g.generateStatement(
    new ExprStmtNode(r, new CallExpr(r, "method.fn_10", [])),
    0,
  );
  assert("named call renders with args", named.includes("("));
}

// Dedicated Dart AOT arm64 registers render with their runtime role.
assert(
  "null register renders as null in a comparison",
  g.generateExpression(
    new BinaryExpr(
      r,
      BinaryOperator.Eq,
      new VarRefExpr(r, "x1"),
      new VarRefExpr(r, "x22"),
    ),
  ) === "(x1 == null)",
);
assert(
  "thread register renders as thr in a field load",
  g.generateExpression(
    new MemExpr(
      r,
      new BinaryExpr(
        r,
        BinaryOperator.Add,
        new VarRefExpr(r, "x26"),
        new ConstExpr(r, 600 as any),
      ),
    ),
  ) === "load((thr + 600))",
);
assert(
  "object pool and heap-base registers render by role",
  g.generateExpression(new VarRefExpr(r, "x27")) === "pp" &&
    g.generateExpression(new VarRefExpr(r, "x28")) === "heap",
);

// Recovered argument types do not prove an instance receiver.
{
  const sigs: Record<number, string> = {
    0x1000: "String(_StringBase@0150898,dynamic)",
    0x2000: "dynamic(WordService)",
    0x3000: "bool(Map<String, int>)",
  };
  const gs = new DartCodeGenerator(
    true,
    undefined,
    (addr) => sigs[addr],
  );
  const mk = (addr: number) =>
    gs.generateFunction(
      new FunctionNode(
        [addr, addr + 4] as any,
        "method.Foo.bar",
        { name: "bar", returnType: { name: "int" }, parameters: [] } as any,
        new BlockNode([addr, addr + 4] as any, []),
      ),
    );
  assert(
    "nested generic remains one argument",
    mk(0x3000).includes("(Map<String, int> arg0)"),
  );
  const fn = new FunctionNode(
    r,
    "ready",
    {
      name: "ready",
      parameters: [{ name: "items", type: { name: "void *" } }],
      returnType: { name: "int" },
    } as any,
    new BlockNode(r, [new ReturnNode(r, new VarRefExpr(r, "items"))]),
  );
  const mismatch = new DartCodeGenerator(true, undefined, () => "dynamic()")
    .generateFunction(fn);
  assert(
    "metadata cannot drop a referenced parameter",
    mismatch.includes(" items)"),
  );
  const named = new DartCodeGenerator(
    true,
    undefined,
    () => "dynamic(List<int>)",
  ).generateFunction(fn);
  assert(
    "metadata retains the parameter binding used by the body",
    named.includes("List<int> items") && named.includes("return items;"),
  );
  assert(
    "recovered signature types receiver, params and return",
    mk(0x1000).startsWith("String Foo.bar(_StringBase arg0, dynamic arg1) {"),
  );
  assert(
    "single argument uses a legal Dart name",
    mk(0x2000).startsWith("dynamic Foo.bar(WordService arg0) {"),
  );
}

// A bool-returning function turns `return 1` into `return true`.
{
  const fn = new FunctionNode(
    r,
    "isReady",
    { name: "isReady", returnType: { name: "bool" }, parameters: [] } as any,
    new BlockNode(r, [new ReturnNode(r, new ConstExpr(r, 1 as any))]),
  );
  assert(
    "bool return decodes 1 as true",
    g.generateFunction(fn).includes("return true;"),
  );
}
