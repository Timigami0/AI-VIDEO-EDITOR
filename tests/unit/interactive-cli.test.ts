import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { describe, it } from 'node:test';
import type { AILabPlatform } from '../../src/index.ts';
import { runInteractiveEditor } from '../../src/interactive-cli.ts';

describe('interactive editor CLI', () => {
  it('shows the command menu, accepts project selection, and shuts down on exit', async () => {
    const output: string[] = [];
    let shutdownCount = 0;
    const fakePlatform = {
      styleIntelligence: { listProfiles: () => [] },
      resourceManager: { getSystemMode: () => 'SLEEP' },
      shutdown: () => { shutdownCount += 1; },
    } as unknown as AILabPlatform;
    const input = Readable.from(['project sample\n', 'exit\n']);
    const out = new Writable({
      write(chunk: Buffer | string, _encoding, callback) {
        output.push(chunk.toString());
        callback();
      },
    });

    await runInteractiveEditor(fakePlatform, { input, output: out });

    const transcript = output.join('');
    assert.match(transcript, /Resource Manager: SLEEP/);
    assert.match(transcript, /project <id>/);
    assert.match(transcript, /Active project: sample/);
    assert.equal(shutdownCount, 1);
  });

  it('allows sign-off with warnings only after the current QA report is reviewed', async () => {
    const output: string[] = [];
    const signoffOptions: Array<{ allowQAWarnings?: boolean } | undefined> = [];
    const report = {
      id: 'qa-current',
      overallSeverity: 'warning',
      summary: { errors: 0, warnings: 3, passed: 8 },
      checks: [],
    };
    const approval = { id: 'approval-1', currentStep: 'review_qa_report' };
    const fakePlatform = {
      styleIntelligence: { listProfiles: () => [{ id: 'style-1' }] },
      resourceManager: {
        getSystemMode: () => 'SLEEP',
        jobStateManager: { getJob: () => ({ state: 'RUNNING' }) },
      },
      registry: {
        listProjectAssets: (_projectId: string, kind: string) => [{ id: kind === 'original_video' ? 'source-1' : 'preview-1' }],
      },
      appInterface: {
        submitInstruction: async () => ({ style: { appliedRules: [] }, styleProfile: { id: 'style-1' } }),
        startEditingJob: async () => ({ job: { id: 'job-1', state: 'AWAITING_APPROVAL' }, dispatch: {}, deduplicated: false }),
        beginApproval: async () => approval,
        getReviewSnapshot: () => ({ approval, qaReports: [report], previews: [] }),
        signOffExport: async (_approvalId: string, _actor: string, _jobId: string, options?: { allowQAWarnings?: boolean }) => {
          signoffOptions.push(options);
          return options?.allowQAWarnings
            ? { success: true }
            : { success: false, error: 'QA report has warnings' };
        },
      },
      qualityAssurance: { runQualityAssurance: async () => report },
      shutdown: () => {},
    } as unknown as AILabPlatform;
    const input = Readable.from(['project sample\n', 'edit slow cuts\n', 'signoff\n', 'qa\n', 'signoff\n', 'exit\n']);
    const out = new Writable({
      write(chunk: Buffer | string, _encoding, callback) {
        output.push(chunk.toString());
        callback();
      },
    });

    await runInteractiveEditor(fakePlatform, { input, output: out });

    assert.equal(signoffOptions[0], undefined);
    assert.deepEqual(signoffOptions[1], { allowQAWarnings: true });
    assert.match(output.join(''), /Review the current QA report with `qa` before signing off with warnings/);
  });

  it('edits only the most recently loaded video of the active project', async (t) => {
    const directory = await fs.mkdtemp(join(tmpdir(), 'ai-lab-cli-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const firstPath = join(directory, 'first.mp4');
    const secondPath = join(directory, 'second.mp4');
    await fs.writeFile(firstPath, 'first');
    await fs.writeFile(secondPath, 'second');

    const originals: Array<{ id: string; sizeBytes: number }> = [];
    const jobSources: string[][] = [];
    const fakePlatform = {
      styleIntelligence: { listProfiles: () => [{ id: 'style-1' }] },
      resourceManager: { getSystemMode: () => 'SLEEP' },
      registry: {
        // Mirrors the real registry: assets are listed oldest version first.
        registerAsset: async (asset: { fileName: string; content: Buffer }) => {
          const record = { id: asset.fileName, sizeBytes: asset.content.length };
          originals.push(record);
          return record;
        },
        listProjectAssets: () => originals,
      },
      appInterface: {
        submitInstruction: async () => ({ style: { appliedRules: [] }, styleProfile: { id: 'style-1' } }),
        startEditingJob: async (job: { sourceAssetIds: string[] }) => {
          jobSources.push(job.sourceAssetIds);
          return { job: { id: 'job-1', state: 'FAILED' }, dispatch: {}, deduplicated: false };
        },
      },
      shutdown: () => {},
    } as unknown as AILabPlatform;
    const input = Readable.from([
      'project sample\n',
      `load "${firstPath}"\n`,
      `load "${secondPath}"\n`,
      'edit slow cuts\n',
      'exit\n',
    ]);
    const out = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });

    await runInteractiveEditor(fakePlatform, { input, output: out });

    assert.deepEqual(jobSources, [['second.mp4']]);
  });
});
