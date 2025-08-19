export declare class Logger {
  private scope;
  constructor(scope?: string);
  private stamp;
  info(msg: string, ...args: any[]): void;
  warn(msg: string, ...args: any[]): void;
  error(msg: string, ...args: any[]): void;
}
