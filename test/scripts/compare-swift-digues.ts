// Optional comparisons linked from doc/swift-digues.md.
import { checkDiguesResumes } from "./digues-swift-resumes.ts";
import { checkEquality, witnessCounts } from "./digues-swift-equality.ts";
import { inspectWitnesses } from "./digues-swift-witnesses.ts";
import { checkGetters } from "./digues-swift-getters.ts";

// Addresses and the __stubs interval below are specific to this release.
const callTargets = [
  [0x100911488, "PowerSaving.isActive"],
  [0x100934478, "PollReducer.reduce"],
  [0x1009e49c0, "DataStorageSettings.choices"],
  [0x10092ebac, "PollState.percentage"],
  [0x10092f5ec, "PollState.voteCount"],
  [0x10092ec44, "PollState.voters"],
  [0x10092f76c, "PollState.wireSummary"],
  [0x1008c8b80, "DiguesTheme.BubbleColors.groupAuthorColor"],
  [0x1008b9fa4, "DiguesAvatarPalette.gradient"],
  [0x1008191e4, "LottieSticker.fits"],
  [0x100836cdc, "MessageReactors.avatars"],
  [0x1008ba248, "DiguesAvatarPalette.isEmojiCharacter"],
  [0x1008ba398, "DiguesAvatarPalette.initials"],
  [0x100822f54, "MessageLinks.isBotCommand"],
  [0x1007acf44, "BubbleContentKind.isLargeEmoji"],
  [0x1007f9784, "InlineQuery.parse"],
  [0x1007f9f74, "InlineQuery.suggestions"],
  [0x1009e40f8, "DataStorageSettings.mediaQualityTitle"],
  [0x1008341e8, "StickerSummary.isLottieFile"],
  [0x1007ef46c, "EmojiCatalog.matches"],
] as const;

const equalityTargets = [
  [0x10000556c, "Edges / PagingDirections"],
  [0x10004cec8, "Shared enum equality A"],
  [0x100054768, "Shared enum equality B"],
  [0x100071e90, "Shared empty equality"],
  [0x1002b3af0, "Shared integer pair"],
  [0x1002d3880, "Shared integer pair hash(into:)"],
  [0x1002d3828, "Shared integer pair hashValue"],
  [0x1009dafd4, "StorageUsage"],
  [0x1009e0eb8, "StorageUsage derived"],
  [0x1008bb098, "BubbleCornerRadii"],
  [0x1008bb02c, "BubbleCornerRadii hash(into:)"],
  [0x10061e8c0, "ProfileCardPose"],
  [0x10012f7e0, "ReactionFooterPacking.Result"],
  [0x1008388e4, "MosaicLayout.Tile"],
  [0x1005cdf78, "PeerInfoScreen.PhotoRequest"],
  [0x1003fb1e8, "ChatScreenContent.PhotoRequest"],
  [0x100413724, "ChatScreenContent.PhotoRequest derived"],
  [0x10076f2d8, "PendingChat"],
  [0x10076f714, "PendingChat derived"],
  [0x10076f330, "PendingWebxdc"],
  [0x100925c08, "PollOption / PollVoter and relay pairs"],
  [0x100789060, "Array of PollOption or Candidate"],
  [0x1007ec5f4, "ComposerMode"],
  [0x1008a716c, "ChatListStore.Row"],
  [0x1008b24f0, "ChatListStore.Row custom"],
  [0x1004c79ec, "ChatListSearchRowID"],
  [0x1004ca660, "ChatListSearchRowID derived"],
  [0x1004c7958, "ChatListSearchRowID hash(into:)"],
  [0x1004c78dc, "ChatListSearchRowID hashValue"],
  [0x1008baef4, "BubbleCornerRadii.hash implementation"],
  [0x1008597a8, "Shared String pair body"],
  [0x10091cb20, "Shared String pair forwarder"],
] as const;

