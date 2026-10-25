import {
  ArrayAccessExpr,
  AssignmentNode,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  MemExpr,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  childStatementLists,
  rewriteExpressions,
  variableReadNames,
  walkAst,
} from "../ast/AstTraversal.ts";
import { cloneAst } from "../ast/Clone.ts";
import { TypeInfo } from "../ir/IR.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import { constantByteAddress } from "../semantics/MemoryAddress.ts";

interface Pattern {
  key: string;
  base: string;
  origin: number;
}

/** Fold exact repeated statement groups whose only varying data are byte offsets. */
export class StridedMemoryLoopPass {
  constructor(private pointerBits: number) {}

  apply(fn: FunctionNode): void {
    const names = variableReadNames(fn.body);
    walkAst(fn.body, (node) => {
      if (node instanceof VariableDeclNode) names.add(node.name);
    });
    for (const parameter of fn.signature.parameters) names.add(parameter.name);
    this.rewrite(fn.body, names);
  }

  private pattern(statements: AstNode[]): Pattern | undefined {
    let base: string | undefined, origin: number | undefined, valid = true;
    const location = (node: ExprNode): string => {
      const address = constantByteAddress(node, this.pointerBits);
      if (!address) {
        valid = false;
        return "";
      }
      base ??= address.base.name;
      origin ??= address.offset;
      if (address.base.name !== base) valid = false;
      return `${address.base.name}:${address.offset - origin}`;
    };
    const key = (node: AstNode, top = false): string => {
      if (node instanceof MemExpr) {
        const bits = Number(node.typeInfo?.size);
        if (
          node.hardwareRegister || /volatile/.test(node.typeInfo?.name || "") ||
          ![8, 16, 32, 64].includes(bits)
        ) valid = false;
        return `mem${bits}:${node.typeInfo?.name}(${location(node.expr)})`;
      }
      if (node instanceof ConstExpr) {
        return `const:${node.typeInfo?.name}:${typeof node.value}:${
          Object.is(node.value, -0) ? "-0" : node.value
        }`;
      }
      if (node instanceof VarRefExpr) return `var:${node.name}`;
      if (node instanceof CastExpr) {
        return `cast:${node.toType.name}(${key(node.expr)})`;
      }
      if (node instanceof BinaryExpr) {
        return `binary:${node.op}(${key(node.left)},${key(node.right)})`;
      }
      if (node instanceof UnaryExpr) {
        return `unary:${node.op}(${key(node.operand)})`;
      }
      if (node instanceof AssignmentNode) {
        return `assign(${key(node.target)},${key(node.value)})`;
      }
      if (
        node instanceof VariableDeclNode && top && node.initializer &&
        !/\bconst\b/.test(node.typeDesc.name) &&
        /^(?:u?int\d+_t|int|unsigned int|float|double|bool)$|\*\s*$/.test(
          node.typeDesc.name,
        )
      ) return `assign(var:${node.name},${key(node.initializer)})`;
      if (node instanceof IfNode && !node.elseBlock) {
        return `if(${key(node.condition)},${
          node.thenBlock.statements.map((child) => key(child)).join(";")
        })`;
      }
      if (node instanceof ExprStmtNode) return key(node.expr);
      if (node instanceof CallExpr && !node.callee && !node.receiver) {
        const arguments_ = node.func === "memset" && node.args.length === 3
          ? [
            `address(${location(node.args[0])})`,
            ...node.args.slice(1).map((arg) => key(arg)),
          ]
          : node.args.map((arg) => key(arg));
        return `call:${node.func}:${node.targetAddr}(${arguments_.join(",")})`;
      }
      valid = false;
      return "";
    };
    const fingerprint = statements.map((statement) => key(statement, true))
      .join(";");
    return valid && base !== undefined && origin !== undefined
      ? { key: fingerprint, base, origin }
      : undefined;
  }

