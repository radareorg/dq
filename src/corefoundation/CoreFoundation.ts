// Small, authoritative facts for CoreFoundation calls that radare2 commonly
// imports without prototypes. These facts guide argument recovery without
// coupling the renderers to a platform ABI.

export interface CoreFoundationCallInfo {
  /** Number of ABI value slots consumed before any aggregate reconstruction. */
  argumentCount: number;
  variadic?: boolean;
  returnType: string;
  encodingArguments?: number[];
  allocatorArguments?: number[];
  aggregateArguments?: Array<{
    start: number;
    count: number;
    constructor: string;
  }>;
}

const CALLS: Record<string, CoreFoundationCallInfo> = {
  CFStringAppend: { argumentCount: 2, returnType: "void" },
  CFStringAppendCharacters: { argumentCount: 3, returnType: "void" },
  CFStringAppendFormat: {
    argumentCount: 3,
    variadic: true,
    returnType: "void",
  },
  CFStringCompare: { argumentCount: 3, returnType: "long" },
  CFStringCreateArrayBySeparatingStrings: {
    argumentCount: 3,
    returnType: "void *",
    allocatorArguments: [0],
  },
  CFStringCreateCopy: {
    argumentCount: 2,
    returnType: "void *",
    allocatorArguments: [0],
  },
  CFStringCreateMutable: {
    argumentCount: 2,
    returnType: "void *",
    allocatorArguments: [0],
  },
  CFStringCreateMutableCopy: {
    argumentCount: 3,
    returnType: "void *",
    allocatorArguments: [0],
  },
  CFStringCreateWithCString: {
    argumentCount: 3,
    returnType: "void *",
    encodingArguments: [2],
    allocatorArguments: [0],
  },
  CFStringCreateWithFormat: {
    argumentCount: 3,
    variadic: true,
    returnType: "void *",
    allocatorArguments: [0],
  },
  CFStringCreateWithFormatAndArguments: {
    argumentCount: 4,
    returnType: "void *",
    allocatorArguments: [0],
  },
  CFStringCreateWithSubstring: {
    argumentCount: 4,
    returnType: "void *",
    allocatorArguments: [0],
    aggregateArguments: [{
      start: 2,
      count: 2,
      constructor: "CFRangeMake",
    }],
  },
  CFStringGetCString: {
    argumentCount: 4,
    returnType: "bool",
    encodingArguments: [3],
  },
  CFStringGetCStringPtr: {
    argumentCount: 2,
    returnType: "const char *",
    encodingArguments: [1],
  },
  CFStringGetLength: { argumentCount: 1, returnType: "long" },
  CFStringGetMaximumSizeForEncoding: {
    argumentCount: 2,
    returnType: "long",
    encodingArguments: [1],
  },
  CFStringHasPrefix: { argumentCount: 2, returnType: "bool" },
  CFStringHasSuffix: { argumentCount: 2, returnType: "bool" },
};

const STRING_ENCODINGS = new Map<number, string>([
  [0x0600, "kCFStringEncodingASCII"],
  [0x08000100, "kCFStringEncodingUTF8"],
]);

export function normalizeCoreFoundationName(name: string): string {
  return String(name || "").trim()
    .replace(/^(?:sym\.imp\.|sym\.|imp\.|reloc\.)/, "")
    .replace(/^_+/, "");
}

export function coreFoundationCallInfo(
  name: string,
): CoreFoundationCallInfo | undefined {
  return CALLS[normalizeCoreFoundationName(name)];
}

export function coreFoundationArgumentConstantName(
  name: string,
  index: number,
  value: number,
): string | undefined {
  const info = coreFoundationCallInfo(name);
  if (info?.allocatorArguments?.includes(index) && value === 0) {
    return "kCFAllocatorDefault";
  }
  return info?.encodingArguments?.includes(index)
    ? STRING_ENCODINGS.get(value)
    : undefined;
}
