import { AssignmentNode } from "../ast/HighLevelAST.ts";

// An assignment in a C condition retains the destination conversion
// and leaves the last result available on either branch.
export class TestAssignment extends AssignmentNode {
  override toString(): string {
    return "(" + this.target.toString() + " = " + this.value.toString() + ")";
  }
}
