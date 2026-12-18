// Swift 5 symbol demangler (`$s` / `_$s` manglings).
//
// radare2's built-in Swift demangler mis-decodes word substitutions
// (`02isB0` is `isNight`, not `is`), drops argument labels and leaks
// specialization suffixes (`Tf4nd_n`) into names, and `swift-demangle` is not
// available inside the plugin runtime. This is a node-stack demangler that
// follows the structure of swift/lib/Demangling/Demangler.cpp for the
// constructs that compiled apps actually contain, and renders the result in
// the `swift demangle --simplified` spelling. Anything it does not model
// yields undefined so callers keep their previous name.

export interface SwiftNode {
  kind: string;
  text?: string;
  index?: number;
  children: SwiftNode[];
}

/** Structured view of a demangled function-like symbol. */
export interface SwiftSymbolInfo {
  /** Entity path with module: ["Digues", "NightRule", "isNight"]. */
  path: string[];
  /** Nominal type that owns the entity ("Digues.NightRule"), if any. */
  owner?: string;
  /** Kind of the owner: Class, Structure, Enum, Protocol, ... */
  ownerKind?: string;
  /** Entity kind: function, getter, setter, init, closure, ... */
  kind: string;
  /** Source argument labels; undefined entries are unlabeled (`_`). */
  labels: (string | undefined)[];
  /** Parameter types in simplified Swift spelling. */
  params: string[];
  /** Qualified identities of direct nominal parameters, before simplification. */
  paramNominals?: ({ kind: string; name: string } | undefined)[];
  resultNominal?: { kind: string; name: string };
  /** Result type in simplified Swift spelling (`()` for Void). */
  result?: string;
  isStatic: boolean;
  isAsync: boolean;
  throws: boolean;
  /** Fully qualified nominal error from a typed throws annotation. */
  throwsType?: string;
  /** Thunk/specialization wrappers around the entity, outermost first. */
  wrappers: string[];
  /**
   * Machine parameters of this symbol, in source order, after function
   * signature specialization removed dead arguments. Shorter than params
   * when a specialization rewrote an argument (only the prefix is known).
   */
  abiParams: number[];
  /** Full simplified demangling, as `swift demangle --simplified` prints. */
  text: string;
}

const MAX_SYMBOL = 4096;
const MAX_NODES = 20000;

class Failure extends Error {}

function node(kind: string, children: SwiftNode[] = [], text?: string) {
  const n: SwiftNode = { kind, children };
  if (text !== undefined) n.text = text;
  return n;
}

const STD_TYPES: Record<string, [string, string]> = {
  A: ["Structure", "AutoreleasingUnsafeMutablePointer"],
  a: ["Structure", "Array"],
  B: ["Protocol", "BinaryFloatingPoint"],
  b: ["Structure", "Bool"],
  c: ["Structure", "UnicodeScalar"],
  D: ["Structure", "Dictionary"],
  d: ["Structure", "Double"],
  E: ["Protocol", "Encodable"],
  e: ["Protocol", "Decodable"],
  F: ["Protocol", "FloatingPoint"],
  f: ["Structure", "Float"],
  G: ["Protocol", "RandomNumberGenerator"],
  H: ["Protocol", "Hashable"],
  h: ["Structure", "Set"],
  I: ["Structure", "DefaultIndices"],
  i: ["Structure", "Int"],
  J: ["Structure", "Character"],
  j: ["Protocol", "Numeric"],
  K: ["Protocol", "BidirectionalCollection"],
  k: ["Protocol", "RandomAccessCollection"],
  L: ["Protocol", "Comparable"],
  l: ["Protocol", "Collection"],
  M: ["Protocol", "MutableCollection"],
  m: ["Protocol", "RangeReplaceableCollection"],
  N: ["Structure", "ClosedRange"],
  n: ["Structure", "Range"],
  O: ["Structure", "ObjectIdentifier"],
  P: ["Structure", "UnsafePointer"],
  p: ["Structure", "UnsafeMutablePointer"],
  Q: ["Protocol", "Equatable"],
  q: ["Enum", "Optional"],
  R: ["Structure", "UnsafeBufferPointer"],
  r: ["Structure", "UnsafeMutableBufferPointer"],
  S: ["Structure", "String"],
  s: ["Structure", "Substring"],
  T: ["Protocol", "Sequence"],
  t: ["Protocol", "IteratorProtocol"],
  U: ["Protocol", "UnsignedInteger"],
  u: ["Structure", "UInt"],
  V: ["Structure", "UnsafeRawPointer"],
  v: ["Structure", "UnsafeMutableRawPointer"],
  W: ["Structure", "UnsafeRawBufferPointer"],
  w: ["Structure", "UnsafeMutableRawBufferPointer"],
  X: ["Protocol", "RangeExpression"],
  x: ["Protocol", "Strideable"],
  Y: ["Protocol", "RawRepresentable"],
  y: ["Protocol", "StringProtocol"],
  Z: ["Protocol", "SignedInteger"],
  z: ["Protocol", "BinaryInteger"],
};

const CONCURRENCY_TYPES: Record<string, [string, string]> = {
  A: ["Protocol", "Actor"],
  C: ["Structure", "CheckedContinuation"],
  c: ["Structure", "UnsafeContinuation"],
  E: ["Structure", "CancellationError"],
  e: ["Structure", "UnownedSerialExecutor"],
  F: ["Protocol", "Executor"],
  f: ["Protocol", "SerialExecutor"],
  G: ["Structure", "TaskGroup"],
  g: ["Structure", "ThrowingTaskGroup"],
  h: ["Protocol", "TaskExecutor"],
  I: ["Protocol", "AsyncIteratorProtocol"],
  i: ["Protocol", "AsyncSequence"],
  J: ["Structure", "UnownedJob"],
  M: ["Class", "MainActor"],
  P: ["Structure", "TaskPriority"],
  S: ["Structure", "AsyncStream"],
  s: ["Structure", "AsyncThrowingStream"],
  T: ["Structure", "Task"],
  t: ["Structure", "UnsafeCurrentTask"],
};

const NOMINAL_KINDS = new Set([
  "Structure",
  "Class",
  "Enum",
  "Protocol",
  "TypeAlias",
  "OtherNominalType",
]);

const CONTEXT_KINDS = new Set([
  ...NOMINAL_KINDS,
  "Module",
  "Extension",
  "Function",
  "Variable",
  "Subscript",
  "Accessor",
  "Constructor",
  "Allocator",
  "Destructor",
  "Deallocator",
  "IVarInitializer",
  "IVarDestroyer",
  "ExplicitClosure",
  "ImplicitClosure",
  "DefaultArgumentInitializer",
  "Initializer",
  "PropertyWrapperBackingInitializer",
  "Static",
  "AnonymousContext",
  "Macro",
]);

const DECL_NAME_KINDS = new Set([
  "Identifier",
  "LocalDeclName",
  "PrivateDeclName",
  "RelatedEntityDeclName",
  "PrefixOperator",
  "PostfixOperator",
  "InfixOperator",
]);

const ACCESSORS: Record<string, string> = {
  m: "materializeForSet",
  s: "setter",
  g: "getter",
  G: "getter",
  w: "willset",
  W: "didset",
  r: "read",
  M: "modify",
  i: "init",
  x: "read",
  y: "modify",
};

const OPERATOR_CHARS: Record<string, string> = {
  a: "&",
  c: "@",
  d: "/",
  e: "=",
  g: ">",
  l: "<",
  m: "*",
  n: "!",
  o: "|",
  p: "+",
  q: "?",
  r: "%",
  s: "-",
  t: "~",
  x: "^",
  z: ".",
};

const VALUE_WITNESSES: Record<string, string> = {
  al: "allocateBuffer",
  ca: "assignWithCopy",
  ta: "assignWithTake",
  de: "deallocateBuffer",
  xx: "destroy",
  XX: "destroyBuffer",
  Xx: "destroyArray",
  CP: "initializeBufferWithCopyOfBuffer",
  Cp: "initializeBufferWithCopy",
  cp: "initializeWithCopy",
  Tk: "initializeBufferWithTake",
  tk: "initializeWithTake",
  pr: "projectBuffer",
  xs: "storeExtraInhabitant",
  xg: "getExtraInhabitantIndex",
  ug: "getEnumTag",
  up: "destructiveProjectEnumData",
  ui: "destructiveInjectEnumTag",
  et: "getEnumTagSinglePayload",
  st: "storeEnumTagSinglePayload",
  CF: "initializeBufferWithCopyOfBuffer",
};

class Demangler {
  private pos = 0;
  private stack: SwiftNode[] = [];
  private substitutions: SwiftNode[] = [];
  private words: string[] = [];
  private nodes = 0;

  constructor(private text: string) {}

  run(): SwiftNode[] {
    while (this.pos < this.text.length) {
      const n = this.operator();
      if (!n) throw new Failure();
      this.push(n);
    }
    return this.stack;
  }

  // -- cursor helpers --------------------------------------------------------

  private peek(): string {
    return this.text[this.pos] ?? "";
  }

  private next(): string {
    if (this.pos >= this.text.length) throw new Failure();
    return this.text[this.pos++];
  }

  private nextIf(s: string): boolean {
    if (this.text.startsWith(s, this.pos)) {
      this.pos += s.length;
      return true;
    }
    return false;
  }

  private natural(): number {
    const start = this.pos;
    while (isDigit(this.peek())) this.pos++;
    if (start === this.pos) return -1;
    const value = Number(this.text.slice(start, this.pos));
    if (!Number.isSafeInteger(value)) throw new Failure();
    return value;
  }

  private index(): number {
    if (this.nextIf("_")) return 0;
    if (isDigit(this.peek())) {
      const n = this.natural();
      if (this.nextIf("_")) return n + 1;
    }
    throw new Failure();
  }

  private mk(kind: string, children: SwiftNode[] = [], text?: string) {
    if (++this.nodes > MAX_NODES) throw new Failure();
    return node(kind, children, text);
  }

  private type(child: SwiftNode): SwiftNode {
    return this.mk("Type", [child]);
  }

  // -- stack helpers ---------------------------------------------------------

  private push(n: SwiftNode): void {
    this.stack.push(n);
  }

  private pop(match?: string | ((k: string) => boolean)): SwiftNode | undefined {
    const top = this.stack.at(-1);
    if (!top) return undefined;
    if (match !== undefined) {
      const ok = typeof match === "string" ? top.kind === match : match(top.kind);
      if (!ok) return undefined;
    }
    return this.stack.pop();
  }

  private must(n: SwiftNode | undefined): SwiftNode {
    if (!n) throw new Failure();
    return n;
  }

  private popType(): SwiftNode {
    return this.must(this.pop("Type"));
  }

  private popDeclName(): SwiftNode {
    return this.must(this.pop((k) => DECL_NAME_KINDS.has(k)));
  }

  private popModule(): SwiftNode | undefined {
    const top = this.stack.at(-1);
    if (top?.kind === "Identifier") {
      this.stack.pop();
      return this.mk("Module", [], top.text);
    }
    return this.pop("Module");
  }

  private popContext(): SwiftNode {
    const mod = this.popModule();
    if (mod) return mod;
    const ty = this.pop("Type");
    if (ty) {
      if (ty.children.length !== 1) throw new Failure();
      return ty.children[0];
    }
    return this.must(this.pop((k) => CONTEXT_KINDS.has(k)));
  }

