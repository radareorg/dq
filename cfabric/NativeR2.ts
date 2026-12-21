import type { NativeHandle, NativeModule } from "cfabric:native";
import { NativeModuleRegistry } from "cfabric:native";

export interface Spec extends NativeModule {
  functionName(session: NativeHandle): string;
  functionOrigin(session: NativeHandle): string;
  functionModule(session: NativeHandle): string;
  functionObject(session: NativeHandle): string;
  functionAttrs(session: NativeHandle): string;
  log(session: NativeHandle, text: string): void;
  decompile(session: NativeHandle, argument: string): boolean;
}

export default NativeModuleRegistry.getEnforcing<Spec>("r2dq_");
