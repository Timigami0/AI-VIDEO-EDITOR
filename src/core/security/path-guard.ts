import path from 'node:path';
import { SecurityViolationError } from '../errors/domain-error.ts';

const ALLOWED_MEDIA_EXTENSIONS = new Set([
  '.mp4',
  '.mov',
  '.mkv',
  '.webm',
  '.mp3',
  '.wav',
  '.aac',
  '.m4a',
  '.srt',
  '.vtt',
  '.json',
  '.txt',
]);

/**
 * Resolves `untrustedRelativePath` strictly inside `baseDirectory`.
 * Rejects null bytes, absolute path escapes, and `..` traversal outside `baseDirectory`.
 */
export function safeResolvePath(baseDirectory: string, untrustedRelativePath: string): string {
  if (!untrustedRelativePath || untrustedRelativePath.includes('\0')) {
    throw new SecurityViolationError('Invalid empty or null-byte path');
  }
  if (path.isAbsolute(untrustedRelativePath)) {
    throw new SecurityViolationError('Absolute paths are not allowed for relative asset keys', {
      path: untrustedRelativePath,
    });
  }

  const resolvedBase = path.resolve(baseDirectory);
  const resolvedTarget = path.resolve(resolvedBase, untrustedRelativePath);
  const baseWithSep = resolvedBase.endsWith(path.sep) ? resolvedBase : `${resolvedBase}${path.sep}`;

  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(baseWithSep)) {
    throw new SecurityViolationError('Path traversal detected outside allowed directory', {
      path: untrustedRelativePath,
    });
  }
  return resolvedTarget;
}

/**
 * Validates that an uploaded or registered media filename has a safe extension.
 */
export function validateMediaExtension(fileNameOrPath: string): string {
  const ext = path.extname(fileNameOrPath).toLowerCase();
  if (!ext || !ALLOWED_MEDIA_EXTENSIONS.has(ext)) {
    throw new SecurityViolationError(`Disallowed file extension: "${ext || '(none)'}"`, {
      fileName: path.basename(fileNameOrPath),
    });
  }
  return ext;
}

/**
 * Validates non-empty string identifiers (no whitespace/control characters).
 */
export function assertSafeIdentifier(value: string, label: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value)) {
    throw new SecurityViolationError(`Invalid identifier for ${label}`, { label });
  }
  return value;
}
