import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { basename, extname, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { APPROVAL_STEPS } from './systems/approval-workflow/index.ts';
import { buildFFmpegRenderPlan, describeRenderRules } from './systems/cloud-workers/index.ts';
import type { AILabPlatform } from './index.ts';

interface InteractiveCliOptions {
  input?: Readable;
  output?: Writable;
}

const SUPPORTED_EDITS =
  'trim (e.g. "trim the first 5 seconds", "trim to 8 seconds", "cut from 00:00:10 to 00:00:25"), '
  + 'resize ("resize to 1280x720"), speed ("speed up by 1.5x", "slow down by 2x"), '
  + 'fade ("fade in", "fade out"), volume ("reduce volume by 30%", "make it louder")';

const VIDEO_MIME_TYPES: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
};

function tokenize(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[3] ?? '');
}

function showHelp(write: (line: string) => void): void {
  write('Commands:');
  write('  project <id>             Set the active project');
  write('  load <video-path>        Register a local video in the active project (or create one)');
  write('  edit <instruction>       Apply a natural-language instruction and queue a preview job');
  write('  preview                  List preview assets for the active project');
  write('  qa                       Inspect the active job\'s latest System 9 QA report');
  write('  approval                 Show all seven System 10 approval steps');
  write('  next                     Advance one human review step');
  write('  signoff                  Explicitly approve the export and complete its job');
  write('  help                     Show this help');
  write('  exit | quit              Close the platform and sleep');
}

