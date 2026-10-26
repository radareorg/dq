/** Bounded zlib decoder for compressed binary metadata (no host/Node dependencies). */
export function inflateZlib(input: Uint8Array, size: number): Uint8Array {
  if (
    size < 0 || size > 64 * 1024 * 1024 || input.length < 6 ||
    (input[0] & 15) !== 8 || (input[0] >>> 4) > 7 ||
    ((input[0] << 8) + input[1]) % 31 || (input[1] & 32)
  ) {
    throw new Error("unsupported zlib metadata");
  }
  let pos = 2, bits = 0, count = 0, out = 0;
  const output = new Uint8Array(size);
  const read = (n: number): number => {
    while (count < n) {
      if (pos >= input.length - 4) throw new Error("truncated deflate stream");
      bits |= input[pos++] << count;
      count += 8;
    }
    const value = bits & ((1 << n) - 1);
    bits >>>= n;
    count -= n;
    return value;
  };
  const tree = (lengths: number[]) => {
    const counts = Array(16).fill(0), next = Array(16).fill(0);
    for (const n of lengths) {
      if (n < 0 || n > 15) throw new Error("invalid Huffman length");
      counts[n]++;
    }
    let code = 0;
    for (let n = 1; n <= 15; n++) {
      code = (code + (n === 1 ? 0 : counts[n - 1])) * 2;
      if (code + counts[n] > 1 << n) {
        throw new Error("oversubscribed Huffman tree");
      }
      next[n] = code;
    }
    const left: number[] = [0], right: number[] = [0];
    lengths.forEach((n, symbol) => {
      if (!n) return;
      const value = next[n]++;
      let node = 0;
      for (let bit = n - 1; bit >= 0; bit--) {
        const side = value & (1 << bit) ? right : left;
        if (bit === 0) side[node] = -symbol - 1;
        else {
          if (!side[node]) {
            side[node] = left.length;
            left.push(0);
            right.push(0);
          }
          node = side[node];
          if (node < 0) throw new Error("invalid Huffman prefix");
        }
      }
    });
    return () => {
      let node = 0;
      for (let n = 0; n < 15; n++) {
        node = (read(1) ? right : left)[node];
        if (node < 0) return -node - 1;
        if (!node) break;
      }
      throw new Error("invalid Huffman code");
    };
  };
  const put = (value: number) => {
    if (out >= size) throw new Error("deflate output exceeds metadata size");
    output[out++] = value;
  };
  const lengthBase = [
    3,
    4,
    5,
    6,
    7,
    8,
    9,
    10,
    11,
    13,
    15,
    17,
    19,
    23,
    27,
    31,
    35,
    43,
    51,
    59,
    67,
    83,
    99,
    115,
    131,
    163,
    195,
    227,
    258,
  ];
  const lengthBits = [
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    1,
    1,
    1,
    1,
    2,
    2,
    2,
    2,
    3,
    3,
    3,
    3,
    4,
    4,
    4,
    4,
    5,
    5,
    5,
    5,
    0,
  ];
  const distanceBase = [
    1,
    2,
    3,
    4,
    5,
    7,
    9,
    13,
    17,
    25,
    33,
    49,
    65,
    97,
    129,
    193,
    257,
    385,
    513,
    769,
    1025,
    1537,
    2049,
    3073,
    4097,
    6145,
    8193,
    12289,
    16385,
    24577,
  ];
  const distanceBits = [
    0,
    0,
    0,
    0,
    1,
    1,
    2,
    2,
    3,
    3,
    4,
    4,
    5,
    5,
    6,
    6,
    7,
    7,
    8,
    8,
    9,
    9,
    10,
    10,
    11,
    11,
    12,
    12,
    13,
    13,
  ];
  let last = false;
  while (!last) {
    last = !!read(1);
    const kind = read(2);
    if (kind === 0) {
      bits = count = 0;
      const n = read(16), inverse = read(16);
      if ((n ^ inverse) !== 65535) throw new Error("invalid stored block");
      for (let i = 0; i < n; i++) put(read(8));
      continue;
    }
    let lit: () => number, dist: () => number;
    if (kind === 1) {
      lit = tree(
        Array.from(
          { length: 288 },
          (_, i) => i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8,
        ),
      );
      dist = tree(Array(32).fill(5));
    } else if (kind === 2) {
      const nl = read(5) + 257, nd = read(5) + 1, nc = read(4) + 4;
      const order = [
        16,
        17,
        18,
        0,
        8,
        7,
        9,
        6,
        10,
        5,
        11,
        4,
        12,
        3,
        13,
        2,
        14,
        1,
        15,
      ];
      const lengths = Array(19).fill(0);
      for (let i = 0; i < nc; i++) lengths[order[i]] = read(3);
      const code = tree(lengths), all: number[] = [];
      while (all.length < nl + nd) {
        const value = code();
        if (value < 16) all.push(value);
        else {
          if (value === 16 && !all.length) {
            throw new Error("missing repeat length");
          }
          const n = value === 16
            ? read(2) + 3
            : value === 17
            ? read(3) + 3
            : read(7) + 11;
          const previous = value === 16 ? all.at(-1)! : 0;
          for (let i = 0; i < n; i++) all.push(previous);
        }
        if (all.length > nl + nd) throw new Error("excess Huffman lengths");
      }
      if (!all[256]) throw new Error("missing end code");
      lit = tree(all.slice(0, nl));
      dist = tree(all.slice(nl));
    } else throw new Error("reserved deflate block");
    for (;;) {
      const symbol = lit();
      if (symbol < 256) put(symbol);
      else if (symbol === 256) break;
      else {
        const index = symbol - 257;
        if (index >= lengthBase.length) throw new Error("invalid match length");
        const n = lengthBase[index] + read(lengthBits[index]), d = dist();
        if (d >= distanceBase.length) throw new Error("invalid match distance");
        const offset = distanceBase[d] + read(distanceBits[d]);
        if (offset > out) throw new Error("match before output");
        for (let i = 0; i < n; i++) put(output[out - offset]);
      }
    }
  }
  if (out !== size) throw new Error("incorrect inflated metadata size");
  let a = 1, b = 0;
  for (let i = 0; i < output.length; i++) {
    a = (a + output[i]) % 65521;
    b = (b + a) % 65521;
  }
  const tail = input.length - 4;
  const checksum = input[tail] * 0x1000000 + (input[tail + 1] << 16) +
    (input[tail + 2] << 8) + input[tail + 3];
  if (((b * 65536 + a) >>> 0) !== checksum) {
    throw new Error("invalid zlib checksum");
  }
  return output;
}
