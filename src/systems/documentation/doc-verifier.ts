import fs from 'node:fs/promises';
import path from 'node:path';

export interface DocumentationCheckResult {
  valid: boolean;
  checkedCount: number;
  missingFiles: string[];
}

export const REQUIRED_DOCS: ReadonlyArray<string> = [
  'docs/README.md',
  'docs/architecture/environment-assessment.md',
  'docs/architecture/technical-blueprint.md',
  'docs/adr/ADR-001-modular-monolith-stack.md',
  'docs/adr/ADR-002-composition-engine-hyperframes-vs-remotion.md',
  'docs/adr/ADR-003-wake-work-sleep-and-cloud-workers.md',
  'docs/adr/ADR-004-zero-spend-cost-guard.md',
  'docs/providers/free-tier-limitations.md',
  'docs/guides/installation.md',
  'docs/guides/configuration.md',
  'docs/guides/testing.md',
  'docs/guides/recovery-procedures.md',
  'docs/progress/changelog.md',
  'documentation/audits/stream-clipper-integration-audit.md',
  'documentation/audits/reference-video-analysis.md',
];

/**
 * Verifies that all required architectural, operational, and progress documents exist.
 */
export async function verifyDocumentationIndex(
  projectRoot: string = process.cwd(),
): Promise<DocumentationCheckResult> {
  const missingFiles: string[] = [];
  for (const relPath of REQUIRED_DOCS) {
    const absPath = path.resolve(projectRoot, relPath);
    try {
      const stat = await fs.stat(absPath);
      if (!stat.isFile() || stat.size === 0) {
        missingFiles.push(relPath);
      }
    } catch {
      missingFiles.push(relPath);
    }
  }

  return {
    valid: missingFiles.length === 0,
    checkedCount: REQUIRED_DOCS.length,
    missingFiles,
  };
}
