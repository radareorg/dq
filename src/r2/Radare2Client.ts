// src/r2/Radare2Client.ts
// -----------------------------------------------------------------------------
// Wrapper around r2pipe to provide high-level methods for radare2 analysis
// Commands used:
//  • aaa       – analyze all
//  • aflj      – list functions (JSON)
//  • agfj      – function CFG (JSON)
//  • drpj      – register profile (JSON)
//  • afvj      – function variables/types (JSON)
//  • izj       – strings (JSON)
//  • CCj       – comments (JSON)
// -----------------------------------------------------------------------------

import * as r2pipe from '../r2pipe.js';
import { Logger } from '../utils/Logger';
import {
  Radare2Interface,
  FunctionInfo,
  FunctionCFG
} from './RadareInterface';

export class Radare2Client implements Radare2Interface {
  private r2!: any;
  private log = new Logger('r2');

  /** Open a binary (file path) in radare2. */
  async openBinary(path: string): Promise<void> {
    this.log.info(`Opening binary: ${path}`);
    this.r2 = r2pipe.r2; /* await new Promise<any>((resolve, reject) =>
      r2pipe.open(path, (err: any, r2: any) =>
        err ? reject(err) : resolve(r2)
      )
    );
   */
  }

  /** Run full analysis (`aaa`). */
  async analyzeAll(): Promise<void> {
    this.log.info('Running analysis: aaa');
    await this.cmd('aaa');
  }

  /** List all functions via `aflj` (JSON). */
  async getFunctions(): Promise<FunctionInfo[]> {
    this.log.info('Fetching functions: aflj');
    const list = await this.cmdJson('aflj');
    return (list || []).map((f: any) => ({
      name: f.name,
      addr: f.addr,
      size: f.size,
      callconv: f.callconv || f.callconv_name || 'unknown'
    }));
  }

  /**
   * Get a function's CFG via `agfj @ addr` (JSON).
   * Returns basic blocks with their ops and successors.
   */
  async getFunctionCFG(addr: number): Promise<FunctionCFG> {
    this.log.info(`Fetching CFG for function @0x${addr.toString(16)}: agfj`);
    const arr = await this.cmdJson(`agfj @ 0x${addr.toString(16)}`);
    if (!Array.isArray(arr) || arr.length === 0) {
      throw new Error(`No CFG data for function at 0x${addr.toString(16)}`);
    }
    const func = arr[0];
    return {
      blocks: (func.blocks || []).map((b: any) => ({
        addr: b.addr,
        ops: b.ops,
        succs: b.succs
      }))
    };
  }

  /** Fetch register profile (`drpj` JSON). */
  async getRegisterProfile(): Promise<any> {
    this.log.info('Fetching register profile: drpj');
    return this.cmdJson('drpj');
  }

  /** Fetch function variables & types (`afvj @ addr` JSON). */
  async getFunctionVars(addr: number): Promise<any> {
    this.log.info(`Fetching vars for function @0x${addr.toString(16)}: afvj`);
    return this.cmdJson(`afvj @ 0x${addr.toString(16)}`);
  }

  /** Fetch all strings (`izj` JSON). */
  async getStrings(): Promise<{ vaddr: number; string: string }[]> {
    this.log.info('Fetching strings: izj');
    return this.cmdJson('izj');
  }

  /** Fetch comments (`CCj` JSON). */
  async getComments(): Promise<{ addr: number; comment: string }[]> {
    this.log.info('Fetching comments: CCj');
    return this.cmdJson('CCj');
  }

  /** Execute a radare2 command, returning raw string output. */
  private async cmd(cmd: string): Promise<string> {
    return new Promise<string>(resolve => {
      this.r2.cmd(cmd, (res: string) => resolve(res));
    });
  }

  /** Execute a radare2 JSON command and parse the result. */
  private async cmdJson(cmd: string): Promise<any> {
    const out = await this.cmd(cmd);
    try {
      return JSON.parse(out);
    } catch (e) {
      this.log.error(`Failed to parse JSON from '${cmd}': ${e}`);
      return null;
    }
  }
}