  private popEntity(): SwiftNode {
    return this.must(
      this.pop((k) => k === "Type" || CONTEXT_KINDS.has(k)),
    );
  }

  private addSubstitution(n: SwiftNode): void {
    this.substitutions.push(n);
  }

  // -- operators -------------------------------------------------------------

  private operator(): SwiftNode | undefined {
    const c = this.next();
    switch (c) {
      case "A":
        return this.multiSubstitutions();
      case "B":
        return this.builtinType();
      case "C":
        return this.anyGenericType("Class");
      case "D":
        return this.mk("TypeMangling", [this.popType()]);
      case "E":
        return this.extensionContext();
      case "F":
        return this.plainFunction();
      case "G":
        return this.boundGenericType();
      case "H":
        return this.conformanceOperator();
      case "g": {
        const index = this.index();
        const conf = this.popAnyConformance();
        const n = this.mk("RetroactiveConformance", [conf]);
        n.index = index;
        return n;
      }
      case "I":
        return this.implFunctionType();
      case "K":
        return this.mk("ThrowsAnnotation");
      case "L":
        return this.localIdentifier();
      case "M":
        return this.metatypeOrMetadata();
      case "N":
        return this.mk("TypeMetadata", [this.popType()]);
      case "O":
        return this.anyGenericType("Enum");
      case "P":
        return this.anyGenericType("Protocol");
      case "Q":
        return this.archetype();
      case "R":
        return this.genericRequirement();
      case "S":
        return this.standardSubstitution();
      case "T":
        return this.thunkOrSpecialization();
      case "V":
        return this.anyGenericType("Structure");
      case "W":
        return this.witness();
      case "X":
        return this.specialType();
      case "Y":
        return this.typeAnnotation();
      case "Z": {
        const entity = this.popEntity();
        return this.mk("Static", [entity]);
      }
      case "a":
        return this.anyGenericType("TypeAlias");
      case "c":
        return this.functionType("FunctionType");
      case "d":
        return this.mk("VariadicMarker");
      case "f":
        return this.functionEntity();
      case "h":
        return this.type(this.mk("Shared", [this.popType()]));
      case "i":
        return this.subscript();
      case "l":
        return this.genericSignature(false);
      case "m":
        return this.type(this.mk("Metatype", [this.popType()]));
      case "n":
        return this.type(this.mk("Owned", [this.popType()]));
      case "o":
        return this.operatorIdentifier();
      case "p":
        return this.protocolListType();
      case "q":
        return this.type(this.genericParamIndex());
      case "r":
        return this.genericSignature(true);
      case "s":
        return this.mk("Module", [], "Swift");
      case "t":
        return this.tuple();
      case "u":
        return this.genericType();
      case "v":
        return this.variable();
      case "x":
        return this.type(this.mk("DependentGenericParamType", [], "A"));
      case "y":
        return this.mk("EmptyList");
      case "z":
        return this.type(this.mk("InOut", [this.popType()]));
      case "_":
        return this.mk("FirstElementMarker");
      case ".":
        // `.resume.0` style linker suffixes: keep everything as one suffix.
        this.pos = this.text.length;
        return this.mk("Suffix", [], "");
      default:
        if (isDigit(c)) {
          this.pos--;
          return this.identifier();
        }
        return undefined;
    }
  }

  private identifier(): SwiftNode {
    let hasWordSubsts = false;
    let isPunycoded = false;
    if (this.peek() === "0") {
      this.pos++;
      if (this.peek() === "0") {
        this.pos++;
        isPunycoded = true;
      } else {
        hasWordSubsts = true;
      }
    }
    let ident = "";
    do {
      while (hasWordSubsts && isLetter(this.peek())) {
        const c = this.next();
        let idx: number;
        if (isLower(c)) idx = c.charCodeAt(0) - 97;
        else {
          idx = c.charCodeAt(0) - 65;
          hasWordSubsts = false;
        }
        if (idx >= this.words.length) throw new Failure();
        ident += this.words[idx];
      }
      if (this.nextIf("0")) break;
      const count = this.natural();
      if (count <= 0) throw new Failure();
      if (isPunycoded) this.nextIf("_");
      if (this.pos + count > this.text.length) throw new Failure();
      const slice = this.text.slice(this.pos, this.pos + count);
      this.pos += count;
      if (isPunycoded) {
        ident += decodePunycode(slice);
      } else {
        ident += slice;
        let start = -1;
        for (let i = 0; i <= slice.length; i++) {
          const ch = i < slice.length ? slice[i] : "";
          if (start >= 0 && isWordEnd(ch, slice[i - 1])) {
            if (i - start >= 2 && this.words.length < 26) {
              this.words.push(slice.slice(start, i));
            }
            start = -1;
          }
          if (start < 0 && isWordStart(ch)) start = i;
        }
      }
    } while (hasWordSubsts);
    if (!ident) throw new Failure();
    const n = this.mk("Identifier", [], ident);
    this.addSubstitution(n);
    return n;
  }

  private operatorIdentifier(): SwiftNode {
    const ident = this.must(this.pop("Identifier"));
    const op = [...(ident.text ?? "")].map((ch) => OPERATOR_CHARS[ch] ?? ch)
      .join("");
    switch (this.next()) {
      case "i":
        return this.mk("InfixOperator", [], op);
      case "p":
        return this.mk("PrefixOperator", [], op);
      case "P":
        return this.mk("PostfixOperator", [], op);
      default:
        throw new Failure();
    }
  }

  private localIdentifier(): SwiftNode {
    if (this.nextIf("L")) {
      const discriminator = this.must(this.pop("Identifier"));
      const name = this.popDeclName();
      return this.mk("PrivateDeclName", [discriminator, name]);
    }
    if (this.nextIf("l")) {
      const discriminator = this.must(this.pop("Identifier"));
      return this.mk("PrivateDeclName", [discriminator]);
    }
    const p = this.peek();
    if ((p >= "a" && p <= "j") || (p >= "A" && p <= "J")) {
      this.pos++;
      const name = this.must(this.pop("Identifier"));
      return this.mk("RelatedEntityDeclName", [name], p);
    }
    const discriminator = this.index();
    const name = this.popDeclName();
    const n = this.mk("LocalDeclName", [name]);
    n.index = discriminator;
    return n;
  }

  private multiSubstitutions(): SwiftNode {
    let repeat = -1;
    for (;;) {
      const c = this.next();
      if (isLower(c)) {
        const n = this.substitution(repeat, c.charCodeAt(0) - 97);
        this.push(n);
        repeat = -1;
        continue;
      }
      if (isUpper(c)) return this.substitution(repeat, c.charCodeAt(0) - 65);
      if (c === "_") {
        const idx = repeat + 27;
        return this.must(this.substitutions[idx]);
      }
      this.pos--;
      repeat = this.natural();
      if (repeat < 0) throw new Failure();
    }
  }

  private substitution(repeat: number, idx: number): SwiftNode {
    const n = this.must(this.substitutions[idx]);
    while (repeat-- > 1) this.push(n);
    return n;
  }

  private standardSubstitution(): SwiftNode {
    const c = this.next();
    if (c === "o") return this.mk("Module", [], "__C");
    if (c === "C") return this.mk("Module", [], "__C_Synthesized");
    if (c === "g") {
      const opt = this.type(
        this.mk("BoundGenericEnum", [
          this.swiftType("Enum", "Optional"),
          this.mk("TypeList", [this.popType()]),
        ]),
      );
      this.addSubstitution(opt);
      return opt;
    }
    this.pos--;
    const repeat = this.natural();
    const second = this.nextIf("c");
    const kc = this.next();
    const entry = second ? CONCURRENCY_TYPES[kc] : STD_TYPES[kc];
    if (!entry) throw new Failure();
    const n = this.swiftType(entry[0], entry[1]);
    for (let i = repeat; i > 1; i--) this.push(n);
    return n;
  }

  private swiftType(kind: string, name: string): SwiftNode {
    return this.type(
      this.mk(kind, [
        this.mk("Module", [], "Swift"),
        this.mk("Identifier", [], name),
      ]),
    );
  }

  private builtinType(): SwiftNode {
    const c = this.next();
    const names: Record<string, string> = {
      b: "Builtin.BridgeObject",
      B: "Builtin.UnsafeValueBuffer",
      e: "Builtin.Executor",
      D: "Builtin.DefaultActorStorage",
      d: "Builtin.NonDefaultDistributedActorStorage",
      j: "Builtin.Job",
      J: "Builtin.Job",
      o: "Builtin.NativeObject",
      O: "Builtin.UnknownObject",
      p: "Builtin.RawPointer",
      P: "Builtin.PackIndex",
      t: "Builtin.SILToken",
      T: "Builtin.ImplicitActor",
      w: "Builtin.Word",
      c: "Builtin.RawUnsafeContinuation",
    };
    if (names[c]) return this.type(this.mk("BuiltinTypeName", [], names[c]));
    if (c === "f" || c === "i") {
      const bits = this.natural();
      if (bits <= 0 || !this.nextIf("_")) throw new Failure();
      return this.type(
        this.mk(
          "BuiltinTypeName",
          [],
          `Builtin.${c === "f" ? "FPIEEE" : "Int"}${bits}`,
        ),
      );
    }
    if (c === "I") {
      return this.type(this.mk("BuiltinTypeName", [], "Builtin.IntLiteral"));
    }
    if (c === "v") {
      const count = this.natural();
      if (count <= 0 || !this.nextIf("_")) throw new Failure();
      const elt = this.popType();
      return this.type(
        this.mk("BuiltinTypeName", [], `Builtin.Vec${count}x${render(elt)}`),
      );
    }
    throw new Failure();
  }

  private anyGenericType(kind: string): SwiftNode {
    const name = this.popDeclName();
    const ctx = this.popContext();
    const n = this.type(this.mk(kind, [ctx, name]));
    this.addSubstitution(n);
    return n;
  }

  private extensionContext(): SwiftNode {
    const sig = this.pop("DependentGenericSignature");
    const module = this.must(this.popModule());
    const ty = this.popType();
    const ext = this.mk("Extension", [module, ty.children[0]]);
    if (sig) ext.children.push(sig);
    return ext;
  }

  private boundGenericType(): SwiftNode {
    const lists = this.popBoundGenerics();
    const nominal = this.popType();
    const base = nominal.children[0];
    if (!base) throw new Failure();
    // Lists are innermost-first; nested generic parents carry the rest.
    const args = lists[0];
    const kind = base.kind === "Class"
      ? "BoundGenericClass"
      : base.kind === "Enum"
      ? "BoundGenericEnum"
      : base.kind === "Structure"
      ? "BoundGenericStructure"
      : base.kind === "TypeAlias"
      ? "BoundGenericTypeAlias"
      : base.kind === "Protocol"
      ? "BoundGenericProtocol"
      : "BoundGenericOtherNominalType";
    const n = this.type(this.mk(kind, [nominal, args]));
    this.addSubstitution(n);
    return n;
  }

  private popTuple(): SwiftNode {
    const tuple = this.mk("Tuple");
    if (!this.pop("EmptyList")) {
      let first = false;
      do {
        first = !!this.pop("FirstElementMarker");
        const elt = this.mk("TupleElement");
        if (this.pop("VariadicMarker")) elt.children.push(this.mk("Variadic"));
        const label = this.pop("Identifier");
        if (label) elt.children.push(this.mk("TupleElementName", [], label.text));
        elt.children.push(this.popType());
        tuple.children.push(elt);
      } while (!first);
      tuple.children.reverse();
    }
    return this.type(tuple);
  }

