// Sequence files for specs that need real ones.

// An FSEQ v2 file, uncompressed: 32-byte header, the sparse range table,
// then the variable headers (an "mf" media file name, as xLights writes, and
// any others), then the frames.
// ranges:  sparse ranges [start (0-based), count]; `channels` is then the
//          channels per frame, their total.
// headers: more variable headers, [code, data] (e.g. xLights' 'eS').
// id:      the unique ID (bytes 24-31); xLights sets it to the render time
//          in microseconds.
export function fseqV2(o: {
  stepMs: number; channels: number; frames: number; media?: string;
  ranges?: [number, number][]; headers?: [string, Buffer][]; id?: bigint;
}): Buffer {
  const vars: Buffer[] = [];
  const header = (code: string, data: Buffer) => {
    const v = Buffer.alloc(4);
    v.writeUInt16LE(4 + data.length, 0);
    v.write(code, 2, 'latin1');
    vars.push(v, data);
  };
  if (o.media) {
    header('mf', Buffer.from(o.media + '\0', 'latin1'));
  }
  for (const [code, data] of o.headers ?? []) {
    header(code, data);
  }
  const ranges = o.ranges ?? [];
  const table = Buffer.alloc(6 * ranges.length);
  ranges.forEach(([start, count], i) => {
    table.writeUIntLE(start, 6 * i, 3);
    table.writeUIntLE(count, 6 * i + 3, 3);
  });
  const varLen = vars.reduce((n, b) => n + b.length, 0);
  const varStart = 32 + table.length;
  const offset = varStart + varLen;
  const h = Buffer.alloc(32);
  h.write('PSEQ', 0, 'latin1');
  h.writeUInt16LE(offset, 4);
  h.writeUInt8(0, 6); // minor
  h.writeUInt8(2, 7); // major
  h.writeUInt16LE(varStart, 8); // where the variable headers start
  h.writeUInt32LE(o.channels, 10);
  h.writeUInt32LE(o.frames, 14);
  h.writeUInt8(o.stepMs, 18);
  h.writeUInt8(ranges.length, 22);
  h.writeBigUInt64LE(o.id ?? 0n, 24);
  return Buffer.concat([h, table, ...vars, Buffer.alloc(o.channels * o.frames, 0x10)]);
}
