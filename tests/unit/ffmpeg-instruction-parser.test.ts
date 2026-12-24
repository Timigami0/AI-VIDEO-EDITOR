import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import * as parser from '../../src/systems/cloud-workers/ffmpeg-instruction-parser.ts';
import { SimulatedWorkerAdapter } from '../../src/systems/cloud-workers/simulated-worker.ts';
import {
  buildFFmpegArgs,
  buildFFmpegRenderPlan,
  parseTimeToken,
} from '../../src/systems/cloud-workers/ffmpeg-instruction-parser.ts';

function argsFor(instruction: string, durationSec = 20, hasAudio = true): string[] {
  const plan = buildFFmpegRenderPlan(instruction);
  return buildFFmpegArgs({
    plan,
    inputPath: 'input.mp4',
    outputPath: 'output.mp4',
    media: { durationSec, hasAudio, hasVideo: true },
  });
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  return args[index + 1];
}

function occurrences(args: string[], flag: string): number {
  return args.filter((arg) => arg === flag).length;
}

describe('FFmpeg instruction parser', () => {
  it('parses timestamp tokens', () => {
    assert.equal(parseTimeToken('12'), 12);
    assert.equal(parseTimeToken('12.5s'), 12.5);
    assert.equal(parseTimeToken('00:01:30'), 90);
    assert.equal(parseTimeToken('01:05'), 65);
    assert.equal(parseTimeToken('1x'), null);
  });

  it('maps "trim the first X seconds" to a seek offset', () => {
    const plan = buildFFmpegRenderPlan('trim the first 5 seconds');
    assert.equal(plan.startSeconds, 5);
    const args = argsFor('trim the first 5 seconds');
    assert.equal(valueAfter(args, '-ss'), '5');
    assert.equal(valueAfter(args, '-t'), '15');
  });

  it('maps "cut from HH:MM:SS to HH:MM:SS" to a seek plus duration', () => {
    const plan = buildFFmpegRenderPlan('cut from 00:00:10 to 00:00:25');
    assert.equal(plan.startSeconds, 10);
    assert.equal(plan.durationSeconds, 15);
    const args = argsFor('cut from 00:00:10 to 00:00:25');
    assert.equal(valueAfter(args, '-ss'), '10');
    assert.equal(valueAfter(args, '-t'), '15');
  });

  it('maps "from X to Y" to a seek plus duration', () => {
    const plan = buildFFmpegRenderPlan('keep from 5 to 12');
    assert.equal(plan.startSeconds, 5);
    assert.equal(plan.durationSeconds, 7);
    const args = argsFor('keep from 5 to 12');
    assert.equal(valueAfter(args, '-ss'), '5');
    assert.equal(valueAfter(args, '-t'), '7');
  });

  it('keeps "trim to N seconds" as an output duration', () => {
    const plan = buildFFmpegRenderPlan('trim to 8 seconds');
    assert.equal(plan.durationSeconds, 8);
    assert.equal(plan.startSeconds, null);
    const args = argsFor('trim to 8 seconds');
    assert.equal(valueAfter(args, '-t'), '8');
    assert.equal(valueAfter(args, '-ss'), undefined);
  });

  it('maps resize and scale requests to a scale filter', () => {
    assert.equal(valueAfter(argsFor('resize to 1280x720'), '-vf'), 'scale=1280:720');
    assert.equal(valueAfter(argsFor('scale to 640x360'), '-vf'), 'scale=640:360');
  });

  it('maps speed up to setpts and atempo', () => {
    const args = argsFor('speed up by 1.25x');
    assert.equal(valueAfter(args, '-vf'), 'setpts=PTS/1.25');
    assert.equal(valueAfter(args, '-af'), 'atempo=1.25');
  });

  it('maps slow down to setpts and atempo', () => {
    const args = argsFor('slow down by 2x');
    assert.equal(valueAfter(args, '-vf'), 'setpts=PTS*2');
    assert.equal(valueAfter(args, '-af'), 'atempo=0.5');
  });

  it('chains atempo filters for speed factors outside the supported range', () => {
    assert.equal(valueAfter(argsFor('speed up by 4x'), '-af'), 'atempo=2,atempo=2');
    assert.equal(valueAfter(argsFor('slow down by 4x'), '-af'), 'atempo=0.5,atempo=0.5');
  });

  it('maps fade-in and fade-out to fade filters using the probed duration', () => {
    const args = argsFor('fade in and fade out');
    assert.equal(valueAfter(args, '-vf'), 'fade=t=in:st=0:d=1,fade=t=out:st=19:d=1');
  });

  it('maps volume adjustments to a volume filter', () => {
    assert.equal(valueAfter(argsFor('reduce volume by 30%'), '-af'), 'volume=0.7');
    assert.equal(valueAfter(argsFor('lower volume to 50%'), '-af'), 'volume=0.5');
    assert.equal(valueAfter(argsFor('make it louder'), '-af'), 'volume=1.2');
    assert.equal(valueAfter(argsFor('make it louder by 25%'), '-af'), 'volume=1.25');
    assert.equal(valueAfter(argsFor('make it louder to 150%'), '-af'), 'volume=1.5');
    assert.equal(valueAfter(argsFor('make it louder by 2 dB'), '-af'), 'volume=2dB');
    assert.equal(valueAfter(argsFor('reduce volume by 3 dB'), '-af'), 'volume=-3dB');
    assert.equal(valueAfter(argsFor('boost volume by 2 dB'), '-af'), 'volume=2dB');
  });

  it('combines every matched rule into one video chain and one audio chain', () => {
    const instruction = 'trim the first 2 seconds, resize to 1280x720, speed up by 1.25x, fade in, fade out, reduce volume by 20%';
    const args = argsFor(instruction, 30);
    assert.equal(occurrences(args, '-vf'), 1);
    assert.equal(occurrences(args, '-af'), 1);
    const videoChain = valueAfter(args, '-vf');
    assert.ok(videoChain?.includes('scale=1280:720'));
    assert.ok(videoChain?.includes('setpts=PTS/1.25'));
    assert.ok(videoChain?.includes('fade=t=in:st=0:d=1'));
    assert.ok(videoChain?.includes('fade=t=out:st='));
    const audioChain = valueAfter(args, '-af');
    assert.equal(audioChain, 'atempo=1.25,volume=0.8');
    assert.equal(valueAfter(args, '-ss'), '2');
  });

  it('omits audio filters when the source has no audio stream', () => {
    const args = argsFor('speed up by 2x', 20, false);
    assert.equal(valueAfter(args, '-af'), undefined);
    assert.equal(valueAfter(args, '-vf'), 'setpts=PTS/2');
  });

  it('limits the source before the speed change, so trimmed length and fade-out agree', () => {
    const args = argsFor('trim to 8 seconds, slow down by 2x, fade out');
    assert.ok(args.indexOf('-t') < args.indexOf('-i'));
    assert.equal(valueAfter(args, '-t'), '8');
    assert.equal(valueAfter(args, '-vf'), 'setpts=PTS*2,fade=t=out:st=15:d=1');
  });

  it('ends the fade-out with the video when the requested trim is longer', () => {
    assert.equal(valueAfter(argsFor('trim to 30 seconds, fade out'), '-vf'), 'fade=t=out:st=19:d=1');
    assert.equal(valueAfter(argsFor('cut from 10 to 25, fade out'), '-vf'), 'fade=t=out:st=9:d=1');
  });

  it('reads a percentage given without "by" or "to"', () => {
    assert.equal(buildFFmpegRenderPlan('reduce volume 50%').volumeFilter, 'volume=0.5');
  });

  it('pads a late audio start before the speed and volume filters, only when it starts after the trim', () => {
    const media = { durationSec: 20, hasAudio: true, hasVideo: true, audioStartSec: 2 };
    const filtersFor = (instruction: string) => valueAfter(buildFFmpegArgs({
      plan: buildFFmpegRenderPlan(instruction), inputPath: 'input.mp4', outputPath: 'output.mp4', media,
    }), '-af');
    assert.equal(filtersFor('speed up by 2x, make it louder'), 'aresample=first_pts=0,atempo=2,volume=1.2');
    assert.equal(filtersFor('trim the first 3 seconds, speed up by 2x'), 'atempo=2');
  });

  it('falls back to a clean re-encode when nothing matches', () => {
    const args = argsFor('make it more cinematic');
    assert.equal(valueAfter(args, '-vf'), undefined);
    assert.equal(valueAfter(args, '-af'), undefined);
    assert.equal(valueAfter(args, '-i'), 'input.mp4');
    assert.ok(args.includes('libx264'));
    assert.equal(args.at(-1), 'output.mp4');
  });
});