  private tuple(): SwiftNode {
    return this.popTuple();
  }

  private popTypeList(): SwiftNode {
    const list = this.mk("TypeList");
    if (!this.pop("EmptyList")) {
      let first = false;
      do {
        first = !!this.pop("FirstElementMarker");
        list.children.push(this.popType());
      } while (!first);
      list.children.reverse();
    }
    return list;
  }

  private popProtocol(): SwiftNode {
    const ty = this.pop("Type");
    if (ty) {
      if (ty.children[0]?.kind !== "Protocol") throw new Failure();
      return ty;
    }
    const name = this.popDeclName();
    const ctx = this.popContext();
    return this.type(this.mk("Protocol", [ctx, name]));
  }

  private protocolListType(): SwiftNode {
    const list = this.mk("TypeList");
    if (!this.pop("EmptyList")) {
      let first = false;
      do {
        first = !!this.pop("FirstElementMarker");
        list.children.push(this.popProtocol());
      } while (!first);
      list.children.reverse();
    }
    return this.type(this.mk("ProtocolList", [list]));
  }

  private popFunctionParams(kind: string): SwiftNode {
    const params = this.pop("EmptyList")
      ? this.type(this.mk("Tuple"))
      : this.popType();
    return this.mk(kind, [params]);
  }

  private functionType(kind: string): SwiftNode {
    const fn = this.mk(kind);
    const annotations: SwiftNode[] = [];
    for (
      const k of [
        "GlobalActorFunctionType",
        "IsolatedAnyFunctionType",
        "NonIsolatedCallerFunctionType",
        "SendingResultFunctionType",
        "DifferentiableFunctionType",
        "ThrowsAnnotation",
        "TypedThrowsAnnotation",
        "ConcurrentFunctionType",
        "AsyncAnnotation",
      ]
    ) {
      const a = this.pop(k);
      if (a) annotations.push(a);
    }
    fn.children.push(...annotations);
    fn.children.push(this.popFunctionParams("ArgumentTuple"));
    fn.children.push(this.popFunctionParams("ReturnType"));
    return this.type(fn);
  }

  private functionTypeOf(type: SwiftNode | undefined): SwiftNode | undefined {
    let fn = type?.children[0];
    if (fn?.kind === "DependentGenericType") fn = fn.children[1]?.children[0];
    return fn && (fn.kind === "FunctionType" || fn.kind === "NoEscapeFunctionType")
      ? fn
      : undefined;
  }

  private popFunctionParamLabels(type: SwiftNode | undefined): SwiftNode | undefined {
    if (this.pop("EmptyList")) return this.mk("LabelList");
    const fn = this.functionTypeOf(type);
    if (!fn) return undefined;
    const args = fn.children.find((c) => c.kind === "ArgumentTuple");
    const params = args?.children[0]?.children[0];
    if (!params) return undefined;
    const count = params.kind === "Tuple" ? params.children.length : 1;
    if (count === 0) return undefined;
    const labels = this.mk("LabelList");
    let hasLabels = false;
    for (let i = 0; i < count; i++) {
      const label = this.pop((k) =>
        k === "Identifier" || k === "FirstElementMarker"
      );
      if (!label) throw new Failure();
      labels.children.push(label);
      if (label.kind !== "FirstElementMarker") hasLabels = true;
    }
    if (!hasLabels) return this.mk("LabelList");
    labels.children.reverse();
    return labels;
  }

  private plainFunction(): SwiftNode {
    const sig = this.pop("DependentGenericSignature");
    let type = this.functionType("FunctionType");
    const labels = this.popFunctionParamLabels(type);
    if (sig) {
      type = this.type(this.mk("DependentGenericType", [sig, type]));
    }
    const name = this.popDeclName();
    const ctx = this.popContext();
    const children = [ctx, name];
    if (labels) children.push(labels);
    children.push(type);
    return this.mk("Function", children);
  }

  private subscript(): SwiftNode {
    const priv = this.pop("PrivateDeclName");
    const type = this.popType();
    const labels = this.popFunctionParamLabels(type);
    const ctx = this.popContext();
    const n = this.mk("Subscript", [ctx]);
    if (labels) n.children.push(labels);
    n.children.push(type);
    if (priv) n.children.push(priv);
    return this.accessor(n);
  }

  private variable(): SwiftNode {
    const type = this.popType();
    this.popFunctionParamLabels(type);
    const name = this.popDeclName();
    const ctx = this.popContext();
    return this.accessor(this.mk("Variable", [ctx, name, type]));
  }

  private accessor(child: SwiftNode): SwiftNode {
    const c = this.next();
    if (c === "p") return child;
    if (c === "a" || c === "l") {
      const k = this.next();
      const kinds: Record<string, string> = {
        O: "owningMutableAddressor",
        o: "nativeOwningMutableAddressor",
        p: "nativePinningMutableAddressor",
        u: "unsafeMutableAddressor",
      };
      const kind = c === "l"
        ? "addressor"
        : kinds[k] ?? (k === "u" ? "unsafeMutableAddressor" : undefined);
      if (!kind) throw new Failure();
      return this.mk("Accessor", [child], kind);
    }
    const name = ACCESSORS[c];
    if (!name) throw new Failure();
    return this.mk("Accessor", [child], name);
  }

  private functionEntity(): SwiftNode {
    const c = this.next();
    let kind: string;
    let args: "none" | "type" | "typeIndex" | "index" = "none";
    switch (c) {
      case "D":
        kind = "Deallocator";
        break;
      case "d":
        kind = "Destructor";
        break;
      case "Z":
        kind = "IsolatedDeallocator";
        break;
      case "E":
        kind = "IVarDestroyer";
        break;
      case "e":
        kind = "IVarInitializer";
        break;
      case "i":
        kind = "Initializer";
        break;
      case "C":
        kind = "Allocator";
        args = "type";
        break;
      case "c":
        kind = "Constructor";
        args = "type";
        break;
      case "U":
        kind = "ExplicitClosure";
        args = "typeIndex";
        break;
      case "u":
        kind = "ImplicitClosure";
        args = "typeIndex";
        break;
      case "A":
        kind = "DefaultArgumentInitializer";
        args = "index";
        break;
      case "P":
        kind = "PropertyWrapperBackingInitializer";
        break;
      case "W":
        kind = "PropertyWrapperInitFromProjectedValue";
        break;
      case "a":
        kind = "AnonymousContext";
        break;
      default:
        throw new Failure();
    }
    let labels: SwiftNode | undefined;
    let type: SwiftNode | undefined;
    let index: number | undefined;
    if (args === "type") {
      this.pop("PrivateDeclName");
      type = this.popType();
      labels = this.popFunctionParamLabels(type);
    } else if (args === "typeIndex") {
      index = this.index();
      type = this.popType();
    } else if (args === "index") {
      index = this.index();
    }
    const entity = this.mk(kind, [this.popContext()]);
    if (labels) entity.children.push(labels);
    if (type) entity.children.push(type);
    if (index !== undefined) entity.index = index;
    return entity;
  }

  private genericParamIndex(): SwiftNode {
    let depth = 0;
    let idx = 0;
    if (this.nextIf("d")) {
      depth = this.index() + 1;
      idx = this.index();
    } else if (this.nextIf("z")) {
      idx = 0;
    } else {
      idx = this.index() + 1;
    }
    return this.mk("DependentGenericParamType", [], genericParamName(depth, idx));
  }

  private genericSignature(hasParamCounts: boolean): SwiftNode {
    if (hasParamCounts) {
      while (!this.nextIf("l")) {
        if (!this.nextIf("z")) this.index();
      }
    }
    // Requirements were pushed before the signature; display drops them.
    while (this.pop("Requirement")) {
      // consume
    }
    return this.mk("DependentGenericSignature");
  }

  private popAssocTypeName(): SwiftNode {
    const top = this.stack.at(-1);
    if (top?.kind === "Type" && top.children[0]?.kind === "Protocol") {
      this.stack.pop();
    }
    return this.must(this.pop("Identifier"));
  }

  private popAssocTypePath(): SwiftNode[] {
    const names: SwiftNode[] = [];
    let first = false;
    do {
      first = !!this.pop("FirstElementMarker");
      names.push(this.popAssocTypeName());
    } while (!first);
    return names.reverse();
  }

  private layoutConstraint(): void {
    const c = this.next();
    if ("UNRCDTBSIi".includes(c)) return;
    if ("eEmM".includes(c)) {
      this.index();
      if (c === "E" || c === "M") this.index();
      return;
    }
    throw new Failure();
  }

  private genericRequirement(): SwiftNode {
    const c = this.next();
    const kinds: Record<string, [string, string]> = {
      c: ["base", "assoc"],
      C: ["base", "compound"],
      b: ["base", "generic"],
      B: ["base", "subst"],
      t: ["same", "assoc"],
      T: ["same", "compound"],
      s: ["same", "generic"],
      S: ["same", "subst"],
      m: ["layout", "assoc"],
      M: ["layout", "compound"],
      l: ["layout", "generic"],
      L: ["layout", "subst"],
      p: ["protocol", "assoc"],
      P: ["protocol", "compound"],
      Q: ["protocol", "subst"],
    };
    if (c === "v" || c === "V") {
      // Parameter pack marker / value generic marker.
      if (c === "V") this.pop("Type");
      this.genericParamIndex();
      return this.mk("Requirement");
    }
    if (c === "i" || c === "I") {
      // Inverse requirement (~Copyable): protocol kind, then subject.
      this.index();
      if (c === "I") this.genericParamIndex();
      else this.genericParamIndex();
      return this.mk("Requirement");
    }
    let kind = kinds[c];
    if (!kind) {
      this.pos--;
      kind = ["protocol", "generic"];
    }
    const [constraint, subject] = kind;
    if (subject === "generic") {
      this.genericParamIndex();
    } else if (subject === "assoc") {
      const base = this.type(this.genericParamIndex());
      const name = this.popAssocTypeName();
      this.addSubstitution(
        this.type(this.mk("DependentMemberType", [base, name])),
      );
    } else if (subject === "compound") {
      const base = this.type(this.genericParamIndex());
      const names = this.popAssocTypePath();
      let ty = base;
      for (const n of names) {
        ty = this.type(this.mk("DependentMemberType", [ty, n]));
      }
      this.addSubstitution(ty);
    } else {
      this.popType();
    }
    if (constraint === "protocol") this.popProtocol();
    else if (constraint === "layout") this.layoutConstraint();
    else this.popType();
    return this.mk("Requirement");
  }

  private popBoundGenerics(): SwiftNode[] {
    while (this.pop("RetroactiveConformance")) {
      // conformances are not displayed
    }
    const lists: SwiftNode[] = [];
    for (;;) {
      const list = this.mk("TypeList");
      lists.push(list);
      let ty: SwiftNode | undefined;
      while ((ty = this.pop("Type"))) list.children.push(ty);
      list.children.reverse();
      if (this.pop("EmptyList")) break;
      if (!this.pop("FirstElementMarker")) throw new Failure();
    }
    return lists;
  }

