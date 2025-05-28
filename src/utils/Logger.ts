// src/utils/Logger.ts
// -----------------------------------------------------------------------------
// Simple logging utility with timestamp, level, and scope information
// -----------------------------------------------------------------------------

export class Logger {
  constructor(private scope: string = "core") {}

  private stamp(
    level: "INFO" | "WARN" | "ERROR",
    msg: string,
    ...args: any[]
  ): void {
    const ts = new Date().toISOString();
    const output = `[${ts}] ${level} [${this.scope}] ${msg}`;
    if (level === "ERROR") {
      console.error(output, ...args);
    } else if (level === "WARN") {
      console.warn(output, ...args);
    } else {
      console.log(output, ...args);
    }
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
