import { R2Pipe } from "src/r2pipe";

declare global {
  /**
   * Global console object with defined methods
   */
  interface Console {
    log(message?: any, ...optionalParams: any[]): void;
    error(message?: any, ...optionalParams: any[]): void;
  }

  var console: Console;
  var r2: R2Pipe;
}

// This export is needed to ensure this file is treated as a module
export {};
