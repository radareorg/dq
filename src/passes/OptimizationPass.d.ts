import { IRFunction } from "../ir/IR";
/**
 * An optimization or analysis pass that can be applied to an IRFunction.
 * Implementations should mutate the provided IRFunction directly.
 */
export interface OptimizationPass {
  /**
   * Unique name of the pass for logging and ordering.
   */
  readonly name: string;
  /**
   * Apply this pass to the given IRFunction, modifying it in-place.
   * @param fn  The IRFunction to optimize or analyze.
   */
  apply(fn: IRFunction): void;
}
