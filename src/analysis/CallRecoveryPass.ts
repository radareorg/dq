import {
  CallSiteAnalyzer,
  type CallSiteAnalyzerContext,
} from "./CallSiteAnalyzer.ts";
import type { CallSiteFact } from "../structurer/CallSiteFact.ts";

export class CallRecoveryPass {
  analyze(ctx: CallSiteAnalyzerContext): Map<number, CallSiteFact> {
    return new CallSiteAnalyzer(ctx).analyze();
  }
}
