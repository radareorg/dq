"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.newAsyncR2PipeFromSync = exports.R2PipeAsyncFromSync = void 0;
class R2PipeAsyncFromSync {
  constructor(r2p) {
    this.r2p = r2p;
  }
  /**
   * Run a command in the associated instance of radare2 and return the output as a string
   *
   * @param {string} command to be executed inside radare2.
   * @returns {string} The output of the command execution
   */
  async cmd(command) {
    return this.r2p.cmd(command);
  }
  async cmdAt(command, address) {
    return this.r2p.cmdAt(command, address);
  }
  async cmdj(cmd) {
    return this.r2p.cmdj(cmd);
  }
  async call(command) {
    return this.r2p.call(command);
  }
  async callj(cmd) {
    return this.r2p.cmdj(cmd);
  }
  async callAt(command, address) {
    return this.r2p.cmdAt(command, address);
  }
  async log(msg) {
    return this.r2p.log(msg);
  }
  async plugin(type, maker) {
    return this.r2p.plugin(type, maker);
  }
  async unload(type, name) {
    return this.r2p.unload(type, name);
  }
}
exports.R2PipeAsyncFromSync = R2PipeAsyncFromSync;
function newAsyncR2PipeFromSync(r2p) {
  const asyncR2Pipe = new R2PipeAsyncFromSync(r2p);
  return asyncR2Pipe;
}
exports.newAsyncR2PipeFromSync = newAsyncR2PipeFromSync;
