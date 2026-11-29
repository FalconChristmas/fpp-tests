import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { putFile } from './settings-file';

// scripts/media_report.php, the Troubleshooting page's Media Files report, on
// a library of videos, images and audio with the cases that change what it
// says: anamorphic and interlaced video, a video with no soundtrack, an MP3
// whose cover art is not a video, a file that is not media at all, and a card
// that runs the audio engine above the configured rate.  The player has no
// ffprobe: each scratch "media file" holds the JSON ffprobe would print for
// it, and a stand-in ffprobe prints it back (or, for "ERR:<text>", fails with
// that text the way ffprobe does).  scenarios/test_media_report.py checks the
// sample-rate judgement on real WAV headers; this is the rest of the report.

test.skip(!container, 'runs PHP inside the run-web.sh container');

const SCRATCH = '/tmp/fpp-tests-media-report';
const BIN = `${SCRATCH}/bin`;
const PWCONF = `${SCRATCH}/pipewire.conf.d`;
const MUSIC = `${SCRATCH}/music`;
const VIDEOS = `${SCRATCH}/videos`;
const IMAGES = `${SCRATCH}/images`;

const FFPROBE = [
  '#!/bin/sh',
  'for f; do :; done',
  'case "$(head -c 4 "$f")" in',
  '  ERR:) echo "[mov,mp4,m4a @ 0x5581c0] $f: $(tail -c +5 "$f")" >&2; exit 1 ;;',
  'esac',
  'cat "$f"',
  '',
].join('\n');

function media(path: string, streams: object[], format: object) {
  putFile(path, JSON.stringify({ streams, format }));
}

function sinkConf(engine: number, configured: number) {
  putFile(`${PWCONF}/95-fpp-alsa-sink.conf`, `# configured rate: ${configured}\ncontext.properties = {\n    default.clock.rate = ${engine}\n}\n`);
}

function report(...args: string[]): string {
  return inPlayer('env', `PATH=${BIN}:/usr/local/bin:/usr/bin:/bin`, 'php', '/opt/fpp/scripts/media_report.php',
    `--pwconf=${PWCONF}`, `--music=${MUSIC}`, `--videos=${VIDEOS}`, `--images=${IMAGES}`, ...args);
}

test.beforeEach(() => {
  inPlayer('mkdir', '-p', BIN, PWCONF, MUSIC, VIDEOS, IMAGES);
  putFile(`${BIN}/ffprobe`, FFPROBE);
  inPlayer('chmod', '755', `${BIN}/ffprobe`);
});
test.afterEach(() => inPlayer('rm', '-rf', SCRATCH));

function seedLibrary() {
  media(`${VIDEOS}/show.mp4`, [
    { codec_type: 'video', codec_name: 'h264', profile: 'High', width: 1920, height: 1080, avg_frame_rate: '25/1', field_order: 'progressive', pix_fmt: 'yuv420p', nb_frames: '2500' },
    { codec_type: 'audio', codec_name: 'aac', profile: 'LC', sample_rate: '44100', channels: 2, bit_rate: '128000' },
  ], { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '100.0', size: '62500000', bit_rate: '5128000' });
  media(`${VIDEOS}/old.mpg`, [
    { codec_type: 'video', codec_name: 'mpeg2video', profile: 'Main', width: 720, height: 576, sample_aspect_ratio: '64:45', display_aspect_ratio: 'N/A', avg_frame_rate: '0/0', r_frame_rate: '30000/1001', field_order: 'tt', pix_fmt: 'yuv420p', bit_rate: '6000000' },
  ], { format_name: 'mpeg', duration: '3725.0', size: '2800000000' });
  media(`${IMAGES}/logo.png`, [
    { codec_type: 'video', codec_name: 'png', width: 1000, height: 1000, pix_fmt: 'rgba' },
  ], { format_name: 'png_pipe', size: '40000' });
  media(`${IMAGES}/snow.gif`, [
    { codec_type: 'video', codec_name: 'gif', width: 640, height: 480, pix_fmt: 'bgra', display_aspect_ratio: '4:3' },
  ], { format_name: 'gif', size: '900000' });
  media(`${MUSIC}/song.mp3`, [
    { codec_type: 'audio', codec_name: 'mp3', sample_rate: '48000', channels: 2 },
    { codec_type: 'video', codec_name: 'mjpeg', width: 500, height: 500, disposition: { attached_pic: 1 } },
  ], { format_name: 'mp3', duration: '200.4', size: '4800000', bit_rate: '192000' });
  media(`${MUSIC}/master.flac`, [
    { codec_type: 'audio', codec_name: 'flac', sample_rate: '96000', channels: 1, sample_fmt: 's16' },
  ], { format_name: 'flac', duration: '60', size: '9000000', bit_rate: '1400000' });
  putFile(`${MUSIC}/notes.wav`, 'ERR:Invalid data found when processing input');
  putFile(`${MUSIC}/.DS_Store`, 'ERR:should never be probed');
}

