// Records this browser tab to a video file: MP4 where the browser can write it,
// else WebM.
import { mp4 } from "./mp4.mjs";
import { splice, stopwatch, tailStart } from "./pace.mjs";

const FRAME_MS = 1000 / 30;
const BITRATE = 8_000_000;
const TYPES = ['video/mp4;codecs="avc1.640033"', 'video/mp4;codecs="avc1.42E01F"', "video/webm;codecs=vp9", "video/webm"];

/** In real time. */
function plainWriter(canvas) {
  const mimeType = TYPES.find((type) => MediaRecorder.isTypeSupported(type));
  const recorder = new MediaRecorder(canvas.captureStream(30), { mimeType, videoBitsPerSecond: BITRATE });
  const parts = [];
  recorder.addEventListener("dataavailable", ({ data }) => parts.push(data));
  const stopped = new Promise((done) => recorder.addEventListener("stop", done));
  recorder.start(1000);
  return {
    frame() {}, // it watches the canvas by itself
    pace() {},
    hold(on) {
      if (on && recorder.state === "recording") recorder.pause();
      if (!on && recorder.state === "paused") recorder.resume();
    },
    async finish() {
      recorder.stop();
      await stopped;
      const type = recorder.mimeType.split(";")[0];
      return { blob: new Blob(parts, { type }), extension: type.split("/")[1] };
    },
  };
}

const encoding = ({ width, height }) => ({ codec: "avc1.640028", width, height, bitrate: BITRATE, framerate: 30, avc: { format: "avc" } });

/** An encoder that hands out its frames with the `real` time they were taken at. */
function h264(canvas, onFrame) {
  const taken = new Map(); // timestamp: real time
  const state = { config: null, failure: null };
  const encoder = new VideoEncoder({
    output(chunk, meta) {
      const description = meta?.decoderConfig?.description;
      if (description) state.config = ArrayBuffer.isView(description) ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength) : new Uint8Array(description);
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      onFrame({ data, real: taken.get(chunk.timestamp), key: chunk.type === "key" });
      taken.delete(chunk.timestamp);
    },
    error: (error) => (state.failure = error),
  });
  encoder.configure(encoding(canvas));
  return {
    state,
    busy: () => state.failure || encoder.encodeQueueSize > 8,
    /** `clock` is the time in the video, by which the encoder spends its bits. */
    encode(real, clock, keyFrame) {
      const timestamp = Math.round(clock * 1000);
      taken.set(timestamp, real);
      const frame = new VideoFrame(canvas, { timestamp });
      encoder.encode(frame, { keyFrame });
      frame.close();
    },
    async finish() {
      if (!state.failure) await encoder.flush();
      if (state.failure) throw state.failure;
      encoder.close();
    },
  };
}

/** With a part that plays faster than it happened; see pace.js. */
function pacedWriter(canvas) {
  const main = [];
  const dense = [];
  const mainEncoder = h264(canvas, (frame) => main.push(frame));
  const denseEncoder = h264(canvas, (frame) => {
    dense.push(frame);
    if (frame.key) dense.splice(0, Math.max(0, tailStart(dense, frame.real)));
  });
  const watch = stopwatch();
  const fast = { from: undefined, to: undefined, speed: 1 };
  let speed = 1;
  let last = -Infinity; // real time of the latest main frame
  let clock = 0;
  let sinceKey = Infinity;
  let denseCount = 0;
  return {
    /** Takes the canvas as it is now. `sign` draws the speed on it. */
    hold: watch.hold,
    frame(sign) {
      if (watch.held()) return;
      const real = watch.now();
      if (speed > 1) {
        if (!denseEncoder.busy()) denseEncoder.encode(real, real, denseCount++ % 15 === 0);
        sign(speed);
      }
      if (real - last < FRAME_MS * speed - 5 || mainEncoder.busy()) return;
      if (last >= 0) clock += (real - last) / speed;
      last = real;
      mainEncoder.encode(real, clock, sinceKey >= 60);
      sinceKey = sinceKey >= 60 ? 1 : sinceKey + 1;
    },
    pace(next) {
      const real = watch.now();
      if (next > 1 && speed === 1) Object.assign(fast, { from: real, speed: next });
      if (next === 1 && speed > 1) {
        fast.to = real;
        // What follows comes after frames of the other encoder: it starts afresh.
        sinceKey = Infinity;
        last = -Infinity;
      }
      speed = next;
    },
    async finish() {
      const end = watch.now();
      await Promise.all([mainEncoder.finish(), denseEncoder.finish()]);
      if (!main.length) throw new Error("No picture arrived.");
      const { config } = mainEncoder.state;
      // One file has one description, so both encoders must have chosen the same.
      const alike = String(config) === String(denseEncoder.state.config);
      const cut = splice({ main, dense: alike ? dense : [], ...fast, end });
      const { width, height } = canvas;
      return { blob: new Blob(mp4({ width, height, config, ...cut }), { type: "video/mp4" }), extension: "mp4" };
    },
  };
}

