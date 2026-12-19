// Control-flow-aware type facts must replace on straight-line writes and join
// monotonically at branches, loops, and labels.

import { TypePropagator } from "../src/analysis/TypePropagator.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignmentNode,
  BlockNode,
  BreakNode,
  ConditionalExpr,
  ConstExpr,
  FunctionNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  MemExpr,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { TypeKind } from "../src/ir/IRTypes.ts";
import {
  coreFoundationTypeInfo,
  resolveCoreFoundationTypeJoin,
} from "../src/semantics/CoreFoundation.ts";
import { typeInfoFromCType } from "../src/types/CTypeParser.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const range: [number, number] = [0, 4];
const int32 = TypeInfo.integer(32) as any;
const voidPointer = typeInfoFromCType("void *")!;
const charPointer = typeInfoFromCType("char *")!;
const bytePointer = typeInfoFromCType("uint8_t *")!;
const wordPointer = typeInfoFromCType("uint16_t *")!;

function variable(name: string, type?: TypeInfo): VarRefExpr {
  return new VarRefExpr(range, name, type);
}

function assign(name: string, value: any): AssignmentNode {
  return new AssignmentNode(range, variable(name), value);
}

function opaque(name: string): VariableDeclNode {
  return new VariableDeclNode(range, name, voidPointer as any);
}

function fn(name: string, statements: any[]): FunctionNode {
  return new FunctionNode(
    range,
    name,
    {
      kind: TypeKind.Function,
      name,
      returnType: int32,
      parameters: [],
    },
    new BlockNode(range, statements),
  );
}

function propagate(functionNode: FunctionNode): void {
  new TypePropagator({
    isRegister: (name) => /^[xw]\d+$/.test(name),
    sameRegister: (left, right) =>
      left.replace(/^w/, "x") === right.replace(/^w/, "x"),
  }).propagate(functionNode);
}

// The profile links these views without any architectural register names.
{
  const arch = ArchModel.fromRegisterProfile({
    reg_info: [
      { name: "whole", offset: 0, size: 64 },
      { name: "part", offset: 0, size: 32 },
      { name: "other", offset: 64, size: 32 },
    ],
  });
  let unrelatedComparisons = 0;
  const sameRegister = arch.sameRegister.bind(arch);
  arch.sameRegister = (left, right) => {
    if (left?.startsWith("local_") && right === "part") unrelatedComparisons++;
    return sameRegister(left, right);
  };
  for (
    const [written, read, zero] of [
      ["whole", "part", true],
      ["part", "whole", false],
      ["whole", "other", false],
    ] as const
  ) {
    const conditional = new ConditionalExpr(
      range,
      variable("condition"),
      variable("chars", charPointer),
      variable(read, int32),
    );
    const functionNode = fn("profile_zero", [
      ...Array.from(
        { length: 16 },
        (_, i) => assign(`local_${i}`, new ConstExpr(range, 0)),
      ),
      assign(written, new ConstExpr(range, 0)),
      new ReturnNode(range, conditional),
    ]);
    new TypePropagator({ arch }).propagate(functionNode);
    assert(
      `zero propagation from ${written} to ${read} follows the profile`,
      (functionNode.signature.returnType.name === "char *") === zero,
    );
  }
  assert(
    "indexed zero lookup skips unrelated constant names",
    unrelatedComparisons === 0,
  );
}

// Flow-proven zero is null-bottom in expressions and returns, not only on an
// assignment RHS.
{
  const zero = new VariableDeclNode(
    range,
    "zero_value",
    TypeInfo.integer(64) as any,
    new ConstExpr(range, 0),
  );
  const conditional = new ConditionalExpr(
    range,
    variable("condition"),
    variable("chars", charPointer),
    variable("zero_value"),
  );
  const conditionalFunction = fn("conditional_copied_null", [
    zero,
    new ReturnNode(range, conditional),
  ]);
  propagate(conditionalFunction);
  assert(
    "a copied zero ternary arm preserves the pointer type",
    conditionalFunction.signature.returnType.name === "char *",
  );

  const returnFunction = fn("returned_copied_null", [
    new VariableDeclNode(
      range,
      "return_zero",
      TypeInfo.integer(64) as any,
      new ConstExpr(range, 0),
    ),
    new IfNode(
      range,
      variable("condition"),
      new BlockNode(range, [
        new ReturnNode(range, variable("chars", charPointer)),
      ]),
    ),
    new ReturnNode(range, variable("return_zero")),
  ]);
  propagate(returnFunction);
  assert(
    "a copied zero return remains null-bottom",
    returnFunction.signature.returnType.name === "char *",
  );
}

