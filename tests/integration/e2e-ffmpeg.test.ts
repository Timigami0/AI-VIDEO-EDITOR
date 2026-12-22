import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { createAILabPlatform } from '../../src/index.ts';
import { runInteractiveEditor } from '../../src/interactive-cli.ts';

const run = promisify(execFile);

describe('end-to-end local editing with real FFmpeg', () => {
  // Requires ffmpeg and ffprobe on PATH (a documented prerequisite); fails rather than skips without them.
  it('loads, renders, runs QA, walks approval and signs off', async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), 'ai-lab-e2e-'));
    const previousCwd = process.cwd();
    try {
      // The renderer writes to ./outputs, so run from the temporary directory.
      process.chdir(workDir);
      const clip = path.join(workDir, 'clip.mp4');
      await run('ffmpeg', [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30:duration=3',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', clip,
      ]);
      const platform = createAILabPlatform({
        envMap: { AI_LAB_ENV: 'test', AI_LAB_DATA_DIR: workDir, AI_LAB_DB_PATH: ':memory:' },
        logSink: () => {},
      });
      let transcript = '';
      const output = new Writable({
        write(chunk: Buffer | string, _encoding, callback) {
          transcript += chunk.toString();
          callback();
        },
      });
      const input = Readable.from([
        'project e2e\n',
        `load "${clip}"\n`,
        'edit trim the first 1 seconds and resize to 640x360\n',
        'next\n', 'next\n', 'next\n', 'next\n', 'next\n',
        'qa\n',
        'signoff\n',
        'exit\n',
      ]);

      await runInteractiveEditor(platform, { input, output });

      assert.match(transcript, /AWAITING_APPROVAL/, transcript);
      assert.match(transcript, /Advanced to review_qa_report/, transcript);
      assert.match(transcript, /Export approved explicitly/, transcript);

      const rendered = await readdir(path.join(workDir, 'outputs'));
      assert.equal(rendered.length, 1);
      const { stdout } = await run('ffprobe', [
        '-v', 'error', '-show_format', '-show_streams', '-of', 'json',
        path.join(workDir, 'outputs', rendered[0]!),
      ]);
      const probe = JSON.parse(stdout) as {
        streams: Array<{ codec_type: string; width?: number; height?: number }>;
        format: { duration: string };
      };
      const video = probe.streams.find((stream) => stream.codec_type === 'video');
      assert.equal(video?.width, 640);
      assert.equal(video?.height, 360);
      assert.ok(probe.streams.some((stream) => stream.codec_type === 'audio'));
      assert.ok(Math.abs(Number(probe.format.duration) - 2) < 0.2, `duration ${probe.format.duration}`);
    } finally {
      process.chdir(previousCwd);
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