/**
 * Asks for the tab and starts. `size` is the video's `{ width, height }`, `crop`
 * gives the part of the page to show, `paced` allows `pace`. Resolves once it
 * records to `{ stop, pace, hold, finished }`: nothing is recorded between `hold(true)`
 * and `hold(false)`, and what is between `pace(4)` and `pace(1)`
 * plays 4 times as fast, but for its last seconds, with a sign that says so where
 * the page has the element `sign`. `finished` resolves to `{ blob, extension }`, also when the browser's own
 * "Stop sharing" ends it. Rejects when the person declines.
 */
export async function record({ ground, size, crop, sign, paced = false }) {
  if (paced) {
    const support = await globalThis.VideoEncoder?.isConfigSupported(encoding(size)).catch(() => null);
    if (!support?.supported) throw new Error("it has no H.264 encoder, which a faster video needs. Set Video speed to 1× or use Chrome.");
  }
  const shared = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: 30, cursor: "motion" },
    audio: false,
    preferCurrentTab: true,
    selfBrowserSurface: "include",
  });
  const video = Object.assign(document.createElement("video"), { srcObject: shared, muted: true });
  await video.play();
  // By way of a canvas, so the video keeps one size while the tab changes its own
  // (full screen, the browser's sharing bar). The margins take the page's colour.
  const canvas = Object.assign(document.createElement("canvas"), size);
  const context = canvas.getContext("2d", { alpha: false });
  const draw = () => {
    const part = crop();
    const pixels = video.videoWidth / innerWidth;
    const scale = Math.min(size.width / part.width, size.height / part.height);
    const [width, height] = [part.width * scale, part.height * scale];
    context.fillStyle = ground;
    context.fillRect(0, 0, size.width, size.height);
    context.drawImage(
      video,
      ...[part.x, part.y, part.width, part.height].map((value) => value * pixels),
      ...[(size.width - width) / 2, (size.height - height) / 2, width, height],
    );
  };
  const drawSign = (speed) => {
    const part = crop();
    const place = sign.getBoundingClientRect();
    const scale = Math.min(size.width / part.width, size.height / part.height);
    const x = (size.width - part.width * scale) / 2 + (place.x - part.x) * scale;
    const y = (size.height - part.height * scale) / 2 + (place.y - part.y) * scale;
    const [width, height] = [place.width * scale, place.height * scale];
    context.fillStyle = "#ffd84d";
    context.beginPath();
    context.roundRect(x, y, width, height, height / 2);
    context.fill();
    context.fillStyle = ground;
    context.font = `700 ${height * 0.62}px Inter, sans-serif`;
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillText(`Video at ${speed}× speed`, x + width / 2, y + height * 0.54);
  };
  draw();
  const writer = (paced ? pacedWriter : plainWriter)(canvas);
  const timer = setInterval(() => {
    draw();
    writer.frame(drawSign);
  }, FRAME_MS);

  let stop;
  const finished = new Promise((resolve) => (stop = resolve)).then(() => {
    clearInterval(timer);
    const file = writer.finish();
    for (const track of shared.getTracks()) track.stop();
    return file;
  });
  shared.getVideoTracks()[0].addEventListener("ended", stop);
  return { stop, pace: writer.pace, hold: writer.hold, finished };
}
