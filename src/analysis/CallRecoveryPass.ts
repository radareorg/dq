import {
  CallSiteAnalyzer,
  type CallSiteAnalyzerContext,
} from "./CallSiteAnalyzer.js";
import type { CallSiteFact } from "../structurer/CallSiteFact.js";

export class CallRecoveryPass {
  analyze(ctx: CallSiteAnalyzerContext): Map<number, CallSiteFact> {
    return new CallSiteAnalyzer(ctx).analyze();
  }
}