  private genericType(): SwiftNode {
    const sig = this.pop("DependentGenericSignature");
    const ty = this.popType();
    return this.type(
      this.mk("DependentGenericType", [sig ?? this.mk("DependentGenericSignature"), ty]),
    );
  }

  private archetype(): SwiftNode {
    const c = this.next();
    const member = (base: SwiftNode | undefined, names: SwiftNode[]) => {
      let ty = base ?? this.popType();
      for (const n of names) {
        ty = this.type(this.mk("DependentMemberType", [ty, n]));
      }
      this.addSubstitution(ty);
      return ty;
    };
    const param = (n: SwiftNode) => this.type(n);
    switch (c) {
      case "a": {
        const name = this.popAssocTypeName();
        return member(this.popType(), [name]);
      }
      case "x": {
        const name = this.popAssocTypeName();
        return member(undefined, [name]);
      }
      case "X": {
        const names = this.popAssocTypePath();
        return member(undefined, names);
      }
      case "y": {
        const base = param(this.genericParamIndex());
        return member(base, [this.popAssocTypeName()]);
      }
      case "Y": {
        const base = param(this.genericParamIndex());
        return member(base, this.popAssocTypePath());
      }
      case "z": {
        const base = param(this.mk("DependentGenericParamType", [], "A"));
        return member(base, [this.popAssocTypeName()]);
      }
      case "Z": {
        const base = param(this.mk("DependentGenericParamType", [], "A"));
        return member(base, this.popAssocTypePath());
      }
      case "r":
        return this.type(this.mk("OpaqueReturnType", [], "some"));
      case "R":
        this.index();
        return this.type(this.mk("OpaqueReturnType", [], "some"));
      case "O":
        return this.mk("OpaqueReturnTypeOf", [this.popEntity()]);
      case "o": {
        this.index();
        this.popBoundGenerics();
        this.must(this.stack.pop());
        const n = this.type(this.mk("OpaqueType", [], "some"));
        this.addSubstitution(n);
        return n;
      }
      case "p": {
        // Pack expansion: `repeat each T`.
        this.popType();
        const pattern = this.popType();
        return this.type(this.mk("PackExpansion", [pattern]));
      }
      case "P":
        // Pack element: keep the element type.
        return this.popType();
      case "u":
      case "U":
        this.index();
        return this.type(this.mk("OpaqueReturnType", [], "some"));
      default:
        throw new Failure();
    }
  }

  private metatypeOrMetadata(): SwiftNode {
    const c = this.next();
    const wrap = (kind: string) => this.mk(kind, [this.popEntity()]);
    switch (c) {
      case "a":
        return wrap("TypeMetadataAccessFunction");
      case "b":
        return wrap("CanonicalSpecializedGenericTypeMetadataAccessFunction");
      case "c":
        return this.mk("ProtocolConformanceDescriptor", [this.popConformance()]);
      case "D":
        return wrap("TypeMetadataDemanglingCache");
      case "d":
        return wrap("TypeMetadataDemanglingCacheVariable");
      case "f":
        return wrap("FullTypeMetadata");
      case "F":
        return wrap("FullObjCResilientClassStub");
      case "g":
        return wrap("OpaqueTypeDescriptorAccessor");
      case "h":
        return wrap("OpaqueTypeDescriptorAccessorImpl");
      case "i":
        return wrap("TypeMetadataInstantiationFunction");
      case "I":
        return wrap("TypeMetadataInstantiationCache");
      case "J":
        return wrap("NoncanonicalSpecializedGenericTypeMetadata");
      case "j":
        return wrap("OpaqueTypeDescriptorAccessorKey");
      case "K":
        return wrap("MetadataInstantiationCache");
      case "k":
        return wrap("OpaqueTypeDescriptorAccessorVar");
      case "L":
        return wrap("TypeMetadataLazyCache");
      case "l":
        return wrap("TypeMetadataSingletonInitializationCache");
      case "m":
        return wrap("Metaclass");
      case "N":
        return wrap("NoncanonicalSpecializedGenericTypeMetadataCache");
      case "n":
        return wrap("NominalTypeDescriptor");
      case "o":
        return wrap("ClassMetadataBaseOffset");
      case "P":
        return wrap("GenericTypeMetadataPattern");
      case "p":
        return wrap("ProtocolDescriptor");
      case "Q":
        return wrap("OpaqueTypeDescriptor");
      case "r":
        return wrap("TypeMetadataCompletionFunction");
      case "S":
        return wrap("ProtocolSelfConformanceDescriptor");
      case "s":
        return wrap("ObjCResilientClassStub");
      case "t":
        return wrap("FullObjCResilientClassStub");
      case "U":
        return wrap("ObjCMetadataUpdateFunction");
      case "u":
        return wrap("MethodLookupFunction");
      case "V":
        return wrap("PropertyDescriptor");
      case "X":
        return wrap("ExtensionDescriptor");
      case "z":
        return wrap("ProtocolRequirementsBaseDescriptor");
      case "e":
        return wrap("CanonicalPrespecializedGenericTypeCachingOnceToken");
      case "B":
        return wrap("ReflectionMetadataBuiltinDescriptor");
      case "A":
        return wrap("ReflectionMetadataAssocTypeDescriptor");
      case "C":
        return wrap("ReflectionMetadataSuperclassDescriptor");
      default:
        throw new Failure();
    }
  }

  private popAnyConformance(): SwiftNode {
    return this.must(this.pop((k) => k.endsWith("ProtocolConformance")));
  }

  private conformanceOperator(): SwiftNode {
    const c = this.next();
    switch (c) {
      case "P":
        return this.mk("ProtocolConformanceRef", [this.popProtocol()]);
      case "p": {
        const module = this.must(this.popModule());
        return this.mk("ProtocolConformanceRef", [this.popProtocol(), module]);
      }
      case "C": {
        if (!this.pop("EmptyList")) {
          let first = false;
          do {
            first = !!this.pop("FirstElementMarker");
            this.popAnyConformance();
          } while (!first);
        }
        let ref = this.pop("ProtocolConformanceRef");
        if (!ref) {
          const module = this.popModule();
          const proto = this.popProtocol();
          ref = this.mk("ProtocolConformanceRef", module ? [proto, module] : [proto]);
        }
        const type = this.popType();
        return this.mk("ConcreteProtocolConformance", [type, ref]);
      }
      case "D": {
        this.index();
        const proto = this.popProtocol();
        const type = this.popType();
        return this.mk("DependentProtocolConformance", [type, proto]);
      }
      case "I":
      case "A": {
        this.index();
        const proto = this.popProtocol();
        const type = this.popType();
        this.pop((k) => k.endsWith("ProtocolConformance"));
        return this.mk("DependentAssociatedProtocolConformance", [type, proto]);
      }
      case "O":
        return this.mk("OpaqueReturnTypeParent", [this.popEntity()]);
      default:
        throw new Failure();
    }
  }

  private popConformance(): SwiftNode {
    this.pop("DependentGenericSignature");
    const module = this.popModule();
    const proto = this.popProtocol();
    const type = this.popType();
    const conf = this.mk("ProtocolConformance", [type, proto]);
    if (module) conf.children.push(module);
    return conf;
  }

  private witness(): SwiftNode {
    const c = this.next();
    switch (c) {
      case "V":
        return this.mk("ValueWitnessTable", [this.popType()]);
      case "v": {
        const k = this.next();
        return this.mk(
          k === "d" ? "FieldOffset" : "FieldOffset",
          [this.popEntity()],
        );
      }
      case "P":
        return this.mk("ProtocolWitnessTable", [this.popConformance()]);
      case "p":
        return this.mk("ProtocolWitnessTablePattern", [this.popConformance()]);
      case "G":
        return this.mk("GenericProtocolWitnessTable", [this.popConformance()]);
      case "I":
        return this.mk(
          "GenericProtocolWitnessTableInstantiationFunction",
          [this.popConformance()],
        );
      case "r":
        return this.mk("ResilientProtocolWitnessTable", [this.popConformance()]);
      case "l": {
        const conf = this.popConformance();
        const type = this.popType();
        return this.mk("LazyProtocolWitnessTableAccessor", [type, conf]);
      }
      case "L": {
        const conf = this.popConformance();
        const type = this.popType();
        return this.mk("LazyProtocolWitnessTableCacheVariable", [type, conf]);
      }
      case "a":
        return this.mk("ProtocolWitnessTableAccessor", [this.popConformance()]);
      case "t": {
        const name = this.pop("Identifier");
        const conf = this.popConformance();
        return this.mk(
          "AssociatedTypeMetadataAccessor",
          name ? [conf, name] : [conf],
        );
      }
      case "T": {
        const proto = this.popType();
        const path = this.popAssocTypePath();
        const conf = this.popConformance();
        return this.mk("AssociatedTypeWitnessTableAccessor", [
          conf,
          this.mk("AssocTypePath", path),
          proto,
        ]);
      }
      case "b": {
        const proto = this.popProtocol();
        const conf = this.popConformance();
        return this.mk("BaseWitnessTableAccessor", [conf, proto]);
      }
      case "O": {
        const k = this.next();
        const kinds: Record<string, string> = {
          y: "OutlinedCopy",
          e: "OutlinedConsume",
          r: "OutlinedRetain",
          s: "OutlinedRelease",
          b: "OutlinedInitializeWithTake",
          c: "OutlinedInitializeWithCopy",
          d: "OutlinedAssignWithTake",
          f: "OutlinedAssignWithCopy",
          h: "OutlinedDestroy",
          g: "OutlinedEnumGetTag",
          i: "OutlinedEnumTagStore",
          j: "OutlinedEnumProjectDataForLoad",
        };
        const kind = kinds[k];
        if (!kind) throw new Failure();
        this.pop("DependentGenericSignature");
        if (k === "i" || k === "j") this.index();
        return this.mk(kind, [this.popType()]);
      }
      case "Z":
      case "z": {
        const names: string[] = [];
        while (this.pop("FirstElementMarker")) {
          const name = this.popDeclName();
          names.unshift(nameText(name));
        }
        const ctx = this.popContext();
        const n = this.mk(
          c === "Z" ? "GlobalVariableOnceFunction" : "GlobalVariableOnceToken",
          [ctx],
          names.join(", "),
        );
        return n;
      }
      case "S":
        return this.mk("ProtocolSelfConformanceWitnessTable", [this.popProtocol()]);
      case "s":
        return this.mk("ReflectionMetadataBuiltinDescriptor", [this.popType()]);
      case "J":
        return this.mk("DifferentiabilityWitness", [this.popEntity()]);
      default:
        throw new Failure();
    }
  }

