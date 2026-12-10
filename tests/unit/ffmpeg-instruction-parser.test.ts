import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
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
    media: { durationSec, hasAudio },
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

  it('falls back to a clean re-encode when nothing matches', () => {
    const args = argsFor('make it more cinematic');
    assert.equal(valueAfter(args, '-vf'), undefined);
    assert.equal(valueAfter(args, '-af'), undefined);
    assert.equal(valueAfter(args, '-i'), 'input.mp4');
    assert.ok(args.includes('libx264'));
    assert.equal(args.at(-1), 'output.mp4');
  });
});