test('videos, images and cover art are told apart and described', () => {
  seedLibrary();
  sinkConf(96000, 48000);
  const out = report();

  // The card runs at twice the configured rate: 48 kHz audio is the
  // hardware's to upsample, 96 kHz is already there, 44.1 kHz is resampled.
  expect(out).toContain('Audio engine rate : 96 kHz  (95-fpp-alsa-sink.conf)');
  expect(out).toContain('Configured rate   : 48 kHz');
  expect(out).toContain('96 kHz is the lowest rate this hardware supports (48 kHz configured).');
  expect(out).toContain('Audio at 48 kHz is upsampled by the hardware');
  expect(out).toContain('Resampling (engine 96 kHz, configured 48 kHz)');
  expect(out).toContain('Video soundtracks to convert to 48 kHz: 1 of 1 with sound');
  expect(out).toContain('Hardware upsample, not counted above: 1 audio file, 0 video soundtracks');
  expect(out).toContain('At the engine rate (96 kHz): 1 audio file, 0 video soundtracks');
  expect(out).toContain('Convert these to 48 kHz, the configured rate, not 96 kHz, the engine rate.');
  expect(out).toMatch(/Result +: 2 audio, 2 video, 2 image, 1 not readable as media/);

  // Cover art leaves the MP3 an audio file; the lossy MP3 has no bit depth,
  // the FLAC's comes from its sample format.
  expect(out).toMatch(/48000 +1 +50%   <-- hardware upsample \(x2 to 96 kHz\)/);
  expect(out).toMatch(/Bit depth +Files +Share\n16-bit +1 +100%/);

  // Video: the profile in the codec, the pixel shape in the aspect ratio,
  // field order, NTSC frame rate, and the video bit rate without the audio.
  expect(out).toContain('Video files (2)');
  expect(out).toMatch(/h264 \(High\) +1 +50%/);
  expect(out).toMatch(/Aspect ratio +Files +Share\n16:9 +2 +100%/);
  expect(out).toMatch(/Frame rate +Files +Share\n(25 +1 +50%\n29\.97 +1 +50%|29\.97 +1 +50%\n25 +1 +50%)/);
  expect(out).toMatch(/interlaced +1 +50%/);
  expect(out).toMatch(/progressive +1 +50%/);
  expect(out).toContain('1 video file has no soundtrack.');
  expect(out).toMatch(/show\.mp4 +MP4 +h264 \(High\) +1920x1080 +16:9 +25 +yuv420p +5000 +aac \(LC\) +44100 +2 +128 +1:40 +59\.6 MB +audio resampled/);
  expect(out).toMatch(/old\.mpg +MPG +mpeg2video \(Main\) +720x576 +16:9 +29\.97 +yuv420p +6000 +- +- +- +- +1:02:05 +2\.6 GB/);

  // Images: a pipe or image2 demuxer, or a GIF, is a still whatever it holds.
  expect(out).toContain('Image files (2)');
  expect(out).toMatch(/logo\.png +PNG +png +1000x1000 +1:1 +rgba +39\.1 KB/);
  expect(out).toMatch(/snow\.gif +GIF +gif +640x480 +4:3 +bgra +878\.9 KB/);

  // ffprobe's complaint without its demuxer tag or the path; dotfiles skipped.
  expect(out).toContain('Not readable as media (1)');
  expect(out).toContain('notes.wav  --  Invalid data found when processing input');
  expect(out).not.toContain('DS_Store');
});

