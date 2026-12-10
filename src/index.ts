import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { loadConfig, type AppConfig } from './core/config/config.ts';
import { StructuredLogger, type Logger } from './core/logging/logger.ts';
import { openDatabase } from './core/persistence/database.ts';
import { AuditLogStore } from './core/security/audit-log.ts';
import {
  GeminiFreeTierAdapter,
  MockAIProvider,
  UniversalAIGateway,
} from './systems/ai-gateway/index.ts';
import {
  ColabInteractiveWorkerAdapter,
  KaggleBatchWorkerAdapter,
  SimulatedWorkerAdapter,
} from './systems/cloud-workers/index.ts';
import { CostGuard } from './systems/cost-guard/index.ts';
import { ApprovalWorkflowService } from './systems/approval-workflow/index.ts';
import { AppInterfaceService, createAppInterfacePorts } from './systems/app-interface/index.ts';
import { QualityAssuranceService } from './systems/quality-assurance/index.ts';
import { ReferenceLearningService } from './systems/reference-learning/index.ts';
import {
  AssetAndModelRegistry,
  LocalAssetStore,
  type AssetStoragePort,
} from './systems/registry/index.ts';
import { ResourceManager } from './systems/resource-manager/index.ts';
import { EditingStyleService } from './systems/style-intelligence/index.ts';
import { VideoUnderstandingPipeline } from './systems/video-understanding/index.ts';
import { runInteractiveEditor } from './interactive-cli.ts';

export interface AILabPlatform {
  config: AppConfig;
  logger: Logger;
  db: DatabaseSync;
  auditLog: AuditLogStore;
  storage: AssetStoragePort;
  costGuard: CostGuard;
  registry: AssetAndModelRegistry;
  aiGateway: UniversalAIGateway;
  resourceManager: ResourceManager;
  appInterface: AppInterfaceService;
  approvals: ApprovalWorkflowService;
  qualityAssurance: QualityAssuranceService;
  styleIntelligence: EditingStyleService;
  referenceLearning: ReferenceLearningService;
  videoUnderstanding: VideoUnderstandingPipeline;
  simulatedWorker?: SimulatedWorkerAdapter;
  mockAIProvider?: MockAIProvider;
  shutdown(): void;
}

/**
 * Composition root for the AI Lab modular monolith.
 * Initializes core foundation systems in strict WAKE-WORK-SLEEP idle state (`SLEEP`).
 */
export function createAILabPlatform(options?: {
  config?: AppConfig;
  envMap?: Record<string, string | undefined>;
  includeSimulatedProviders?: boolean;
  logSink?: (line: string) => void;
}): AILabPlatform {
  const config = options?.config ?? loadConfig(options?.envMap ? { envMap: options.envMap } : undefined);
  const logger = new StructuredLogger(config.logLevel, options?.logSink);
  const db = openDatabase(config.dbPath);
  const auditLog = new AuditLogStore(db);
  const storage = new LocalAssetStore(config.assetRoot);
  const costGuard = new CostGuard(config.costPolicy, auditLog, logger);
  const registry = new AssetAndModelRegistry(db, storage, auditLog);
  const aiGateway = new UniversalAIGateway({ db, costGuard, registry, logger });
  const resourceManager = new ResourceManager({
    db,
    costGuard,
    registry,
    auditLog,
    logger,
  });

  const includeSimulated =
    options?.includeSimulatedProviders ??
    (config.env === 'development' || config.env === 'test' || config.aiGateway.provider === 'mock');

  let mockAIProvider: MockAIProvider | undefined;
  if (includeSimulated || config.aiGateway.provider === 'mock') {
    mockAIProvider = new MockAIProvider();
    aiGateway.registerProvider(mockAIProvider);
  }

  if (config.aiGateway.provider === 'gemini_free_tier') {
    aiGateway.registerProvider(
      new GeminiFreeTierAdapter({
        apiKey: config.aiGateway.geminiApiKey,
        defaultModel: config.aiGateway.geminiDefaultFlashModel,
      }),
    );
  }

  let simulatedWorker: SimulatedWorkerAdapter | undefined;
  if (includeSimulated) {
    simulatedWorker = new SimulatedWorkerAdapter({ assetRoot: config.assetRoot });
    resourceManager.registerWorkerAdapter(simulatedWorker);
  }

  resourceManager.registerWorkerAdapter(
    new KaggleBatchWorkerAdapter({
      username: config.kaggle.username,
      apiKey: config.kaggle.key,
      weeklyGpuLimitHours: config.kaggle.weeklyGpuLimitHours,
    }),
  );
  resourceManager.registerWorkerAdapter(new ColabInteractiveWorkerAdapter());

  const styleIntelligence = new EditingStyleService({
    db,
    registry,
    aiGateway,
    logger,
  });
  styleIntelligence.seedDefaultProfiles();

  const approvals = new ApprovalWorkflowService({ db, registry, auditLog, logger });
  const qualityAssurance = new QualityAssuranceService({ db, registry, logger });
  const appInterface = new AppInterfaceService(createAppInterfacePorts({
    styleIntelligence,
    approvals,
    resourceManager,
    registry,
    qualityAssurance,
  }));

  const referenceLearning = new ReferenceLearningService({
    db,
    registry,
    styleService: styleIntelligence,
    logger,
  });

  const videoUnderstanding = new VideoUnderstandingPipeline({
    db,
    registry,
    aiGateway,
    resourceManager,
    styleService: styleIntelligence,
    referenceLearning,
    logger,
  });

  return {
    config,
    logger,
    db,
    auditLog,
    storage,
    costGuard,
    registry,
    aiGateway,
    resourceManager,
    appInterface,
    approvals,
    qualityAssurance,
    styleIntelligence,
    referenceLearning,
    videoUnderstanding,
    ...(simulatedWorker ? { simulatedWorker } : {}),
    ...(mockAIProvider ? { mockAIProvider } : {}),
    shutdown() {
      db.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const platform = createAILabPlatform();
  platform.logger.info('AI Lab platform initialized', {
    env: platform.config.env,
    systemMode: platform.resourceManager.getSystemMode(),
    activeWorkers: platform.resourceManager.getActiveWorkerCount(),
    registeredProviders: platform.resourceManager.providerRegistry
      .listDescriptors()
      .map((d) => ({ id: d.id, costTier: d.costTier, isSimulated: d.isSimulated })),
  });
  void runInteractiveEditor(platform).catch((error: unknown) => {
    platform.logger.error('Interactive editor stopped unexpectedly', {
      error: error instanceof Error ? error.message : String(error),
    });
    process.exitCode = 1;
  });
}
