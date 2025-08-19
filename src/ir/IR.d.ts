/** Address type (in bytes) */
export type Addr = number;
/** Bit-size type (8,16,32,64, etc.) */
export type BitSize = number;
/** Coarse opcode enumeration for IR instructions */
export declare enum IROpcode {
  Nop = "nop",
  Assign = "assign",
  Add = "add",
  Sub = "sub",
  Mul = "mul",
  Div = "div",
  Mod = "mod",
  And = "and",
  Or = "or",
  Xor = "xor",
  Shl = "shl",
  Shr = "shr",
  Cmp = "cmp",
  Jmp = "jmp",
  CJmp = "cjmp",
  Call = "call",
  Ret = "ret",
  Invalid = "invalid",
}
/** Rich type metadata for variables, expressions, and operands */
export declare class TypeInfo {
  name: string;
  size: BitSize;
  isPointer: boolean;
  isArray: boolean;
  arraySize?: number | undefined;
  underlyingType?: TypeInfo | undefined;
  constructor(
    name: string,
    size: BitSize,
    isPointer?: boolean,
    isArray?: boolean,
    arraySize?: number | undefined,
    underlyingType?: TypeInfo | undefined,
  );
  /** Create a pointer type pointing to `to` */
  static pointer(to: TypeInfo): TypeInfo;
  /** Create an integer type (signed/unsigned) */
  static integer(bits: BitSize, signed?: boolean): TypeInfo;
  toString(): string;
}
/** Operand base interface */
export interface IROperand {
  readonly typeInfo?: TypeInfo;
  toString(): string;
}
/** Register operand */
export declare class IRRegister implements IROperand {
  name: string;
  size: BitSize;
  typeInfo?: TypeInfo | undefined;
  constructor(name: string, size: BitSize, typeInfo?: TypeInfo | undefined);
  toString(): string;
}
/** Constant operand */
export declare class IRConstant implements IROperand {
  value: number | bigint;
  size: BitSize;
  typeInfo?: TypeInfo | undefined;
  constructor(
    value: number | bigint,
    size: BitSize,
    typeInfo?: TypeInfo | undefined,
  );
  toString(): string;
}
/** Memory reference operand (base + index*scale + offset) */
export declare class IRMemoryRef implements IROperand {
  base?: IRRegister | undefined;
  offset: number;
  index?: IRRegister | undefined;
  scale: number;
  size?: number | undefined;
  typeInfo?: TypeInfo | undefined;
  constructor(
    base?: IRRegister | undefined,
    offset?: number,
    index?: IRRegister | undefined,
    scale?: number,
    size?: number | undefined,
    typeInfo?: TypeInfo | undefined,
  );
  toString(): string;
}
/** Base class for IR expressions (from ESIL or derived) */
export declare abstract class IRExpression {
  abstract toString(): string;
}
/** Constant expression */
export declare class ConstantExpression extends IRExpression {
  constant: IRConstant;
  constructor(constant: IRConstant);
  toString(): string;
}
/** Register expression */
export declare class RegisterExpression extends IRExpression {
  register: IRRegister;
  constructor(register: IRRegister);
  toString(): string;
}
/** Memory load expression */
export declare class MemoryExpression extends IRExpression {
  memref: IRMemoryRef;
  constructor(memref: IRMemoryRef);
  toString(): string;
}
/** Unary operation expression */
export declare class UnaryOpExpression extends IRExpression {
  op: string;
  operand: IRExpression;
  constructor(op: string, operand: IRExpression);
  toString(): string;
}
/** Binary operation expression */
export declare class BinaryOpExpression extends IRExpression {
  op: string;
  left: IRExpression;
  right: IRExpression;
  constructor(op: string, left: IRExpression, right: IRExpression);
  toString(): string;
}
/** Assignment expression (dst = src) */
export declare class AssignExpression extends IRExpression {
  dst: IROperand | IRExpression;
  src: IRExpression;
  constructor(dst: IROperand | IRExpression, src: IRExpression);
  toString(): string;
}
export declare class IRInstruction {
  addr: Addr;
  endAddr: Addr;
  opcode: IROpcode;
  operands: IROperand[];
  expr?: IRExpression | undefined;
  annotation?: string | undefined;
  readonly id: string;
  constructor(
    addr: Addr,
    endAddr: Addr,
    opcode: IROpcode,
    operands?: IROperand[],
    expr?: IRExpression | undefined,
    annotation?: string | undefined,
  );
  isReturn(): boolean;
  isCall(): boolean;
  isJump(): boolean;
  toString(): string;
}
export declare class IRBasicBlock {
  addr: Addr;
  instructions: IRInstruction[];
  successors: Set<IRBasicBlock>;
  predecessors: Set<IRBasicBlock>;
  endAddr: Addr;
  constructor(addr: Addr);
  addInstruction(inst: IRInstruction): void;
  addSuccessor(bb: IRBasicBlock): void;
  toString(): string;
}
export declare class IRFunction {
  name: string;
  addr: Addr;
  returnType?: TypeInfo | undefined;
  basicBlocks: Map<Addr, IRBasicBlock>;
  entryBlock: IRBasicBlock;
  exitBlocks: Set<IRBasicBlock>;
  locals: Array<{
    name: string;
    type: TypeInfo;
    addr?: Addr;
  }>;
  args: Array<{
    name: string;
    type: TypeInfo;
  }>;
  constructor(name: string, addr: Addr, returnType?: TypeInfo | undefined);
  createBlock(addr: Addr): IRBasicBlock;
  addInstruction(inst: IRInstruction, blockAddr: Addr): void;
  addEdge(from: Addr, to: Addr): void;
  toString(): string;
}
export interface IRVisitor {
  visitFunction?(fn: IRFunction): void;
  visitBlock?(bb: IRBasicBlock): void;
  visitInstruction?(inst: IRInstruction): void;
  visitExpression?(expr: IRExpression): void;
}
export declare function walkIR(fn: IRFunction, visitor: IRVisitor): void;
export declare namespace IRSerializer {
  /** Serialize an IRFunction to JSON for caching. */
  function serialize(fn: IRFunction): string;
  /** Deserialize JSON back into an IRFunction instance. */
  function deserialize(json: string): IRFunction;
}