  private thunkOrSpecialization(): SwiftNode {
    const c = this.next();
    switch (c) {
      case "A":
        return this.mk("PartialApplyForwarder");
      case "a":
        return this.mk("PartialApplyObjCForwarder");
      case "m":
        return this.mk("MergedFunction");
      case "o":
        return this.mk("ObjCAttribute");
      case "O":
        return this.mk("NonObjCAttribute");
      case "D":
        return this.mk("DynamicAttribute");
      case "d":
        return this.mk("DirectMethodReferenceAttribute");
      case "E":
        return this.mk("DistributedThunk");
      case "F":
        return this.mk("DistributedAccessor");
      case "I":
        return this.mk("DynamicallyReplaceableFunctionImpl");
      case "X":
        return this.mk("DynamicallyReplaceableFunctionVar");
      case "x":
        return this.mk("DynamicallyReplaceableFunctionKey");
      case "u":
        return this.mk("AsyncFunctionPointer");
      case "j":
        return this.mk("DispatchThunk");
      case "q":
        return this.mk("MethodDescriptor");
      case "W": {
        const entity = this.popEntity();
        const conf = this.popConformance();
        return this.mk("ProtocolWitness", [conf, entity]);
      }
      case "S": {
        const entity = this.popEntity();
        const proto = this.popProtocol();
        return this.mk("ProtocolSelfConformanceWitness", [proto, entity]);
      }
      case "V":
        return this.mk("VTableThunk");
      case "K":
      case "k": {
        // Key path getter/setter thunk helpers: generic sig, types, entity.
        this.pop("DependentGenericSignature");
        const types: SwiftNode[] = [];
        let t: SwiftNode | undefined;
        while ((t = this.pop("Type"))) types.push(t);
        const entity = this.popEntity();
        this.nextIf("q");
        return this.mk(
          c === "K" ? "KeyPathGetterThunkHelper" : "KeyPathSetterThunkHelper",
          [entity],
        );
      }
      case "H":
      case "h":
        return this.mk("KeyPathEqualsOrHashThunkHelper");
      case "R":
      case "r":
      case "y":
      case "Y":
        if (c === "Y" || c === "y") {
          // Async suspend/await resume partial function: `TY<index>` / `TQ`.
          if (c === "Y") {
            const n = this.mk("AsyncSuspendResumePartialFunction");
            n.index = this.index();
            return n;
          }
        }
        // Reabstraction thunks: pop the function types involved.
        this.pop("DependentGenericSignature");
        this.pop("Type");
        this.pop("Type");
        return this.mk("ReabstractionThunk");
      case "Q": {
        const n = this.mk("AsyncAwaitResumePartialFunction");
        n.index = this.index();
        return n;
      }
      case "f":
        return this.functionSignatureSpecialization();
      case "g":
      case "G":
      case "s":
      case "i":
      case "I":
      case "p":
      case "P":
      case "B":
        return this.genericSpecialization(c);
      case "t":
        // `Tt<n>g5`: specialization with a preceding type list.
        this.natural();
        while (isLetter(this.peek()) && this.peek() !== "T") this.pos++;
        if (isDigit(this.peek())) this.pos++;
        return this.mk("SpecializationMarker");
      case "w":
      case "z":
      case "Z":
      case "c":
      case "e":
      case "l":
      case "L":
      case "M":
      case "U":
      case "T":
        return this.mk("Thunk", [], c);
      default:
        throw new Failure();
    }
  }

  private specializationPrefix(): void {
    // Optional serialized/dropped-metatype flags and the pass id digit.
    this.nextIf("q");
    this.nextIf("r");
    this.nextIf("m");
    if (isDigit(this.peek())) this.pos++;
  }

  private genericSpecialization(c: string): SwiftNode {
    this.specializationPrefix();
    // The specialized type list (`<types> _ ... Tg5`) precedes the marker.
    // It may be absent when the specialization re-uses another one.
    const top = this.stack.at(-1);
    if (top?.kind === "Type" || top?.kind === "FirstElementMarker") {
      try {
        this.popTypeList();
      } catch {
        // leave partially consumed nodes; they do not affect the entity
      }
    }
    return this.mk("GenericSpecialization", [], c);
  }

  private functionSignatureSpecialization(): SwiftNode {
    this.specializationPrefix();
    // Argument specialization kinds up to `_`, then the result kind.
    // Constant-propagated values may contain identifiers; skip them as a
    // unit until the next uppercase operator or the end.
    const start = this.pos;
    while (this.pos < this.text.length) {
      const ch = this.peek();
      if (ch === "T" || ch === ".") break;
      this.pos++;
    }
    return this.mk(
      "FunctionSignatureSpecialization",
      [],
      this.text.slice(start, this.pos),
    );
  }

  private implFunctionType(): SwiftNode {
    // SIL implementation function types: parse the conventions only to know
    // how many component types to pop; they render as an opaque closure.
    if (this.nextIf("s")) {
      this.popBoundGenerics();
      this.pop("DependentGenericSignature");
    }
    if (this.nextIf("I")) {
      this.popBoundGenerics();
      this.pop("DependentGenericSignature");
    }
    this.pop("DependentGenericSignature");
    this.nextIf("P");
    this.nextIf("e");
    this.nextIf("A");
    this.nextIf("T");
    if (!"ygxt".includes(this.next())) throw new Failure();
    const attr = this.peek();
    if ("BCMOKW".includes(attr)) this.pos++;
    else if (attr === "z") this.pos += 2;
    this.nextIf("h");
    this.nextIf("H");
    let count = 0;
    while ("iclbnXxgeyvpm".includes(this.peek()) && this.peek() !== "") {
      this.pos++;
      this.nextIf("w");
      this.nextIf("T");
      count++;
    }
    while ("roduak".includes(this.peek()) && this.peek() !== "") {
      this.pos++;
      this.nextIf("w");
      count++;
    }
    while (this.nextIf("Y")) {
      this.next();
      count++;
    }
    if (this.nextIf("z")) {
      this.next();
      count++;
    }
    if (!this.nextIf("_")) throw new Failure();
    for (let i = 0; i < count; i++) this.popType();
    return this.type(this.mk("ImplFunctionType"));
  }

  private specialType(): SwiftNode {
    const c = this.next();
    switch (c) {
      case "o":
        return this.type(this.mk("Unowned", [this.popType()]));
      case "u":
        return this.type(this.mk("Unmanaged", [this.popType()]));
      case "w":
        return this.type(this.mk("Weak", [this.popType()]));
      case "b":
        return this.type(this.mk("SILBoxType", [this.popType()]));
      case "D":
        return this.type(this.mk("DynamicSelf", [this.popType()]));
      case "M":
      case "m": {
        this.next();
        return this.type(this.mk("Metatype", [this.popType()]));
      }
      case "p":
        return this.type(this.mk("ExistentialMetatype", [this.popType()]));
      case "P":
        return this.type(this.mk("ExistentialMetatype", [this.popType()]));
      case "E":
        return this.functionType("NoEscapeFunctionType");
      case "B":
        return this.functionType("ObjCBlock");
      case "C":
        return this.functionType("CFunctionPointer");
      case "F":
        return this.functionType("ConcurrentFunctionType");
      case "f":
        return this.functionType("ThinFunctionType");
      case "K":
      case "A":
        return this.functionType("AutoClosureType");
      case "L":
        return this.functionType("EscapingAutoClosureType");
      case "x":
        return this.type(this.mk("SILBoxType"));
      case "l": {
        const list = this.protocolListType();
        list.children[0].text = "AnyObject";
        return list;
      }
      case "c": {
        const superclass = this.popType();
        const list = this.protocolListType();
        list.children[0].children[0].children.unshift(superclass);
        return list;
      }
      default:
        throw new Failure();
    }
  }

  private typeAnnotation(): SwiftNode {
    const c = this.next();
    switch (c) {
      case "a":
        return this.mk("AsyncAnnotation");
      case "A":
        return this.mk("IsolatedAnyFunctionType");
      case "C":
        return this.mk("NonIsolatedCallerFunctionType");
      case "b":
        return this.mk("ConcurrentFunctionType");
      case "c":
        return this.mk("GlobalActorFunctionType", [this.popType()]);
      case "i":
        return this.type(this.mk("Isolated", [this.popType()]));
      case "j":
        this.next();
        return this.mk("DifferentiableFunctionType");
      case "K":
        return this.mk("TypedThrowsAnnotation", [this.popType()]);
      case "k":
        return this.type(this.mk("NoDerivative", [this.popType()]));
      case "t":
        return this.type(this.mk("CompileTimeLiteral", [this.popType()]));
      case "T":
        return this.mk("SendingResultFunctionType");
      case "u":
        return this.type(this.mk("Sending", [this.popType()]));
      case "l":
        return this.type(this.mk("ConstValue", [this.popType()]));
      default:
        throw new Failure();
    }
  }
}

// -- rendering ---------------------------------------------------------------

function nameText(n: SwiftNode | undefined): string {
  if (!n) return "";
  switch (n.kind) {
    case "Identifier":
    case "InfixOperator":
    case "PrefixOperator":
    case "PostfixOperator":
      return n.text ?? "";
    case "PrivateDeclName":
      return n.children.length > 1 ? nameText(n.children[1]) : "";
    case "LocalDeclName":
      return nameText(n.children[0]);
    case "RelatedEntityDeclName":
      return nameText(n.children[0]);
    default:
      return n.text ?? "";
  }
}

/** Context path of a nominal/entity node, module first. */
function contextPath(n: SwiftNode): string[] {
  switch (n.kind) {
    case "Module":
      return [n.text ?? ""];
    case "Extension":
      return contextPath(n.children[1]);
    case "Type":
      return contextPath(n.children[0]);
    case "Structure":
    case "Class":
    case "Enum":
    case "Protocol":
    case "TypeAlias":
    case "OtherNominalType":
      return [...contextPath(n.children[0]), nameText(n.children[1])];
    case "BoundGenericStructure":
    case "BoundGenericClass":
    case "BoundGenericEnum":
    case "BoundGenericTypeAlias":
    case "BoundGenericProtocol":
    case "BoundGenericOtherNominalType":
      return contextPath(n.children[0]);
    case "Function":
    case "Variable":
      return [...contextPath(n.children[0]), nameText(n.children[1])];
    case "Subscript":
      return [...contextPath(n.children[0]), "subscript"];
    case "Accessor":
      return contextPath(n.children[0]);
    case "Static":
      return contextPath(n.children[0]);
    case "Constructor":
    case "Allocator":
      return [...contextPath(n.children[0]), initName(n)];
    case "Destructor":
    case "Deallocator":
    case "IsolatedDeallocator":
      return [...contextPath(n.children[0]), deinitName(n)];
    case "ExplicitClosure":
    case "ImplicitClosure":
      return contextPath(n.children[0]);
    case "Initializer":
    case "DefaultArgumentInitializer":
    case "PropertyWrapperBackingInitializer":
    case "IVarInitializer":
    case "IVarDestroyer":
    case "AnonymousContext":
      return contextPath(n.children[0]);
    default:
      return [];
  }
}

function isClassContext(ctx: SwiftNode | undefined): boolean {
  if (ctx?.kind === "Extension") return isClassContext(ctx.children[1]);
  return ctx?.kind === "Class";
}

/** Class allocating entry points keep Swift's `__allocating_` spelling. */
function initName(n: SwiftNode): string {
  return n.kind === "Allocator" && isClassContext(n.children[0])
    ? "__allocating_init"
    : "init";
}

function deinitName(n: SwiftNode): string {
  if (!isClassContext(n.children[0])) return "deinit";
  return n.kind === "Deallocator"
    ? "__deallocating_deinit"
    : n.kind === "IsolatedDeallocator"
    ? "__isolated_deallocating_deinit"
    : "deinit";
}

function isSwiftModule(n: SwiftNode | undefined): boolean {
  return n?.kind === "Module" && (n.text === "Swift" || n.text === "__C" ||
    n.text === "__C_Synthesized");
}

