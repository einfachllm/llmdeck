// Writes H.264 frames into an MP4 file. Only what one silent video track needs.
const TICKS = 90_000; // per second

const text = (value) => [...value].map((letter) => letter.charCodeAt(0));
const u16 = (value) => [(value >> 8) & 255, value & 255];
const u32 = (value) => [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
const zeros = (count) => new Array(count).fill(0);
const box = (type, ...parts) => {
  const body = parts.flat();
  return [...u32(body.length + 8), ...text(type), ...body];
};
const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].flatMap(u32);

/**
 * The file as parts for a Blob. `frames` are `{ data: Uint8Array, at, key }` in
 * order, `at` in seconds; the last one stays until `end`. `config` is the avcC
 * record the encoder describes its stream with.
 */
export function mp4({ width, height, config, frames, end }) {
  const ticks = [...frames.map(({ at }) => at), end].map((at) => Math.round((at - frames[0].at) * TICKS));
  const total = u32(ticks.at(-1));
  const durations = frames.map((_, i) => ticks[i + 1] - ticks[i]);
  const keys = frames.flatMap(({ key }, i) => (key ? [i + 1] : []));
  const ftyp = box("ftyp", text("isom"), u32(0x200), text("isomiso2avc1mp41"));
  const moov = (offset) =>
    box(
      "moov",
      box("mvhd", zeros(12), u32(TICKS), total, u32(0x10000), u16(0x100), zeros(10), MATRIX, zeros(24), u32(2)),
      box(
        "trak",
        box("tkhd", u32(3), zeros(8), u32(1), zeros(4), total, zeros(16), MATRIX, u16(width), zeros(2), u16(height), zeros(2)),
        box(
          "mdia",
          box("mdhd", zeros(12), u32(TICKS), total, u16(0x55c4), zeros(2)), // language: undetermined
          box("hdlr", zeros(8), text("vide"), zeros(12), text("video"), zeros(1)),
          box(
            "minf",
            box("vmhd", u32(1), zeros(8)),
            box("dinf", box("dref", zeros(4), u32(1), box("url ", u32(1)))),
            box(
              "stbl",
              box(
                "stsd",
                zeros(4),
                u32(1),
                box(
                  "avc1",
                  [...zeros(6), ...u16(1), ...zeros(16), ...u16(width), ...u16(height), ...u32(0x480000), ...u32(0x480000)],
                  [...zeros(4), ...u16(1), ...zeros(32), ...u16(24), ...u16(0xffff)],
                  box("avcC", [...config]),
                ),
              ),
              box("stts", zeros(4), u32(frames.length), durations.flatMap((duration) => [...u32(1), ...u32(duration)])),
              box("stss", zeros(4), u32(keys.length), keys.flatMap(u32)),
              box("stsc", zeros(4), u32(1), u32(1), u32(frames.length), u32(1)),
              box("stsz", zeros(8), u32(frames.length), frames.flatMap(({ data }) => u32(data.length))),
              box("stco", zeros(4), u32(1), u32(offset)),
            ),
          ),
        ),
      ),
    );
  // The offset's value does not change the size of the box that holds it.
  const offset = ftyp.length + moov(0).length + 8;
  const size = frames.reduce((sum, { data }) => sum + data.length, 8);
  return [new Uint8Array([...ftyp, ...moov(offset), ...u32(size), ...text("mdat")]), ...frames.map(({ data }) => data)];
}
