// src/utils/Logger.ts
// -----------------------------------------------------------------------------
// Simple logging utility with timestamp, level, and scope information
// -----------------------------------------------------------------------------

export class Logger {
  constructor(private scope: string = "core") {}
  debugMode: boolean = false;

  logLevel(level: "DEBUG" | "INFO" | "WARN" | "ERROR") {
    this.debugMode = level === "DEBUG";
  }

  private stamp(
    level: "DEBUG" | "INFO" | "WARN" | "ERROR",
    msg: string,
    ...args: any[]
  ): void {
    const ts = new Date().toISOString();
    const output = `[${ts}] ${level} [${this.scope}] ${msg}`;
    if (level === "ERROR") {
      console.error(output, ...args);
    } else if (level === "WARN") {
      console.error(output, ...args);
    } else if (level === "DEBUG") {
      // Only log debug messages when debug is enabled
      if (this.debugMode) {
        console.log(`\x1b[90m${output}\x1b[0m`, ...args); // Gray color
      }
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
