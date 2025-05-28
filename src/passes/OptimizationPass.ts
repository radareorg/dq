// src/passes/OptimizationPass.ts
// -----------------------------------------------------------------------------
// Interface for optimization/analysis passes over the IR.
// Each pass operates on a single IRFunction, transforming it in-place.
// Passes can be composed in a pipeline to perform successive optimizations.
// -----------------------------------------------------------------------------

import { IRFunction } from '../ir/IR.js';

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
