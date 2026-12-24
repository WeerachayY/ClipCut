// Loudness of a recording read with the browser's own decoder. Used when ffmpeg cannot read the sound
// (a codec it does not know) or reads nothing but silence.
import { mediabunny } from '../render/assets.js';

/**
 * Mean absolute level per 1/rate s, all channels together.
 * @param {File} file
 * @param {number} rate values per second
 * @param {{onTime?:(sec:number)=>void}} hooks
 * @returns {Promise<Float32Array|null>} null when there is no sound track the browser can decode
 */
export async function levelsViaBrowser(file, rate, { onTime } = {}) {
  const MB = await mediabunny();
  const input = new MB.Input({ formats: MB.ALL_FORMATS, source: new MB.BlobSource(file) });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track || !(await track.canDecode())) return null;
    const n = Math.ceil((await track.computeDuration()) * rate) + 1;
    const sum = new Float32Array(n);
    const count = new Uint16Array(n);
    let buf = new Float32Array(0);
    let said = 0;
    for await (const s of new MB.AudioSampleSink(track).samples()) {
      const { numberOfFrames: frames, numberOfChannels: channels, sampleRate, timestamp } = s;
      if (buf.length < frames) buf = new Float32Array(frames);
      for (let c = 0; c < channels; c++) {
        const plane = buf.subarray(0, frames);
        s.copyTo(plane, { planeIndex: c, format: 'f32-planar' });
        for (let i = 0; i < frames; i++) {
          const k = Math.floor((timestamp + i / sampleRate) * rate);
          if (k >= 0 && k < n) { sum[k] += Math.abs(plane[i]); count[k]++; }
        }
      }
      s.close();
      if (timestamp - said > 2) { said = timestamp; onTime?.(timestamp); }
    }
    for (let k = 0; k < n; k++) if (count[k]) sum[k] /= count[k];
    return sum;
  } finally { input.dispose?.(); }
}
