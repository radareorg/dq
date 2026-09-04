// src/utils/Logger.ts
// -----------------------------------------------------------------------------
// Simple logging utility with timestamp, level, and scope information
// -----------------------------------------------------------------------------

export class Logger {
  constructor(private scope: string = "core") {}

  // Global log level control
  static level: "DEBUG" | "INFO" | "WARN" | "ERROR" = "INFO";
  static setLevel(level: string) {
    const up = level.toUpperCase();
    if (up === "DEBUG" || up === "INFO" || up === "WARN" || up === "ERROR") {
      Logger.level = up as any;
    }
  }

  /** True when debug output is enabled (REFLOW_DEBUG=debug). */
  debugEnabled(): boolean {
    return this.shouldLog("DEBUG");
  }

  private shouldLog(level: "DEBUG" | "INFO" | "WARN" | "ERROR"): boolean {
    const order = { DEBUG: 10, INFO: 20, WARN: 30, ERROR: 40 } as const;
    return order[level] >= order[Logger.level];
  }

  private stamp(
    level: "DEBUG" | "INFO" | "WARN" | "ERROR",
    msg: string,
    ...args: any[]
  ): void {
    if (!this.shouldLog(level)) return;
    const ts = new Date().toISOString();
    const output = `[${ts}] ${level} [${this.scope}] ${msg}`;
    if (level === "ERROR") {
      console.error(output, ...args);
    } else if (level === "WARN") {
      console.error(output, ...args);
    } else if (level === "DEBUG") {
      console.log(`\x1b[90m${output}\x1b[0m`, ...args); // Gray color
    } else {
      console.log(output, ...args);
    }
  }

  debug(msg: string, ...args: any[]): void {
    this.stamp("DEBUG", msg, ...args);
  }

  info(msg: string, ...args: any[]): void {
    this.stamp("INFO", msg, ...args);
  }

  warn(msg: string, ...args: any[]): void {
    this.stamp("WARN", msg, ...args);
  }

  error(msg: string, ...args: any[]): void {
    this.stamp("ERROR", msg, ...args);
  }
}
