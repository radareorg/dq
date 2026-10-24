# Metadata ownership

`MetadataContext` owns metadata for one radare2 pipe/session. Clients can share
it explicitly through the in-process API:

```ts
import { MetadataContext, Radare2Client } from "../src/api/index.ts";

const context = new MetadataContext(pipe);
const client = new Radare2Client(context);
const peer = new Radare2Client(context);
```

The context shares fixed JSON tables and derived facts: register profiles,
signatures, variables, symbols, strings, sections, relocations, exception
ownership, comments, types, calling conventions, and parsed struct layouts.
Returned metadata is read-only by contract. Each consumer builds its own mutable
`ArchModel`, so applying a function's calling convention does not modify the
shared register profile or another function's architecture model.

Named C type sizes belong to this context. Use `client.parseCType(text)` for
session-aware parsing, or pass an explicit size map as the second argument to
`typeInfoFromCType(text, sizes)`. The standalone parser has no process-global
type database; names outside its built-in scalars remain opaque without a map.

## Freshness

Every `Decompiler.decompileAt`, `decompileMany`, `decompileAll`, and standalone
`decompileFunction` invocation starts a fresh metadata interval. Functions in
one selection share that interval. Separate commands do **not** reuse metadata
automatically yet: arbitrary host edits cannot be detected reliably until host
revision stamps are available. A client remains bound to the pipe passed to its
context, even if the global `r2` variable later changes.

`client.cmd(command)` invalidates shared metadata after executing a raw host
command, including on failure. Internal `aaa`, `aft` and `avrr` mutations and
metadata export use this path. Extension hooks and custom renderer callbacks
refresh the context before and after execution, including when they throw.

If code edits the host directly through `pipe.cmd(...)` and then queries a
client within the same callback or invocation, call `context.invalidate()` (or
`client.invalidateMetadata()`) after the edit. Unknown direct host edits within
a callback cannot be intercepted by the metadata context. Reusing a context
outside the engine requires explicit `context.beginInvocation()` at each new
operation, or invalidation whenever the host changes.

Invalidation drops positive answers, negative answers, transport snapshots,
indexes and type/layout facts together. CFGs, instruction reads, raw bytes, IR,
ASTs and renderer state are not retained by this context.

## Function selection

Individual targets use `afij` instead of enumerating the binary's entire
function list. An exact entry wins over another containing function; otherwise
radare2's block-ownership result determines containment, including functions
with disconnected blocks and gaps. Explicit target lists are fully resolved
before any body is lifted, retain their requested order and deduplicate by
canonical entry. `pdql` without targets still uses `aflj` once. Legacy API
adapters that lack `getFunctionAt` retain the enumeration-based fallback.
