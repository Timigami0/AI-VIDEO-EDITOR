import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import {
  CostPolicyViolationError,
  ExternalValidationError,
  SecurityViolationError,
} from '../../src/core/errors/domain-error.ts';
import { StructuredLogger } from '../../src/core/logging/logger.ts';
import { openDatabase } from '../../src/core/persistence/database.ts';
import { AuditLogStore } from '../../src/core/security/audit-log.ts';
import {
  MockAIProvider,
  UniversalAIGateway,
  type AIProviderAdapter,
} from '../../src/systems/ai-gateway/index.ts';
import { CostGuard } from '../../src/systems/cost-guard/index.ts';
import {
  AssetAndModelRegistry,
  LocalAssetStore,
} from '../../src/systems/registry/index.ts';

describe('Asset & Model Registry and Universal AI Gateway', () => {
  let tmpDir: string;
  let db: DatabaseSync;
  let registry: AssetAndModelRegistry;
  let costGuard: CostGuard;
  let gateway: UniversalAIGateway;
  const silentLogger = new StructuredLogger('error', () => {});

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-lab-reg-'));
    db = openDatabase(':memory:');
    const auditLog = new AuditLogStore(db);
    const storage = new LocalAssetStore(tmpDir);
    costGuard = new CostGuard(
      { allowPaidServices: false, allowUnknownCost: false },
      auditLog,
      silentLogger,
    );
    registry = new AssetAndModelRegistry(db, storage, auditLog);
    gateway = new UniversalAIGateway({ db, costGuard, registry, logger: silentLogger });
  });

  afterEach(async () => {
    db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('registers, versions, and retrieves assets without storing blobs in SQLite', async () => {
    const sampleBytes = Buffer.from('fake-mp4-header-bytes');
    const created = await registry.registerAsset({
      projectId: 'proj_01',
      kind: 'original_video',
      fileName: 'clip.mp4',
      mimeType: 'video/mp4',
      content: sampleBytes,
      metadata: { durationSec: 12 },
    });

    assert.equal(created.version, 1);
    assert.equal(created.storageBackend, 'local_fs');
    assert.equal(created.sizeBytes, sampleBytes.byteLength);

    const fetched = registry.getAssetById(created.id);
    assert.equal(fetched.contentHash, created.contentHash);

    const loadedBytes = await registry.readAssetContent(created.id);
    assert.deepEqual(loadedBytes, sampleBytes);

    // Explicitly verify original asset cannot be overwritten at same storageRef
    await assert.rejects(
      () =>
        registry.registerAsset({
          projectId: 'proj_01',
          kind: 'original_video',
          fileName: 'clip.mp4',
          mimeType: 'video/mp4',
          storageRef: created.storageRef,
          content: Buffer.from('overwrite-attempt'),
        }),
      SecurityViolationError,
    );
  });

  it('invokes MockAIProvider with versioned prompts, caches responses, and blocks paid providers', async () => {
    const mock = new MockAIProvider((req) =>
      JSON.stringify({ styleName: 'Clean Captions', promptLen: req.prompt.length }),
    );
    gateway.registerProvider(mock);

    const paidProvider: AIProviderAdapter = {
      providerId: 'paid-llm',
      costTier: 'paid',
      isSimulated: false,
      supportedCapabilities: ['text_generation'],
      defaultModel: 'expensive-1',
      async generate() {
        return { rawText: 'never', inputTokens: 1, outputTokens: 1, providerLatencyMs: 1 };
      },
    };
    gateway.registerProvider(paidProvider);

    registry.registerPromptTemplate({
      name: 'translate_style',
      version: '1.0.0',
      template: 'Translate style preferences: {{notes}}',
      outputSchemaName: 'StyleProfileDraft',
    });

    const first = await gateway.invoke<{ styleName: string }>({
      preferredProviderId: 'mock-ai-provider',
      promptName: 'translate_style',
      promptVersion: '1.0.0',
      variables: { notes: 'Bold centered yellow subtitles' },
      expectJson: true,
      validateOutput: (val) => {
        const obj = val as Record<string, unknown>;
        if (typeof obj.styleName !== 'string') throw new Error('missing styleName');
        return { styleName: obj.styleName };
      },
    });

    assert.equal(first.isSimulated, true);
    assert.equal(first.cached, false);
    assert.equal(first.output.styleName, 'Clean Captions');
    assert.equal(mock.callCount, 1);

    const second = await gateway.invoke<{ styleName: string }>({
      preferredProviderId: 'mock-ai-provider',
      promptName: 'translate_style',
      promptVersion: '1.0.0',
      variables: { notes: 'Bold centered yellow subtitles' },
      expectJson: true,
    });
    assert.equal(second.cached, true);
    assert.equal(mock.callCount, 1);

    await assert.rejects(
      () =>
        gateway.invoke({
          preferredProviderId: 'paid-llm',
          promptName: 'translate_style',
          promptVersion: '1.0.0',
          variables: { notes: 'test' },
        }),
      CostPolicyViolationError,
    );
  });

  it('rejects malformed JSON output from AI providers', async () => {
    const brokenMock = new MockAIProvider(() => '{not-valid-json');
    gateway.registerProvider(brokenMock);
    registry.registerPromptTemplate({
      name: 'json_task',
      version: '1.0.0',
      template: 'Return json for {{x}}',
      outputSchemaName: 'Any',
    });

    await assert.rejects(
      () =>
        gateway.invoke({
          preferredProviderId: 'mock-ai-provider',
          promptName: 'json_task',
          promptVersion: '1.0.0',
          variables: { x: '1' },
          expectJson: true,
          useCache: false,
        }),
      ExternalValidationError,
    );
  });
});
