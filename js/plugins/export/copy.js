// Lossless: copies the original video/audio packets. Seconds per hour of video, same quality and bitrate.
export default {
  handles: ['audio'], // music and volume: the picture is still copied, only the sound is mixed again
  id: 'copy',
  label: 'ไม่บีบอัด',
  description: 'เร็วที่สุด คุณภาพเท่าต้นฉบับ จุดตัดคลาดได้ 1–2 วินาที',
  speed: 'fast',
  snapToKeyframes: true,
  outputExtension: 'mp4',
  options: [],
  buildArgs({ listPath, outPath }) {
    return [
      '-hide_banner',
      '-f', 'concat', '-safe', '0', '-i', listPath,
      '-map', '0:v?', '-map', '0:a?',
      '-c', 'copy',
      '-avoid_negative_ts', 'make_zero',
      '-movflags', '+faststart',
      '-y', outPath,
    ];
  },
};