  private rewrite(block: BlockNode, names: Set<string>): void {
    for (const statement of block.statements) {
      for (const list of childStatementLists(statement)) {
        const nested = new BlockNode(statement.addrRange, list);
        this.rewrite(nested, names);
        list.splice(0, list.length, ...nested.statements);
      }
    }
    for (let start = 0; start < block.statements.length; start++) {
      let best:
        | { size: number; count: number; stride: number; origin: number }
        | undefined;
      for (
        let size = 1;
        size <= 4 && start + size * 3 <= block.statements.length;
        size++
      ) {
        const first = this.pattern(block.statements.slice(start, start + size));
        const second = this.pattern(
          block.statements.slice(start + size, start + size * 2),
        );
        if (
          !first || !second || first.key !== second.key ||
          first.base !== second.base
        ) continue;
        const stride = second.origin - first.origin;
        if (!stride || !Number.isSafeInteger(stride)) continue;
        let count = 2;
        while (start + (count + 1) * size <= block.statements.length) {
          const next = this.pattern(
            block.statements.slice(
              start + count * size,
              start + (count + 1) * size,
            ),
          );
          if (
            !next || next.key !== first.key || next.base !== first.base ||
            next.origin !== first.origin + count * stride
          ) break;
          count++;
        }
        if (count >= 3 && (!best || size * count > best.size * best.count)) {
          best = { size, count, stride, origin: first.origin };
        }
      }
      if (!best) continue;
      let index = "index";
      for (let suffix = 1; names.has(index); suffix++) index = `index${suffix}`;
      names.add(index);
      const original = block.statements.slice(
        start,
        start + best.size * best.count,
      );
      const range: [number, number] = [
        original[0].addrRange[0],
        original[original.length - 1].addrRange[1],
      ];
      const template = original.slice(0, best.size).map((node) =>
        cloneAst(node)
      );
      const hoisted: AstNode[] = [];
      const dynamicOffset = (offset: number, scale: number): ExprNode => {
        const counter = new VarRefExpr(range, index);
        const wide =
          Math.abs(best!.stride / scale * (best!.count - 1)) > 0x7fffffff;
        const step = new BinaryExpr(
          range,
          BinaryOperator.Mul,
          wide
            ? new CastExpr(range, TypeInfo.integer(64) as any, counter)
            : counter,
          new ConstExpr(range, best!.stride / scale),
        );
        return offset
          ? new BinaryExpr(
            range,
            BinaryOperator.Add,
            new ConstExpr(range, offset / scale),
            step,
          )
          : step;
      };
      let complete = true;
      const statements = template.map((node) => {
        if (node instanceof VariableDeclNode && node.initializer) {
          hoisted.push(
            new VariableDeclNode(node.addrRange, node.name, node.typeDesc),
          );
          node = new AssignmentNode(
            node.addrRange,
            new VarRefExpr(node.addrRange, node.name, node.typeDesc),
            node.initializer,
          );
        }
        return rewriteExpressions(node, (expression) => {
          if (expression instanceof MemExpr) {
            const address = constantByteAddress(
              expression.expr,
              this.pointerBits,
            );
            const bytes = Number(expression.typeInfo?.size) / 8;
            if (!address || address.offset % bytes || best!.stride % bytes) {
              complete = false;
              return expression;
            }
            const type = expression.typeInfo ??
              TypeInfo.integer(bytes * 8, false);
            const pointer = new TypeInfo(
              `${type.name} *`,
              this.pointerBits,
              true,
              false,
              undefined,
              type as any,
            );
            return new ArrayAccessExpr(
              expression.addrRange,
              new CastExpr(expression.addrRange, pointer as any, address.base),
              dynamicOffset(address.offset, bytes),
              type,
            );
          }
          if (
            expression instanceof CallExpr && expression.func === "memset" &&
            expression.args.length === 3
          ) {
            const address = constantByteAddress(
              expression.args[0],
              this.pointerBits,
            );
            if (!address) {
              complete = false;
              return expression;
            }
            const pointer = new TypeInfo(
              "uint8_t *",
              this.pointerBits,
              true,
              false,
              undefined,
              TypeInfo.integer(8, false),
            );
            expression.args[0] = new UnaryExpr(
              expression.addrRange,
              UnaryOperator.AddressOf,
              new ArrayAccessExpr(
                expression.addrRange,
                new CastExpr(
                  expression.addrRange,
                  pointer as any,
                  address.base,
                ),
                dynamicOffset(address.offset, 1),
              ),
            );
          }
          return expression;
        });
      });
      if (!complete) continue;
      const loop = new LoopNode(
        range,
        LoopType.For,
        new VariableDeclNode(
          range,
          index,
          TypeInfo.integer(32) as any,
          new ConstExpr(range, 0),
        ),
        new BinaryExpr(
          range,
          BinaryOperator.Lt,
          new VarRefExpr(range, index),
          new ConstExpr(range, best.count),
        ),
        new AssignmentNode(
          range,
          new VarRefExpr(range, index),
          new BinaryExpr(
            range,
            BinaryOperator.Add,
            new VarRefExpr(range, index),
            new ConstExpr(range, 1),
          ),
        ),
        new BlockNode(range, statements),
      );
      block.statements.splice(start, original.length, ...hoisted, loop);
      start += hoisted.length;
    }
  }
}