// Consecutive fixed-point passes may carry different constants to the same
// label (for example, an initial 0 followed by a back-edge carrying 1).  Those
// states must not compare equal merely because primitive numbers have no type
// metadata fields.
{
  const propagator = new TypePropagator({});
  const labelFacts = (value: number) => ({
    valueFacts: new Map<string, any>(),
    memoryFacts: new Map<string, any>(),
    constantFacts: new Map<string, number>([["selected", value]]),
  });
  assert(
    "a 0-to-1 label backedge forces another constant-flow pass",
    !(propagator as any).factsEqual(labelFacts(0), labelFacts(1)),
  );
}

// An incompatible pointer join remains a conflict when a third path arrives;
// a generic void* is not allowed to erase that provenance.
for (
  const [name, types] of [
    ["return_order_a", [charPointer, bytePointer, charPointer]],
    ["return_order_b", [charPointer, charPointer, bytePointer]],
  ] as const
) {
  const functionNode = fn(
    name,
    types.map((type, index) =>
      new ReturnNode(
        [index * 4, index * 4 + 4],
        variable(`value_${index}`, type),
      )
    ),
  );
  propagate(functionNode);
  assert(
    `${name} keeps an incompatible multi-return join as void pointer`,
    functionNode.signature.returnType.name === "void *",
  );
}

{
  const returned = variable("joined");
  const functionNode = fn("nested_pointer_conflict", [
    opaque("joined"),
    new IfNode(
      range,
      variable("outer_condition"),
      new BlockNode(range, [
        new IfNode(
          range,
          variable("inner_condition"),
          new BlockNode(range, [
            assign("joined", variable("chars", charPointer)),
          ]),
          new BlockNode(range, [
            assign("joined", variable("words", wordPointer)),
          ]),
        ),
      ]),
      new BlockNode(range, [
        assign("joined", variable("bytes", bytePointer)),
      ]),
    ),
    new ReturnNode(range, returned),
  ]);
  propagate(functionNode);
  assert(
    "nested incompatible pointer joins retain conflict provenance",
    returned.typeInfo?.name === "void *",
  );
}

// Weak ABI-width storage participates in the same path-local flow lattice;
// visiting one branch last must not choose its pointer type globally.
for (const byteFirst of [false, true]) {
  const weak = new VariableDeclNode(
    range,
    "x0",
    TypeInfo.integer(64) as any,
  );
  (weak as any).weakType = true;
  const charBlock = new BlockNode(range, [
    assign("x0", variable("chars", charPointer)),
  ]);
  const byteBlock = new BlockNode(range, [
    assign("x0", variable("bytes", bytePointer)),
  ]);
  const returned = variable("x0");
  const functionNode = fn(`weak_branch_order_${byteFirst}`, [
    weak,
    new IfNode(
      range,
      variable("condition"),
      byteFirst ? byteBlock : charBlock,
      byteFirst ? charBlock : byteBlock,
    ),
    new ReturnNode(range, returned),
  ]);
  propagate(functionNode);
  assert(
    `weak branch order ${byteFirst} joins incompatible pointer values`,
    returned.typeInfo?.name === "void *",
  );
}

for (const nullFirst of [false, true]) {
  const weak = new VariableDeclNode(
    range,
    "x0",
    TypeInfo.integer(64) as any,
  );
  (weak as any).weakType = true;
  const charBlock = new BlockNode(range, [
    assign("x0", variable("chars", charPointer)),
  ]);
  const nullBlock = new BlockNode(range, [
    assign("x0", new ConstExpr(range, 0)),
  ]);
  const returned = variable("x0");
  const functionNode = fn(`weak_null_branch_order_${nullFirst}`, [
    weak,
    new IfNode(
      range,
      variable("condition"),
      nullFirst ? nullBlock : charBlock,
      nullFirst ? charBlock : nullBlock,
    ),
    new ReturnNode(range, returned),
  ]);
  propagate(functionNode);
  assert(
    `weak null branch order ${nullFirst} preserves the pointer path`,
    returned.typeInfo?.name === "char *",
  );
}

