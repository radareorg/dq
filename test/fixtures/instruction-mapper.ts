import type { ArchModel } from "../../src/arch/ArchUtils.ts";
import type { IRInstruction } from "../../src/ir/IR.ts";
import { CallArgRecovery } from "../../src/structurer/CallArgRecovery.ts";
import { ExprMapper } from "../../src/structurer/ExprMapper.ts";
import {
  InstructionMapper,
  type InstructionMapperContext,
} from "../../src/structurer/InstructionMapper.ts";
import { StackSlotNameMap } from "../../src/structurer/StackSlot.ts";

export function mapperFor(
  arch: ArchModel,
  currentInsts: IRInstruction[],
  { currentFunctionParams = [], ...blocks }: Pick<
    InstructionMapperContext,
    "instructionBlocks" | "basicBlocks" | "currentFunctionParams"
  > = {},
): InstructionMapper {
  const callArgRecovery = new CallArgRecovery(undefined, arch);
  const exprMapper = new ExprMapper({
    arch,
    currentInsts,
    currentFunctionParams,
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => callArgRecovery.getArgRegisters(),
  });
  return new InstructionMapper({
    currentInsts,
    callArgRecovery,
    exprMapper,
    currentFunctionParams,
    ...blocks,
  });
}