const metadataTargets = [
  [0x10036e390, "VoicePlayback.playing"],
  [0x10036eafc, "VoicePlayback.recording"],
  [0x10036eb10, "VoicePlayback.playing (shared implementation)"],
  [0x10036e3a4, "VoicePlayback.position"],
  [0x10036ecbc, "VoicePlayback.duration"],
  [0x10036ecd0, "VoicePlayback.position (shared implementation)"],
  [0x10036ec2c, "VoicePlayback.messageID"],
  [0x10036f254, "VoicePlayback.sender"],
  [0x100264558, "VideoPlayback.isPlaying"],
  [0x100264694, "VideoPlayback.time"],
  [0x100264858, "VideoPlayback.duration"],
  [0x100265884, "VideoPlayback.progress"],
  [0x100223f94, "RowEntrance.quoteTextHidden"],
  [0x1002240cc, "RowEntrance.avatarHidden"],
  [0x100224264, "RowEntrance.fillHidden"],
  [0x100891564, "MessageDeliveryStatus.init(coreState:)"],
  [0x1008bd9ac, "MessageDeliveryStatus.label"],
  [0x1002982d4, "LottieFramesPlayer.Tier.maxFPS"],
  [0x100883614, "ChatFolderColor.init(rawValue:)"],
  [0x10088365c, "ChatFolderIncludeCategory.init(rawValue:)"],
  [0x1008836a4, "ChatFolderExcludeCategory.init(rawValue:)"],
  [0x1008c8bb4, "DiguesThemePreset.init(rawValue:)"],
  [0x1008db91c, "PeerInfoPane.init(rawValue:)"],
  [0x10091175c, "PowerFeature.init(rawValue:)"],
  [0x10083b7f8, "OpenAISpeechClient.RequestPayload.CodingKeys.init(rawValue:)"],
  [0x10085fdb4, "StickerPackInstall.Manifest.CodingKeys.init(rawValue:)"],
  [0x10003ffb4, "SplitRoot.columnWidth"],
  [0x10022b9ec, "HistoryMessageCell.validFlightRects"],
] as const;

// The addresses are grouped by source declaration. Only the first address
// in each group is a source entry. The others have compiler resume indices.
const asyncGroups = [
  ["AppCatalogue.decodeIcon", [0x100054538, 0x100054550]],
  ["WebxdcStore.decodeIcon", [
    0x10037c32c,
    0x10037c398,
    0x10037c534,
    0x10037c574,
  ]],
  ["MessageNotification.imageData", [0x100786164, 0x100786270]],
  ["MessageNotification.avatarData", [
    0x10078677c,
    0x100786794,
    0x1007868b0,
    0x100786900,
    0x100786a40,
    0x100786a90,
  ]],
  ["LottieSticker.firstFrameImage", [
    0x100810dac,
    0x100810e90,
    0x100810ef4,
    0x100811400,
    0x100811458,
  ]],
  ["LottieSticker.animation", [0x1008114ac, 0x100811514]],
  ["LottieSticker.prepareForChat", [
    0x100811d0c,
    0x100811dec,
    0x100811e50,
    0x10081235c,
    0x1008123b4,
  ]],
  ["AppearanceStore.prepareWallpapers", [
    0x1008f5ff0,
    0x1008f6060,
    0x1008f61d4,
    0x1008f622c,
  ]],
  ["AppearanceStore.importPhoto", [
    0x1008ff314,
    0x1008ff3b4,
    0x1008ff43c,
    0x1008ff630,
  ]],
  ["AppearanceStore.persistPhoto", [
    0x1008ff66c,
    0x1008ff6d8,
    0x1008ff830,
    0x1008ff894,
    0x1008ff8d0,
  ]],
  ["AppearanceStore.readPhotos", [0x1009048ec, 0x100904974]],
  ["AppearanceStore.preparePhoto", [0x100907284, 0x100907304]],
  ["AppearanceStore.writePhoto", [0x1009076c4, 0x100907780]],
] as const;
const asyncTargets = asyncGroups.flatMap(([name, addresses]) =>
  addresses.map((addr, i) => [addr, i ? `${name} #${i}` : name] as const)
);

async function verify(path: string, expected: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    await Deno.readFile(path),
  );
  const hex = Array.from(
    new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  if (hex !== expected) throw Error(`Unexpected SHA-256 for ${path}: ${hex}`);
}

const metadata = Deno.args[0] === "--metadata";
const concurrency = Deno.args[0] === "--async";
const equality = Deno.args[0] === "--equality";
const witnesses = Deno.args[0] === "--witnesses";
const getters = Deno.args[0] === "--getters";
const paths = metadata || concurrency || equality || witnesses || getters
  ? Deno.args.slice(1)
  : Deno.args;
if (paths.length !== 2) {
  throw Error(
    "Usage: compare-swift-digues.ts [--metadata|--async|--equality|--witnesses|--getters] symbolized stripped",
  );
}
const [symbolized, stripped] = paths;
await verify(
  symbolized,
  "d5b7a2dfc2da5af13c2b907e7529cd0891ecdc2feb28b924e075f46f24375ff9",
);
await verify(
  stripped,
  "3e6f6d588ef0eb15fc5fd09da9152d5963d13c4996187791b03d283878714cc2",
);

const plugin = new URL("../../r2dq.r2.js", import.meta.url).pathname;
const dir = await Deno.makeTempDir({ prefix: "digues-swift-" });
console.log("Swift listings in " + dir);
const witnessRun = witnesses || getters
  ? await inspectWitnesses(symbolized, stripped, dir, getters)
  : undefined;