// Null-bottom must also survive a copy from a variable proven to be zero.
{
  const weak = new VariableDeclNode(
    range,
    "x0",
    TypeInfo.integer(64) as any,
  );
  (weak as any).weakType = true;
  const returned = variable("x0");
  const functionNode = fn("weak_copied_null_branch", [
    new VariableDeclNode(
      range,
      "zero",
      TypeInfo.integer(64) as any,
      new ConstExpr(range, 0),
    ),
    weak,
    new IfNode(
      range,
      variable("condition"),
      new BlockNode(range, [
        assign("x0", variable("chars", charPointer)),
      ]),
      new BlockNode(range, [assign("x0", variable("zero"))]),
    ),
    new ReturnNode(range, returned),
  ]);
  propagate(functionNode);
  assert(
    "a copied known-zero value remains null-bottom at a pointer join",
    returned.typeInfo?.name === "char *",
  );
}

// Mutable CFString is a subtype constraint, but immutable CFString is the
// safe common value type when mutable and immutable producers merge.
{
  const weak = new VariableDeclNode(
    range,
    "cf_value",
    TypeInfo.integer(64) as any,
  );
  (weak as any).weakType = true;
  const returned = variable("cf_value");
  const functionNode = fn("corefoundation_value_join", [
    weak,
    new IfNode(
      range,
      variable("condition"),
      new BlockNode(range, [
        assign(
          "cf_value",
          variable("immutable", coreFoundationTypeInfo("CFStringRef")),
        ),
      ]),
      new BlockNode(range, [
        assign(
          "cf_value",
          variable(
            "mutable",
            coreFoundationTypeInfo("CFMutableStringRef"),
          ),
        ),
      ]),
    ),
    new ReturnNode(range, returned),
  ]);
  new TypePropagator({
    joinSemanticTypes: (types) => resolveCoreFoundationTypeJoin(types),
  }).propagate(functionNode);
  assert(
    "CoreFoundation producer joins use the safe immutable supertype",
    returned.typeInfo?.name === "CFStringRef",
  );
}

// A switch with a default has no unmatched path carrying the entry value.
{
  const returned = variable("switched");
  const functionNode = fn("switch_default_covers_entry", [
    opaque("switched"),
    assign("switched", variable("chars", charPointer)),
    new SwitchNode(range, variable("selector"), [
      new SwitchCase(
        range,
        1,
        new BlockNode(range, [
          assign("switched", variable("bytes", bytePointer)),
          new BreakNode(range),
        ]),
      ),
      new SwitchCase(
        range,
        "default",
        new BlockNode(range, [
          assign("switched", variable("more_bytes", bytePointer)),
          new BreakNode(range),
        ]),
      ),
    ]),
    new ReturnNode(range, returned),
  ]);
  propagate(functionNode);
  assert(
    "a switch default excludes the impossible unmatched entry path",
    returned.typeInfo?.name === "uint8_t *",
  );
}

// Backward gotos require revisiting a label after its back-edge facts arrive.
{
  const returned = variable("cycled");
  const functionNode = fn("backward_goto_pointer_flow", [
    opaque("cycled"),
    assign("cycled", variable("bytes", bytePointer)),
    new LabelNode(range, "loop_header"),
    new IfNode(
      range,
      variable("done"),
      new BlockNode(range, [new GotoNode(range, 0x40, "loop_exit")]),
    ),
    assign("cycled", variable("chars", charPointer)),
    new GotoNode(range, 0x20, "loop_header"),
    new LabelNode(range, "loop_exit"),
    new ReturnNode(range, returned),
  ]);
  propagate(functionNode);
  assert(
    "backward goto facts converge at later exits",
    returned.typeInfo?.name === "void *",
  );
}

