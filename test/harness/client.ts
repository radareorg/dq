import { MetadataContext } from "../../src/r2/MetadataContext.ts";
import { Radare2Client } from "../../src/r2/Radare2Client.ts";
import type { Radare2Interface } from "../../src/r2/RadareInterface.ts";

/** Use a real client backed by empty metadata. Override only the facts under test. */
export function testClient(facts: Partial<Radare2Interface>): Radare2Client {
  const context = new MetadataContext({ cmd: () => "[]", fload: () => "" });
  return Object.assign(new Radare2Client(context), facts);
}