describe('render rule reporting and applicability', () => {
  const withAudio = { durationSec: 20, hasAudio: true, hasVideo: true };

  function problem(instruction: string, media: parser.FFmpegMediaInfo): string | null {
    return parser.findRenderPlanProblem(buildFFmpegRenderPlan(instruction), media);
  }

  it('describes every matched rule in readable form', () => {
    const plan = buildFFmpegRenderPlan('cut from 2 to 12, resize to 640x360, speed up by 2x, fade in, fade out, reduce volume by 30%');
    assert.deepEqual(parser.describeRenderRules(plan), [
      'start at 2s', 'keep 10s', 'resize to 640x360', 'speed 2x', 'fade in over 1s', 'fade out over 1s', 'volume at 70%',
    ]);
    assert.deepEqual(parser.describeRenderRules(buildFFmpegRenderPlan('boost volume by 2 dB')), ['volume +2dB']);
    assert.deepEqual(parser.describeRenderRules(buildFFmpegRenderPlan('make it more cinematic')), []);
  });

  it('reports a plan with no render rule', () => {
    assert.match(problem('make it more cinematic', withAudio) ?? '', /no render rule/i);
  });

  it('reports a volume change on a source without audio', () => {
    assert.match(problem('make it louder', { durationSec: 20, hasAudio: false, hasVideo: true }) ?? '', /no audio/i);
  });

  it('reports a fade-out when the duration cannot be determined', () => {
    assert.match(problem('fade out', { durationSec: null, hasAudio: true, hasVideo: true }) ?? '', /fade out.*duration/i);
    assert.match(problem('trim to 5 seconds and fade out', { durationSec: null, hasAudio: true, hasVideo: true }) ?? '', /fade out.*duration/i);
  });

  it('reports a trim that starts at or beyond the end of the source', () => {
    assert.match(problem('trim the first 30 seconds', withAudio) ?? '', /beyond the end/i);
  });

  it('reports a trimmed start when the duration cannot be determined', () => {
    assert.match(problem('trim the first 3 seconds', { durationSec: null, hasAudio: true, hasVideo: true }) ?? '', /trim.*duration/i);
  });

  it('accepts applicable rules', () => {
    assert.equal(problem('fade in and fade out, make it louder', withAudio), null);
    assert.equal(problem('speed up by 2x', { durationSec: 20, hasAudio: false, hasVideo: true }), null);
  });
});