// Convergence is bounded by the flow graph, not by the number of variables.
{
  const statements: any[] = [
    opaque("deep_value"),
    new GotoNode(range, 0x120, "deep_12"),
    new LabelNode(range, "deep_0"),
    new ReturnNode(range, variable("deep_value")),
  ];
  for (let index = 1; index <= 12; index++) {
    statements.push(new LabelNode(range, `deep_${index}`));
    if (index === 12) {
      statements.push(
        assign("deep_value", variable("chars", charPointer)),
      );
    }
    statements.push(new GotoNode(range, index * 0x10, `deep_${index - 1}`));
  }
  const functionNode = fn("deep_backward_goto_chain", statements);
  propagate(functionNode);
  assert(
    "deep backward-goto chains converge independent of variable count",
    functionNode.signature.returnType.name === "char *",
  );
}

// A value can reach a use only after more than one loop iteration.
{
  const returned = variable("c");
  const functionNode = fn("multi_iteration_pointer_flow", [
    opaque("a"),
    opaque("b"),
    opaque("c"),
    assign("a", variable("chars", charPointer)),
    assign("c", variable("bytes", bytePointer)),
    new LoopNode(
      range,
      LoopType.While,
      undefined,
      variable("condition"),
      undefined,
      new BlockNode(range, [
        assign("c", variable("b")),
        assign("b", variable("a")),
      ]),
    ),
    new ReturnNode(range, returned),
  ]);
  propagate(functionNode);
  assert(
    "loop facts iterate until later-iteration pointer conflicts are visible",
    returned.typeInfo?.name === "void *",
  );
}

// A literal-true loop has no zero-iteration or condition-false exit. This is
// the shape used by synthesized dispatch loops.
{
  const returned = variable("loop_value");
  const functionNode = fn("literal_true_loop_exit", [
    opaque("loop_value"),
    assign("loop_value", variable("bytes", bytePointer)),
    new LoopNode(
      range,
      LoopType.While,
      undefined,
      new ConstExpr(range, 1),
      undefined,
      new BlockNode(range, [
        assign("loop_value", variable("chars", charPointer)),
        new BreakNode(range),
      ]),
    ),
    new ReturnNode(range, returned),
  ]);
  propagate(functionNode);
  assert(
    "a literal-true loop exits only through its break facts",
    returned.typeInfo?.name === "char *",
  );
}

{
  const slot = (index: number) => variable(`global.shift_slot_${index}`);
  const statements: any[] = [
    new AssignmentNode(
      range,
      new MemExpr(range, slot(0)),
      variable("chars", charPointer),
    ),
  ];
  for (let index = 1; index <= 6; index++) {
    statements.push(
      new AssignmentNode(
        range,
        new MemExpr(range, slot(index)),
        variable(`bytes_${index}`, bytePointer),
      ),
    );
  }
  const shifts: AssignmentNode[] = [];
  for (let index = 6; index >= 1; index--) {
    shifts.push(
      new AssignmentNode(
        range,
        new MemExpr(range, slot(index)),
        new MemExpr(range, slot(index - 1)),
      ),
    );
  }
  const returned = new MemExpr(range, slot(6));
  statements.push(
    new LoopNode(
      range,
      LoopType.While,
      undefined,
      variable("condition"),
      undefined,
      new BlockNode(range, shifts),
    ),
    new ReturnNode(range, returned),
  );
  const functionNode = fn("multi_iteration_memory_flow", statements);
  propagate(functionNode);
  assert(
    "loop convergence accounts for memory facts absent from varTypes",
    returned.typeInfo?.name === "void *",
  );
}