const targets = witnessRun?.targets ??
  (equality
    ? equalityTargets
    : concurrency
    ? asyncTargets
    : metadata
    ? metadataTargets
    : callTargets);
const hex = (n: number) => "0x" + n.toString(16);

async function compare(label: string, path: string, analyze: number[] = []) {
  const commands = [
    "pdqe.lang=swift; pdqe.color=false",
    // Let the UUID wrapper see its full chain after pdq has visited the
    // implementation. Exporting its lifted result as a C prototype breaks it.
    ...(getters ? ["af @ 0x1004091fc"] : []),
    ...analyze.map((a) => "af @ " + hex(a)),
    ...targets.map(([addr]) => {
      const a = hex(addr);
      return `?e BEGIN-${a}; af @ ${a}; pdq @ ${a}; ?e END-${a}`;
    }),
  ];
  const result = await new Deno.Command("r2", {
    args: [
      "-NN",
      "-q",
      "-e",
      "scr.color=0",
      "-i",
      plugin,
      ...commands.flatMap((c) => ["-c", c]),
      path,
    ],
    signal: AbortSignal.timeout(180000),
  }).output();
  const stderr = new TextDecoder().decode(result.stderr);
  if (!result.success) {
    throw Error(`${label}: r2 exited ${result.code}\n${stderr}`);
  }
  const output = new TextDecoder().decode(result.stdout);
  const bodies = new Map<number, string>();
  for (
    const [, addr, body] of output.matchAll(
      /^BEGIN-(0x[\da-f]+)\n([\s\S]*?)^END-\1$/gm,
    )
  ) {
    if (/\bfunc |^    var (?:id|rawValue): \w+ \{/m.test(body)) {
      bodies.set(Number(addr), body);
    }
  }

  const patterns = {
    flags: /\b(?:nf|vf|zf|cf)\b/g,
    gotos: /WARNING: unresolved goto/g,
    unknown: /reflow_unknown_effect\(/g,
    CLZ: /= CLZ\b/g,
    esil: /\besil_value_/g,
    argN: /\barg\d+:/g,
    ...(equality
      ? {
        zf: /\bzf\b/g,
        indirect: /reflow_control_indirect_jump\(/g,
        thunk: /\bclosure\.thunk\b/g,
        self: /\bself:/g,
      }
      : {}),
    ...(concurrency
      ? {
        thunk: /\bclosure\.thunk\b/g,
        switches: /\bswift_task_switch\(/g,
        zero: /\breturn 0\b/g,
        async: /\) async\b/g,
      }
      : {}),
    ...(metadata
      ? {
        thunk: /\bclosure\.thunk\b/g,
        triples: /\("d", "d", "d"\)/g,
      }
      : {}),
  };
  console.log("\n" + label);
  console.log([...Object.keys(patterns), "stubs", "function"].join("\t"));
  const totals = Array<number>(Object.keys(patterns).length + 1).fill(0);
  const stubs = new Set<number>();
  const listings = targets.map(([addr, name]) => {
    const body = bodies.get(addr);
    if (!body) throw Error(`${label}: no Swift body for ${name}\n${stderr}`);
    const counts = Object.values(patterns).map((pattern) =>
      body.match(pattern)?.length ?? 0
    );
    let calls = 0;
    for (const [, digits] of body.matchAll(/\b(\d+)\(/g)) {
      const target = Number(digits);
      const offset = target - 0x10154f24c;
      if (offset >= 0 && offset < 0x7890 && offset % 12 === 0) {
        stubs.add(target);
        calls++;
      }
    }
    counts.push(calls);
    counts.forEach((value, i) => totals[i] += value);
    console.log([...counts, name].join("\t"));
    return `// ${hex(addr)} ${name}\n${body}`;
  });
  await Deno.writeTextFile(`${dir}/${label}.txt`, listings.join("\n"));
  console.log(
    totals.join("\t") + "\t",
    `TOTAL (${bodies.size} bodies, ${stubs.size} distinct decimal stubs)`,
  );
  if (equality && !analyze.length) await checkEquality(bodies, label, dir);
  if (getters) await checkGetters(label, bodies, dir);
  else await witnessRun?.check(label, bodies);
  return [...stubs].sort((a, b) => a - b);
}

if (equality) await witnessCounts(symbolized, stripped);
if (concurrency) {
  await checkDiguesResumes(symbolized, stripped, asyncGroups);
}
await compare("symbolized", symbolized);
const stubs = await compare("stripped", stripped);
if (stubs.length && !witnessRun) {
  await compare("stripped-stubs", stripped, stubs);
}