/** Simplified type spelling: no module qualification, sugar applied. */
export function render(n: SwiftNode | undefined): string {
  if (!n) return "";
  switch (n.kind) {
    case "Type":
      return render(n.children[0]);
    case "Module":
      return n.text ?? "";
    case "Identifier":
      return n.text ?? "";
    case "Structure":
    case "Class":
    case "Enum":
    case "Protocol":
    case "TypeAlias":
    case "OtherNominalType": {
      const ctx = n.children[0];
      const name = nameText(n.children[1]);
      if (!ctx || ctx.kind === "Module") return name;
      const parent = typeContextName(ctx);
      return parent ? `${parent}.${name}` : name;
    }
    case "BoundGenericStructure":
    case "BoundGenericClass":
    case "BoundGenericEnum":
    case "BoundGenericTypeAlias":
    case "BoundGenericProtocol":
    case "BoundGenericOtherNominalType": {
      const base = n.children[0];
      const args = (n.children[1]?.children ?? []).map(render);
      const nominal = base?.children[0];
      const swift = isSwiftModule(nominal?.children[0]);
      const name = nameText(nominal?.children[1]);
      if (swift && name === "Optional" && args.length === 1) {
        const inner = args[0];
        return /[ \->&]/.test(inner) && !/^[\[(]/.test(inner)
          ? `(${inner})?`
          : `${inner}?`;
      }
      if (swift && name === "Array" && args.length === 1) return `[${args[0]}]`;
      if (swift && name === "Dictionary" && args.length === 2) {
        return `[${args[0]} : ${args[1]}]`;
      }
      return `${render(base)}<${args.join(", ")}>`;
    }
    case "Tuple": {
      const elts = n.children.map((e) => {
        const label = e.children.find((c) => c.kind === "TupleElementName");
        const ty = e.children.find((c) => c.kind === "Type");
        const variadic = e.children.some((c) => c.kind === "Variadic");
        return `${label ? `${label.text}: ` : ""}${render(ty)}${
          variadic ? "..." : ""
        }`;
      });
      return `(${elts.join(", ")})`;
    }
    case "FunctionType":
    case "NoEscapeFunctionType":
    case "ObjCBlock":
    case "CFunctionPointer":
    case "ThinFunctionType":
    case "AutoClosureType":
    case "EscapingAutoClosureType":
    case "ConcurrentFunctionType": {
      const args = n.children.find((c) => c.kind === "ArgumentTuple");
      const ret = n.children.find((c) => c.kind === "ReturnType");
      let params = render(args?.children[0]);
      if (!params.startsWith("(") || !tupleType(args?.children[0])) {
        params = `(${params})`;
      }
      const attrs: string[] = [];
      if (n.children.some((c) => c.kind === "ConcurrentFunctionType")) {
        attrs.push("@Sendable ");
      }
      const actor = n.children.find((c) =>
        c.kind === "GlobalActorFunctionType"
      );
      if (actor) attrs.push(`@${render(actor.children[0])} `);
      if (n.kind === "ObjCBlock") attrs.push("@convention(block) ");
      if (n.kind === "CFunctionPointer") attrs.push("@convention(c) ");
      if (n.kind === "ThinFunctionType") attrs.push("@convention(thin) ");
      if (n.kind === "AutoClosureType" || n.kind === "EscapingAutoClosureType") {
        attrs.push("@autoclosure ");
      }
      const async = n.children.some((c) => c.kind === "AsyncAnnotation")
        ? " async"
        : "";
      const throws = n.children.some((c) =>
          c.kind === "ThrowsAnnotation" || c.kind === "TypedThrowsAnnotation"
        )
        ? " throws"
        : "";
      return `${attrs.join("")}${params}${async}${throws} -> ${
        render(ret?.children[0])
      }`;
    }
    case "DependentGenericType":
      return render(n.children[1]);
    case "DependentGenericParamType":
      return n.text ?? "A";
    case "DependentMemberType":
      return `${render(n.children[0])}.${n.children[1]?.text ?? ""}`;
    case "ProtocolList": {
      const list = (n.children[0]?.children ?? []).map(render);
      if (n.text) list.push(n.text);
      if (list.length === 0) return "Any";
      return list.join(" & ");
    }
    case "Metatype":
      return `${render(n.children[0])}.Type`;
    case "ExistentialMetatype":
      return `${render(n.children[0])}.Type`;
    case "InOut":
      return `inout ${render(n.children[0])}`;
    case "Shared":
      return `__shared ${render(n.children[0])}`;
    case "Owned":
      return `__owned ${render(n.children[0])}`;
    case "Weak":
      return `weak ${render(n.children[0])}`;
    case "Unowned":
      return `unowned ${render(n.children[0])}`;
    case "Unmanaged":
      return `unowned(unsafe) ${render(n.children[0])}`;
    case "DynamicSelf":
      return "Self";
    case "Isolated":
      return `isolated ${render(n.children[0])}`;
    case "Sending":
      return `sending ${render(n.children[0])}`;
    case "OpaqueReturnType":
      return "some";
    case "PackExpansion":
      return `repeat ${render(n.children[0])}`;
    case "BuiltinTypeName":
      return n.text ?? "";
    case "ImplFunctionType":
      return "@callee_guaranteed ()";
    case "Extension":
      return render(n.children[1]);
    default:
      return n.text ?? n.kind;
  }
}

function tupleType(n: SwiftNode | undefined): boolean {
  return n?.kind === "Type" && n.children[0]?.kind === "Tuple";
}

function typeContextName(ctx: SwiftNode): string {
  if (ctx.kind === "Module") return "";
  if (ctx.kind === "Extension") return render(ctx.children[1]);
  if (NOMINAL_KINDS.has(ctx.kind)) return render(ctx);
  // Local types nested in functions: show the function context too.
  return entityContextName(ctx);
}

function entityContextName(n: SwiftNode): string {
  return renderEntity(n, false);
}

function labelsOf(n: SwiftNode): (string | undefined)[] | undefined {
  const list = n.children.find((c) => c.kind === "LabelList");
  const type = n.children.find((c) => c.kind === "Type");
  const fn = functionNode(type);
  const params = paramTypes(fn);
  if (!list) return params?.map(() => undefined);
  if (list.children.length === 0) return params?.map(() => undefined);
  return list.children.map((c) =>
    c.kind === "Identifier" ? c.text : undefined
  );
}

function functionNode(type: SwiftNode | undefined): SwiftNode | undefined {
  let fn = type?.children[0];
  if (fn?.kind === "DependentGenericType") fn = fn.children[1]?.children[0];
  return fn;
}

function paramNodes(fn: SwiftNode | undefined): SwiftNode[] | undefined {
  const args = fn?.children.find((c) => c.kind === "ArgumentTuple");
  const ty = args?.children[0];
  if (!ty) return undefined;
  const inner = ty.children[0];
  if (inner?.kind === "Tuple") {
    return inner.children.map((e) =>
      e.children.find((c) => c.kind === "Type")!
    );
  }
  return [ty];
}

function paramTypes(fn: SwiftNode | undefined): string[] | undefined {
  return paramNodes(fn)?.map(render);
}

function signatureLabels(n: SwiftNode): string {
  const labels = labelsOf(n) ?? [];
  return `(${labels.map((l) => `${l ?? "_"}:`).join("")})`;
}

function ownerName(ctx: SwiftNode): string {
  if (ctx.kind === "Module") return "";
  return typeContextName(ctx);
}

function qualified(ctx: SwiftNode, name: string): string {
  const owner = ownerName(ctx);
  return owner ? `${owner}.${name}` : name;
}

/** Render an entity in the simplified demangler style. */
function renderEntity(n: SwiftNode, withSignature = true): string {
  switch (n.kind) {
    case "Static":
      return `static ${renderEntity(n.children[0], withSignature)}`;
    case "Function": {
      const fixity = n.children[1]?.kind === "InfixOperator"
        ? " infix"
        : n.children[1]?.kind === "PrefixOperator"
        ? " prefix"
        : n.children[1]?.kind === "PostfixOperator"
        ? " postfix"
        : "";
      const base = qualified(n.children[0], nameText(n.children[1])) +
        (withSignature ? fixity : "");
      return withSignature ? base + signatureLabels(n) : base;
    }
    case "Subscript": {
      const base = qualified(n.children[0], "subscript");
      return withSignature ? base + signatureLabels(n) : base;
    }
    case "Constructor":
    case "Allocator": {
      const base = qualified(n.children[0], initName(n));
      return withSignature ? base + signatureLabels(n) : base;
    }
    case "Destructor":
    case "Deallocator":
    case "IsolatedDeallocator":
      return qualified(n.children[0], deinitName(n));
    case "Variable":
      return qualified(n.children[0], nameText(n.children[1]));
    case "Accessor":
      return `${
        renderEntity(n.children[0], withSignature && n.children[0].kind !== "Subscript")
      }.${n.text}`;
    case "ExplicitClosure":
    case "ImplicitClosure":
      return `${n.kind === "ImplicitClosure" ? "implicit closure" : "closure"} #${
        (n.index ?? 0) + 1
      } in ${renderEntity(n.children[0], withSignature)}`;
    case "DefaultArgumentInitializer":
      return `default argument ${n.index ?? 0} of ${
        renderEntity(n.children[0], withSignature)
      }`;
    case "Initializer":
      return `variable initialization expression of ${
        renderEntity(n.children[0], withSignature)
      }`;
    case "PropertyWrapperBackingInitializer":
      return `property wrapper backing initializer of ${
        renderEntity(n.children[0], withSignature)
      }`;
    case "IVarInitializer":
      return `${renderEntity(n.children[0], false)}.__ivar_initializer`;
    case "IVarDestroyer":
      return `${renderEntity(n.children[0], false)}.__ivar_destroyer`;
    case "Module":
      return n.text ?? "";
    case "Extension":
      return render(n.children[1]);
    case "Type":
      return render(n);
    default:
      if (NOMINAL_KINDS.has(n.kind)) return render(n);
      return n.text ?? n.kind;
  }
}

// -- symbol assembly ---------------------------------------------------------

const ENTITY_KINDS = new Set([
  "Function",
  "Variable",
  "Subscript",
  "Accessor",
  "Static",
  "Constructor",
  "Allocator",
  "Destructor",
  "Deallocator",
  "IsolatedDeallocator",
  "ExplicitClosure",
  "ImplicitClosure",
  "DefaultArgumentInitializer",
  "Initializer",
  "PropertyWrapperBackingInitializer",
  "IVarInitializer",
  "IVarDestroyer",
]);

const WRAPPER_TEXT: Record<string, string> = {
  PartialApplyForwarder: "partial apply for",
  PartialApplyObjCForwarder: "partial apply for",
  MergedFunction: "",
  ObjCAttribute: "@objc",
  NonObjCAttribute: "@nonobjc",
  DynamicAttribute: "dynamic",
  DispatchThunk: "dispatch thunk of",
  MethodDescriptor: "method descriptor for",
  AsyncFunctionPointer: "async function pointer to",
  FunctionSignatureSpecialization: "specialized",
  GenericSpecialization: "specialized",
  ReabstractionThunk: "thunk for",
  VTableThunk: "vtable thunk for",
  DirectMethodReferenceAttribute: "super",
  AsyncAwaitResumePartialFunction: "",
  AsyncSuspendResumePartialFunction: "",
  SpecializationMarker: "specialized",
  Suffix: "",
};

interface Assembled {
  entity?: SwiftNode;
  root: SwiftNode;
  wrappers: string[];
  /** Raw `Tf` argument-kind strings, innermost first. */
  specializations: string[];
  text: string;
}

function assemble(stack: SwiftNode[]): Assembled | undefined {
  if (stack.length === 0) return undefined;
  const wrappers: string[] = [];
  const specializations: string[] = [];
  let root: SwiftNode | undefined;
  for (const n of stack) {
    if (n.kind in WRAPPER_TEXT) {
      wrappers.push(n.kind);
      if (n.kind === "FunctionSignatureSpecialization") {
        specializations.push(n.text ?? "");
      }
      if (n.kind === "GenericSpecialization") specializations.push("?");
      continue;
    }
    if (root) {
      // Additional leading nodes (specialization arguments) are ignored as
      // long as the first one is the symbol's entity.
      continue;
    }
    root = n;
  }
  if (!root) return undefined;
  const text = describeRoot(root, wrappers);
  if (text === undefined) return undefined;
  return { root, entity: entityOf(root), wrappers, specializations, text };
}

function entityOf(root: SwiftNode): SwiftNode | undefined {
  if (ENTITY_KINDS.has(root.kind)) return root;
  switch (root.kind) {
    case "ProtocolWitness":
      return root.children[1];
    case "KeyPathGetterThunkHelper":
    case "KeyPathSetterThunkHelper":
      return root.children[0];
    default:
      return undefined;
  }
}

function conformanceText(conf: SwiftNode | undefined): string {
  if (!conf) return "";
  return render(conf.children[0]);
}

function describeRoot(root: SwiftNode, wrappers: string[]): string | undefined {
  let body: string;
  if (ENTITY_KINDS.has(root.kind)) {
    body = renderEntity(root);
  } else {
    switch (root.kind) {
      case "ProtocolWitness": {
        const conf = root.children[0];
        body = `protocol witness for ${renderEntity(root.children[1])} in conformance ${
          conformanceText(conf)
        }`;
        break;
      }
      case "TypeMetadataAccessFunction":
        body = `type metadata accessor for ${renderEntity(root.children[0])}`;
        break;
      case "TypeMetadataCompletionFunction":
        body = `type metadata completion function for ${
          renderEntity(root.children[0])
        }`;
        break;
      case "TypeMetadataInstantiationFunction":
        body = `type metadata instantiation function for ${
          renderEntity(root.children[0])
        }`;
        break;
      case "ObjCMetadataUpdateFunction":
        body = `ObjC metadata update function for ${
          renderEntity(root.children[0])
        }`;
        break;
      case "LazyProtocolWitnessTableAccessor": {
        const conf = root.children[1];
        body = `lazy protocol witness table accessor for type ${
          render(root.children[0])
        } and conformance ${conformanceText(conf)}`;
        break;
      }
      case "BaseWitnessTableAccessor":
        body = `base witness table accessor for ${render(root.children[1])} in ${
          conformanceText(root.children[0])
        }`;
        break;
      case "AssociatedTypeWitnessTableAccessor":
        body = `associated type witness table accessor for ${
          render(root.children[1])
        } : ${render(root.children[2])} in ${conformanceText(root.children[0])}`;
        break;
      case "AssociatedTypeMetadataAccessor":
        body = `associated type metadata accessor for ${
          root.children[1]?.text ?? ""
        } in ${conformanceText(root.children[0])}`;
        break;
      case "KeyPathGetterThunkHelper":
        body = `key path getter for ${renderEntity(root.children[0])} : ${
          ownerName(innerContext(root.children[0]))
        }`;
        break;
      case "KeyPathSetterThunkHelper":
        body = `key path setter for ${renderEntity(root.children[0])} : ${
          ownerName(innerContext(root.children[0]))
        }`;
        break;
      case "GlobalVariableOnceFunction":
        body = `one-time initialization function for ${root.text}`;
        break;
      case "GlobalVariableOnceToken":
        body = `one-time initialization token for ${root.text}`;
        break;
      case "OutlinedCopy":
        body = `outlined copy of ${render(root.children[0])}`;
        break;
      case "OutlinedConsume":
        body = `outlined consume of ${render(root.children[0])}`;
        break;
      case "OutlinedDestroy":
        body = `outlined destroy of ${render(root.children[0])}`;
        break;
      case "OutlinedInitializeWithCopy":
        body = `outlined init with copy of ${render(root.children[0])}`;
        break;
      case "OutlinedInitializeWithTake":
        body = `outlined init with take of ${render(root.children[0])}`;
        break;
      case "OutlinedAssignWithTake":
        body = `outlined assign with take of ${render(root.children[0])}`;
        break;
      case "OutlinedAssignWithCopy":
        body = `outlined assign with copy of ${render(root.children[0])}`;
        break;
      case "OutlinedEnumTagStore":
        body = `outlined enum tag store of ${render(root.children[0])}`;
        break;
      case "OutlinedEnumGetTag":
        body = `outlined enum get tag of ${render(root.children[0])}`;
        break;
      case "OutlinedRetain":
        body = `outlined retain of ${render(root.children[0])}`;
        break;
      case "OutlinedRelease":
        body = `outlined release of ${render(root.children[0])}`;
        break;
      case "OutlinedEnumProjectDataForLoad":
        body = `outlined enum project data for load of ${
          render(root.children[0])
        }`;
        break;
      case "NominalTypeDescriptor":
        body = `nominal type descriptor for ${renderEntity(root.children[0])}`;
        break;
      case "TypeMetadataDemanglingCache":
      case "TypeMetadataDemanglingCacheVariable":
        body = `demangling cache variable for type metadata for ${
          renderEntity(root.children[0])
        }`;
        break;
      case "FullTypeMetadata":
        body = `full type metadata for ${renderEntity(root.children[0])}`;
        break;
      case "ProtocolConformanceDescriptor":
        body = `protocol conformance descriptor for ${
          conformanceText(root.children[0])
        }`;
        break;
      case "ProtocolWitnessTable":
        body = `protocol witness table for ${conformanceText(root.children[0])}`;
        break;
      case "ValueWitnessTable":
        body = `value witness table for ${render(root.children[0])}`;
        break;
      case "FieldOffset":
        body = `direct field offset for ${renderEntity(root.children[0])}`;
        break;
      case "Type":
        body = render(root);
        break;
      default:
        if (root.kind.startsWith("ValueWitness:")) {
          body = `${root.kind.slice(13)} for ${
            render(root.children[0])
          }`;
          break;
        }
        return undefined;
    }
  }
  const prefixes = wrappers
    .map((w) => WRAPPER_TEXT[w])
    .filter((w) => w);
  return [...new Set(prefixes)].map((p) => p + " ").join("") + body;
}

// -- public API --------------------------------------------------------------

function mangledBody(symbol: string | undefined): string | undefined {
  if (!symbol) return undefined;
  const s = symbol.trim();
  if (s.length > MAX_SYMBOL) return undefined;
  const m = s.match(/^_?\$[sS](.+)$/) ?? s.match(/^_T0(.+)$/);
  return m?.[1];
}

/**
 * Value witnesses (`w<xx>`) are not modelled as stack operators in Swift
 * either: they follow a type. Split them off before running the demangler.
 */
function splitValueWitness(body: string): [string, string | undefined] {
  const m = body.match(/w([A-Za-z]{2})((?:Tm)?)$/);
  if (m && VALUE_WITNESSES[m[1]]) {
    return [body.slice(0, -(m[0].length)) + m[2], VALUE_WITNESSES[m[1]]];
  }
  return [body, undefined];
}

const cache = new Map<string, Assembled | null>();

function demangleAssembled(symbol: string | undefined): Assembled | undefined {
  const body = mangledBody(symbol);
  if (!body) return undefined;
  const hit = cache.get(body);
  if (hit !== undefined) return hit ?? undefined;
  let result: Assembled | undefined;
  try {
    const [text, witness] = splitValueWitness(body);
    const stack = new Demangler(text).run();
    if (witness) {
      const merged = stack.at(-1)?.kind === "MergedFunction" ? stack.pop() : undefined;
      const type = stack.pop();
      if (!type || type.kind !== "Type") throw new Failure();
      stack.push(node("ValueWitness:" + witness, [type]));
      if (merged) stack.push(merged);
    }
    result = assemble(stack);
  } catch (e) {
    if (!(e instanceof Failure) && !(e instanceof TypeError)) throw e;
    result = undefined;
  }
  if (cache.size > 50000) cache.clear();
  cache.set(body, result ?? null);
  return result;
}

/** Failure position and stack shape, for diagnosing unmodelled manglings. */
export function debugSwiftDemangle(symbol: string): string {
  const body = mangledBody(symbol) ?? "";
  const d = new Demangler(splitValueWitness(body)[0]);
  try {
    const stack = d.run();
    return "ok " + stack.map((n) => n.kind).join(",");
  } catch (e) {
    return `fail at ${(d as any).pos}: ${body.slice(0, (d as any).pos)} | ${
      body.slice((d as any).pos)
    } stack=${(d as any).stack.map((n: SwiftNode) => n.kind).join(",")} ${e}`;
  }
}

/** `swift demangle --simplified` style text, or undefined when unmodelled. */
export function demangleSwiftSymbol(symbol: string | undefined): string | undefined {
  return demangleAssembled(symbol)?.text;
}

/** True when the input looks like a Swift 5 mangled symbol. */
export function isSwiftMangled(symbol: string | undefined): boolean {
  return mangledBody(symbol) !== undefined;
}

function entityKind(n: SwiftNode): string {
  switch (n.kind) {
    case "Static":
      return entityKind(n.children[0]);
    case "Accessor":
      return n.text ?? "accessor";
    case "Function":
      return "function";
    case "Constructor":
    case "Allocator":
      return "init";
    case "Destructor":
    case "Deallocator":
    case "IsolatedDeallocator":
      return "deinit";
    case "ExplicitClosure":
    case "ImplicitClosure":
      return "closure";
    case "Variable":
      return "variable";
    case "Subscript":
      return "subscript";
    default:
      return n.kind.charAt(0).toLowerCase() + n.kind.slice(1);
  }
}

/** The callable (function-typed) node underlying an entity, if any. */
function callableOf(n: SwiftNode): SwiftNode | undefined {
  switch (n.kind) {
    case "Static":
      return callableOf(n.children[0]);
    case "Function":
    case "Constructor":
    case "Allocator":
    case "Subscript":
    case "ExplicitClosure":
    case "ImplicitClosure":
      return n;
    case "Accessor": {
      const inner = n.children[0];
      return inner.kind === "Subscript" ? inner : undefined;
    }
    default:
      return undefined;
  }
}

function entityPath(n: SwiftNode): string[] {
  switch (n.kind) {
    case "Static":
      return entityPath(n.children[0]);
    case "Accessor":
      return [...entityPath(n.children[0]), n.text ?? "accessor"];
    case "ExplicitClosure":
    case "ImplicitClosure":
      return [
        ...entityPath(n.children[0]),
        `${n.kind === "ImplicitClosure" ? "implicitClosure" : "closure"}${
          (n.index ?? 0) + 1
        }`,
      ];
    case "DefaultArgumentInitializer":
      return [...entityPath(n.children[0]), `defaultArg${n.index ?? 0}`];
    case "Initializer":
      return [...entityPath(n.children[0]), "initialValue"];
    case "PropertyWrapperBackingInitializer":
      return [...entityPath(n.children[0]), "backingInit"];
    case "IVarInitializer":
      return [...entityPath(n.children[0]), "__ivar_initializer"];
    case "IVarDestroyer":
      return [...entityPath(n.children[0]), "__ivar_destroyer"];
    default:
      return contextPath(n);
  }
}

function ownerOf(n: SwiftNode): string | undefined {
  switch (n.kind) {
    case "Static":
    case "Accessor":
      return ownerOf(n.children[0]);
    case "Function":
    case "Variable":
    case "Subscript":
    case "Constructor":
    case "Allocator":
    case "Destructor":
    case "Deallocator":
    case "IsolatedDeallocator": {
      const ctx = n.children[0];
      if (NOMINAL_KINDS.has(ctx.kind) || ctx.kind === "Extension") {
        return contextPath(ctx).join(".");
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

/**
 * Structured information for a Swift mangled function-like symbol: the entity
 * path (module first), argument labels and parameter/result types. Thunks
 * and specializations resolve to the entity they wrap (listed in wrappers).
 */
export function swiftSymbolInfo(
  symbol: string | undefined,
): SwiftSymbolInfo | undefined {
  const a = demangleAssembled(symbol);
  if (!a) return undefined;
  const root = a.root;
  let entity = a.entity;
  let path: string[];
  let owner: string | undefined;
  let ownerKind: string | undefined;
  if (root.kind === "ProtocolWitness" && entity) {
    // `Digues.NightRule.hashValue.getter`, not `Swift.Hashable...`.
    const conformer = contextPath(root.children[0].children[0]);
    const requirement = entityPath(entity);
    const ctxLen = contextPath(innerContext(entity)).length;
    path = [...conformer, ...requirement.slice(ctxLen)];
    owner = conformer.join(".");
  } else if (entity) {
    path = entityPath(entity);
    owner = ownerOf(entity);
    if (owner) ownerKind = ownerKindOf(innerContext(entity));
    if (root.kind === "KeyPathGetterThunkHelper") path.push("keyPathGetter");
    if (root.kind === "KeyPathSetterThunkHelper") path.push("keyPathSetter");
  } else {
    const subject = root.children[0];
    if (!subject) return undefined;
    const base = subject.kind === "ProtocolConformance"
      ? contextPath(subject.children[0])
      : subject.kind === "Type" || NOMINAL_KINDS.has(subject.kind)
      ? contextPath(subject)
      : root.kind === "GlobalVariableOnceFunction" ||
          root.kind === "GlobalVariableOnceToken"
      ? [...contextPath(subject), ...(root.text ?? "").split(", ")]
      : entityPath(subject);
    if (base.length === 0) return undefined;
    path = [...base, auxiliaryName(root)];
  }
  if (path.length === 0 || path.some((p) => !p)) return undefined;
  const callable = entity ? callableOf(entity) : undefined;
  const fnType = callable
    ? functionNode(callable.children.find((c) => c.kind === "Type"))
    : undefined;
  const nodes = paramNodes(fnType) ?? [];
  const params = nodes.map(render);
  function nominal(node?: SwiftNode) {
    const type = node?.children[0];
    if (type?.kind === "BoundGenericEnum") {
      const [base, args] = type.children;
      const inner = args?.children[0]?.children[0];
      if (
        base && contextPath(base).join(".") === "Swift.Optional" &&
        args?.children.length === 1 && inner && NOMINAL_KINDS.has(inner.kind)
      ) {
        return { kind: type.kind, name: contextPath(inner).join(".") + "?" };
      }
    }
    if (!type || !NOMINAL_KINDS.has(type.kind)) return;
    return { kind: type.kind, name: contextPath(type).join(".") };
  }
  const labels = callable && callable.kind !== "ExplicitClosure" &&
      callable.kind !== "ImplicitClosure"
    ? labelsOf(callable) ?? []
    : params.map(() => undefined);
  let resultNode = fnType?.children.find((c) => c.kind === "ReturnType")
    ?.children[0];
  if (entity?.kind === "Accessor" && entity.text === "getter") {
    const v = entity.children[0];
    if (v.kind === "Variable") resultNode = v.children[2];
  }
  const abiParams = specializedParams(params.length, a.specializations);
  const isStatic = entity?.kind === "Static" ||
    (entity?.kind === "Accessor" && entity.children[0]?.kind === "Static");
  return {
    path,
    owner,
    ownerKind,
    kind: entity ? entityKind(entity) : auxiliaryName(root),
    labels: labels.length === params.length
      ? labels
      : params.map(() => undefined),
    params,
    paramNominals: nodes.map(nominal),
    result: resultNode ? render(resultNode) : undefined,
    resultNominal: nominal(resultNode),
    isStatic,
    isAsync: !!fnType?.children.some((c) => c.kind === "AsyncAnnotation"),
    throws: !!fnType?.children.some((c) =>
      c.kind === "ThrowsAnnotation" || c.kind === "TypedThrowsAnnotation"
    ),
    throwsType: nominal(
      fnType?.children.find((c) => c.kind === "TypedThrowsAnnotation")
        ?.children[0],
    )?.name,
    wrappers: a.wrappers,
    abiParams,
    text: a.text,
  };
}

/**
 * Apply `Tf` argument kinds: `n`/`g`/`x`/`o` keep an argument, `d` drops it.
 * Any other kind changes the argument's ABI, so only the parameters before
 * it are still known. Arguments beyond the source parameters are `self`.
 */
function specializedParams(count: number, specs: string[]): number[] {
  const all = Array.from({ length: count }, (_, i) => i);
  if (specs.length === 0) return all;
  if (specs.length > 1) return [];
  const args = specs[0].split("_")[0];
  const kinds = args.match(/[a-z][A-Z]*/g) ?? [];
  if (kinds.join("") !== args) return [];
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const kind = kinds[i];
    if (kind === undefined) return out;
    if (kind === "d" || kind.startsWith("d")) continue;
    if (!/^[ngxo]$/.test(kind)) return out;
    out.push(i);
  }
  return out;
}

function ownerKindOf(ctx: SwiftNode): string | undefined {
  if (ctx.kind === "Extension") return ownerKindOf(ctx.children[1]);
  return NOMINAL_KINDS.has(ctx.kind) ? ctx.kind : undefined;
}

function innerContext(n: SwiftNode): SwiftNode {
  let e = n;
  while (e.kind === "Static" || e.kind === "Accessor") e = e.children[0];
  return e.children[0] ?? e;
}

function auxiliaryName(root: SwiftNode): string {
  switch (root.kind) {
    case "TypeMetadataAccessFunction":
      return "metadataAccessor";
    case "TypeMetadataCompletionFunction":
      return "metadataCompletion";
    case "TypeMetadataInstantiationFunction":
      return "metadataInstantiation";
    case "ObjCMetadataUpdateFunction":
      return "objcMetadataUpdate";
    case "LazyProtocolWitnessTableAccessor":
      return `${render(root.children[1]?.children[1])}.witnessTable`;
    case "BaseWitnessTableAccessor":
      return `${render(root.children[1])}.baseWitnessTable`;
    case "AssociatedTypeWitnessTableAccessor":
      return "associatedWitnessTable";
    case "AssociatedTypeMetadataAccessor":
      return "associatedTypeMetadata";
    case "TypeMetadataDemanglingCache":
    case "TypeMetadataDemanglingCacheVariable":
      return "demanglingCache";
    case "GlobalVariableOnceFunction":
      return "once";
    case "GlobalVariableOnceToken":
      return "onceToken";
    default:
      if (root.kind.startsWith("ValueWitness:")) return root.kind.slice(13);
      return root.kind.charAt(0).toLowerCase() + root.kind.slice(1);
  }
}

/**
 * Dotted, identifier-safe display name for a symbol: the entity path joined
 * by dots, with async continuation parts numbered so distinct functions keep
 * distinct names (`Digues.AppModel.load.resume1`).
 */
export function swiftDisplayName(symbol: string | undefined): string | undefined {
  const info = swiftSymbolInfo(symbol);
  if (!info) return undefined;
  const a = demangleAssembled(symbol)!;
  const parts = [...info.path];
  for (const n of a.wrappers) {
    if (n === "PartialApplyForwarder" || n === "PartialApplyObjCForwarder") {
      parts.push("partialApply");
    }
  }
  const stack = asyncPartIndex(symbol);
  if (stack !== undefined) parts.push(`resume${stack}`);
  if (/\.resume\.(\d+)$/.test(symbol ?? "")) {
    parts.push(`resume${symbol!.match(/\.resume\.(\d+)$/)![1]}`);
  }
  return parts.join(".");
}

function asyncPartIndex(symbol: string | undefined): number | undefined {
  const m = symbol?.match(/T[QY](\d*)_(?:Tm)?$/);
  if (!m) return undefined;
  return m[1] === "" ? 0 : Number(m[1]) + 1;
}

// -- character classes -------------------------------------------------------

function isDigit(c: string): boolean {
  return c >= "0" && c <= "9";
}

function isLower(c: string): boolean {
  return c >= "a" && c <= "z";
}

function isUpper(c: string): boolean {
  return c >= "A" && c <= "Z";
}

function isLetter(c: string): boolean {
  return isLower(c) || isUpper(c);
}

function isWordStart(c: string): boolean {
  return c !== "" && !isDigit(c) && c !== "_";
}

function isWordEnd(c: string, prev: string): boolean {
  if (c === "_" || c === "") return true;
  return !isUpper(prev) && isUpper(c);
}

function genericParamName(depth: number, index: number): string {
  let name = "";
  let i = index;
  do {
    name = String.fromCharCode(65 + (i % 26)) + name;
    i = Math.floor(i / 26) - 1;
  } while (i >= 0);
  return depth > 0 ? name + depth : name;
}

function decodePunycode(input: string): string {
  // Swift's punycode variant: base 36 with digits 'a'-'z' then 'A'-'J'.
  const base = 36, tmin = 1, tmax = 26, skew = 38, damp = 700;
  let n = 128, i = 0, bias = 72;
  const out: number[] = [];
  let delim = input.lastIndexOf("_");
  if (delim > 0) {
    for (let k = 0; k < delim; k++) out.push(input.charCodeAt(k));
    delim++;
  } else delim = 0;
  const digit = (c: string): number => {
    if (c >= "a" && c <= "z") return c.charCodeAt(0) - 97;
    if (c >= "A" && c <= "J") return c.charCodeAt(0) - 65 + 26;
    throw new Failure();
  };
  let pos = delim;
  while (pos < input.length) {
    const oldi = i;
    let w = 1;
    for (let k = base;; k += base) {
      if (pos >= input.length) throw new Failure();
      const d = digit(input[pos++]);
      i += d * w;
      const t = k <= bias ? tmin : k >= bias + tmax ? tmax : k - bias;
      if (d < t) break;
      w *= base - t;
    }
    const len = out.length + 1;
    let delta = oldi === 0 ? Math.floor((i - oldi) / damp) : (i - oldi) >> 1;
    delta += Math.floor(delta / len);
    let k = 0;
    while (delta > ((base - tmin) * tmax) >> 1) {
      delta = Math.floor(delta / (base - tmin));
      k += base;
    }
    bias = k + Math.floor(((base - tmin + 1) * delta) / (delta + skew));
    n += Math.floor(i / len);
    i %= len;
    out.splice(i, 0, n);
    i++;
  }
  return String.fromCodePoint(...out);
}