// Stable memory facts carry a null bottom and preserve conflicts through
// nested branch joins.
{
  const address = () => variable("global.slot");
  const load = new MemExpr(range, address());
  const functionNode = fn("pointer_or_null_memory", [
    new IfNode(
      range,
      variable("condition"),
      new BlockNode(range, [
        new AssignmentNode(
          range,
          new MemExpr(range, address()),
          variable("chars", charPointer),
        ),
      ]),
      new BlockNode(range, [
        new AssignmentNode(
          range,
          new MemExpr(range, address()),
          new ConstExpr(range, 0),
        ),
      ]),
    ),
    new ReturnNode(range, load),
  ]);
  propagate(functionNode);
  assert(
    "a null memory path preserves the other concrete pointer type",
    load.typeInfo?.name === "char *",
  );

  const mergedLoad = new MemExpr(range, address());
  const nestedMemory = fn("nested_memory_conflict", [
    new IfNode(
      range,
      variable("outer_condition"),
      new BlockNode(range, [
        new IfNode(
          range,
          variable("inner_condition"),
          new BlockNode(range, [
            new AssignmentNode(
              range,
              new MemExpr(range, address()),
              variable("chars", charPointer),
            ),
          ]),
          new BlockNode(range, [
            new AssignmentNode(
              range,
              new MemExpr(range, address()),
              variable("words", wordPointer),
            ),
          ]),
        ),
      ]),
      new BlockNode(range, [
        new AssignmentNode(
          range,
          new MemExpr(range, address()),
          variable("bytes", bytePointer),
        ),
      ]),
    ),
    new ReturnNode(range, mergedLoad),
  ]);
  propagate(nestedMemory);
  assert(
    "nested memory joins retain incompatible pointer conflicts",
    mergedLoad.typeInfo?.name === "void *",
  );

  const lateLoad = new MemExpr(range, address());
  const staleLoadFunction = fn("memory_fact_removed_by_backedge", [
    new IfNode(
      range,
      variable("condition"),
      new BlockNode(range, [
        new AssignmentNode(
          range,
          new MemExpr(range, address()),
          variable("chars", charPointer),
        ),
        new GotoNode(range, 0x80, "memory_join"),
      ]),
    ),
    new GotoNode(range, 0xa0, "memory_later"),
    new LabelNode(range, "memory_join"),
    new ReturnNode(range, lateLoad),
    new LabelNode(range, "memory_later"),
    new GotoNode(range, 0x80, "memory_join"),
  ]);
  propagate(staleLoadFunction);
  assert(
    "a later no-store backedge removes stale inferred memory types",
    lateLoad.typeInfo?.name !== "char *",
  );
}

// Constants are flow facts too: branch visit order cannot decide whether a
// merged value is treated as null at a later store.
for (const nullFirst of [false, true]) {
  const address = () => variable("global.branch_slot");
  const pointerBlock = new BlockNode(range, [
    assign("selected", variable("chars", charPointer)),
  ]);
  const nullBlock = new BlockNode(range, [
    assign("selected", new ConstExpr(range, 0)),
  ]);
  const load = new MemExpr(range, address());
  const functionNode = fn(`branch_constant_order_${nullFirst}`, [
    opaque("selected"),
    new IfNode(
      range,
      variable("condition"),
      nullFirst ? nullBlock : pointerBlock,
      nullFirst ? pointerBlock : nullBlock,
    ),
    new AssignmentNode(
      range,
      new MemExpr(range, address()),
      variable("selected"),
    ),
    new ReturnNode(range, load),
  ]);
  propagate(functionNode);
  assert(
    `branch constant order ${nullFirst} does not misclassify the merged store`,
    load.typeInfo?.name === "char *",
  );
}

// A width-alias write is a real clobber of an existing register fact.
{
  const returned = variable("x0");
  const functionNode = fn("pointer_fact_alias_clobber", [
    new VariableDeclNode(range, "x0", voidPointer as any),
    assign("x0", variable("chars", charPointer)),
    assign("w0", new ConstExpr(range, 1)),
    new ReturnNode(range, returned),
  ]);
  propagate(functionNode);
  assert(
    "a width-alias write kills the prior pointer fact",
    returned.typeInfo?.name === "void *",
  );

  const weak = new VariableDeclNode(
    range,
    "x0",
    TypeInfo.integer(64) as any,
  );
  (weak as any).weakType = true;
  const narrowReturn = variable("w0", TypeInfo.integer(32));
  const narrowFunction = fn("narrow_alias_read", [
    weak,
    assign("x0", variable("chars", charPointer)),
    new ReturnNode(range, narrowReturn),
  ]);
  propagate(narrowFunction);
  assert(
    "pointer facts do not flow from a full register into a narrow view",
    narrowReturn.typeInfo?.name === "int32_t",
  );
}

