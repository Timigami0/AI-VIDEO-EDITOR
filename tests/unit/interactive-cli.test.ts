import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { createAILabPlatform, type AILabPlatform } from '../../src/index.ts';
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
        listProjectAssets: (_projectId: string, kind: string) => [{ id: kind === 'original_video' ? 'source-1' : 'preview-1', metadata: { jobId: 'job-1' } }],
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
    const input = Readable.from(['project sample\n', 'edit fade in\n', 'signoff\n', 'qa\n', 'signoff\n', 'exit\n']);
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

  it('reviews and signs off only the active job\'s approval', async () => {
    let transcript = '';
    const calls: unknown[] = [];
    const steps = Object.fromEntries(
      ['review_editing_plan', 'select_style', 'inspect_preview', 'provide_feedback', 'request_revisions', 'review_qa_report', 'approve_final_export']
        .map((step) => [step, { status: 'pending', revisionCount: 0 }]),
    );
    const current = { id: 'approval-new', status: 'in_progress', currentStep: 'request_revisions', steps };
    const fakePlatform = {
      styleIntelligence: { listProfiles: () => [{ id: 'style-1' }] },
      resourceManager: { getSystemMode: () => 'SLEEP', jobStateManager: { getJob: () => ({ state: 'AWAITING_APPROVAL' }) } },
      registry: { listProjectAssets: (_projectId: string, kind: string) => (kind === 'original_video' ? [{ id: 'source-1' }] : []) },
      appInterface: {
        submitInstruction: async () => ({ style: { appliedRules: [] }, styleProfile: { id: 'style-1' } }),
        startEditingJob: async () => ({ job: { id: 'job-new', state: 'AWAITING_APPROVAL' }, dispatch: {}, deduplicated: false }),
        beginApproval: async (input: { jobId: string }) => {
          calls.push(['begin', input.jobId]);
          return current;
        },
        // Like the real service: a job's approval only, and none without a job id.
        getReviewSnapshot: (_projectId: string, jobId?: string) => ({
          approval: jobId === 'job-new' ? current : null, qaReports: [], previews: [],
        }),
        transitionApproval: async (input: { approvalId: string; toStep: string }) => {
          calls.push(['transition', input.approvalId, input.toStep]);
          current.currentStep = input.toStep;
          return { success: true };
        },
        signOffExport: async (approvalId: string) => {
          calls.push(['signoff', approvalId]);
          return { success: true };
        },
      },
      shutdown: () => {},
    } as unknown as AILabPlatform;
    const out = new Writable({
      write(chunk: Buffer | string, _encoding, callback) {
        transcript += chunk.toString();
        callback();
      },
    });
    const input = Readable.from(['project sample\n', 'approval\n', 'next\n', 'signoff\n', 'edit fade in\n', 'approval\n', 'next\n', 'signoff\n', 'exit\n']);

    await runInteractiveEditor(fakePlatform, { input, output: out });

    // Before any job is active nothing is shown, advanced or signed off.
    assert.match(transcript, /No approval workflow exists for the active job/);
    assert.match(transcript, /Approval approval-new: in_progress/);
    assert.deepEqual(calls, [['begin', 'job-new'], ['transition', 'approval-new', 'review_qa_report'], ['signoff', 'approval-new']]);
  });

  it("runs, shows and signs off only the active job's QA", async () => {
    let transcript = '';
    const targets: string[] = [];
    const signoffOptions: unknown[] = [];
    const report = (id: string, warnings: number) => ({
      id, overallSeverity: warnings ? 'warning' : 'pass', summary: { errors: 0, warnings, passed: 8 }, checks: [],
    });
    const own = report('qa-own', 2);
    const other = report('qa-other-job', 0);
    const approval = { id: 'approval-1', currentStep: 'review_qa_report' };
    const fakePlatform = {
      styleIntelligence: { listProfiles: () => [{ id: 'style-1' }] },
      resourceManager: { getSystemMode: () => 'SLEEP' },
      registry: {
        // Another job's preview is the project's last one.
        listProjectAssets: (_projectId: string, kind: string) => (kind === 'original_video'
          ? [{ id: 'source-1' }]
          : [{ id: 'preview-own', metadata: { jobId: 'job-1' } }, { id: 'preview-other', metadata: { jobId: 'job-0' } }]),
      },
      appInterface: {
        submitInstruction: async () => ({ style: { appliedRules: [] }, styleProfile: { id: 'style-1' } }),
        startEditingJob: async () => ({ job: { id: 'job-1', state: 'AWAITING_APPROVAL' }, dispatch: {}, deduplicated: false }),
        beginApproval: async () => approval,
        getReviewSnapshot: (_projectId: string, jobId?: string) => ({
          approval: jobId ? approval : null, qaReports: jobId === 'job-1' ? [own] : [other, own], previews: [],
        }),
        signOffExport: async (_approvalId: string, _actor: string, _jobId: string, options?: unknown) => {
          signoffOptions.push(options);
          return { success: true };
        },
      },
      qualityAssurance: {
        runQualityAssurance: async (input: { targetAssetId: string }) => {
          targets.push(input.targetAssetId);
          return own;
        },
      },
      shutdown: () => {},
    } as unknown as AILabPlatform;
    const out = new Writable({
      write(chunk: Buffer | string, _encoding, callback) {
        transcript += chunk.toString();
        callback();
      },
    });
    const input = Readable.from(['project sample\n', 'edit fade in\n', 'qa\n', 'signoff\n', 'exit\n']);

    await runInteractiveEditor(fakePlatform, { input, output: out });

    assert.deepEqual(targets, ['preview-own']);
    assert.match(transcript, /QA qa-own:/);
    assert.doesNotMatch(transcript, /qa-other-job/);
    assert.deepEqual(signoffOptions, [{ allowQAWarnings: true }]);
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
      'edit fade in\n',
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

  async function runEdits(lines: string[]): Promise<{ transcript: string; calls: string[] }> {
    let transcript = '';
    const calls: string[] = [];
    const fakePlatform = {
      styleIntelligence: { listProfiles: () => [{ id: 'style-1' }] },
      resourceManager: { getSystemMode: () => 'SLEEP' },
      registry: { listProjectAssets: (_projectId: string, kind: string) => (kind === 'original_video' ? [{ id: 'source-1' }] : []) },
      appInterface: {
        submitInstruction: async () => {
          calls.push('submitInstruction');
          return { style: { appliedRules: [] }, styleProfile: { id: 'style-1' } };
        },
        startEditingJob: async () => {
          calls.push('startEditingJob');
          return { job: { id: 'job-1', state: 'AWAITING_APPROVAL' }, dispatch: {}, deduplicated: false };
        },
        beginApproval: async () => ({ id: 'approval-1', currentStep: 'review_preview' }),
      },
      shutdown: () => {},
    } as unknown as AILabPlatform;
    const out = new Writable({
      write(chunk: Buffer | string, _encoding, callback) {
        transcript += chunk.toString();
        callback();
      },
    });
    await runInteractiveEditor(fakePlatform, { input: Readable.from(['project sample\n', ...lines, 'exit\n']), output: out });
    return { transcript, calls };
  }

  for (const line of ['edit make it more cinematic', 'make it more cinematic']) {
    it(`rejects "${line}" before anything is persisted or queued`, async () => {
      const { transcript, calls } = await runEdits([`${line}\n`]);

      assert.deepEqual(calls, []);
      assert.match(transcript, /Instruction not recognised/);
      assert.match(transcript, /Supported edits:.*trim.*resize.*speed.*fade.*volume/i);
    });
  }

  it('prints the render rules applied after a successful edit', async () => {
    const { transcript, calls } = await runEdits(['edit resize to 640x360 and fade in\n']);

    assert.deepEqual(calls, ['submitInstruction', 'startEditingJob']);
    assert.match(transcript, /Render rules applied: resize to 640x360; fade in over 1s\./);
  });

  it('does not report a render or start a review for an empty source video', async (t) => {
    const directory = await fs.mkdtemp(join(tmpdir(), 'ai-lab-cli-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const emptyPath = join(directory, 'empty.mp4');
    await fs.writeFile(emptyPath, '');
    const platform = createAILabPlatform({
      envMap: { AI_LAB_ENV: 'test', AI_LAB_DATA_DIR: directory, AI_LAB_DB_PATH: ':memory:' },
      logSink: () => {},
    });
    let transcript = '';
    const out = new Writable({
      write(chunk: Buffer | string, _encoding, callback) {
        transcript += chunk.toString();
        callback();
      },
    });
    const input = Readable.from(['project sample\n', `load "${emptyPath}"\n`, 'edit fade in\n', 'exit\n']);

    await runInteractiveEditor(platform, { input, output: out });

    assert.doesNotMatch(transcript, /Render rules applied|AWAITING_APPROVAL/, transcript);
    assert.match(transcript, /Local ffmpeg render failed: .*local video source/i, transcript);
  });
});