test('a file at the configured rate on a card that cannot run it is reported on its own', () => {
  media(`${MUSIC}/cd.wav`, [{ codec_type: 'audio', codec_name: 'pcm_s16le', sample_rate: '44100', channels: 2, bits_per_sample: 16 }],
    { format_name: 'wav', duration: '30', size: '5292044', bit_rate: '1411200' });
  media(`${VIDEOS}/clip.mp4`, [
    { codec_type: 'video', codec_name: 'h264', width: 1280, height: 720, avg_frame_rate: '30/1', pix_fmt: 'yuv420p', bit_rate: '2000000' },
    { codec_type: 'audio', codec_name: 'aac', sample_rate: '44100', channels: 2, bit_rate: '128000' },
  ], { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '10', size: '2660000' });
  sinkConf(48000, 44100);
  const out = report();
  expect(out).toContain('48 kHz is not a whole multiple of 44.1 kHz');
  expect(out).toContain('Already at 44.1 kHz but still resampled: 1 audio file, 1 video soundtrack');
  expect(out).toMatch(/44100 +1 +100%   <-- resampled to 48 kHz \(not a multiple of 44\.1 kHz\)/);
  expect(out).toContain('Nothing needs converting.');
});

test('the summary form names no files, and a long name is clipped to the line', () => {
  seedLibrary();
  const long = `${'a-very-long-sequence-name-'.repeat(8)}.mp4`;
  media(`${VIDEOS}/${long}`, [{ codec_type: 'video', codec_name: 'hevc', width: 3840, height: 1600, avg_frame_rate: '24/1' }],
    { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '5', size: '1000' });
  putFile(`${MUSIC}/${'b'.repeat(120)}.wav`, 'ERR:');

  const full = report();
  // No PipeWire configuration in the scratch directory: assumed 48 kHz.
  expect(full).toContain('Audio engine rate : 48 kHz  (assumed, no PipeWire configuration found)');
  expect(full).toMatch(/a-very-long-sequence-[a-z-]*… +MP4 +hevc +3840x1600 +2\.40:1 +24 /);
  expect(full).toContain(`${'b'.repeat(99)}…  --  no audio or video streams`);

  const summary = report('--summary');
  expect(summary).toContain('Video files (3)');
  expect(summary).toContain('2 files were not readable as media.');
  expect(summary).toMatch(/Scanned videos +: 3 files, [0-9.]+ (B|KB)  \(videos\)/);
  for (const name of ['show.mp4', 'logo.png', 'notes.wav', 'a-very-long']) expect(summary).not.toContain(name);
});

test('a library it runs out of time on, or finds nothing in, says so', () => {
  seedLibrary();
  const cut = report('--budget=0');
  expect(cut).toMatch(/\*\* Stopped after 0 s having looked at 0 of 7 files so the page does not time out\. The totals below cover only those files\. \*\*/);
  expect(cut).not.toContain('No media files were found.');

  inPlayer('sh', '-c', `rm -rf ${MUSIC}/* ${VIDEOS} ${IMAGES}/*`);
  const empty = report();
  expect(empty).toContain('No media files were found.');
  expect(empty).toMatch(/Scanned videos +: folder not found  \(\/tmp\/fpp-tests-media-report\/videos\)/);
});

test('files that say little about themselves, and an engine below the configured rate', () => {
  // A video stream with no size or frame rate, PCM with no bit depth and no
  // duration, a subtitles-only file, and more unreadable files than are listed.
  media(`${VIDEOS}/bare.mkv`, [{ codec_type: 'video', codec_name: 'vp9' }], { format_name: 'matroska,webm', duration: '5' });
  media(`${MUSIC}/raw.wav`, [{ codec_type: 'audio', codec_name: 'pcm_mulaw', sample_rate: '48000', channels: 1 }], { format_name: 'wav' });
  media(`${MUSIC}/a-subs.mkv`, [{ codec_type: 'subtitle', codec_name: 'subrip' }], { format_name: 'matroska,webm' });
  for (let i = 0; i < 26; i++) putFile(`${MUSIC}/junk${String(i).padStart(2, '0')}.txt`, 'ERR:Invalid data found when processing input');
  sinkConf(44100, 48000);

  const out = report();
  expect(out).toContain('This hardware cannot run at 48 kHz, the rate configured.');
  expect(out).toMatch(/bare\.mkv +MKV +vp9 +0x0 +- +- +- +- /);
  expect(out).toMatch(/raw\.wav +WAV +pcm_mulaw +48000 +1 +- +- +- +/);
  expect(out).toContain('Not readable as media (27)');
  expect(out).toContain('a-subs.mkv  --  no audio or video streams');
  expect(out).toContain('junk23.txt  --  Invalid data found when processing input');
  expect(out).not.toContain('junk24.txt');
  expect(out).toContain('... and 2 more');

  // An option it does not know is refused with the usage line.
  let usage = '';
  try {
    report('--verbose');
  } catch (e: any) {
    usage = String(e.stderr);
  }
  expect(usage).toContain('Usage: media_report.php [--summary]');
});