describe('FFmpeg worker render path', () => {
  async function render(
    t: TestContext,
    instruction: string,
    source: 'silent-video' | 'empty-file' | 'directory' | 'audio-only' | 'audio-with-cover-art' | 'video-with-cover-art',
    asset: { kind?: string; storageBackend?: string } = {},
  ) {
    const directory = await mkdtemp(path.join(tmpdir(), 'ai-lab-render-'));
    const previousCwd = process.cwd();
    // The renderer writes to ./outputs, so run from the temporary directory.
    process.chdir(directory);
    t.after(async () => {
      process.chdir(previousCwd);
      await rm(directory, { recursive: true, force: true });
    });
    const clip = path.join(directory, 'clip.mp4');
    const ffmpeg = (...args: string[]) => promisify(execFile)('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args]);
    if (source === 'audio-only' || source === 'audio-with-cover-art' || source === 'video-with-cover-art') {
      const sound = path.join(directory, 'sound.m4a');
      const cover = path.join(directory, 'cover.png');
      await ffmpeg('-f', 'lavfi', '-i', 'sine=duration=1', '-c:a', 'aac', sound);
      await ffmpeg('-f', 'lavfi', '-i', 'color=red:size=1280x720', '-frames:v', '1', cover);
      if (source === 'audio-only') {
        await ffmpeg('-i', sound, '-c', 'copy', clip);
      } else if (source === 'audio-with-cover-art') {
        await ffmpeg('-i', sound, '-i', cover, '-map', '0', '-map', '1', '-c', 'copy', '-disposition:v:0', 'attached_pic', clip);
      } else {
        const moving = path.join(directory, 'moving.mp4');
        await ffmpeg('-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', moving);
        // The real video is smaller than the cover and not marked default.
        await ffmpeg(
          '-i', sound, '-i', moving, '-i', cover, '-map', '0', '-map', '1', '-map', '2', '-c', 'copy',
          '-disposition:v:0', '0', '-disposition:v:1', 'attached_pic', clip,
        );
      }
    } else if (source === 'silent-video') {
      await promisify(execFile)('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10:duration=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip,
      ]);
    } else if (source === 'empty-file') {
      await writeFile(clip, '');
    } else {
      await mkdir(clip);
    }
    const worker = new SimulatedWorkerAdapter({ assetRoot: directory, ffmpegRenderingEnabled: true });
    return worker.executeJob(await worker.allocateWorker('job-1'), {
      schemaVersion: '1',
      jobId: 'job-1',
      jobType: 'edit',
      idempotencyKey: 'job-1',
      inputAssets: [{ assetId: 'a', kind: 'original_video', storageBackend: 'local_fs', storageRef: 'clip.mp4', contentHash: 'x', ...asset }],
      requiredCapabilities: [],
      requiredSoftware: [],
      stagesToRun: ['render_preview'],
      instructions: { instruction },
      outputDestination: { projectId: 'p', storageBackend: 'local_fs', basePrefix: 'p' },
      checkpoint: null,
      executionLimits: { maxDurationSeconds: 60, maxOutputBytes: 10_000_000 },
    });
  }

  it('fails the job instead of re-encoding when there is no render rule', async (t) => {
    const result = await render(t, 'make it more cinematic', 'silent-video');
    assert.equal(result.status, 'failed');
    assert.match(result.error?.message ?? '', /no render rule/i);
    assert.equal(result.producedAssets.length, 0);
  });

  it('fails the job when a volume change targets a source without audio', async (t) => {
    const result = await render(t, 'make it louder', 'silent-video');
    assert.equal(result.status, 'failed');
    assert.match(result.error?.message ?? '', /no audio/i);
  });

  it('still renders an applicable rule', async (t) => {
    const result = await render(t, 'resize to 160x120', 'silent-video');
    assert.equal(result.status, 'completed');
    assert.equal(result.producedAssets[0]?.kind, 'preview_video');
  });

  for (const source of ['audio-only', 'audio-with-cover-art'] as const) {
    it(`fails the job when the source has no video stream (${source})`, async (t) => {
      const result = await render(t, 'resize to 160x120, fade in', source);
      assert.equal(result.status, 'failed');
      assert.match(result.error?.message ?? '', /no video stream/i);
      assert.equal(result.producedAssets.length, 0);
    });
  }

  it('renders the real video stream, not the cover art beside it', async (t) => {
    const result = await render(t, 'resize to 160x120', 'video-with-cover-art');
    assert.equal(result.status, 'completed');
    const output = path.join(process.cwd(), 'outputs', 'job-1.mp4');
    const { stdout } = await promisify(execFile)('ffprobe', [
      '-v', 'error', '-select_streams', 'v', '-count_frames',
      '-show_entries', 'stream=width,height,nb_read_frames', '-of', 'csv=p=0', output,
    ]);
    assert.equal(stdout.trim(), '160,120,10');
  });

  it('fails the job when the source cannot be probed', async (t) => {
    const bin = await mkdtemp(path.join(tmpdir(), 'broken-ffprobe-'));
    await writeFile(path.join(bin, 'ffprobe'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ''}`;
    t.after(async () => {
      process.env.PATH = previousPath;
      await rm(bin, { recursive: true, force: true });
    });
    const result = await render(t, 'resize to 160x120', 'silent-video');
    assert.equal(result.status, 'failed');
    assert.match(result.error?.message ?? '', /no video stream/i);
    assert.equal(result.producedAssets.length, 0);
  });

  const unusableSources = [
    { name: 'the source file is empty', source: 'empty-file', asset: {} },
    { name: 'the source is not a file', source: 'directory', asset: {} },
    { name: 'the source is not stored locally', source: 'silent-video', asset: { storageBackend: 'drive' } },
    { name: 'there is no original video', source: 'silent-video', asset: { kind: 'reference_video' } },
  ] as const;

  for (const { name, source, asset } of unusableSources) {
    it(`fails the job instead of simulating a render when ${name}`, async (t) => {
      const result = await render(t, 'fade in', source, asset);
      assert.equal(result.status, 'failed');
      assert.match(result.error?.message ?? '', /local video source/i);
      assert.equal(result.producedAssets.length, 0);
    });
  }

  // Each source is built from streams of different lengths; `luma` lists the average brightness of every output frame.
  async function renderStreams(t: TestContext, instruction: string, build: string[], fileName = 'clip.mp4') {
    const directory = await mkdtemp(path.join(tmpdir(), 'ai-lab-timing-'));
    const previousCwd = process.cwd();
    process.chdir(directory);
    t.after(async () => {
      process.chdir(previousCwd);
      await rm(directory, { recursive: true, force: true });
    });
    await promisify(execFile)('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...build, path.join(directory, fileName)]);
    const worker = new SimulatedWorkerAdapter({ assetRoot: directory, ffmpegRenderingEnabled: true });
    const result = await worker.executeJob(await worker.allocateWorker('job-1'), {
      schemaVersion: '1',
      jobId: 'job-1',
      jobType: 'edit',
      idempotencyKey: 'job-1',
      inputAssets: [{ assetId: 'a', kind: 'original_video', storageBackend: 'local_fs', storageRef: fileName, contentHash: 'x' }],
      requiredCapabilities: [],
      requiredSoftware: [],
      stagesToRun: ['render_preview'],
      instructions: { instruction },
      outputDestination: { projectId: 'p', storageBackend: 'local_fs', basePrefix: 'p' },
      checkpoint: null,
      executionLimits: { maxDurationSeconds: 60, maxOutputBytes: 10_000_000 },
    });
    let luma: number[] = [];
    if (result.status === 'completed') {
      const { stdout } = await promisify(execFile)('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-i', path.join('outputs', 'job-1.mp4'),
        '-vf', 'scale=1:1:flags=area,format=gray', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-',
      ], { encoding: 'buffer' });
      luma = [...stdout];
    }
    return { result, luma, outputs: await readdir('outputs') };
  }

  const video = (seconds: number) => ['-f', 'lavfi', '-i', `color=white:size=320x240:rate=10:duration=${seconds}`];
  const audio = (seconds: number) => ['-f', 'lavfi', '-i', `sine=duration=${seconds}`];
  const encode = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac'];
  const longAudio = [...video(2), ...audio(10), ...encode];

  function assertFadesOut(luma: number[], frames: number): void {
    // FFmpeg rounds a sped-up clip to the source frame rate, which can add up to two frames.
    assert.ok(Math.abs(luma.length - frames) <= 2, `${luma.length} frames, expected ${frames}`);
    assert.ok(luma[0]! > 200, `first frame ${luma[0]}`);
    assert.ok(luma.at(-1)! < 80, `last frame ${luma.at(-1)}`);
    // Fading only at the end: the middle is still at full brightness.
    assert.ok(luma[Math.floor(frames / 2) - 1]! > 200, `frames ${luma.join(',')}`);
  }

  it('fails a trim past the end of the video even when the audio is longer', async (t) => {
    const { result, outputs } = await renderStreams(t, 'trim the first 5 seconds, resize to 160x120', longAudio);
    assert.equal(result.status, 'failed');
    assert.match(result.error?.message ?? '', /beyond the end/i);
    assert.deepEqual(outputs, []);
  });

  it('fails and leaves no file when the render contains no video frame', async (t) => {
    const { result, outputs } = await renderStreams(t, 'trim the first 1.99 seconds, resize to 160x120', [...video(2), ...encode]);
    assert.equal(result.status, 'failed');
    assert.match(result.error?.message ?? '', /no video frame/i);
    assert.equal(result.producedAssets.length, 0);
    assert.deepEqual(outputs, []);
  });

  it('fails a volume change when the trimmed part has no audio left', async (t) => {
    const { result, outputs } = await renderStreams(t, 'trim the first 2 seconds, make it louder', [...video(3), ...audio(1), ...encode]);
    assert.equal(result.status, 'failed');
    assert.match(result.error?.message ?? '', /no audio/i);
    assert.deepEqual(outputs, []);
  });

  async function meanVolume(file: string): Promise<number> {
    const { stderr } = await promisify(execFile)('ffmpeg', ['-hide_banner', '-i', file, '-vn', '-af', 'volumedetect', '-f', 'null', '-']);
    return Number(/mean_volume: (-?[\d.]+) dB/.exec(stderr)?.[1]);
  }

  for (const file of ['clip.mp4', 'clip.mkv']) {
    for (const trim of ['', 'trim the first 1 seconds, ']) {
      it(`changes the volume of a normal video (${file}, ${trim ? 'trimmed' : 'untrimmed'})`, async (t) => {
        const { result } = await renderStreams(t, `${trim}reduce volume by 50%`, [...video(3), ...audio(3), ...encode], file);
        assert.equal(result.status, 'completed', result.error?.message);
        const change = await meanVolume(path.join('outputs', 'job-1.mp4')) - await meanVolume(file);
        assert.ok(Math.abs(change + 6) < 1, `volume changed by ${change} dB`);
      });
    }
  }

  const fadeOuts = [
    { name: 'the audio is longer than the video', instruction: 'fade out', build: longAudio, file: 'clip.mp4', frames: 20 },
    { name: 'the container stores no stream duration', instruction: 'fade out', build: longAudio, file: 'clip.mkv', frames: 20 },
    { name: 'the requested trim is longer than the video', instruction: 'trim to 5 seconds, fade out', build: longAudio, file: 'clip.mp4', frames: 20 },
    { name: 'the clip is trimmed and slowed down', instruction: 'cut from 0 to 2, slow down by 2x, fade out', build: [...video(4), ...encode], file: 'clip.mp4', frames: 40 },
    { name: 'the clip is trimmed and sped up', instruction: 'cut from 0 to 4, speed up by 2x, fade out', build: [...video(8), ...encode], file: 'clip.mp4', frames: 20 },
  ];
  for (const { name, instruction, build, file, frames } of fadeOuts) {
    it(`fades out at the end of the video when ${name}`, async (t) => {
      const { result, luma } = await renderStreams(t, instruction, build, file);
      assert.equal(result.status, 'completed', result.error?.message);
      assertFadesOut(luma, frames);
    });
  }

  it('fades in from the first video frame when the video starts after the audio', async (t) => {
    const { result, luma } = await renderStreams(t, 'fade in', [...audio(5), '-itsoffset', '3', ...video(2), '-map', '0', '-map', '1', '-fps_mode', 'passthrough', ...encode]);
    assert.equal(result.status, 'completed', result.error?.message);
    // Frames at 3.0s-4.9s: dark at first, bright once the one-second fade is over.
    assert.ok(luma.at(-20)! < 80, `frames ${luma.join(',')}`);
    assert.ok(luma.at(-1)! > 200, `frames ${luma.join(',')}`);
  });

  const lateAudio = [...video(12), '-itsoffset', '2', ...audio(10), ...encode];

  async function outputSeconds(): Promise<number> {
    const { stdout } = await promisify(execFile)('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path.join('outputs', 'job-1.mp4'),
    ]);
    return Number(stdout);
  }

  // Where the output's sound is, on the output's own timeline, and how loud its peak is.
  async function audible(): Promise<{ from: number; to: number; peak: number }> {
    const rate = 8000;
    const { stdout } = await promisify(execFile)('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-i', path.join('outputs', 'job-1.mp4'),
      '-vn', '-ac', '1', '-ar', String(rate), '-f', 's16le', '-',
    ], { encoding: 'buffer' });
    let first = -1;
    let last = -1;
    let peak = 0;
    for (let index = 0; index * 2 < stdout.length; index += 1) {
      const level = Math.abs(stdout.readInt16LE(index * 2));
      // FFmpeg's `atempo` can click in its last few milliseconds, with or without padding.
      if (index * 2 < stdout.length - rate / 5) peak = Math.max(peak, level);
      if (level > 500) {
        if (first < 0) first = index;
        last = index;
      }
    }
    return { from: first / rate, to: last / rate, peak };
  }

  function assertNear(actual: number, expected: number, label: string): void {
    assert.ok(Math.abs(actual - expected) < 0.2, `${label}: ${actual}, expected about ${expected}`);
  }

  it('keeps a trim exact when the audio starts late', async (t) => {
    const { result } = await renderStreams(t, 'trim to 5s', lateAudio);
    assert.equal(result.status, 'completed', result.error?.message);
    assertNear(await outputSeconds(), 5, 'duration');
    const sound = await audible();
    assertNear(sound.to, 3, 'sound length');
  });

  it('keeps a trim exact, with no black tail, when the video starts late', async (t) => {
    const { result, luma } = await renderStreams(t, 'trim to 5s, fade out', [
      ...audio(10), '-itsoffset', '3', ...video(7), '-map', '0', '-map', '1', '-fps_mode', 'passthrough', ...encode,
    ]);
    assert.equal(result.status, 'completed', result.error?.message);
    assertNear(await outputSeconds(), 5, 'duration');
    // The first frame is held until the video starts at 3s; the fade covers only the last second.
    assert.ok(Math.abs(luma.length - 50) <= 1, `${luma.length} frames`);
    assert.ok(luma[35]! > 200 && luma.at(-1)! < 80, `frames ${luma.join(',')}`);
  });

  const spedUpLateAudio = [
    { instruction: 'trim to 4s, speed up 2x', seconds: 2, from: 1, peak: 4096 },
    { instruction: 'trim to 3s, speed up 2x, reduce volume 50%', seconds: 1.5, from: 1, peak: 2048 },
    { instruction: 'cut from 1 to 5, speed up by 2x', seconds: 2, from: 0.5, peak: 4096 },
    { instruction: 'speed up by 2x', seconds: 6, from: 1, peak: 4096 },
  ];
  for (const { instruction, seconds, from, peak } of spedUpLateAudio) {
    it(`keeps late-starting audio in place for "${instruction}"`, async (t) => {
      const { result } = await renderStreams(t, instruction, lateAudio);
      assert.equal(result.status, 'completed', result.error?.message);
      // FFmpeg rounds a sped-up clip to the source frame rate, which can add up to two frames.
      assert.ok(Math.abs(await outputSeconds() - seconds) < 0.3);
      const sound = await audible();
      assertNear(sound.from, from, 'sound start');
      assertNear(sound.to, seconds, 'sound end');
      assert.ok(Math.abs(sound.peak - peak) < peak * 0.2, `peak ${sound.peak}, expected about ${peak}`);
    });
  }

  for (const instruction of ['cut from 0 to 1, make it louder', 'trim to 1s, speed up by 2x, make it louder']) {
    it(`fails a volume change when the audio starts after the kept part (${instruction})`, async (t) => {
      const { result, outputs } = await renderStreams(t, instruction, [...video(12), '-itsoffset', '9', ...audio(3), ...encode]);
      assert.equal(result.status, 'failed');
      assert.match(result.error?.message ?? '', /no audio/i);
      assert.deepEqual(outputs, []);
    });
  }

  // AAC puts a silent encoder-priming frame just before the late start: it is not audio to keep.
  const lateLowRateAudio = [...video(12), '-itsoffset', '2', ...audio(10), ...encode, '-ar', '8000'];
  const primingOnly = [
    { instruction: 'trim to 2s, make it louder', build: lateAudio, file: 'clip.mp4' },
    { instruction: 'trim to 2s, speed up 2x, reduce volume 50%', build: lateAudio, file: 'clip.mp4' },
    { instruction: 'trim to 2s, make it louder', build: lateAudio, file: 'clip.mkv' },
    { instruction: 'trim to 2s, make it louder', build: lateLowRateAudio, file: 'clip.mp4' },
  ];
  for (const { instruction, build, file } of primingOnly) {
    const rate = build === lateLowRateAudio ? '8 kHz' : '44.1 kHz';
    it(`fails a volume change when only encoder priming is kept (${instruction}, ${rate}, ${file})`, async (t) => {
      const { result, outputs } = await renderStreams(t, instruction, build, file);
      assert.equal(result.status, 'failed');
      assert.match(result.error?.message ?? '', /no audio/i);
      assert.deepEqual(outputs, []);
    });
  }

  for (const [build, rate] of [[lateAudio, '44.1 kHz'], [lateLowRateAudio, '8 kHz']] as const) {
    it(`changes the volume when the kept part ends just after a late audio start (${rate})`, async (t) => {
      const { result } = await renderStreams(t, 'trim to 2.2s, make it louder', build);
      assert.equal(result.status, 'completed', result.error?.message);
      assertNear((await audible()).from, 2, 'sound start');
    });
  }

  // Matroska keeps the priming before zero, which moves the end of the 3s track to 3.02s on the file's timeline.
  for (const [file, from] of [['clip.mp4', '3'], ['clip.mkv', '3.02']] as const) {
    it(`fails a volume change when the kept part starts where the audio ends (${file})`, async (t) => {
      const { result, outputs } = await renderStreams(t, `cut from ${from} to 5, make it louder`, [...video(12), ...audio(3), ...encode], file);
      assert.equal(result.status, 'failed');
      assert.match(result.error?.message ?? '', /no audio/i);
      assert.deepEqual(outputs, []);
    });
  }

  it('changes the volume of a very short part when the audio is not late', async (t) => {
    const { result } = await renderStreams(t, 'trim to 0.1s, make it louder', [...video(3), ...audio(3), ...encode, '-ar', '8000']);
    assert.equal(result.status, 'completed', result.error?.message);
  });

  it('fails an unknown instruction and writes no output file', async (t) => {
    const { result, outputs } = await renderStreams(t, 'make it sparkle', lateAudio);
    assert.equal(result.status, 'failed');
    assert.match(result.error?.message ?? '', /no render rule/i);
    assert.equal(result.producedAssets.length, 0);
    assert.deepEqual(outputs, []);
  });
});
