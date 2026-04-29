// Stub wrapper for external r2plugin module
// This file re-exports the native r2plugin for TS resolution
import { R2Pipe } from "./r2pipe.ts";
declare var r2: R2Pipe;

export default {
  unload: function (m: string, n: string) {
    r2.unload(m, n);
  },
  register: function (m: string, c: any) {
    r2.plugin(m, c);
  },
};
