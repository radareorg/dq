import type { NativeHandle, NativeModule } from "cfabric:native";
import { NativeModuleRegistry } from "cfabric:native";

export interface Spec extends NativeModule {
  callingConvention(session: NativeHandle): string;
  instructionCount(session: NativeHandle): number;
  instruction(session: NativeHandle, index: number): string;
}

export default NativeModuleRegistry.getEnforcing<Spec>("r2dq_");
