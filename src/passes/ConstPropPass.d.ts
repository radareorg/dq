import { OptimizationPass } from "./OptimizationPass";
import { IRFunction } from "../ir/IR";
export declare class ConstPropPass implements OptimizationPass {
  name: string;
  private log;
  apply(fn: IRFunction): void;
  /** Recursively fold constant subexpressions into single ConstantExpressions */
  private foldExpression;
  /** Recursively replace RegisterExpressions with known constants */
  private propagateConstants;
}