// Constant reads honor register aliases just like value-fact invalidation.
{
  const address = () => variable("global.alias_slot");
  const load = new MemExpr(range, address());
  const functionNode = fn("constant_fact_alias_read", [
    new AssignmentNode(
      range,
      new MemExpr(range, address()),
      variable("chars", charPointer),
    ),
    assign("w0", new ConstExpr(range, 0)),
    new AssignmentNode(
      range,
      new MemExpr(range, address()),
      variable("x0"),
    ),
    new ReturnNode(range, load),
  ]);
  propagate(functionNode);
  assert(
    "constant facts are read through width aliases",
    load.typeInfo?.name === "char *",
  );
}

// Null facts from different width views denote the same zero-valued storage
// at a control-flow join, even though concrete pointer facts stay view-local.
{
  const address = () => variable("global.alias_join_slot");
  const load = new MemExpr(range, address());
  const functionNode = fn("constant_fact_alias_join", [
    new AssignmentNode(
      range,
      new MemExpr(range, address()),
      variable("chars", charPointer),
    ),
    new IfNode(
      range,
      variable("condition"),
      new BlockNode(range, [assign("x0", new ConstExpr(range, 0))]),
      new BlockNode(range, [assign("w0", new ConstExpr(range, 0))]),
    ),
    new AssignmentNode(
      range,
      new MemExpr(range, address()),
      variable("x0"),
    ),
    new ReturnNode(range, load),
  ]);
  propagate(functionNode);
  assert(
    "zero facts merge across register-width aliases",
    load.typeInfo?.name === "char *",
  );
}

// Partial x86 register writes do not prove the enclosing 64-bit register is
// zero. In contrast, eax and AArch64 wN writes are architectural zero-extends.
{
  const address = () => variable("global.partial_alias_slot");
  const load = new MemExpr(range, address());
  const functionNode = fn("partial_register_zero", [
    new AssignmentNode(
      range,
      new MemExpr(range, address()),
      variable("chars", charPointer),
    ),
    assign("rax", new ConstExpr(range, 0x100)),
    new IfNode(
      range,
      variable("condition"),
      new BlockNode(range, [assign("rax", new ConstExpr(range, 0))]),
      new BlockNode(range, [assign("al", new ConstExpr(range, 0))]),
    ),
    new AssignmentNode(
      range,
      new MemExpr(range, address()),
      variable("rax"),
    ),
    new ReturnNode(range, load),
  ]);
  const aliases = new Set(["rax", "eax", "ax", "al"]);
  new TypePropagator({
    isRegister: (name) => aliases.has(name),
    sameRegister: (left, right) =>
      left === right || aliases.has(left) && aliases.has(right),
    registerBitWidth: (name) =>
      ({ rax: 64, eax: 32, ax: 16, al: 8 } as Record<string, number>)[name],
  }).propagate(functionNode);
  assert(
    "a partial-register zero does not become a full-register null",
    load.typeInfo?.name !== "char *",
  );
}

// Intrinsically false branches cannot contribute loop exits.
{
  const returned = variable("selected_loop_value");
  const functionNode = fn("dead_break_in_literal_loop", [
    opaque("selected_loop_value"),
    new LoopNode(
      range,
      LoopType.While,
      undefined,
      new ConstExpr(range, 1),
      undefined,
      new BlockNode(range, [
        new IfNode(
          range,
          new ConstExpr(range, 0),
          new BlockNode(range, [
            assign("selected_loop_value", variable("chars", charPointer)),
            new BreakNode(range),
          ]),
        ),
        assign("selected_loop_value", variable("bytes", bytePointer)),
        new BreakNode(range),
      ]),
    ),
    new ReturnNode(range, returned),
  ]);
  propagate(functionNode);
  assert(
    "a statically dead break does not contaminate literal-loop exits",
    returned.typeInfo?.name === "uint8_t *",
  );
}

// An explicit transfer makes intervening returns dead; only label arrivals
// revive flow.
{
  const liveReturn = new ReturnNode(
    range,
    variable("chars", charPointer),
  );
  const functionNode = fn("dead_return_after_goto", [
    new GotoNode(range, 0x40, "live_label"),
    new ReturnNode(range, variable("bytes", bytePointer)),
    new LabelNode(range, "live_label"),
    liveReturn,
  ]);
  propagate(functionNode);
  assert(
    "a return bypassed by goto does not affect the function signature",
    functionNode.signature.returnType.name === "char *" &&
      liveReturn.typeInfo?.name === "char *",
  );
}
