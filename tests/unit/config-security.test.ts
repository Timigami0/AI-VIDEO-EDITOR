import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../../src/core/config/config.ts';
import {
  ConfigValidationError,
  SecurityViolationError,
} from '../../src/core/errors/domain-error.ts';
import { StructuredLogger } from '../../src/core/logging/logger.ts';
import { safeResolvePath, validateMediaExtension } from '../../src/core/security/path-guard.ts';

describe('Configuration & Security Guards', () => {
  it('loads secure zero-spend defaults when optional env vars are omitted', () => {
    const cfg = loadConfig({ envMap: { AI_LAB_ENV: 'test' }, baseDir: process.cwd() });
    assert.equal(cfg.env, 'test');
    assert.equal(cfg.costPolicy.allowPaidServices, false);
    assert.equal(cfg.costPolicy.allowUnknownCost, false);
    assert.equal(cfg.aiGateway.provider, 'mock');
  });

  it('rejects invalid configuration values and missing Gemini key when gemini_free_tier is selected', () => {
    assert.throws(
      () => loadConfig({ envMap: { AI_LAB_ENV: 'invalid_env' } }),
      ConfigValidationError,
    );
    assert.throws(
      () => loadConfig({ envMap: { AI_LAB_PORT: '99999' } }),
      ConfigValidationError,
    );
    assert.throws(
      () => loadConfig({ envMap: { AI_LAB_AI_PROVIDER: 'gemini_free_tier', GEMINI_API_KEY: '' } }),
      ConfigValidationError,
    );
  });

  it('prevents path traversal and enforces allowed media extensions', () => {
    const base = path.resolve('C:\\tmp\\ai-lab-test-root');
    const valid = safeResolvePath(base, 'projects/p1/clip.mp4');
    assert.ok(valid.startsWith(base));

    assert.throws(() => safeResolvePath(base, '../secrets.txt'), SecurityViolationError);
    assert.throws(() => safeResolvePath(base, '/etc/passwd'), SecurityViolationError);
    assert.throws(() => safeResolvePath(base, 'bad\0file.mp4'), SecurityViolationError);

    assert.equal(validateMediaExtension('sample.MP4'), '.mp4');
    assert.throws(() => validateMediaExtension('malware.exe'), SecurityViolationError);
  });

  it('redacts secrets and bearer tokens in structured log output', () => {
    const lines: string[] = [];
    const logger = new StructuredLogger('info', (line) => lines.push(line));
    logger.info('Auth check', {
      apiKey: 'AIzaSecret123',
      nested: { refreshToken: 'tok_abc', authHeader: 'Bearer super_secret_jwt' },
      safeField: 'visible',
    });

    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]!) as { context: Record<string, unknown> };
    assert.equal(parsed.context.apiKey, '[REDACTED]');
    const nested = parsed.context.nested as Record<string, unknown>;
    assert.equal(nested.refreshToken, '[REDACTED]');
    assert.equal(nested.authHeader, 'Bearer [REDACTED]');
    assert.equal(parsed.context.safeField, 'visible');
  });
});
