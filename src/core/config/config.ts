import fs from 'node:fs';
import path from 'node:path';
import { ConfigValidationError } from '../errors/domain-error.ts';
import type { LogLevel } from '../logging/logger.ts';

export type AppEnvironment = 'development' | 'test' | 'production';
export type ConfiguredAIProvider = 'mock' | 'gemini_free_tier';

export interface AppConfig {
  env: AppEnvironment;
  logLevel: LogLevel;
  dataDir: string;
  dbPath: string;
  assetRoot: string;
  costPolicy: {
    allowPaidServices: boolean;
    allowUnknownCost: boolean;
  };
  aiGateway: {
    provider: ConfiguredAIProvider;
    geminiApiKey: string;
    geminiDefaultFlashModel: string;
  };
  kaggle: {
    username: string;
    key: string;
    weeklyGpuLimitHours: number;
  };
  googleDrive: {
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    rootFolderName: string;
  };
  server: {
    host: string;
    port: number;
  };
}

function parseBool(raw: string | undefined, defaultVal: boolean, key: string): boolean {
  if (raw === undefined || raw === '') return defaultVal;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new ConfigValidationError(`Invalid boolean for ${key}: "${raw}"`);
}

function parsePositiveInt(raw: string | undefined, defaultVal: number, key: string): number {
  if (raw === undefined || raw === '') return defaultVal;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ConfigValidationError(`Invalid positive integer for ${key}: "${raw}"`);
  }
  return parsed;
}

/**
 * Parses a `.env` file without mutating `process.env` unless desired.
 * Supports `KEY=VALUE` lines and ignores `#` comments.
 */
export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let val = line.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

/**
 * Loads and validates configuration from an explicit env map (defaulting to `.env` + `process.env`).
 */
export function loadConfig(options?: {
  envMap?: Record<string, string | undefined>;
  baseDir?: string;
  envFilePath?: string;
}): AppConfig {
  const baseDir = path.resolve(options?.baseDir ?? process.cwd());
  let fileVars: Record<string, string> = {};

  if (!options?.envMap) {
    const envPath = options?.envFilePath ?? path.join(baseDir, '.env');
    if (fs.existsSync(envPath)) {
      fileVars = parseDotEnv(fs.readFileSync(envPath, 'utf8'));
    }
  }

  const raw: Record<string, string | undefined> = options?.envMap ?? {
    ...fileVars,
    ...process.env,
  };

  const envValue = (raw.AI_LAB_ENV ?? 'development') as AppEnvironment;
  if (!['development', 'test', 'production'].includes(envValue)) {
    throw new ConfigValidationError(`Invalid AI_LAB_ENV: "${envValue}"`);
  }

  const logLevel = (raw.AI_LAB_LOG_LEVEL ?? 'info') as LogLevel;
  if (!['debug', 'info', 'warn', 'error'].includes(logLevel)) {
    throw new ConfigValidationError(`Invalid AI_LAB_LOG_LEVEL: "${logLevel}"`);
  }

  const aiProvider = (raw.AI_LAB_AI_PROVIDER ?? 'mock') as ConfiguredAIProvider;
  if (!['mock', 'gemini_free_tier'].includes(aiProvider)) {
    throw new ConfigValidationError(`Invalid AI_LAB_AI_PROVIDER: "${aiProvider}"`);
  }

  const geminiApiKey = raw.GEMINI_API_KEY ?? '';
  if (aiProvider === 'gemini_free_tier' && !geminiApiKey) {
    throw new ConfigValidationError(
      'GEMINI_API_KEY is required when AI_LAB_AI_PROVIDER=gemini_free_tier',
    );
  }

  const dataDir = path.resolve(baseDir, raw.AI_LAB_DATA_DIR || './data');
  const dbPathRaw = raw.AI_LAB_DB_PATH || path.join(dataDir, 'ai-lab.db');
  const dbPath = dbPathRaw === ':memory:' ? ':memory:' : path.resolve(baseDir, dbPathRaw);
  const assetRoot = path.resolve(baseDir, raw.AI_LAB_ASSET_ROOT || path.join(dataDir, 'assets'));

  const port = parsePositiveInt(raw.AI_LAB_PORT, 3100, 'AI_LAB_PORT');
  if (port > 65535) {
    throw new ConfigValidationError(`AI_LAB_PORT out of range (1-65535): ${port}`);
  }

  return {
    env: envValue,
    logLevel,
    dataDir,
    dbPath,
    assetRoot,
    costPolicy: {
      allowPaidServices: parseBool(
        raw.AI_LAB_ALLOW_PAID_SERVICES,
        false,
        'AI_LAB_ALLOW_PAID_SERVICES',
      ),
      allowUnknownCost: parseBool(
        raw.AI_LAB_ALLOW_UNKNOWN_COST,
        false,
        'AI_LAB_ALLOW_UNKNOWN_COST',
      ),
    },
    aiGateway: {
      provider: aiProvider,
      geminiApiKey,
      geminiDefaultFlashModel: raw.GEMINI_DEFAULT_FLASH_MODEL || 'gemini-2.5-flash',
    },
    kaggle: {
      username: raw.KAGGLE_USERNAME ?? '',
      key: raw.KAGGLE_KEY ?? '',
      weeklyGpuLimitHours: parsePositiveInt(
        raw.KAGGLE_WEEKLY_GPU_LIMIT_HOURS,
        30,
        'KAGGLE_WEEKLY_GPU_LIMIT_HOURS',
      ),
    },
    googleDrive: {
      clientId: raw.GOOGLE_DRIVE_CLIENT_ID ?? '',
      clientSecret: raw.GOOGLE_DRIVE_CLIENT_SECRET ?? '',
      redirectUri: raw.GOOGLE_DRIVE_REDIRECT_URI || 'http://localhost:3000/oauth/callback',
      rootFolderName: raw.GOOGLE_DRIVE_ROOT_FOLDER_NAME || 'AI-LAB',
    },
    server: {
      host: raw.AI_LAB_HOST || '127.0.0.1',
      port,
    },
  };
}