export async function runInteractiveEditor(
  platform: AILabPlatform,
  options: InteractiveCliOptions = {},
): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const readline = createInterface({ input, output });
  let projectId: string | undefined;
  let styleProfileId = platform.styleIntelligence.listProfiles()[0]?.id;
  let activeJobId: string | undefined;
  let qaReviewedReportId: string | undefined;
  const write = (line: string): void => { output.write(`${line}\n`); };
  if (platform.simulatedWorker) {
    platform.simulatedWorker.enableFFmpegRendering();
    platform.qualityAssurance.useLocalMediaAnalysis(platform.config.assetRoot);
  }

  try {
    write(`AI Lab interactive editor — Resource Manager: ${platform.resourceManager.getSystemMode()}`);
    if (styleProfileId) write(`Default style profile: ${styleProfileId}`);
    showHelp(write);

    const lines = readline[Symbol.asyncIterator]();
    while (true) {
      output.write(projectId ? `ai-lab[${projectId}]> ` : 'ai-lab> ');
      const nextLine = await lines.next();
      if (nextLine.done) break;
      const trimmed = nextLine.value.trim();
      if (!trimmed) continue;
      const commandEnd = trimmed.search(/\s/);
      const command = (commandEnd < 0 ? trimmed : trimmed.slice(0, commandEnd)).toLowerCase();
      const argument = commandEnd < 0 ? '' : trimmed.slice(commandEnd).trim();
      const args = tokenize(argument);
      const directVideoPath = VIDEO_MIME_TYPES[extname(trimmed).toLowerCase()] !== undefined;
      const validCommand =
        (['exit', 'quit', 'help', 'preview', 'qa', 'approval', 'next', 'signoff'].includes(command) && !argument) ||
        (command === 'project' && (!argument || args.length === 1)) ||
        (command === 'load' && (!argument || args.length === 1)) ||
        command === 'edit' ||
        directVideoPath;

      try {
        if ((command === 'exit' || command === 'quit') && !argument) break;
        if (command === 'help' && !argument) {
          showHelp(write);
        } else if (command === 'project' && (!argument || args.length === 1)) {
          if (!argument) {
            write('Usage: project <id>');
            continue;
          }
          projectId = args[0]!;
          activeJobId = undefined;
          qaReviewedReportId = undefined;
          write(`Active project: ${projectId}`);
        } else if ((command === 'load' && (!argument || args.length === 1)) || directVideoPath) {
          if (!argument && command === 'load') {
            write('Usage: load <video-path> (quote paths containing spaces)');
            continue;
          }
          if (command === 'load' && args.length !== 1) {
            write('Usage: load <video-path> (quote paths containing spaces)');
            continue;
          }
          const filePath = resolve(command === 'load' ? args[0]! : trimmed);
          const extension = extname(filePath).toLowerCase();
          const mimeType = VIDEO_MIME_TYPES[extension];
          if (!mimeType) {
            write(`Unsupported video extension: ${extension || '(none)'}`);
            continue;
          }
          const stat = await fs.stat(filePath);
          if (!stat.isFile()) {
            write('The video path must name a regular file.');
            continue;
          }
          const data = await fs.readFile(filePath);
          projectId ??= `project-${randomUUID()}`;
          const asset = await platform.registry.registerAsset({
            projectId,
            kind: 'original_video',
            fileName: basename(filePath),
            mimeType,
            content: data,
          });
          activeJobId = undefined;
          qaReviewedReportId = undefined;
          write(`Loaded ${filePath} as source asset ${asset.id} (${asset.sizeBytes} bytes) in ${projectId}.`);
        } else if (!validCommand || command === 'edit') {
          const instruction = command === 'edit' ? argument : trimmed;
          if (!projectId) {
            write('Set a project with `project <id>` or load a local video first.');
            continue;
          }
          if (!instruction) {
            write('Usage: edit <natural-language instruction>');
            continue;
          }
          const renderRules = describeRenderRules(buildFFmpegRenderPlan(instruction));
          if (renderRules.length === 0) {
            write(`Instruction not recognised; nothing was changed. Supported edits: ${SUPPORTED_EDITS}.`);
            continue;
          }
          if (!styleProfileId) {
            write('No style profile is available.');
            continue;
          }
          if (activeJobId && platform.resourceManager.jobStateManager.getJob(activeJobId).state === 'AWAITING_APPROVAL') {
            write('Sign off or finish reviewing the current job before starting another edit.');
            continue;
          }
          // Originals are listed oldest version first, so the last one is the most recently loaded.
          const source = platform.registry.listProjectAssets(projectId, 'original_video').at(-1);
          if (!source) {
            write('Load a local video into this project before editing.');
            continue;
          }
          const translated = await platform.appInterface.submitInstruction({
            projectId,
            styleProfileId,
            instruction,
            actor: 'interactive-user',
          });
          styleProfileId = translated.styleProfile?.id ?? styleProfileId;
          write(`Instruction routed through System 11 and the AI Gateway. Rules applied: ${translated.style.appliedRules.join('; ') || 'none'}.`);
          const started = await platform.appInterface.startEditingJob({
            projectId,
            actor: 'interactive-user',
            styleProfileId,
            sourceAssetIds: [source.id],
            instruction,
            idempotencyKey: `${projectId}-${randomUUID()}`,
          });
          activeJobId = started.job.id;
          write(`Job ${started.job.id}: ${started.job.state}; Resource Manager returned to ${platform.resourceManager.getSystemMode()}.`);
          if (started.job.state !== 'AWAITING_APPROVAL') {
            write(started.job.error?.message ?? 'Job is not ready for review; no approval was started.');
            continue;
          }
          write(`Render rules applied: ${renderRules.join('; ')}.`);
          qaReviewedReportId = undefined;
          const qaAssetId = platform.registry.listProjectAssets(projectId, 'preview_video')
            .filter((asset) => asset.metadata.jobId === activeJobId)
            .at(-1)?.id;
          if (qaAssetId) {
            const report = await platform.qualityAssurance.runQualityAssurance({ projectId, targetAssetId: qaAssetId });
            write(`System 9 report ${report.id}: ${report.overallSeverity} (${report.summary.errors} errors, ${report.summary.warnings} warnings).`);
          } else {
            write('No rendered output was produced, so a QA report could not be created.');
          }
          const approval = await platform.appInterface.beginApproval({ projectId, jobId: activeJobId, actor: 'interactive-user', qaErrorPolicy: 'block' });
          write(`System 10 approval ${approval.id} is at ${approval.currentStep}; no sign-off was performed.`);
        } else if (command === 'preview' && !argument) {
          if (!projectId) {
            write('Set or load a project first.');
            continue;
          }
          const snapshot = platform.appInterface.getReviewSnapshot(projectId);
          if (snapshot.previews.length === 0) write('No preview assets are registered yet.');
          for (const preview of snapshot.previews) write(`${preview.id} — ${preview.kind} (${preview.storageRef}; ${preview.createdAt})`);
        } else if (command === 'qa' && !argument) {
          if (!projectId) {
            write('Set or load a project first.');
            continue;
          }
          const reports = platform.appInterface.getReviewSnapshot(projectId, activeJobId).qaReports;
          const latest = reports[0];
          if (!latest) {
            write(`No QA report exists for ${activeJobId ? 'the active job' : 'this project'} yet.`);
            continue;
          }
          write(`QA ${latest.id}: ${latest.overallSeverity} — ${latest.summary.errors} errors, ${latest.summary.warnings} warnings, ${latest.summary.passed} passed.`);
          for (const check of latest.checks) write(`  ${check.severity}: ${check.name} — ${check.message}`);
          qaReviewedReportId = latest.id;
        } else if (command === 'approval' && !argument) {
          if (!projectId) {
            write('Set or load a project first.');
            continue;
          }
          const approval = platform.appInterface.getReviewSnapshot(projectId, activeJobId).approval;
          if (!approval) {
            write('No approval workflow exists for the active job.');
            continue;
          }
          write(`Approval ${approval.id}: ${approval.status}; current step ${approval.currentStep}.`);
          for (const step of APPROVAL_STEPS) write(`  ${step === approval.currentStep ? '>' : ' '} ${step}: ${approval.steps[step].status}`);
        } else if (command === 'next' && !argument) {
          if (!projectId) {
            write('Set or load a project first.');
            continue;
          }
          const approval = platform.appInterface.getReviewSnapshot(projectId, activeJobId).approval;
          if (!approval) {
            write('No approval workflow exists for the active job. Run an edit first.');
            continue;
          }
          if (approval.currentStep === 'review_qa_report') {
            write('QA review is the last review step. Inspect `qa`, then use `signoff` for explicit human approval.');
            continue;
          }
          const stepIndex = APPROVAL_STEPS.indexOf(approval.currentStep);
          const nextStep = APPROVAL_STEPS[stepIndex + 1];
          if (!nextStep || nextStep === 'approve_final_export') {
            write('Use `signoff` to complete the final approval; it is never automatic.');
            continue;
          }
          const result = await platform.appInterface.transitionApproval({
            approvalId: approval.id,
            toStep: nextStep,
            actor: 'interactive-user',
          });
          write(result.success ? `Advanced to ${result.approval?.currentStep ?? nextStep}.` : `Transition blocked: ${result.error ?? 'unknown reason'}`);
        } else if (command === 'signoff' && !argument) {
          if (!projectId || !activeJobId) {
            write('No active job is available for sign-off.');
            continue;
          }
          const approval = platform.appInterface.getReviewSnapshot(projectId, activeJobId).approval;
          if (!approval || approval.currentStep !== 'review_qa_report') {
            write('Complete the human approval steps through review_qa_report before sign-off.');
            continue;
          }
          const latestReport = platform.appInterface.getReviewSnapshot(projectId, activeJobId).qaReports[0];
          const reviewedWarnings = latestReport !== undefined
            && latestReport.id === qaReviewedReportId
            && latestReport.summary.errors === 0
            && latestReport.summary.warnings > 0;
          const result = await platform.appInterface.signOffExport(
            approval.id,
            'interactive-user',
            activeJobId,
            reviewedWarnings ? { allowQAWarnings: true } : undefined,
          );
          if (!result.success && latestReport && latestReport.summary.errors === 0 && latestReport.summary.warnings > 0 && !reviewedWarnings) {
            write('Review the current QA report with `qa` before signing off with warnings.');
          }
          write(result.success ? `Export approved explicitly. Job ${activeJobId} completed.` : `Sign-off blocked: ${result.error ?? 'unknown reason'}`);
        } else {
          write(`Unknown command: ${command}. Type help for commands.`);
        }
      } catch (error) {
        write(`Command failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } finally {
    readline.close();
    platform.shutdown();
  }
}
