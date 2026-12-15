import type { NativeHandle, NativeModule } from "cfabric:native";
import { NativeModuleRegistry } from "cfabric:native";

export interface Spec extends NativeModule {
  cmd(session: NativeHandle, input: string): string;
  log(session: NativeHandle, text: string): void;
  decompile(session: NativeHandle, argument: string): boolean;
}

export default NativeModuleRegistry.getEnforcing<Spec>("r2dq_");
