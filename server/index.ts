import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import dns from 'node:dns';
import fs from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { execFileSync, spawn } from 'node:child_process';

import bcrypt from 'bcryptjs';
import compression from 'compression';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import { GoogleGenAI } from '@google/genai';
import jwt from 'jsonwebtoken';
import { createClient } from '@supabase/supabase-js';
import sharp from 'sharp';
import WebSocket from 'ws';
import Database from 'better-sqlite3';

import { startBusinessDataBackupScheduler } from './business-backup.js';
import { startSqliteBackupScheduler } from './sqlite-backup.js';
import { uploadLatestBackupToR2 } from './r2-backup.js';
import {
  ADMIN_OVERVIEW_RECORDS_SQL,
  ADMIN_USERS_SQL,
  ADMIN_USER_USAGE_TRENDS_SQL,
  buildSqliteInviteCodeListQuery,
  buildSqliteAdminUsersPage,
} from './sqlite-admin-queries.js';
import {
  downloadGeneratedImage,
  generatedImageDownloadError,
  isValidImageBuffer,
} from './generated-image-download.js';
import { EphemeralImageResultCache } from './ephemeral-image-results.js';
import { classifyPublicImageError, extractUpstreamErrorMessage, publicImageErrorMessage, sanitizeUpstreamErrorForDisplay } from './public-image-error.js';
import {
  GENERATION_FAILURE_MESSAGES,
  generationFailureDetail,
  generationFailureMessage,
  resolveGenerationFailureStage,
} from './generation-failure.js';
import {
  GENERATION_RECONCILIATION_INTERVAL_MS,
  createGenerationReconciler,
  isIndeterminateGenerationError,
  resumeFromError,
  type GenerationResume,
  type ReconciliationEntry,
} from './generation-reconciliation.js';
import { isConnectionTerminatedError, pooledFetch, shouldFastFailover } from './pooled-fetch.js';
import { buildZipArchive, sanitizeZipEntryName, uniqueZipEntryName } from './zip-archive.js';
import { IdempotencyRegistry } from './idempotency-registry.js';
import { normalizeGptImageQuality } from '../src/lib/model-pricing.js';
import { isNanoBananaModel } from '../src/lib/model-families.js';
import { resolveAiEnhancementBillingRequested } from '../src/lib/image-generation-flags.js';
import {
  MAX_REFERENCE_IMAGE_MB,
  MAX_REFERENCE_IMAGES,
  MAX_GPT_IMAGE_25_REFERENCE_IMAGES,
  maxReferenceImageBytesForModel,
  maxReferenceImageMBForModel,
} from '../src/lib/reference-image-limits.js';
import { createImageChannelFailover } from './image-channel-failover.js';
import { normalizePublicApiProviderRouting } from './public-api-routing.js';
import {
  DEFAULT_MODEL_CREDIT_PRICING,
  banana3LayerCount,
  getConfiguredImageCredits,
  getDeaiSurcharge,
  supportsDeai,
  getConfiguredVideoCredits,
  getVideoReferenceImageSurcharge,
  supportsVideoReferenceImageSurcharge,
  normalizeModelCreditPricing,
  normalizeVideoModelId,
  resolveGenerationRecordModelFilter,
  GENERATION_RECORD_MODEL_FILTERS,
  VIDEO_MODELS,
  type ModelCreditPricing,
  type VideoModelId,
  type VideoResolution,
  type VideoAspect,
} from '../src/lib/model-credit-config.js';
import {
  getActiveGptImagePricing,
  getVisionaryDocSyncStatus,
} from './visionary-doc-sync.js';
import {
  createImageProviderRouter,
  type ImageGenerationInput,
} from './image-provider-router.js';
import { FLUX_BANANA_FLASH_MODEL, generateFluxBanana, selectFluxBananaModel } from './flux-banana.js';
import { generateSchatImage } from './schat-image.js';
import {
  generateUselgVideo,
  normalizeVideoResolution,
  normalizeVideoAspect,
  normalizeVideoSeconds,
  VIDEO_MAX_REFERENCE_IMAGES,
  type UselgVideoInput,
} from './video-generation.js';
import { requestSourceLabel } from './request-source-label.js';
import {
  dedicatedJunliBananaPolicy,
} from './dedicated-public-api-key.js';
import { generateVisionaryNanoLite } from './visionary-nano-lite.js';
import { createProviderMetrics } from './provider-metrics.js';
import { createProviderRiskMonitor } from './provider-risk-monitor.js';
import {
  DEFAULT_RESOURCE_PRESSURE_THRESHOLDS,
  QueueCapacityError,
  ResourceAwareWorkQueue,
  SystemResourceMonitor,
  type ResourcePressureThresholds,
} from './resource-aware-queue.js';
import {
  applyProviderRoutingToImageSize,
  createProviderRouting,
  enabledProviderIds,
  isProviderEnabled,
  routingResolution,
  type ProviderRoutingConfig,
  type ProviderRoutingPatch,
} from './provider-routing.js';
import { getInviteRedemptionCredits, INVITE_REDEMPTION_ERRORS } from './invite-redemption.js';
import { createNotificationService } from './notifications.js';
import { resolveApiKeyDisplayCredits, type CreditValues } from './api-key-credits.js';
import {
  availableCreditsForBucket,
  creditBucketForModel,
  debitCreditBalances,
  normalizeCreditBalances,
  reconcileCreditBalances,
  refundCreditBalances,
  totalCreditBalance,
  type CreditBalances,
  type CreditBucket,
  type CreditDebit,
} from './user-credit-pools.js';
import {
  createR2ObjectStorage,
  legacyAssetObjectKey,
  thumbnailUrlForImage,
} from './r2-storage.js';
import {
  getPromoCouponPrefix,
  getPromoCouponSchedule,
  normalizePromoDiscountPercent,
  pickPromoDiscountPercent,
} from '../src/lib/promo-coupon.js';
import {
  isSamePromoCouponClaim,
  orderPromoCouponCodes,
  parsePromoCouponCodeClaim,
  parsePromoCouponCodes,
  promoCouponCodeClaimKey,
  serializePromoCouponCodeClaim,
  type PromoCouponDiscountPercent,
} from './promo-coupon-code-pool.js';

// 鈹€鈹€鈹€ 鐜妫€娴?鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

const IS_VERCEL = Boolean(process.env.VERCEL);

// 鈹€鈹€鈹€ 鍔ㄦ€佸鍏ユā鍧楋紙閬垮厤 Vercel 鏋勫缓鏃跺姞杞斤級 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€


// Supabase 鏁版嵁搴撳眰鍦ㄤ换浣曞惎鐢ㄤ簡 Supabase 鐨勮繍琛岀幆澧冧笅閮藉彲浣跨敤
let supabaseDb: typeof import('./supabase-db.js') | null = null;

async function getSupabaseDb() {
  if (!supabaseDb) {
    supabaseDb = await import('./supabase-db.js');
  }
  return supabaseDb;
}

// 鈹€鈹€鈹€ 绫诲瀷瀹氫箟 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

type ImageCategory = 'favorite' | 'backup' | 'discarded';

type AuthUser = {
  userId: string;
  username: string;
  sessionId?: string;
};

type SupabaseUserInput = {
  id: string;
  username: string;
  passwordHash?: string;
  email?: string | null;
  source?: 'password' | 'invite' | 'system';
  createdAt?: string;
};

type PublicUser = {
  id: string;
  username: string;
  isAdmin: boolean;
  canRedeemInvite: boolean;
  creditsRemaining?: number;
  creditBalances?: CreditBalances;
};

type PromoCouponRecord = {
  couponId: string;
  discountPercent: number;
  issuedAt: string;
  expiresAt: string;
  nextEligibleAt: string;
  popupSeenAt?: string;
  redemptionCode?: string;
  scheduleVersion: 2;
  source: 'welcome' | 'scheduled';
};

type PromoCouponPayload = {
  couponId: string;
  discountPercent: number;
  issuedAt: string;
  expiresAt: string;
  nextEligibleAt: string;
  purchaseUrl: string;
  redemptionCode: string;
  active: boolean;
  shouldPopup: boolean;
};

type ChatMessage = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
};

type ChatConversation = {
  id: string;
  title: string;
  model: string;
  messages: ChatMessage[];
  createdAt: string;
  updatedAt: string;
};

type ChatMemory = {
  enabled: boolean;
  items: Array<{ id: string; content: string; createdAt: string }>;
};

type GeneratedImagePayload = {
  prompt: string;
  modelName: string;
  dimensions: string;
  imageSize?: string;
  imagePath: string;
  thumbnailPath?: string;
  referenceImages: string[];
  createdAt: string;
};

type GeneratedVideoPayload = {
  prompt: string;
  modelName: string;
  resolution: string;
  seconds: number;
  videoPath: string;
  referenceImages: string[];
  createdAt: string;
};

type ImageStorageStats = {
  uploadsTotalBytes: number;
  generatedBytes: number;
  generatedCount: number;
  thumbnailBytes: number;
  thumbnailCount: number;
  referenceBytes: number;
  referenceCount: number;
  referenceStorageEnabled: boolean;
  retentionDays: number;
  originalRetentionDays: number;
  thumbnailRetentionDays: number;
  diskUsagePercent: number;
  diskWarningPercent: number;
  diskEmergencyPercent: number;
};

type ReferenceUploadInput = {
  name: string;
  mimeType: string;
  data: string;
};

type VisionaryGenerationResponse = {
  id?: string;
  results?: Array<{
    url?: string;
    content?: string;
  }>;
  data?: Array<{
    url?: string;
    b64_json?: string;
  }>;
  output?: Array<{
    url?: string;
    content?: string;
  }>;
  url?: string;
  status?: string;
  error?: unknown;
  message?: unknown;
  detail?: unknown;
  failure_reason?: unknown;
};

// 鈹€鈹€鈹€ Visionary 寮傛鎺ュ彛绫诲瀷 鈹€鈹€鈹€

type VisionaryAsyncTaskResponse = {
  id: string;
  taskId?: string;
  object?: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  generationStatus?: string;
  results?: Array<{
    url?: string;
    content?: string;
  }>;
  progress?: number;
  retryAfterSeconds?: number;
  error?: string;
};

type VisionaryAsyncBatchResponse = {
  object?: string;
  data?: Array<VisionaryAsyncTaskResponse>;
  count?: number;
  requestedCount?: number;
  retryAfterSeconds?: number;
};

type PublicAsyncGenerationTask = {
  id: string;
  upstreamId?: string;
  apiKeyId: string;
  apiKeyHash: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  generationStatus: string;
  progress: number;
  retryAfterSeconds: number;
  creditsUsed: number;
  refunded: boolean;
  accountDebit?: CreditDebit;
  prompt: string;
  modelId: string;
  modelName: string;
  dimensions: string;
  imageSize: string;
  quality?: string;
  optimizeChineseText?: boolean;
  deai?: boolean;
  providerRouting?: 'junliai_only' | 'junliai_dedicated';
  /** Banana 3 扩展参数（公开 API 透传）：background / task / mask。 */
  background?: string;
  task?: string;
  mask?: string;
  referenceImages: string[];
  temporaryReferenceImages?: string[];
  createdAt: string;
  updatedAt: string;
  imagePath?: string;
  error?: string;
};

type PaginationResult = {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
};

type ApiCreditPoolId = 'gpt_hd' | 'gpt' | 'banana' | 'legacy';

type ApiCreditPool = {
  id: ApiCreditPoolId;
  name: string;
  envName: string;
  keyPreview: string;
  status: 'available' | 'missing';
  totalCredits: number;
  usedCredits: number;
  remainingCredits: number;
};

type ApiCreditAllocation = {
  poolId: ApiCreditPoolId;
  totalCredits: number;
  usedCredits: number;
  remainingCredits: number;
};

type ApiCreditAllocationMap = Record<ApiCreditPoolId, ApiCreditAllocation>;

type PublicApiKeyRecord = {
  id: string;
  name: string;
  keyHash: string;
  keyPreview: string;
  encryptedKey?: string;
  totalCredits: number;
  usedCredits: number;
  createdAt: string;
  createdBy: string;
  revokedAt?: string;
  ownerUserId?: string;
  ownerUsername?: string;
  billingMode?: 'legacy' | 'account';
  pausedAt?: string;
  lastUsedAt?: string;
  rotatedFromId?: string;
  providerRouting?: 'junliai_only' | 'junliai_dedicated';
};

type PublicGenerateInput = {
  apiKey: string;
  prompt: string;
  model: string;
  dimensions: string;
  requestedImageSize: string;
  requestedQuality: string;
  optimizeChineseText: boolean;
  referenceImages: string[];
};

type PublicGenerateResult = {
  image: GeneratedImagePayload;
  usage: {
    creditsUsed: number;
    remainingCredits: number;
  };
};

type SqlDatabase = Database.Database & {
  // 兼容旧 sql.js 调用风格：db.run(sql, params?) 执行单条/多条语句。
  // 有参数走 prepared statement，无参数走 exec（支持多语句 DDL）。
  run: (sql: string, params?: unknown[]) => void;
};

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthUser;
    }
  }
}

// 鈹€鈹€鈹€ 璺緞甯搁噺锛堟湰鍦板紑鍙戠幆澧冧娇鐢級 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const UPLOADS_DIR = path.join(ROOT_DIR, 'uploads');
const GENERATED_DIR = path.join(UPLOADS_DIR, 'generated');
const THUMBNAILS_DIR = path.join(UPLOADS_DIR, 'thumbnails');
const REFERENCES_DIR = path.join(UPLOADS_DIR, 'references');
const EXAMPLES_DIR = path.join(UPLOADS_DIR, 'examples');
const DB_FILE = path.join(DATA_DIR, 'app.sqlite');
const DATABASE_MIGRATION_LOCK_FILE = path.join(ROOT_DIR, '.runtime', 'database-migration.lock');
const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_PORT = 3001;
const MAX_REFERENCE_IMAGE_COUNT = MAX_REFERENCE_IMAGES;
// 基础余量之外再预留视频任务的参考素材：3 段参考视频（各 ≤50MB）+ 3 段参考音频的 base64 膨胀。
const MAX_IMAGE_REQUEST_BODY_MB = Math.ceil(Math.max(MAX_REFERENCE_IMAGES, MAX_GPT_IMAGE_25_REFERENCE_IMAGES) * MAX_REFERENCE_IMAGE_MB * 4 / 3) + 10 + Math.ceil(6 * 50 * 4 / 3);
const ORIGINAL_IMAGE_RETENTION_DAYS = Math.max(1, Number(process.env.ORIGINAL_IMAGE_RETENTION_DAYS || 2));
const THUMBNAIL_RETENTION_DAYS = Math.max(
  ORIGINAL_IMAGE_RETENTION_DAYS,
  Number(process.env.THUMBNAIL_RETENTION_DAYS || process.env.IMAGE_RETENTION_DAYS || 2),
);
const IMAGE_RETENTION_DAYS = THUMBNAIL_RETENTION_DAYS;
// 生图历史（generations）与请求记录（generation_requests）的保留期。累计排名已移除，
// 明细历史不再需要永久保留，超期即清理，避免 SQLite 与随之而来的每日加密快照无限增长。
const GENERATION_HISTORY_RETENTION_DAYS = Math.max(1, Number(process.env.GENERATION_HISTORY_RETENTION_DAYS || 30));
const IMAGE_CLEANUP_INTERVAL_MS = Math.max(60 * 60 * 1000, Number(process.env.IMAGE_CLEANUP_INTERVAL_MS || 6 * 60 * 60 * 1000));
const DISK_WARNING_PERCENT = Math.min(99, Math.max(1, Number(process.env.DISK_WARNING_PERCENT || 70)));
const DISK_EMERGENCY_PERCENT = Math.min(100, Math.max(DISK_WARNING_PERCENT, Number(process.env.DISK_EMERGENCY_PERCENT || 85)));
const DISK_EMERGENCY_TARGET_PERCENT = Math.max(
  DISK_WARNING_PERCENT,
  Math.min(DISK_EMERGENCY_PERCENT - 1, Number(process.env.DISK_EMERGENCY_TARGET_PERCENT || 80)),
);
const STORE_REFERENCE_IMAGES = false;
const PROMO_PURCHASE_URL = 'https://pay.ldxp.cn/shop/RHPYAKWG';
const PROMO_COUPON_SETTING_PREFIX = 'promo_coupon_v1:';
const PROMO_COUPON_CODE_POOL_SETTING_PREFIX = 'promo_coupon_code_pool_v1:';
const promoCouponCodeCache = new Map<PromoCouponDiscountPercent, Promise<string[]>>();

dotenv.config({ path: path.join(ROOT_DIR, '.env.local') });
dotenv.config({ path: path.join(ROOT_DIR, '.env') });
dns.setDefaultResultOrder('ipv4first');

const R2_STORAGE = createR2ObjectStorage();
// R2 是生成的唯一持久层。但「R2 抖一下」不该让上游已经出好的图凭空消失
// （用户拿不到图、上游成本照付、后台只留一句无法定位的失败）。
// 默认开启降级：R2 全部重试失败后改写本地磁盘，先把图交给用户，并打 [r2-fallback] 告警。
// 置 R2_LOCAL_FALLBACK=false 可恢复「R2 失败即整单失败」的严格行为。
const R2_LOCAL_FALLBACK = normalizeEnvValue(process.env.R2_LOCAL_FALLBACK) !== 'false';
// 降级次数必须在 /api/health 上可见：否则「R2 其实一直失败、只是一直在偷偷写本地盘」
// 这种状态会静默持续下去，等到磁盘满了才被发现。
const generatedImageLocalFallbacks: { count: number; lastAt: string; lastReason: string } = {
  count: 0,
  lastAt: '',
  lastReason: '',
};

const CANONICAL_WEB_HOST = normalizeEnvValue(process.env.CANONICAL_WEB_HOST) || 'pixory.top';
const CANONICAL_WEB_ORIGIN =
  normalizeEnvValue(process.env.CANONICAL_WEB_ORIGIN) || `https://${CANONICAL_WEB_HOST}`;
const APP_URL = normalizeEnvValue(process.env.APP_URL);
const ADMIN_STATS_TIME_ZONE = normalizeEnvValue(process.env.ADMIN_STATS_TIME_ZONE) || 'Asia/Shanghai';
const boundedEnvNumber = (name: string, fallback: number, minimum: number, maximum: number) => {
  const parsed = Number(process.env[name]);
  return Math.min(maximum, Math.max(minimum, Number.isFinite(parsed) ? parsed : fallback));
};
const PUBLIC_ASYNC_MAX_PENDING = Math.floor(boundedEnvNumber('PUBLIC_ASYNC_MAX_PENDING', 200, 1, 1_000));
const PUBLIC_ASYNC_CONCURRENCY = Math.max(
  1,
  Math.floor(Math.min(PUBLIC_ASYNC_MAX_PENDING, boundedEnvNumber('PUBLIC_ASYNC_CONCURRENCY', 25, 1, 1_000))),
);
const GENERATION_MAX_PENDING = Math.floor(boundedEnvNumber('GENERATION_MAX_PENDING', 200, 1, 1_000));
const GENERATION_MAX_CONCURRENCY = Math.max(
  1,
  Math.floor(Math.min(GENERATION_MAX_PENDING, boundedEnvNumber('GENERATION_MAX_CONCURRENCY', 25, 1, 1_000))),
);
const RESOURCE_SAMPLE_INTERVAL_MS = boundedEnvNumber('RESOURCE_SAMPLE_INTERVAL_MS', 2_000, 500, 60_000);
const resourceCpuPausePercent = boundedEnvNumber(
  'RESOURCE_CPU_PAUSE_PERCENT',
  DEFAULT_RESOURCE_PRESSURE_THRESHOLDS.cpuPausePercent,
  1,
  100,
);
const resourceMemoryPausePercent = boundedEnvNumber(
  'RESOURCE_MEMORY_PAUSE_PERCENT',
  DEFAULT_RESOURCE_PRESSURE_THRESHOLDS.memoryPausePercent,
  1,
  100,
);
const resourceMinAvailableMemoryMb = boundedEnvNumber(
  'RESOURCE_MIN_AVAILABLE_MEMORY_MB',
  DEFAULT_RESOURCE_PRESSURE_THRESHOLDS.minAvailableMemoryMb,
  0,
  1_000_000,
);
const resourceEventLoopPauseMs = boundedEnvNumber(
  'RESOURCE_EVENT_LOOP_PAUSE_MS',
  DEFAULT_RESOURCE_PRESSURE_THRESHOLDS.eventLoopPauseMs,
  1,
  60_000,
);
const RESOURCE_PRESSURE_THRESHOLDS: ResourcePressureThresholds = {
  cpuPausePercent: resourceCpuPausePercent,
  cpuResumePercent: boundedEnvNumber(
    'RESOURCE_CPU_RESUME_PERCENT',
    DEFAULT_RESOURCE_PRESSURE_THRESHOLDS.cpuResumePercent,
    0,
    resourceCpuPausePercent,
  ),
  memoryPausePercent: resourceMemoryPausePercent,
  memoryResumePercent: boundedEnvNumber(
    'RESOURCE_MEMORY_RESUME_PERCENT',
    DEFAULT_RESOURCE_PRESSURE_THRESHOLDS.memoryResumePercent,
    0,
    resourceMemoryPausePercent,
  ),
  minAvailableMemoryMb: resourceMinAvailableMemoryMb,
  resumeAvailableMemoryMb: boundedEnvNumber(
    'RESOURCE_RESUME_AVAILABLE_MEMORY_MB',
    DEFAULT_RESOURCE_PRESSURE_THRESHOLDS.resumeAvailableMemoryMb,
    resourceMinAvailableMemoryMb,
    1_000_000,
  ),
  eventLoopPauseMs: resourceEventLoopPauseMs,
  eventLoopResumeMs: boundedEnvNumber(
    'RESOURCE_EVENT_LOOP_RESUME_MS',
    DEFAULT_RESOURCE_PRESSURE_THRESHOLDS.eventLoopResumeMs,
    0,
    resourceEventLoopPauseMs,
  ),
  pauseSamples: Math.round(boundedEnvNumber(
    'RESOURCE_PAUSE_SAMPLES',
    DEFAULT_RESOURCE_PRESSURE_THRESHOLDS.pauseSamples,
    1,
    1_000,
  )),
  resumeSamples: Math.round(boundedEnvNumber(
    'RESOURCE_RESUME_SAMPLES',
    DEFAULT_RESOURCE_PRESSURE_THRESHOLDS.resumeSamples,
    1,
    1_000,
  )),
};
const generationResourceMonitor = new SystemResourceMonitor(
  RESOURCE_PRESSURE_THRESHOLDS,
  RESOURCE_SAMPLE_INTERVAL_MS,
).start();
const generationWorkQueue = new ResourceAwareWorkQueue(
  generationResourceMonitor,
  GENERATION_MAX_CONCURRENCY,
  GENERATION_MAX_PENDING,
);

type AdminAutomationOperation = {
  id: string;
  kind: 'commit' | 'deploy';
  status: 'running' | 'succeeded' | 'failed';
  output: string;
  startedAt: string;
  finishedAt?: string;
  error?: string;
};
const adminAutomationOperations = new Map<string, AdminAutomationOperation>();
let activeAdminAutomationId: string | null = null;

function startAdminAutomation(kind: AdminAutomationOperation['kind'], scriptName: string, args: string[]) {
  if (activeAdminAutomationId) throw new Error('已有提交或部署任务正在执行，请稍后查看状态');
  const id = `admin_op_${Date.now()}_${randomHex(4)}`;
  const operation: AdminAutomationOperation = {
    id, kind, status: 'running', output: '', startedAt: nowIso(),
  };
  adminAutomationOperations.set(id, operation);
  activeAdminAutomationId = id;
  const script = path.join(process.cwd(), 'scripts', scriptName);
  const isWindows = process.platform === 'win32';
  const child = isWindows
    ? spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], {
        cwd: process.cwd(),
        env: process.env,
        windowsHide: true,
      })
    : spawn('bash', [script, ...args], {
        cwd: process.cwd(),
        env: process.env,
      });
  const append = (chunk: Buffer) => {
    operation.output = `${operation.output}${chunk.toString('utf8')}`.slice(-20_000);
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  child.on('error', (error) => {
    operation.status = 'failed'; operation.error = error.message; operation.finishedAt = nowIso(); activeAdminAutomationId = null;
  });
  child.on('close', (code) => {
    operation.status = code === 0 ? 'succeeded' : 'failed';
    operation.finishedAt = nowIso();
    if (code !== 0) operation.error = operation.output.slice(-2_000) || `进程退出码 ${code}`;
    activeAdminAutomationId = null;
  });
  return operation;
}

// 鈹€鈹€鈹€ 鐜鍙橀噺 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

const VISIONARY_API_BASE_URL = (process.env.VISIONARY_API_BASE_URL || 'https://visionary.beer').replace(/\/+$/, '');
const VISIONARY_IMAGE_SIZE = process.env.VISIONARY_IMAGE_SIZE || '2K';
const VISIONARY_FALLBACK_API_KEY = normalizeEnvValue(process.env.VISIONARY_API_KEY);
const VISIONARY_BANANA_PRO_API_KEY = normalizeEnvValue(process.env.VISIONARY_BANANA_PRO_API_KEY);
const VISIONARY_NANO_LITE_API_KEY = normalizeEnvValue(process.env.VISIONARY_NANO_LITE_API_KEY);
const VISIONARY_GPT_IMAGE_2_API_KEY = normalizeEnvValue(process.env.VISIONARY_GPT_IMAGE_2_API_KEY);
const VISIONARY_GPT_IMAGE_2_HD_API_KEY = normalizeEnvValue(process.env.VISIONARY_GPT_IMAGE_2_HD_API_KEY);
const FLUX_BANANA_API_BASE_URL = normalizeEnvValue(
  process.env.FLUX_BANANA_API_BASE_URL || 'https://api.ai-media.vip',
);
const FLUX_BANANA_API_KEY = normalizeEnvValue(process.env.FLUX_BANANA_API_KEY);
const FLUX_BANANA_MAX_CONCURRENCY = Math.floor(
  boundedEnvNumber('FLUX_BANANA_MAX_CONCURRENCY', 25, 1, 100),
);
const FLUX_BANANA_TIMEOUT_MS = Math.max(
  60_000,
  Number(process.env.FLUX_BANANA_TIMEOUT_MS || 300_000),
);

// Banana 2.1（gemini-nano-banana-2.1）：上游仍是 Flux / uselg 网关的 Gemini 原生接口，
// 默认复用 NAS 上已有的 Flux banana key，可用 BANANA_21_* 单独覆盖。
const BANANA_21_CHANNEL_ID = 'banana-21';
const BANANA_21_MODEL = normalizeEnvValue(process.env.BANANA_21_MODEL || 'gemini-nano-banana-2.1');
const BANANA_21_API_BASE_URL = normalizeEnvValue(
  process.env.BANANA_21_API_BASE_URL || process.env.FLUX_BANANA_API_BASE_URL || 'https://api.ai-media.vip',
);
const BANANA_21_API_KEY = normalizeEnvValue(
  process.env.BANANA_21_API_KEY || process.env.FLUX_BANANA_API_KEY,
);
const BANANA_21_TIMEOUT_MS = Math.max(
  60_000,
  Number(process.env.BANANA_21_TIMEOUT_MS || process.env.FLUX_BANANA_TIMEOUT_MS || 300_000),
);

// Banana 3（gemini-nano-banana-3）：与 Banana 2.1 同一上游（Flux / uselg 的 Gemini 原生 generateContent），
// 默认复用 Flux banana key，可用 BANANA_3_* 单独覆盖。
const BANANA_3_CHANNEL_ID = 'banana-3';
const BANANA_3_MODEL = normalizeEnvValue(process.env.BANANA_3_MODEL || 'gemini-nano-banana-3');
const BANANA_3_API_BASE_URL = normalizeEnvValue(
  process.env.BANANA_3_API_BASE_URL || process.env.FLUX_BANANA_API_BASE_URL || 'https://api.ai-media.vip',
);
const BANANA_3_API_KEY = normalizeEnvValue(
  process.env.BANANA_3_API_KEY || process.env.FLUX_BANANA_API_KEY,
);
const BANANA_3_TIMEOUT_MS = Math.max(
  60_000,
  Number(process.env.BANANA_3_TIMEOUT_MS || process.env.FLUX_BANANA_TIMEOUT_MS || 300_000),
);
const SCHAT_BASE_URL = normalizeEnvValue(process.env.SCHAT_BASE_URL || 'https://www.schat.top/v1');
const SCHAT_API_KEY = normalizeEnvValue(process.env.SCHAT_API_KEY);
const SCHAT_GPT_IMAGE_2_MODEL = normalizeEnvValue(process.env.SCHAT_GPT_IMAGE_2_MODEL || 'gpt-image-2');
const SCHAT_NANO_BANANA_2_MODEL = normalizeEnvValue(process.env.SCHAT_NANO_BANANA_2_MODEL || '香蕉nano banana-2');
// Grok Image：走 junliai 专用的 grok-image 上游模型，只有 1K / 2K 两档。
const GROK_IMAGE_MODEL = normalizeEnvValue(process.env.GROK_IMAGE_MODEL || 'grok-image');
const SCHAT_TIMEOUT_MS = Math.max(60_000, Number(process.env.SCHAT_TIMEOUT_MS || 300_000));

// Uselg(FluxPort) 生图渠道：标准(STANDARD/1K)用 STANDARD key，2K/4K 用 HD key。
const USSELG_BASE_URL = normalizeEnvValue(process.env.USSELG_BASE_URL || 'https://uselg.top/v1');
const USSELG_STANDARD_KEY = normalizeEnvValue(process.env.USSELG_STANDARD_KEY);
const USSELG_HD_KEY = normalizeEnvValue(process.env.USSELG_HD_KEY);
const USSELG_MODEL = normalizeEnvValue(process.env.USSELG_MODEL || 'gpt-image-2');
const USSELG_TIMEOUT_MS = Math.max(60_000, Number(process.env.USSELG_TIMEOUT_MS || 300_000));

// Uselg(FluxPort) gpt-image-2.5-flare / -sunburst 渠道：与 gpt-image-2 渠道共用 STANDARD/HD key
// （selectUselgApiKey），仅模型名不同，仅 2K/4K，走 /v1/images 的 OpenAI 兼容接口。
const USSELG_GPT_IMAGE_25_FLARE_MODEL = normalizeEnvValue(
  process.env.USSELG_GPT_IMAGE_25_FLARE_MODEL || 'gpt-image-2.5-flare',
);
const USSELG_GPT_IMAGE_25_SUNBURST_MODEL = normalizeEnvValue(
  process.env.USSELG_GPT_IMAGE_25_SUNBURST_MODEL || 'gpt-image-2.5-sunburst',
);

// Uselg(FluxPort) 视频渠道（全参MinimaxH3，api.ai-media.vip/v1/videos）。
// 视频生成慢、单任务耗时长，独立并发与超时参数避免挤占图片队列。
const USELG_VIDEO_API_KEY = normalizeEnvValue(process.env.USELG_VIDEO_API_KEY);
const USELG_VIDEO_BASE_URL = normalizeEnvValue(process.env.USELG_VIDEO_BASE_URL || 'https://api.ai-media.vip');
const USELG_VIDEO_TIMEOUT_MS = Math.max(60_000, Number(process.env.USELG_VIDEO_TIMEOUT_MS || 35 * 60_000));
const USELG_VIDEO_MAX_CONCURRENCY = Math.max(1, Math.floor(boundedEnvNumber('USELG_VIDEO_MAX_CONCURRENCY', 5, 1, 30)));

// 视频生成独立队列：视频任务耗时长（最长 35 分钟），与图片队列分离，
// 避免慢视频任务占满图片并发位。共享同一个资源监控，系统压力高时同样排队。
const videoWorkQueue = new ResourceAwareWorkQueue(
  generationResourceMonitor,
  USELG_VIDEO_MAX_CONCURRENCY,
  Math.max(1, Math.floor(boundedEnvNumber('USELG_VIDEO_MAX_PENDING', 20, 1, 200))),
);

function selectUselgApiKey(imageSize: string) {
  const size = ['1K', '2K', '4K'].includes(imageSize) ? imageSize : 'STANDARD';
  if (size === '2K' || size === '4K') return USSELG_HD_KEY || USSELG_STANDARD_KEY;
  return USSELG_STANDARD_KEY;
}

// Uselg(FluxPort) 返回的图片是带鉴权的临时下载 URL；裸请求会 401/403。
// 转存下载时按域名识别 uselg 结果，附上同账号的 Bearer 头，避免「上游已出图但转存失败」。
function uselgDownloadHeaderVariants(sourceUrl: string): Array<Record<string, string>> {
  let host = '';
  try {
    host = new URL(sourceUrl).hostname.toLowerCase();
  } catch {
    return [];
  }
  const isUselg = host === 'uselg.top' || host.endsWith('.uselg.top') || host.includes('ai-media.vip');
  if (!isUselg) return [];
  const keys = [USSELG_STANDARD_KEY, USSELG_HD_KEY]
    .map((key) => normalizeEnvValue(key))
    .filter((key, index, all) => Boolean(key) && all.indexOf(key) === index);
  return keys.map((key) => ({
    Authorization: /^Bearer\s/i.test(key) ? key : `Bearer ${key}`,
  }));
}

function uselgDownloadHeaders(sourceUrl: string): Record<string, string> {
  return uselgDownloadHeaderVariants(sourceUrl)[0] || {};
}
// Previous Chat2API primary integration is intentionally disabled:
// CHAT2API_PRIMARY_ENABLED / CHAT2API_BASE_URL / CHAT2API_AUTHORIZATION
const JUNLIAI_PRIMARY_ENABLED = !['0', 'false', 'no', 'off'].includes(
  normalizeEnvValue(process.env.JUNLIAI_PRIMARY_ENABLED || 'true').toLowerCase(),
);
const JUNLIAI_BASE_URL = normalizeEnvValue(process.env.JUNLIAI_BASE_URL || 'https://img.junliai.org/v1');
const JUNLIAI_API_KEY = normalizeEnvValue(process.env.JUNLIAI_API_KEY);
const JUNLIAI_MODEL = normalizeEnvValue(process.env.JUNLIAI_MODEL || 'firefly-gpt-image-2');
const JUNLIAI_GPT_IMAGE_2_STANDARD_MODEL = 'gpt-image-2';
const JUNLIAI_TIMEOUT_MS = Math.max(60_000, Number(process.env.JUNLIAI_TIMEOUT_MS || 300_000));
const JUNLIAI_FAILURE_THRESHOLD = Math.max(1, Number(process.env.JUNLIAI_FAILURE_THRESHOLD || 1));
const JUNLIAI_TRANSIENT_COOLDOWN_MS = Math.max(
  15_000,
  Number(process.env.JUNLIAI_TRANSIENT_COOLDOWN_MS || 30_000),
);
const JUNLIAI_QUOTA_COOLDOWN_MS = Math.max(
  15_000,
  Number(process.env.JUNLIAI_QUOTA_COOLDOWN_MS || 30_000),
);
const JUNLIAI_AUTH_COOLDOWN_MS = Math.max(
  15_000,
  Number(process.env.JUNLIAI_AUTH_COOLDOWN_MS || 30_000),
);
const IMAGE_CHANNEL_RETRY_COOLDOWN_MS = Math.max(
  5_000,
  Number(process.env.IMAGE_CHANNEL_RETRY_COOLDOWN_MS || 30_000),
);
const JUNLIAI_CIRCUIT_SETTING_KEY = 'junliai_circuit_state_v3';
const DEFAULT_PROVIDER_ROUTING: ProviderRoutingConfig = {
  image2Routes: {
    '1K': [
      { id: 'junliai-economy', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-cf', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-gpt-image-25', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-firefly', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'schat-gpt-image-2', enabled: false },
      { id: 'uselg', enabled: true },
      { id: 'visionary', enabled: true },
    ],
    '2K': [
      { id: 'junliai-cf', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-firefly', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'schat-gpt-image-2', enabled: false },
      { id: 'uselg', enabled: true },
      { id: 'visionary', enabled: true },
    ],
    '4K': [
      { id: 'junliai-cf', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-firefly', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'schat-gpt-image-2', enabled: false },
      { id: 'uselg', enabled: true },
      { id: 'visionary', enabled: true },
    ],
  },
  bananaRoutes: {
    '1K': [
      { id: 'flux', enabled: true },
      { id: 'visionary', enabled: true },
      { id: 'junliai', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-nano-banana-2', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'schat-nano-banana-2', enabled: false },
    ],
    '2K': [
      { id: 'flux', enabled: true },
      { id: 'visionary', enabled: true },
      { id: 'junliai', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-nano-banana-2', enabled: JUNLIAI_PRIMARY_ENABLED },
    ],
    '4K': [
      { id: 'flux', enabled: true },
      { id: 'flux-flash', enabled: true },
      { id: 'visionary', enabled: true },
      { id: 'junliai', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-nano-banana-2', enabled: JUNLIAI_PRIMARY_ENABLED },
    ],
  },
  // Grok Image 仅支持 1K / 2K，4K 无渠道（前端也不会展示 4K 档）。
  grokImageRoutes: {
    '1K': [{ id: 'junliai-grok', enabled: JUNLIAI_PRIMARY_ENABLED }],
    '2K': [{ id: 'junliai-grok', enabled: JUNLIAI_PRIMARY_ENABLED }],
    '4K': [],
  },
  // GPT-image-2.5 Flare / Sunburst 独立渠道组（原先与 gpt-image-2 共用 image2Routes）。
  // 1K：变体主渠道 → 通用 gpt-image-2.5 → Firefly；
  // 2K / 4K：Firefly → uselg 的 gpt-image-2.5-flare（uselg-flare 仅接 2K/4K，不接 1K）。
  // Visionary 走自家模型（Flux、gpt-image-2），不是 2.5 上游。
  flareRoutes: {
    '1K': [
      { id: 'junliai-economy', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-cf', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-gpt-image-25', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-firefly', enabled: JUNLIAI_PRIMARY_ENABLED },
    ],
    '2K': [
      { id: 'junliai-cf', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-firefly', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'uselg-flare', enabled: true },
    ],
    '4K': [
      { id: 'junliai-cf', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-firefly', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'uselg-flare', enabled: true },
    ],
  },
  sunburstRoutes: {
    '1K': [
      { id: 'junliai-economy', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-cf', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-gpt-image-25', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-firefly', enabled: JUNLIAI_PRIMARY_ENABLED },
    ],
    '2K': [
      { id: 'junliai-cf', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-firefly', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'uselg-sunburst', enabled: true },
    ],
    '4K': [
      { id: 'junliai-cf', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-firefly', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'uselg-sunburst', enabled: true },
    ],
  },
  // GPT-image-2.6 Flare / Sunburst 独立渠道组（junli 上游）。
  // 1K：经济版 gpt-image-2.6-{flare|sunburst}（junli 1 积分/张，无通用 2.6 兜底模型）；
  // 2K / 4K：Firefly gpt-image-2.6-{flare|sunburst}-firefly（junli 7 积分/张）。uselg 未提供 2.6。
  flare26Routes: {
    '1K': [
      { id: 'junliai-economy', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-cf', enabled: JUNLIAI_PRIMARY_ENABLED },
    ],
    '2K': [
      { id: 'junliai-cf', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-firefly', enabled: JUNLIAI_PRIMARY_ENABLED },
    ],
    '4K': [
      { id: 'junliai-cf', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-firefly', enabled: JUNLIAI_PRIMARY_ENABLED },
    ],
  },
  sunburst26Routes: {
    '1K': [
      { id: 'junliai-economy', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-cf', enabled: JUNLIAI_PRIMARY_ENABLED },
    ],
    '2K': [
      { id: 'junliai-cf', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-firefly', enabled: JUNLIAI_PRIMARY_ENABLED },
    ],
    '4K': [
      { id: 'junliai-cf', enabled: JUNLIAI_PRIMARY_ENABLED },
      { id: 'junliai-firefly', enabled: JUNLIAI_PRIMARY_ENABLED },
    ],
  },
};
const API_CREDIT_POOL_SETTING_KEY = 'api_credit_pools_v1';
const USER_API_CREDIT_SETTING_PREFIX = 'user_api_credits_v1:';
const INVITE_API_CREDIT_SETTING_PREFIX = 'invite_api_credits_v1:';
const PUBLIC_API_KEYS_SETTING_KEY = 'public_api_keys_v1';
const PUBLIC_API_KEYS_BACKUP_SETTING_KEY = 'public_api_keys_v1_backup';
const PUBLIC_ASYNC_TASKS_SETTING_KEY = 'public_async_generation_tasks_v1';
const AUTH_SESSION_SETTING_PREFIX = 'auth_session_v1:';
const ALLOW_MULTI_DEVICE_LOGIN = !['0', 'false', 'no', 'off'].includes(
  String(process.env.ALLOW_MULTI_DEVICE_LOGIN || 'true').trim().toLowerCase(),
);
const INVITE_POPUP_IP_SETTING_PREFIX = 'invite_popup_ip_v1:';
const ADMIN_CREDIT_POOL_SETTING_KEY = 'admin_credit_pool_v2';
const UNIFIED_CREDIT_MIGRATION_SETTING_KEY = 'unified_credit_migration_v1';
const UNIFIED_CREDIT_MIGRATION_BACKUP_SETTING_KEY = 'unified_credit_migration_v1_backup';
const API_CREDIT_POOL_DEFINITIONS: Array<{
  id: ApiCreditPoolId;
  name: string;
  envName: string;
  key: string;
  defaultTotalCredits: number;
  defaultUsedCredits: number;
}> = [
  {
    id: 'gpt_hd',
    name: 'gpt-2k-4k-key',
    envName: 'VISIONARY_GPT_IMAGE_2_HD_API_KEY',
    key: VISIONARY_GPT_IMAGE_2_HD_API_KEY,
    defaultTotalCredits: Number(process.env.API_POOL_GPT_HD_TOTAL || 3800),
    defaultUsedCredits: Number(process.env.API_POOL_GPT_HD_USED || 100),
  },
  {
    id: 'gpt',
    name: 'gpt-key',
    envName: 'VISIONARY_GPT_IMAGE_2_API_KEY',
    key: VISIONARY_GPT_IMAGE_2_API_KEY,
    defaultTotalCredits: Number(process.env.API_POOL_GPT_TOTAL || 5000),
    defaultUsedCredits: Number(process.env.API_POOL_GPT_USED || 20),
  },
  {
    id: 'banana',
    name: 'banana-key',
    envName: 'VISIONARY_BANANA_PRO_API_KEY',
    key: VISIONARY_BANANA_PRO_API_KEY,
    defaultTotalCredits: Number(process.env.API_POOL_BANANA_TOTAL || 8000),
    defaultUsedCredits: Number(process.env.API_POOL_BANANA_USED || 24),
  },
  {
    id: 'legacy',
    name: '666',
    envName: 'VISIONARY_API_KEY',
    key: VISIONARY_FALLBACK_API_KEY,
    defaultTotalCredits: Number(process.env.API_POOL_LEGACY_TOTAL || 4020),
    defaultUsedCredits: Number(process.env.API_POOL_LEGACY_USED || 1279),
  },
];
const SUPABASE_URL = normalizeEnvValue(process.env.SUPABASE_URL);
const SUPABASE_SERVICE_ROLE_KEY = normalizeEnvValue(process.env.SUPABASE_SERVICE_ROLE_KEY);
const DATABASE_PROVIDER = normalizeEnvValue(process.env.DATABASE_PROVIDER || 'sqlite').toLowerCase();
const USE_SUPABASE = DATABASE_PROVIDER === 'supabase';
const GEMINI_API_KEY = normalizeEnvValue(process.env.GEMINI_API_KEY);
const CHAT_MODEL = normalizeEnvValue(process.env.CHAT_MODEL || 'gemini-3.5-flash');
const CHAT_MAX_CONVERSATIONS = 30;
const CHAT_MAX_MESSAGES = 100;
const CHAT_MESSAGE_CREDITS = 20;
const CHAT_MODELS = [
  { id: CHAT_MODEL, name: 'Gemini 3.5 Flash', description: '高质量推理，快速响应，支持中文创意、写作与问答' },
];
const CORS_ORIGIN = normalizeEnvValue(process.env.CORS_ORIGIN);
const supabaseAdmin =
  SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY
    ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
        },
        realtime: {
          transport: WebSocket as any,
        },
      })
    : null;
const supabaseUserSyncStatus = {
  configured: Boolean(supabaseAdmin),
  tableReady: false,
  migratedUsers: 0,
  lastSyncedAt: '',
  lastError: '',
};

// 鈹€鈹€鈹€ 甯搁噺 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

const ADMIN_INITIAL_CREDITS = 3859;
const MODEL_CREDIT_PRICING_SETTING_KEY = 'model_credit_pricing_v1';
const USER_CREDIT_POOLS_SETTING_PREFIX = 'user_credit_pools_v1:';
const INVITE_RECLAIM_THRESHOLD = 17;
const INVITE_RECLAIM_DAYS = 7;
const SUPABASE_SYNC_TABLES = [
  {
    name: 'users',
    select: 'id, username, password_hash, email, created_at',
    insert: 'INSERT INTO users (id, username, password_hash, email, created_at) VALUES (?, ?, ?, ?, ?)',
    onConflict: 'id',
  },
  {
    name: 'user_migrations',
    select: 'legacy_user_id, supabase_user_id, username, migrated_at',
    insert: 'INSERT INTO user_migrations (legacy_user_id, supabase_user_id, username, migrated_at) VALUES (?, ?, ?, ?)',
    onConflict: 'legacy_user_id',
  },
  {
    name: 'user_credits',
    select: 'user_id, username, total_credits, used_credits, created_at, updated_at',
    insert: 'INSERT INTO user_credits (user_id, username, total_credits, used_credits, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    onConflict: 'user_id',
  },
  {
    name: 'invite_codes',
    select: 'code, credits, issued_credits, created_by, created_at, redeemed_by, redeemed_at, low_balance_since',
    insert:
      'INSERT INTO invite_codes (code, credits, issued_credits, created_by, created_at, redeemed_by, redeemed_at, low_balance_since) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    onConflict: 'code',
  },
  {
    name: 'generations',
    select: 'id, user_id, username, prompt, model_id, model_name, dimensions, image_size, image_path, credits_used, api_request_ms, reference_images, created_at',
    insert:
      'INSERT INTO generations (id, user_id, username, prompt, model_id, model_name, dimensions, image_size, image_path, credits_used, api_request_ms, reference_images, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    onConflict: 'id',
  },
  {
    name: 'images',
    select: 'id, user_id, prompt, model_name, dimensions, image_path, category, reference_images, created_at',
    insert:
      'INSERT INTO images (id, user_id, prompt, model_name, dimensions, image_path, category, reference_images, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    onConflict: 'id',
    replaceOnSync: true,
  },
  {
    name: 'app_settings',
    select: 'key, value, updated_at',
    insert: 'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
    onConflict: 'key',
  },
] as const;

const models = [
  {
    id: 'gpt-image-2',
    name: 'GPT-image-2',
    description: 'OpenAI最强生图模型！',
    creditsCost: 20,
  },
  {
    id: 'GPT-image-2.5-Flare',
    name: 'GPT-image-2.5 Flare',
    description: 'OpenAI最新生图模型 · 更快迭代',
    creditsCost: 20,
  },
  {
    id: 'GPT-image-2.5-Sunburst',
    name: 'GPT-image-2.5 Sunburst',
    description: 'OpenAI最新生图模型 · 思考更久',
    creditsCost: 20,
  },
  {
    id: 'GPT-image-2.6-Flare',
    name: 'GPT-image-2.6 Flare',
    description: 'OpenAI最新生图模型 · 更快迭代',
    creditsCost: 20,
  },
  {
    id: 'GPT-image-2.6-Sunburst',
    name: 'GPT-image-2.6 Sunburst',
    description: 'OpenAI最新生图模型 · 思考更久',
    creditsCost: 24,
  },
  {
    id: 'Nano_Banana_Pro',
    name: 'Nano Banana Pro',
    description: '谷歌最强生图模型！',
    creditsCost: 24,
  },
  {
    id: 'Nano_Banana_2_1',
    name: 'Nano Banana 2.1',
    description: '谷歌最新香蕉模型 · 细节与中文文字更准',
    creditsCost: 26,
  },
  {
    id: 'Nano_Banana_3',
    name: 'Nano Banana 3',
    description: '谷歌新一代香蕉模型 · 细节与中文文字更准',
    creditsCost: 30,
  },
  {
    id: 'Grok_Image',
    name: 'Grok Image',
    description: 'xAI Grok 图像生成',
    creditsCost: 22,
  },
  {
    id: 'gpt-image-2-adobe',
    name: 'gpt-image-2 Adobe',
    description: 'Adobe Firefly 生图模型',
    creditsCost: 26,
  },
] as const;

let activeModelCreditPricing: ModelCreditPricing = normalizeModelCreditPricing(DEFAULT_MODEL_CREDIT_PRICING);

const tokenSecret =
  process.env.JWT_SECRET ||
  VISIONARY_FALLBACK_API_KEY ||
  VISIONARY_GPT_IMAGE_2_API_KEY ||
  VISIONARY_BANANA_PRO_API_KEY ||
  'visionary-local-dev-secret';
let writeQueue = Promise.resolve();
let imageCleanupPromise: Promise<{
  cutoffIso: string;
  deletedGenerations: number;
  deletedImages: number;
  deletedReferenceFiles: number;
  deletedGeneratedFiles: number;
}> | null = null;

// 鈹€鈹€鈹€ 閫氱敤杈呭姪鍑芥暟 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

function normalizeString(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeEnvValue(value: string | undefined) {
  return typeof value === 'string' ? value.trim().replace(/^["']|["']$/g, '') : '';
}

function nowIso() {
  return new Date().toISOString();
}

function chatSettingKey(userId: string) {
  return `chat_conversations:${userId}`;
}

function chatMemorySettingKey(userId: string) {
  return `chat_memory:${userId}`;
}

function normalizeChatMemory(value: unknown): ChatMemory {
  const record = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const items = Array.isArray(record.items) ? record.items.slice(0, 30).flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const row = item as Record<string, unknown>;
    const content = normalizeString(row.content).slice(0, 500);
    if (!content) return [];
    return [{ id: normalizeString(row.id) || crypto.randomUUID(), content, createdAt: normalizeString(row.createdAt) || nowIso() }];
  }) : [];
  return { enabled: record.enabled !== false, items };
}

async function loadChatMemory(userId: string): Promise<ChatMemory> {
  let raw = '';
  if (USE_SUPABASE) {
    raw = await (await getSupabaseDb()).getSetting(chatMemorySettingKey(userId), '');
  } else {
    raw = await withWriteDb((db) => {
      ensureSchema(db);
      return getSetting(db, chatMemorySettingKey(userId), '');
    });
  }
  try {
    return normalizeChatMemory(raw ? JSON.parse(raw) : {});
  } catch {
    return normalizeChatMemory({});
  }
}

async function saveChatMemory(userId: string, memory: ChatMemory) {
  const value = JSON.stringify(normalizeChatMemory(memory));
  if (USE_SUPABASE) {
    await (await getSupabaseDb()).setSetting(chatMemorySettingKey(userId), value);
  } else {
    await withWriteDb((db) => {
      ensureSchema(db);
      setSetting(db, chatMemorySettingKey(userId), value);
    });
  }
}

async function reserveChatCredits(user: AuthUser) {
  if (USE_SUPABASE) {
    const db = await getSupabaseDb();
    await db.ensureUserCredits(user.userId, user.username, 0);
  } else {
    await withWriteDb((db) => {
      ensureSchema(db);
      ensureUserCredits(db, user.userId, user.username, 0);
    });
  }
  const credits = await getUserCreditDetails(user.userId);
  if (availableCreditsForBucket(credits.creditBalances, 'general') < CHAT_MESSAGE_CREDITS) return null;
  if (!reserveCreditFor(user.userId, 'general', CHAT_MESSAGE_CREDITS, credits.creditBalances)) return null;
  creditAudit('reserve', user.userId, user.username, 'general', CHAT_MESSAGE_CREDITS, { chat: true });
  return { remainingCredits: credits.remainingCredits, reservation: { bucket: 'general' as const, amount: CHAT_MESSAGE_CREDITS } };
}

async function refundChatCredits(userId: string) {
  await refundUserCreditsWithRetry(userId, { gpt: 0, banana: 0, general: CHAT_MESSAGE_CREDITS });
  if (USE_SUPABASE) {
    const db = await getSupabaseDb();
    await db.syncInviteCodeBalanceForUser(userId);
    return;
  }
  await withWriteDb((db) => {
    ensureSchema(db);
    syncInviteCodeBalanceForUser(db, userId);
  });
}

function normalizeChatConversations(value: unknown): ChatConversation[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, CHAT_MAX_CONVERSATIONS).flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const record = item as Record<string, unknown>;
    const id = normalizeString(record.id);
    if (!id) return [];
    const createdAt = normalizeString(record.createdAt) || nowIso();
    const messages: ChatMessage[] = Array.isArray(record.messages)
      ? record.messages.slice(-CHAT_MAX_MESSAGES).flatMap((message) => {
          if (!message || typeof message !== 'object') return [];
          const row = message as Record<string, unknown>;
          const role = row.role === 'assistant' ? 'assistant' : row.role === 'user' ? 'user' : null;
          const content = normalizeString(row.content).slice(0, 24000);
          if (!role || !content) return [];
          return [{ id: normalizeString(row.id) || crypto.randomUUID(), role, content, createdAt: normalizeString(row.createdAt) || createdAt } as ChatMessage];
        })
      : [];
    return [{
      id,
      title: normalizeString(record.title).slice(0, 60) || '新对话',
      model: CHAT_MODEL,
      messages,
      createdAt,
      updatedAt: normalizeString(record.updatedAt) || createdAt,
    }];
  });
}

async function loadChatConversations(userId: string) {
  let raw = '[]';
  if (USE_SUPABASE) {
    const db = await getSupabaseDb();
    raw = await db.getSetting(chatSettingKey(userId), '[]');
  } else {
    raw = await withWriteDb((db) => {
      ensureSchema(db);
      return getSetting(db, chatSettingKey(userId), '[]');
    });
  }
  try {
    return normalizeChatConversations(JSON.parse(raw));
  } catch {
    return [];
  }
}

async function saveChatConversations(userId: string, conversations: ChatConversation[]) {
  const value = JSON.stringify(normalizeChatConversations(conversations));
  if (USE_SUPABASE) {
    const db = await getSupabaseDb();
    await db.setSetting(chatSettingKey(userId), value);
    return;
  }
  await withWriteDb((db) => {
    ensureSchema(db);
    setSetting(db, chatSettingKey(userId), value);
  });
}

function formatDateKeyInTimeZone(value: string | Date, timeZone = ADMIN_STATS_TIME_ZONE) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';

  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = formatter.formatToParts(date);
  const year = parts.find((item) => item.type === 'year')?.value || '0000';
  const month = parts.find((item) => item.type === 'month')?.value || '00';
  const day = parts.find((item) => item.type === 'day')?.value || '00';
  return `${year}-${month}-${day}`;
}

function startOfDayIsoInTimeZone(value: string | Date, timeZone = ADMIN_STATS_TIME_ZONE) {
  const date = value instanceof Date ? value : new Date(value);
  const dateKey = formatDateKeyInTimeZone(date, timeZone);
  if (!dateKey) return '';

  const [year, month, day] = dateKey.split('-').map(Number);
  const utcMidnight = Date.UTC(year, month - 1, day);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(utcMidnight));
  const getPart = (type: string) => Number(parts.find((part) => part.type === type)?.value || 0);
  const displayedAsUtc = Date.UTC(
    getPart('year'),
    getPart('month') - 1,
    getPart('day'),
    getPart('hour'),
    getPart('minute'),
    getPart('second'),
  );
  const offsetMs = displayedAsUtc - utcMidnight;
  return new Date(utcMidnight - offsetMs).toISOString();
}

function formatHourKeyInTimeZone(value: string | Date, timeZone = ADMIN_STATS_TIME_ZONE) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';

  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    hour12: false,
  }).format(date);
}

/** Vercel 鍏煎鐨勯殢鏈哄瓧鑺傜敓鎴?*/
function randomHex(bytes: number): string {
  if (IS_VERCEL) {
    const array = new Uint8Array(bytes);
    crypto.getRandomValues(array);
    return Array.from(array)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  return crypto.randomBytes(bytes).toString('hex');
}

/** Vercel 鍏煎鐨?SHA256 鎽樿 */
function sha256Digest(input: string): string {
  if (IS_VERCEL) {
    // 绠€鍗曞搱甯屾浛浠ｏ紝浠呯敤浜庣敓鎴?invite user id锛屼笉闇€瑕佸瘑鐮佸瀹夊叏
    let hash = 0;
    for (let i = 0; i < input.length; i++) {
      const char = input.charCodeAt(i);
      hash = ((hash << 5) - hash + char) | 0;
    }
    return Math.abs(hash).toString(16).padStart(12, '0').slice(0, 12);
  }
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 12);
}

async function pathExists(targetPath: string) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function getDirectoryUsage(targetPath: string): Promise<{ bytes: number; count: number }> {
  try {
    const entries = await fs.readdir(targetPath, { withFileTypes: true });
    let bytes = 0;
    let count = 0;

    for (const entry of entries) {
      const fullPath = path.join(targetPath, entry.name);
      if (entry.isDirectory()) {
        const nested = await getDirectoryUsage(fullPath);
        bytes += nested.bytes;
        count += nested.count;
        continue;
      }

      if (!entry.isFile()) continue;
      const stats = await fs.stat(fullPath);
      bytes += stats.size;
      count += 1;
    }

    return { bytes, count };
  } catch {
    return { bytes: 0, count: 0 };
  }
}

async function getDiskUsagePercent() {
  if (IS_VERCEL) return 0;
  try {
    const stats = await fs.statfs(UPLOADS_DIR);
    const total = Number(stats.blocks) * Number(stats.bsize);
    const available = Number(stats.bavail) * Number(stats.bsize);
    return total > 0 ? Math.max(0, Math.min(100, ((total - available) / total) * 100)) : 0;
  } catch {
    return 0;
  }
}

let imageStorageStatsCache: { at: number; value: ImageStorageStats } | null = null;
const IMAGE_STORAGE_STATS_CACHE_TTL_MS = 60_000;

async function getImageStorageStats(): Promise<ImageStorageStats> {
  const cached = imageStorageStatsCache;
  if (cached && Date.now() - cached.at < IMAGE_STORAGE_STATS_CACHE_TTL_MS) {
    return cached.value;
  }
  const value = await computeImageStorageStats();
  imageStorageStatsCache = { at: Date.now(), value };
  return value;
}

async function computeImageStorageStats(): Promise<ImageStorageStats> {
  if (IS_VERCEL) {
    return {
      uploadsTotalBytes: 0,
      generatedBytes: 0,
      generatedCount: 0,
      thumbnailBytes: 0,
      thumbnailCount: 0,
      referenceBytes: 0,
      referenceCount: 0,
      referenceStorageEnabled: STORE_REFERENCE_IMAGES,
      retentionDays: IMAGE_RETENTION_DAYS,
      originalRetentionDays: ORIGINAL_IMAGE_RETENTION_DAYS,
      thumbnailRetentionDays: THUMBNAIL_RETENTION_DAYS,
      diskUsagePercent: 0,
      diskWarningPercent: DISK_WARNING_PERCENT,
      diskEmergencyPercent: DISK_EMERGENCY_PERCENT,
    };
  }

  const [generated, thumbnails, references, diskUsagePercent] = await Promise.all([
    getDirectoryUsage(GENERATED_DIR),
    getDirectoryUsage(THUMBNAILS_DIR),
    getDirectoryUsage(REFERENCES_DIR),
    getDiskUsagePercent(),
  ]);

  return {
    uploadsTotalBytes: generated.bytes + thumbnails.bytes + references.bytes,
    generatedBytes: generated.bytes,
    generatedCount: generated.count,
    thumbnailBytes: thumbnails.bytes,
    thumbnailCount: thumbnails.count,
    referenceBytes: references.bytes,
    referenceCount: references.count,
    referenceStorageEnabled: STORE_REFERENCE_IMAGES,
    retentionDays: IMAGE_RETENTION_DAYS,
    originalRetentionDays: ORIGINAL_IMAGE_RETENTION_DAYS,
    thumbnailRetentionDays: THUMBNAIL_RETENTION_DAYS,
    diskUsagePercent,
    diskWarningPercent: DISK_WARNING_PERCENT,
    diskEmergencyPercent: DISK_EMERGENCY_PERCENT,
  };
}

async function ensureRuntimeDirectories() {
  await Promise.all([
    fs.mkdir(DATA_DIR, { recursive: true }),
    fs.mkdir(UPLOADS_DIR, { recursive: true }),
    fs.mkdir(GENERATED_DIR, { recursive: true }),
    fs.mkdir(THUMBNAILS_DIR, { recursive: true }),
    fs.mkdir(REFERENCES_DIR, { recursive: true }),
    fs.mkdir(EXAMPLES_DIR, { recursive: true }),
  ]);
}

function splitCsv(value: string) {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function stripTrailingSlash(value: string) {
  return value.replace(/\/+$/, '');
}

function firstHeaderValue(value: string | string[] | undefined) {
  const normalized = Array.isArray(value) ? normalizeString(value[0]) : normalizeString(value);
  return normalized.split(',')[0]?.trim() || '';
}

function isLocalHostname(hostname: string) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '0.0.0.0' || hostname === DEFAULT_HOST || hostname === '';
}

function getConfiguredPublicOrigin() {
  if (APP_URL) return stripTrailingSlash(APP_URL);
  if (CANONICAL_WEB_ORIGIN) return stripTrailingSlash(CANONICAL_WEB_ORIGIN);
  if (normalizeEnvValue(process.env.CANONICAL_WEB_HOST)) return `https://${normalizeEnvValue(process.env.CANONICAL_WEB_HOST)}`;
  return '';
}

function getRequestPublicOrigin(req: Request) {
  const forwardedHost = firstHeaderValue(req.headers['x-forwarded-host']);
  const host = forwardedHost || normalizeString(req.headers.host);
  const hostname = host.replace(/:\d+$/, '');
  if (!host || isLocalHostname(hostname)) return '';

  const forwardedProto = firstHeaderValue(req.headers['x-forwarded-proto']);
  const protocol = forwardedProto || normalizeString(req.protocol) || 'https';
  return `${protocol}://${host}`;
}

function toPublicAssetUrl(req: Request, assetPath: string) {
  const normalizedPath = normalizeString(assetPath);
  if (!normalizedPath) return '';
  if (/^https?:\/\//i.test(normalizedPath)) return normalizedPath;

  const publicOrigin = getRequestPublicOrigin(req) || getConfiguredPublicOrigin();
  if (!publicOrigin) return '';

  return `${stripTrailingSlash(publicOrigin)}${normalizedPath.startsWith('/') ? normalizedPath : `/${normalizedPath}`}`;
}

function toPublicImageResultUrl(req: Request, source: string) {
  const normalizedSource = normalizeString(source);
  if (/^(?:https?:\/\/|data:image\/)/i.test(normalizedSource)) return normalizedSource;
  return toPublicAssetUrl(req, normalizedSource) || normalizedSource;
}

function isAllowedOrigin(origin: string) {
  if (!CORS_ORIGIN) return true;
  const allowedOrigins = splitCsv(CORS_ORIGIN);
  return allowedOrigins.includes('*') || allowedOrigins.includes(origin);
}

function serializeReferenceImages(referenceImages: string[]) {
  return JSON.stringify(referenceImages);
}

function parseReferenceImages(raw: unknown) {
  if (typeof raw !== 'string' || !raw) return [];

  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function thumbnailPathForImage(imagePath: string) {
  const normalized = normalizeString(imagePath);
  return thumbnailUrlForImage(normalized, R2_STORAGE?.config.publicBaseUrl || '');
}

function toSavedImage(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    prompt: String(row.prompt || ''),
    modelName: String(row.model_name || ''),
    dimensions: String(row.dimensions || ''),
    imageUrl: String(row.image_path || ''),
    thumbnailUrl: thumbnailPathForImage(String(row.image_path || '')),
    category: String(row.category || '') as ImageCategory,
    referenceImages: parseReferenceImages(row.reference_images),
    createdAt: String(row.created_at || ''),
  };
}

function toGeneration(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    userId: String(row.user_id || ''),
    username: String(row.username || ''),
    prompt: String(row.prompt || ''),
    modelId: String(row.model_id || ''),
    modelName: String(row.model_name || ''),
    dimensions: String(row.dimensions || ''),
    imageSize: String(row.image_size || ''),
    imageUrl: String(row.image_path || ''),
    thumbnailUrl: thumbnailPathForImage(String(row.image_path || '')),
    creditsUsed: Number(row.credits_used || 0),
    apiRequestMs: Number(row.api_request_ms || 0),
    referenceImages: parseReferenceImages(row.reference_images),
    inviteCode: row.invite_code ? String(row.invite_code) : '',
    resultStatus: String(row.result_status || 'success'),
    resultMessage: String(row.result_message || ''),
    errorDetail: String(row.error_detail || ''),
    referenceImageTypes: parseReferenceImageTypes(row.reference_image_types),
    createdAt: String(row.created_at || ''),
  };
}

function parseReferenceImageTypes(raw: unknown): string[] {
  const text = normalizeString(raw);
  if (!text) return [];
  return Array.from(
    new Set(
      text
        .split(',')
        .map((item) => normalizeString(item).replace(/^image\//, '').replace('jpeg', 'jpg').toLowerCase())
        .filter(Boolean),
    ),
  );
}

function extractReferenceImageTypes(inputs: ReferenceUploadInput[]): string[] {
  const types: string[] = [];
  for (const item of inputs.slice(0, MAX_REFERENCE_IMAGE_COUNT)) {
    const mime = normalizeString(item.mimeType).toLowerCase();
    const type = mime.startsWith('image/')
      ? mime.slice('image/'.length).replace('jpeg', 'jpg')
      : '';
    if (!type) continue;
    if (!types.includes(type)) types.push(type);
  }
  return types;
}

async function recordGenerationRequest(attempt: {
  modelId: string;
  provider: string;
  configuration: string;
  durationMs: number;
  success: boolean;
  errorMessage?: string;
  sourceModel: string;
  prompt: string;
  requestContext?: { userId: string; username: string; creditsUsed: number; successfulRequestId?: string; indeterminateRequestId?: string; referenceImageTypes?: string[] };
}): Promise<string> {
  const context = attempt.requestContext;
  if (!context?.userId || !context.username) return '';
  const [imageSize = '', quality = '', ratio = ''] = attempt.configuration.split('/').map((item) => item.trim());
  const record = {
    userId: context.userId,
    username: context.username,
    prompt: attempt.prompt,
    modelId: attempt.modelId,
    modelName: requestSourceLabel(attempt.provider, attempt.sourceModel),
    dimensions: ratio,
    imageSize: [imageSize, quality].filter(Boolean).join(' / '),
    creditsUsed: attempt.success ? context.creditsUsed : 0,
    apiRequestMs: Math.max(0, Math.round(attempt.durationMs || 0)),
    resultStatus: attempt.success ? 'success' : 'failed',
    resultMessage: attempt.success ? '' : sanitizeExternalErrorMessage(attempt.errorMessage || 'Upstream request failed', 'Upstream request failed'),
    errorDetail: attempt.success ? '' : (attempt.errorMessage || ''),
    referenceImageTypes: (context.referenceImageTypes || []).join(','),
    createdAt: nowIso(),
  };
  if (USE_SUPABASE) {
    const db = await getSupabaseDb();
    return db.insertGenerationRequest(record);
  }
  let requestId = 0;
  await withWriteDb((db) => {
    ensureSchema(db);
    db.run(
      `INSERT INTO generation_requests (
        user_id, username, prompt, model_id, model_name, dimensions, image_size,
        image_path, credits_used, api_request_ms, reference_images, result_status,
        result_message, error_detail, reference_image_types, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, '[]', ?, ?, ?, ?, ?)`,
      [
        record.userId, record.username, record.prompt, record.modelId, record.modelName,
        record.dimensions, record.imageSize, record.creditsUsed, record.apiRequestMs, record.resultStatus,
        record.resultMessage, record.errorDetail, record.referenceImageTypes, record.createdAt,
      ],
    );
    requestId = lastInsertId(db);
  });
  return String(requestId);
}

// 请求日志和供应商指标属于诊断旁路，绝不能改变生图结果或触发渠道切换。
// 数据库瞬时不可用时保留告警，主流程继续按真实的上游结果执行。
async function tryRecordGenerationRequest(attempt: Parameters<typeof recordGenerationRequest>[0]) {
  try {
    return await recordGenerationRequest(attempt);
  } catch (error) {
    console.warn('[generation-request] failed to persist diagnostic record:', error);
    return '';
  }
}

async function updateGenerationRequestImage(requestId: string | undefined, imagePath: string) {
  if (!requestId || !imagePath) return;
  if (USE_SUPABASE) {
    const db = await getSupabaseDb();
    await db.updateGenerationRequestImage(requestId, imagePath);
    return;
  }
  await withWriteDb((db) => {
    ensureSchema(db);
    db.run('UPDATE generation_requests SET image_path = ? WHERE id = ?', [imagePath, requestId]);
  });
}

// 历史记录写入失败的代价很高（要走退款+判失败路径），网络抖动类瞬时错误值得有限重试；
// 缺列、唯一约束冲突等持续性错误重试无意义，直接抛出走既有失败处理。
function isTransientRecordingError(message: string) {
  return /fetch failed|terminated|econnreset|econnrefused|etimedout|socket|network|timed?\s*out|502|503|504|gateway|service unavailable/i.test(message);
}

async function withRecordingRetry(task: () => Promise<void>) {
  const delaysMs = [0, 600, 1800];
  for (let attempt = 0; attempt < delaysMs.length; attempt += 1) {
    if (delaysMs[attempt] > 0) {
      await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]));
    }
    try {
      await task();
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isTransientRecordingError(message) || attempt === delaysMs.length - 1) throw error;
      console.warn(`[generate] history recording hit transient error, retry ${attempt + 1}/${delaysMs.length - 1}:`, message);
    }
  }
}

// 公共 API Key 生图成功后写入历史（generations）。
// 这里沿用 generation_requests 的伪 id（`api-key:<id>` / `api-<id>`），
// 绑定 owner 的 key 的请求会映射回真实 owner（口径只看 ownerUserId、不看 billingMode）。
async function recordPublicGenerationHistory(record: {
  userId: string;
  username: string;
  prompt: string;
  modelId: string;
  modelName: string;
  dimensions: string;
  imageSize: string;
  imagePath: string;
  creditsUsed: number;
  apiRequestMs?: number;
  referenceImages: string[];
  createdAt: string;
  requestId?: string;
}): Promise<void> {
  if (USE_SUPABASE) {
    const db = await getSupabaseDb();
    await withRecordingRetry(() => db.insertGeneration(record));
    return;
  }

  try {
    await withRecordingRetry(() => withWriteDb((db) => {
      ensureSchema(db);
      db.run(
        `
          INSERT INTO generations (
            user_id, username, prompt, model_id, model_name, dimensions,
            image_size, image_path, credits_used, api_request_ms, reference_images, created_at, request_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        [
          record.userId,
          record.username,
          record.prompt,
          record.modelId,
          record.modelName,
          record.dimensions,
          record.imageSize,
          record.imagePath,
          record.creditsUsed,
          Math.max(0, Math.floor(record.apiRequestMs || 0)),
          serializeReferenceImages(record.referenceImages),
          record.createdAt,
          record.requestId || '',
        ],
      );
    }));
  } catch (insertError) {
    const insertMessage = insertError instanceof Error ? insertError.message : String(insertError);
    // 同一 request_id 已写入过（重复执行/并发），跳过本次统计累加，避免二次计数。
    if (!record.requestId || !/UNIQUE constraint failed:.*request_id/i.test(insertMessage)) {
      throw insertError;
    }
    return;
  }
}

// 上游出图成功后诊断记录已写入 success；后续环节失败时同步修正为 failed，保持与 generations 表口径一致。
// 注意：message 是「给后台看的人话结论」，detail 是「真实技术根因」，两者必须分开传。
// 早期实现把 detail 也写成 message，导致上游/转存环节的真实报错（HTTP 状态、ECONNRESET 等）
// 被一句笼统文案覆盖，事后完全无法定位根因。
async function markGenerationRequestFailed(
  requestId: string | undefined,
  message: string,
  options: { preserveCredits?: boolean; detail?: string } = {},
) {
  if (!requestId) return;
  const detail = normalizeString(options.detail) || message;
  const supabaseOptions = { preserveCredits: options.preserveCredits, detail };
  if (USE_SUPABASE) {
    const db = await getSupabaseDb();
    await db.markGenerationRequestFailed(requestId, message, supabaseOptions);
    return;
  }
  await withWriteDb((db) => {
    ensureSchema(db);
    const sql = options.preserveCredits
      ? `UPDATE generation_requests
         SET result_status = 'failed', result_message = ?, error_detail = ?
         WHERE id = ?`
      : `UPDATE generation_requests
         SET result_status = 'failed', result_message = ?, error_detail = ?, credits_used = 0
         WHERE id = ?`;
    db.run(sql, [message, detail, requestId]);
  });
}

// 后台对账「迟到成功」时，把此前记成 uncertain 的 generation_requests 行翻转为成功并补图。
async function markGenerationRequestSucceeded(
  requestId: string | undefined,
  options: { imagePath: string; creditsUsed: number },
) {
  if (!requestId) return;
  if (USE_SUPABASE) {
    const db = await getSupabaseDb();
    await db.markGenerationRequestSucceeded(requestId, options);
    return;
  }
  await withWriteDb((db) => {
    ensureSchema(db);
    db.run(
      `UPDATE generation_requests
       SET result_status = 'success', result_message = '', error_detail = '', credits_used = ?, image_path = ?
       WHERE id = ?`,
      [options.creditsUsed, options.imagePath, requestId],
    );
  });
}

// 后台对账时没有 Express 请求上下文，按登记时保存的公共 origin 还原可公网访问的图片地址。
function publicImageForOrigin(origin: string, payload: GeneratedImagePayload): GeneratedImagePayload {
  const absolute = (value?: string) => {
    const normalized = normalizeString(value);
    if (!normalized) return '';
    if (/^https?:\/\//i.test(normalized)) return normalized;
    if (!origin) return normalized;
    return `${stripTrailingSlash(origin)}${normalized.startsWith('/') ? normalized : `/${normalized}`}`;
  };
  return {
    ...payload,
    imagePath: absolute(payload.imagePath) || payload.imagePath,
    thumbnailPath: payload.thumbnailPath ? absolute(payload.thumbnailPath) : undefined,
    referenceImages: payload.referenceImages.map((item) => absolute(item) || item),
  };
}

function toPublicReferenceImages(req: Request, referenceImages: string[]) {
  return referenceImages.map((item) => toPublicAssetUrl(req, item) || item);
}

function toPublicGeneratedImagePayload(req: Request, payload: GeneratedImagePayload): GeneratedImagePayload {
  return {
    ...payload,
    imagePath: toPublicImageResultUrl(req, payload.imagePath),
    thumbnailPath: toPublicAssetUrl(req, payload.thumbnailPath || thumbnailPathForImage(payload.imagePath)) || undefined,
    referenceImages: toPublicReferenceImages(req, payload.referenceImages),
  };
}

function toPublicSavedImage(req: Request, image: ReturnType<typeof toSavedImage>) {
  return {
    ...image,
    imageUrl: toPublicAssetUrl(req, image.imageUrl) || image.imageUrl,
    thumbnailUrl: toPublicAssetUrl(req, image.thumbnailUrl) || image.thumbnailUrl,
    referenceImages: toPublicReferenceImages(req, image.referenceImages),
  };
}

function toPublicGeneration(req: Request, record: ReturnType<typeof toGeneration>) {
  return {
    ...record,
    imageUrl: toPublicAssetUrl(req, record.imageUrl) || record.imageUrl,
    thumbnailUrl: toPublicAssetUrl(req, record.thumbnailUrl) || record.thumbnailUrl,
    referenceImages: toPublicReferenceImages(req, record.referenceImages),
  };
}

function toInviteCode(row: Record<string, unknown>) {
  return {
    code: String(row.code || ''),
    credits: Number(row.credits || 0),
    createdBy: String(row.created_by || ''),
    createdAt: String(row.created_at || ''),
    redeemedBy: row.redeemed_by ? String(row.redeemed_by) : '',
    redeemedAt: row.redeemed_at ? String(row.redeemed_at) : '',
  };
}

function addDaysIso(base: string, days: number) {
  const date = new Date(base);
  if (Number.isNaN(date.getTime())) return base;
  date.setDate(date.getDate() + days);
  return date.toISOString();
}

function subtractDaysIso(days: number) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function toCreditSummary(row: Record<string, unknown> | null) {
  const totalCredits = Number(row?.total_credits || 0);
  const usedCredits = Number(row?.used_credits || 0);
  return {
    totalCredits,
    usedCredits,
    remainingCredits: Math.max(0, totalCredits - usedCredits),
  };
}

function apiCreditPoolIds(): ApiCreditPoolId[] {
  return API_CREDIT_POOL_DEFINITIONS.map((item) => item.id);
}

function emptyApiCreditAllocation(poolId: ApiCreditPoolId): ApiCreditAllocation {
  return {
    poolId,
    totalCredits: 0,
    usedCredits: 0,
    remainingCredits: 0,
  };
}

function normalizeCreditNumber(value: unknown) {
  const numberValue = Number(value || 0);
  return Number.isFinite(numberValue) ? Math.max(0, Math.floor(numberValue)) : 0;
}

function maskApiKey(value: string) {
  if (!value) return '';
  if (value.length <= 16) return value;
  return `${value.slice(0, 11)}...${value.slice(-6)}`;
}

function normalizeAllocationMap(raw: unknown): ApiCreditAllocationMap {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return apiCreditPoolIds().reduce((result, poolId) => {
    const entry = source[poolId] && typeof source[poolId] === 'object'
      ? (source[poolId] as Record<string, unknown>)
      : {};
    const totalCredits = normalizeCreditNumber(entry.totalCredits);
    const usedCredits = Math.min(totalCredits, normalizeCreditNumber(entry.usedCredits));
    result[poolId] = {
      poolId,
      totalCredits,
      usedCredits,
      remainingCredits: Math.max(0, totalCredits - usedCredits),
    };
    return result;
  }, {} as ApiCreditAllocationMap);
}

function parseJsonSetting<T>(value: string, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function serializeAllocationMap(value: ApiCreditAllocationMap) {
  return JSON.stringify(value);
}

function getApiCreditPoolId(modelId: string, imageSize: string): ApiCreditPoolId {
  if (modelId === 'Nano_Banana_Pro') return 'banana';
  if (modelId === 'gpt-image-2' && (imageSize === '2K' || imageSize === '4K')) return 'gpt_hd';
  if (modelId === 'gpt-image-2') return 'gpt';
  return 'legacy';
}

function defaultAdminApiCreditPools(): ApiCreditAllocationMap {
  return API_CREDIT_POOL_DEFINITIONS.reduce((result, item) => {
    const totalCredits = normalizeCreditNumber(item.defaultTotalCredits);
    const usedCredits = Math.min(totalCredits, normalizeCreditNumber(item.defaultUsedCredits));
    result[item.id] = {
      poolId: item.id,
      totalCredits,
      usedCredits,
      remainingCredits: Math.max(0, totalCredits - usedCredits),
    };
    return result;
  }, {} as ApiCreditAllocationMap);
}

function toApiCreditPoolList(map: ApiCreditAllocationMap): ApiCreditPool[] {
  return API_CREDIT_POOL_DEFINITIONS.map((definition) => {
    const allocation = map[definition.id] || emptyApiCreditAllocation(definition.id);
    return {
      id: definition.id,
      name: definition.name,
      envName: definition.envName,
      keyPreview: maskApiKey(definition.key),
      status: definition.key ? 'available' : 'missing',
      totalCredits: allocation.totalCredits,
      usedCredits: allocation.usedCredits,
      remainingCredits: allocation.remainingCredits,
    };
  });
}

function normalizeRequestedApiCredits(input: unknown): ApiCreditAllocationMap {
  if (input && typeof input === 'object') {
    const source = input as Record<string, unknown>;
    return apiCreditPoolIds().reduce((result, poolId) => {
      const totalCredits = normalizeCreditNumber(source[poolId]);
      result[poolId] = {
        poolId,
        totalCredits,
        usedCredits: 0,
        remainingCredits: totalCredits,
      };
      return result;
    }, {} as ApiCreditAllocationMap);
  }

  const legacyCredits = normalizeCreditNumber(input);
  const map = normalizeAllocationMap({});
  map.legacy = {
    poolId: 'legacy',
    totalCredits: legacyCredits,
    usedCredits: 0,
    remainingCredits: legacyCredits,
  };
  return map;
}

function sumApiCreditTotals(map: ApiCreditAllocationMap) {
  return apiCreditPoolIds().reduce((sum, poolId) => sum + map[poolId].totalCredits, 0);
}

function sumApiCreditRemaining(map: ApiCreditAllocationMap) {
  return apiCreditPoolIds().reduce((sum, poolId) => sum + map[poolId].remainingCredits, 0);
}

function getInviteCodeApiCreditsForDisplay(code: string, credits: number, map: ApiCreditAllocationMap) {
  const normalized = sumApiCreditTotals(map) > 0 ? map : normalizeRequestedApiCredits({ legacy: credits });
  return toApiCreditPoolList(normalized).map((pool) => ({
    poolId: pool.id,
    name: pool.name,
    totalCredits: pool.totalCredits,
    usedCredits: pool.usedCredits,
    remainingCredits: pool.remainingCredits,
    code,
  }));
}

function validateCategory(value: unknown): value is ImageCategory {
  return value === 'favorite' || value === 'backup' || value === 'discarded';
}

function parsePaginationValue(value: unknown, fallback: number, min: number, max: number) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(numeric)));
}

function toPagination(page: number, pageSize: number, total: number): PaginationResult {
  return {
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  };
}

type AdminUserSummaryRow = {
  userId: string;
  username: string;
  email?: string;
  inviteCode?: string;
  generations: number;
  creditsUsed: number;
  totalCredits: number;
  usedCredits: number;
  remainingCredits: number;
  apiKeyId?: string;
  quotaSource?: 'key' | 'account';
  ownerUserId?: string;
  ownerUsername?: string;
  lastGeneratedAt: string;
  usageTrend?: number[];
};

function paginateArray<T>(items: T[], page: number, pageSize: number) {
  const offset = (page - 1) * pageSize;
  return items.slice(offset, offset + pageSize);
}

function summarizeRecordStats(records: ReturnType<typeof toGeneration>[]) {
  const todayKey = formatDateKeyInTimeZone(new Date());
  const todayRecords = records.filter((item) => formatDateKeyInTimeZone(item.createdAt) === todayKey);
  const modelUsageCounter = records.reduce<Record<string, number>>((accumulator, item) => {
    accumulator[item.modelName] = (accumulator[item.modelName] || 0) + 1;
    return accumulator;
  }, {});
  const hourUsageCounter = records.reduce<Record<string, number>>((accumulator, item) => {
    const hour = formatHourKeyInTimeZone(item.createdAt);
    if (!hour) return accumulator;
    accumulator[hour] = (accumulator[hour] || 0) + 1;
    return accumulator;
  }, {});

  return {
    todayCreditsUsed: todayRecords.reduce((sum, item) => sum + item.creditsUsed, 0),
    todayRecordCount: todayRecords.length,
    totalCreditsUsed: records.reduce((sum, item) => sum + item.creditsUsed, 0),
    mostUsedModel: Object.entries(modelUsageCounter).sort((left, right) => right[1] - left[1])[0]?.[0] || '',
    mostActiveHour: Object.entries(hourUsageCounter).sort((left, right) => right[1] - left[1])[0]?.[0] || '',
  };
}

function summarizeRecordStatRows(records: Array<{ createdAt: string; creditsUsed: number; modelName: string }>) {
  const todayKey = formatDateKeyInTimeZone(new Date());
  const todayRecords = records.filter((item) => formatDateKeyInTimeZone(item.createdAt) === todayKey);
  const modelUsageCounter = records.reduce<Record<string, number>>((accumulator, item) => {
    accumulator[item.modelName] = (accumulator[item.modelName] || 0) + 1;
    return accumulator;
  }, {});
  const hourUsageCounter = records.reduce<Record<string, number>>((accumulator, item) => {
    const hour = formatHourKeyInTimeZone(item.createdAt);
    if (!hour) return accumulator;
    accumulator[hour] = (accumulator[hour] || 0) + 1;
    return accumulator;
  }, {});

  return {
    todayCreditsUsed: todayRecords.reduce((sum, item) => sum + item.creditsUsed, 0),
    todayRecordCount: todayRecords.length,
    totalCreditsUsed: records.reduce((sum, item) => sum + item.creditsUsed, 0),
    mostUsedModel: Object.entries(modelUsageCounter).sort((left, right) => right[1] - left[1])[0]?.[0] || '',
    mostActiveHour: Object.entries(hourUsageCounter).sort((left, right) => right[1] - left[1])[0]?.[0] || '',
  };
}

async function getSupabaseAdminUsers(): Promise<AdminUserSummaryRow[]> {
  const db = await getSupabaseDb();
  const [generationSummaries, registeredUsers, creditRows, inviteRows, apiKeys] = await Promise.all([
    db.getGenerationSummaries(),
    db.getRegisteredUsers(),
    db.getAllCreditRows(),
    db.listInviteCodes(1, 100000),
    readPublicApiKeyRecords(),
  ]);
  const apiKeyById = new Map(apiKeys.map((item) => [item.id, item]));
  const creditsByUserId = new Map<string, CreditValues>(
    creditRows.map((row) => [
      row.user_id,
      { totalCredits: row.total_credits, usedCredits: row.used_credits },
    ]),
  );
  const summaryByUserId = new Map(
    generationSummaries.map((row) => [
      row.user_id,
      {
        userId: row.user_id,
        username: row.username,
        generations: row.generations,
        creditsUsed: row.credits_used,
        lastGeneratedAt: row.last_generated_at,
      },
    ]),
  );
  const inviteCodeByUserId = new Map<string, string>();
  for (const row of inviteRows.codes) {
    const redeemedBy = normalizeString(row.redeemed_by);
    if (!redeemedBy || inviteCodeByUserId.has(redeemedBy)) continue;
    inviteCodeByUserId.set(redeemedBy, normalizeString(row.code));
  }
  const userMap = new Map<string, AdminUserSummaryRow>();

  for (const row of registeredUsers) {
    userMap.set(row.user_id, {
      userId: row.user_id,
      username: row.username,
      email: row.email || '',
      inviteCode: inviteCodeByUserId.get(row.user_id) || '',
      generations: 0,
      creditsUsed: 0,
      totalCredits: row.total_credits,
      usedCredits: row.used_credits,
      remainingCredits: Math.max(0, row.total_credits - row.used_credits),
      lastGeneratedAt: '',
    });
  }

  for (const row of creditRows) {
    if (!userMap.has(row.user_id)) {
      userMap.set(row.user_id, {
        userId: row.user_id,
        username: row.username,
        email: '',
        inviteCode: inviteCodeByUserId.get(row.user_id) || '',
        generations: 0,
        creditsUsed: 0,
        totalCredits: row.total_credits,
        usedCredits: row.used_credits,
        remainingCredits: Math.max(0, row.total_credits - row.used_credits),
        lastGeneratedAt: '',
      });
    }
  }

  for (const summary of summaryByUserId.values()) {
    const apiKeyId = summary.userId.startsWith('api-key:')
      ? summary.userId.slice('api-key:'.length)
      : '';
    const apiKey = apiKeyId ? apiKeyById.get(apiKeyId) : undefined;

    // 账户型 Key 归还给归属账号，生成量并入该账号一行（与网页端合并计数）
    if (apiKey && apiKey.ownerUserId) {
      const owner = userMap.get(apiKey.ownerUserId);
      if (owner) {
        owner.generations += summary.generations;
        owner.creditsUsed += summary.creditsUsed;
        if (summary.lastGeneratedAt && (!owner.lastGeneratedAt || summary.lastGeneratedAt > owner.lastGeneratedAt)) {
          owner.lastGeneratedAt = summary.lastGeneratedAt;
        }
        continue;
      }
    }

    const current = userMap.get(summary.userId);
    const apiKeyCredits = apiKey
      ? resolveApiKeyDisplayCredits(
          apiKey,
          apiKey.ownerUserId ? creditsByUserId.get(apiKey.ownerUserId) : undefined,
        )
      : undefined;
    userMap.set(summary.userId, {
      userId: summary.userId,
      username: current?.username || summary.username,
      email: current?.email || '',
      inviteCode: current?.inviteCode || inviteCodeByUserId.get(summary.userId) || '',
      generations: summary.generations,
      creditsUsed: summary.creditsUsed,
      totalCredits: apiKeyCredits?.totalCredits ?? current?.totalCredits ?? 0,
      usedCredits: apiKeyCredits?.usedCredits ?? current?.usedCredits ?? 0,
      remainingCredits: apiKeyCredits?.remainingCredits ?? current?.remainingCredits ?? 0,
      apiKeyId: apiKey?.id,
      quotaSource: apiKeyCredits?.quotaSource,
      ownerUserId: apiKey?.ownerUserId,
      ownerUsername: apiKey?.ownerUsername,
      lastGeneratedAt: summary.lastGeneratedAt,
    });
  }

  return [...userMap.values()].sort(
    (left, right) => right.creditsUsed - left.creditsUsed || right.generations - left.generations,
  );
}

function issueToken(user: AuthUser) {
  return jwt.sign(user, tokenSecret, { expiresIn: '30d' });
}

function authSessionSettingKey(userId: string) {
  return `${AUTH_SESSION_SETTING_PREFIX}${sha256Digest(userId).slice(0, 40)}`;
}

const AUTH_SESSION_CACHE_TTL_MS = Math.max(1_000, Number(process.env.AUTH_SESSION_CACHE_TTL_MS || 5_000));
const activeAuthSessionCache = new Map<string, { sessionId: string; expiresAt: number }>();
const activeAuthSessionLoads = new Map<string, Promise<string>>();

async function setActiveAuthSession(userId: string, sessionId: string) {
  const key = authSessionSettingKey(userId);
  if (USE_SUPABASE) {
    const db = await getSupabaseDb();
    await db.setSetting(key, sessionId);
    activeAuthSessionCache.set(userId, { sessionId, expiresAt: Date.now() + AUTH_SESSION_CACHE_TTL_MS });
    return;
  }
  await withWriteDb((db) => {
    ensureSchema(db);
    setSetting(db, key, sessionId);
  });
}

async function getActiveAuthSession(userId: string) {
  const key = authSessionSettingKey(userId);
  if (USE_SUPABASE) {
    const cached = activeAuthSessionCache.get(userId);
    if (cached && cached.expiresAt > Date.now()) return cached.sessionId;
    const existingLoad = activeAuthSessionLoads.get(userId);
    if (existingLoad) return existingLoad;
    const load = (async () => {
      const db = await getSupabaseDb();
      const sessionId = await db.getSetting(key, '');
      activeAuthSessionCache.set(userId, { sessionId, expiresAt: Date.now() + AUTH_SESSION_CACHE_TTL_MS });
      return sessionId;
    })().finally(() => {
      activeAuthSessionLoads.delete(userId);
    });
    activeAuthSessionLoads.set(userId, load);
    return load;
  }
  return withReadDb((db) => {
    ensureSchema(db);
    return getSetting(db, key, '');
  });
}

async function issueExclusiveToken(user: AuthUser) {
  const sessionId = crypto.randomUUID();
  if (!ALLOW_MULTI_DEVICE_LOGIN) {
    await setActiveAuthSession(user.userId, sessionId);
  }
  return issueToken({ ...user, sessionId });
}

function adminUsernames() {
  return (process.env.ADMIN_USERNAMES || 'admin')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function isAdminUser(user: AuthUser) {
  return adminUsernames().includes(user.username.toLowerCase());
}

function isInviteLoginUser(user: AuthUser) {
  return user.username.toLowerCase().startsWith('invite-');
}

function toPublicUser(user: AuthUser): PublicUser {
  return {
    id: user.userId,
    username: user.username,
    isAdmin: isAdminUser(user),
    canRedeemInvite: !isInviteLoginUser(user),
  };
}

function getModelCredits(modelId: string, imageSize = '', quality = '', prompt = '', background = '') {
  const base = getConfiguredImageCredits(activeModelCreditPricing, modelId, imageSize, quality);
  // Banana 3「拆图层」（background=AUTO）按张计费：单张价 × 拆分层数。
  if (modelId === 'Nano_Banana_3' && background === 'AUTO') {
    return base * banana3LayerCount(prompt);
  }
  return base;
}

/** 视频总积分 = 底价（按模型/清晰度）+ 超出 10 秒每秒加价 + 参考图阶梯加价（第 6 张起每张 +30，优化版不加价）。 */
function getVideoCredits(modelId: VideoModelId, resolution: VideoResolution, seconds: number, referenceImageCount = 0) {
  const credits = getConfiguredVideoCredits(
    activeModelCreditPricing,
    modelId,
    normalizeVideoResolution(modelId, resolution),
    normalizeVideoSeconds(seconds, modelId),
  );
  const maxImages = VIDEO_MODELS[modelId].maxReferenceImages(
    normalizeVideoResolution(modelId, resolution),
  );
  const billableReferenceImages = Math.min(
    Number.isSafeInteger(referenceImageCount) && referenceImageCount > 0 ? referenceImageCount : 0,
    maxImages,
  );
  if (!supportsVideoReferenceImageSurcharge(modelId)) return credits;
  return credits + getVideoReferenceImageSurcharge(billableReferenceImages);
}

type VideoGenerationInput = {
  modelId: VideoModelId;
  prompt: string;
  resolution: VideoResolution;
  aspect: VideoAspect;
  seconds: number;
  referenceImages: string[];
  referenceVideos: string[];
  referenceAudios: string[];
  requestContext: { userId: string; username: string; creditsUsed: number; successfulRequestId?: string };
};

async function callVideoGeneration(input: VideoGenerationInput) {
  // MiniMax H3 优化版与 muse-video 均走君临渠道，复用君临图像同一把 Key；其余视频模型仍走 uselg。
  const useJunliai = input.modelId === 'minimax-h3-optimized' || input.modelId === 'muse-video';
  const apiKey = useJunliai ? JUNLIAI_API_KEY : USELG_VIDEO_API_KEY;
  if (!apiKey) {
    throw new Error(
      useJunliai
        ? '视频渠道尚未配置 API Key（JUNLIAI_API_KEY）'
        : '视频渠道尚未配置 API Key（USELG_VIDEO_API_KEY）',
    );
  }
  // 君临 base 环境变量带 /v1 后缀（用于图像接口），视频接口自行拼 /v1/videos，这里去掉后缀。
  const baseUrl = useJunliai
    ? JUNLIAI_BASE_URL.replace(/\/+$/, '').replace(/\/v1$/i, '')
    : USELG_VIDEO_BASE_URL;
  return generateUselgVideo(
    {
      modelId: input.modelId,
      prompt: input.prompt,
      resolution: input.resolution,
      aspect: input.aspect,
      seconds: input.seconds,
      referenceImages: input.referenceImages,
      referenceVideos: input.referenceVideos,
      referenceAudios: input.referenceAudios,
    },
    {
      baseUrl,
      apiKey,
      provider: useJunliai ? 'junliai' : 'uselg',
      timeoutMs: USELG_VIDEO_TIMEOUT_MS,
      maxConcurrent: USELG_VIDEO_MAX_CONCURRENCY,
    },
  );
}

function getNanoBananaEnhancementCredits(modelId: string, imageSize: string, enabled: boolean) {
  if (!enabled || modelId !== 'Nano_Banana_Pro') return 0;
  if (imageSize === '1K' || imageSize === '2K' || imageSize === '4K') {
    return activeModelCreditPricing.nanoBanana.enhancement;
  }
  return 0;
}

function shouldEnhanceNanoBanana(modelId: string, imageSize: string, requested: boolean) {
  return requested && getNanoBananaEnhancementCredits(modelId, imageSize, true) > 0;
}

function normalizeImageSize(value: string, modelId: string) {
  if (modelId === 'GPT-image-2.5-Flare' || modelId === 'GPT-image-2.5-Sunburst'
    || modelId === 'GPT-image-2.6-Flare' || modelId === 'GPT-image-2.6-Sunburst') {
    // GPT-image-2.5 / 2.6 不支持 STANDARD，上游仅 1K / 2K / 4K；统一把 STANDARD/1K 视作 1K
    if (value === '2K' || value === '4K') return value;
    return '1K';
  }
  if (modelId === 'gpt-image-2') {
    if (value === '2K' || value === '4K') return value;
    return 'STANDARD';
  }
  if (modelId === 'gpt-image-2-adobe') return '1K';
  // Grok Image 只有 1K / 2K，其余输入统一归到 2K。
  if (modelId === 'Grok_Image') return value === '1K' ? '1K' : '2K';
  if (!isNanoBananaModel(modelId)) return VISIONARY_IMAGE_SIZE;
  if (value === '2K') return '2K';
  if (value === '4K') return '4K';
  // Banana 3 支持 8K（直接生成或 4K→8K 放大）。
  if (modelId === 'Nano_Banana_3' && value === '8K') return '8K';
  // Banana 2.1 / 3 未指定尺寸时默认 1K（与公开文档一致）；Banana Pro 保持历史默认 2K。
  return modelId === 'Nano_Banana_2_1' || modelId === 'Nano_Banana_3' ? '1K' : '2K';
}

async function normalizeRoutedImageSize(
  value: string,
  modelId: string,
) {
  const imageSize = normalizeImageSize(value, modelId);
  if (!isNanoBananaModel(modelId) || imageSize !== '1K' || !providerRouting) return imageSize;
  const routing = await providerRouting.get();
  return applyProviderRoutingToImageSize(modelId, imageSize, routing);
}

function normalizeGptQuality(value: string, imageSize: string) {
  return normalizeGptImageQuality(value, imageSize);
}

function getVisionaryApiKey(modelId: string, imageSize: string) {
  if (modelId === 'Nano_Banana_Pro') {
    return VISIONARY_BANANA_PRO_API_KEY || VISIONARY_FALLBACK_API_KEY;
  }

  if (modelId === 'gpt-image-2') {
    if (imageSize === '2K' || imageSize === '4K') {
      return VISIONARY_GPT_IMAGE_2_HD_API_KEY || VISIONARY_FALLBACK_API_KEY;
    }

    return VISIONARY_GPT_IMAGE_2_API_KEY || VISIONARY_FALLBACK_API_KEY;
  }

  return VISIONARY_FALLBACK_API_KEY;
}

function getVisionaryApiKeyLabel(modelId: string, imageSize: string) {
  if (modelId === 'Nano_Banana_Pro') return 'VISIONARY_BANANA_PRO_API_KEY';
  if (modelId === 'gpt-image-2' && (imageSize === '2K' || imageSize === '4K')) return 'VISIONARY_GPT_IMAGE_2_HD_API_KEY';
  if (modelId === 'gpt-image-2') return 'VISIONARY_GPT_IMAGE_2_API_KEY';
  return 'VISIONARY_API_KEY';
}

async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    res.status(401).json({ code: 'AUTH_TOKEN_MISSING', error: 'Missing Bearer token' });
    return;
  }

  let payload: AuthUser;
  try {
    payload = jwt.verify(header.slice(7), tokenSecret) as AuthUser;
  } catch {
    res.status(401).json({ code: 'AUTH_TOKEN_INVALID', error: 'Invalid or expired token' });
    return;
  }

  const userId = String(payload.userId);
  const sessionId = normalizeString(payload.sessionId);
  if (!sessionId) {
    res.status(401).json({ code: 'AUTH_TOKEN_INVALID', error: 'Invalid or expired token' });
    return;
  }
  if (!ALLOW_MULTI_DEVICE_LOGIN) {
    try {
      if ((await getActiveAuthSession(userId)) !== sessionId) {
        res.status(401).json({ code: 'AUTH_SESSION_REPLACED', error: 'This account has signed in on another device' });
        return;
      }
    } catch (error) {
      console.error('[auth] session lookup failed:', error);
      res.status(503).json({ code: 'AUTH_SESSION_CHECK_FAILED', error: 'Authentication service temporarily unavailable' });
      return;
    }
  }

  req.authUser = { userId, username: String(payload.username), sessionId };
  next();
}

function verifyAuthToken(token: string): AuthUser | null {
  try {
    const payload = jwt.verify(token, tokenSecret) as AuthUser;
    if (!normalizeString(payload.userId) || !normalizeString(payload.sessionId)) return null;
    return payload;
  } catch {
    return null;
  }
}

// 下载接口同时支持两种鉴权来源：常规 API 的 Authorization 头，以及浏览器原生下载
// （<form> 提交）时放在 body 里的 token——避免把 token 暴露到地址栏 / 服务器访问日志。
async function requireDownloadAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  let token = '';
  if (header?.startsWith('Bearer ')) {
    token = header.slice(7);
  } else {
    token = normalizeString(req.body?.token) || normalizeString(req.query?.token);
  }
  if (!token) {
    sendDownloadFailure(req, res, 401, '登录已失效，请重新登录后再下载');
    return;
  }

  const payload = verifyAuthToken(token);
  if (!payload) {
    sendDownloadFailure(req, res, 401, '登录已失效，请重新登录后再下载');
    return;
  }

  const userId = String(payload.userId);
  const sessionId = normalizeString(payload.sessionId);
  if (!ALLOW_MULTI_DEVICE_LOGIN) {
    try {
      if ((await getActiveAuthSession(userId)) !== sessionId) {
        sendDownloadFailure(req, res, 401, '账号已在其他设备登录，请重新登录');
        return;
      }
    } catch (error) {
      console.error('[auth] session lookup failed:', error);
      sendDownloadFailure(req, res, 503, '鉴权服务暂不可用，请稍后重试');
      return;
    }
  }

  req.authUser = { userId, username: String(payload.username), sessionId };
  next();
}

// 下载接口的错误出口：浏览器原生下载（viaForm）无法读取 JSON 响应，
// 这里通过 postMessage 把错误回传给发起下载的父页面，其余场景保持 JSON 兼容。
function sendDownloadFailure(req: Request, res: Response, status: number, message: string) {
  const viaForm = normalizeString(req.body?.viaForm) === '1' || normalizeString(req.query?.viaForm) === '1';
  if (viaForm) {
    res
      .status(status)
      .type('html')
      .send(
        '<!doctype html><html><head><meta charset="utf-8"></head><body><script>'
        + `try{window.parent.postMessage(${JSON.stringify({ type: 'pixory-download-error', message })},'*');}catch(e){}`
        + '</script></body></html>',
      );
    return;
  }
  res.status(status).json({ error: message });
}

function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.authUser || !isAdminUser(req.authUser)) {
    res.status(403).json({ error: 'Admin access required' });
    return;
  }

  next();
}

function modelNameFromId(modelId: string) {
  return models.find((item) => item.id === modelId)?.name || modelId;
}

function normalizeModelId(modelId: string) {
  const normalized = normalizeString(modelId).toLowerCase();
  // Banana 2.1 必须先于 Pro 判断：gemini-nano-banana-2.1 不能被当成 Banana Pro。
  const banana21Aliases = [
    'nano-banana-2.1',
    'nano-banana-21',
    'nano_banana_2_1',
    'nano_banana_21',
    'gemini-nano-banana-2.1',
  ];
  if (banana21Aliases.some((alias) => normalized === alias || normalized.endsWith(alias))) {
    return 'Nano_Banana_2_1';
  }
  const banana3Aliases = [
    'nano-banana-3',
    'nano_banana_3',
    'gemini-nano-banana-3',
  ];
  if (banana3Aliases.some((alias) => normalized === alias || normalized.endsWith(alias))) {
    return 'Nano_Banana_3';
  }
  const bananaAliases = [
    'nano-banana-pro',
    'nano_banana_pro',
    'nano-banana2',
    'nano_banana_2',
    'gemini-3-pro-image-preview',
    'gemini-2.5-flash-image',
    'gemini-2.5-flash-image-preview',
    'dalle3-mini',
    'sdxl',
  ];
  if (bananaAliases.some((alias) => normalized === alias || normalized.endsWith(alias))) {
    return 'Nano_Banana_Pro';
  }
  if (['grok-image', 'grok_image', 'grok'].includes(normalized)) return 'Grok_Image';

  return models.find((item) => item.id.toLowerCase() === normalized)?.id || 'gpt-image-2';
}

function normalizePublicModelId(modelId: string) {
  const normalized = normalizeString(modelId).toLowerCase();
  if (!normalized) return null;
  if (['gpt-image-1', 'gpt-image-1.5', 'gpt-image-2'].includes(normalized)) {
    return 'gpt-image-2';
  }
  if (['grok-image', 'grok_image', 'grok'].includes(normalized)) return 'Grok_Image';

  const directModel = models.find((item) => item.id.toLowerCase() === normalized);
  if (directModel) return directModel.id;

  const banana21Aliases = new Set([
    'nano-banana-2.1',
    'nano-banana-21',
    'nano_banana_2_1',
    'nano_banana_21',
    'gemini-nano-banana-2.1',
  ]);
  if (banana21Aliases.has(normalized)) return 'Nano_Banana_2_1';

  const banana3Aliases = new Set([
    'nano-banana-3',
    'nano_banana_3',
    'gemini-nano-banana-3',
  ]);
  if (banana3Aliases.has(normalized)) return 'Nano_Banana_3';

  const bananaAliases = new Set([
    'nano-banana-pro',
    'nano_banana_pro',
    'nano-banana2',
    'nano_banana_2',
    'gemini-3-pro-image-preview',
    'gemini-2.5-flash-image',
    'gemini-2.5-flash-image-preview',
    'dalle3-mini',
    'sdxl',
  ]);
  return bananaAliases.has(normalized) ? 'Nano_Banana_Pro' : null;
}

function normalizeRatio(value: string, modelId: string) {
  const pixelRatioAliases: Record<string, string> = {
    '1024x1024': '1:1',
    '2048x2048': '1:1',
    '2880x2880': '1:1',
    '1280x720': '16:9',
    '2048x1152': '16:9',
    '3840x2160': '16:9',
    '720x1280': '9:16',
    '1152x2048': '9:16',
    '2160x3840': '9:16',
    '1152x864': '4:3',
    '2048x1536': '4:3',
    '3264x2448': '4:3',
    '864x1152': '3:4',
    '1536x2048': '3:4',
    '2448x3264': '3:4',
    '1536x1024': '3:2',
    '2016x1344': '3:2',
    '3504x2336': '3:2',
    '1024x1536': '2:3',
    '1344x2016': '2:3',
    '2336x3504': '2:3',
    '1456x624': '21:9',
    '3024x1296': '21:9',
    '3696x1584': '21:9',
  };
  const normalizedValue = value.toLowerCase();
  if (pixelRatioAliases[normalizedValue]) return pixelRatioAliases[normalizedValue];
  // 自定义宽高（WIDTHxHEIGHT）：Banana Pro 与 GPT-image-2.6 支持按像素尺寸出图，直接透传给上游。
  if (
    /^\d{1,5}x\d{1,5}$/i.test(normalizedValue)
    && (modelId === 'Nano_Banana_Pro' || modelId === 'GPT-image-2.6-Flare' || modelId === 'GPT-image-2.6-Sunburst')
  ) {
    return normalizedValue;
  }
  const supported = ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9'];
  if (value === 'auto') {
    return modelId === 'gpt-image-2' ? 'auto' : '1:1';
  }
  return supported.includes(value) ? value : '1:1';
}

function inferImageSizeFromAspectRatio(value: string) {
  const normalizedValue = value.toLowerCase();
  if (
    [
      '2048x2048',
      '2048x1152',
      '1152x2048',
      '2048x1536',
      '1536x2048',
      '2016x1344',
      '1344x2016',
      '3024x1296',
    ].includes(normalizedValue)
  ) {
    return '2K';
  }
  if (
    [
      '2880x2880',
      '3840x2160',
      '2160x3840',
      '3264x2448',
      '2448x3264',
      '3504x2336',
      '2336x3504',
      '3696x1584',
    ].includes(normalizedValue)
  ) {
    return '4K';
  }
  return '';
}

function getGptImageAspectRatio(ratio: string, imageSize: string) {
  const pixelRatios: Record<string, Record<string, string>> = {
    STANDARD: {
      '1:1': '1024x1024',
      '16:9': '1280x720',
      '9:16': '720x1280',
      '4:3': '1152x864',
      '3:4': '864x1152',
      '3:2': '1536x1024',
      '2:3': '1024x1536',
      '21:9': '1456x624',
    },
    '2K': {
      '1:1': '2048x2048',
      '16:9': '2048x1152',
      '9:16': '1152x2048',
      '4:3': '2048x1536',
      '3:4': '1536x2048',
      '3:2': '2016x1344',
      '2:3': '1344x2016',
      '21:9': '3024x1296',
    },
    '4K': {
      '1:1': '2880x2880',
      '16:9': '3840x2160',
      '9:16': '2160x3840',
      '4:3': '3264x2448',
      '3:4': '2448x3264',
      '3:2': '3504x2336',
      '2:3': '2336x3504',
      '21:9': '3696x1584',
    },
  };

  if (ratio === 'auto') return ratio;
  const sizeKey = imageSize === '2K' || imageSize === '4K' ? imageSize : 'STANDARD';
  return pixelRatios[sizeKey]?.[ratio] || ratio;
}

function generateInviteCode() {
  return `PIXORY-${randomHex(4).toUpperCase()}`;
}

// 鈹€鈹€鈹€ SQLite 杈呭姪鍑芥暟锛堜粎鏈湴鐜浣跨敤锛?鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

function openDatabase(): SqlDatabase {
  // better-sqlite3 直接打开磁盘上的 SQLite 文件（与 sql.js 导出的标准 SQLite 格式完全兼容，无需迁移）。
  // 写操作即时增量落盘，不再有 sql.js 的全量 export() 同步序列化——这是本次改造消除事件循环阻塞的关键。
  if (!IS_VERCEL) {
    mkdirSync(DATA_DIR, { recursive: true });
  }
  const db = new Database(IS_VERCEL ? ':memory:' : DB_FILE) as SqlDatabase;
  db.pragma('busy_timeout = 5000');
  // 保持默认 DELETE journal（不启用 WAL）：写都走全局串行队列、无并发读写竞争，
  // 且主库文件始终是最新完整快照，备份脚本直接读 DB_FILE 就能拿到一致数据。
  db.run = (sql: string, params?: unknown[]) => {
    if (params && params.length > 0) {
      db.prepare(sql).run(...params);
    } else {
      db.exec(sql);
    }
  };
  return db;
}

function isSupabasePersistenceEnabled() {
  return USE_SUPABASE;
}

function valuesFromRow(row: Record<string, unknown>, selectClause: string) {
  return splitCsv(selectClause).map((column) => row[column] ?? null);
}

async function ensureSupabaseReady() {
  if (!supabaseAdmin) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required when DATABASE_PROVIDER=supabase');
  }

  const readiness = await supabaseAdmin.from('users').select('id', { count: 'exact', head: true }).limit(1);
  if (readiness.error) {
    console.error('Supabase readiness check failed:', readiness.error);
    throw new Error(
      `Supabase schema is not ready: ${readiness.error.message}. Run supabase/migrations/20260426000000_init_bananas_ai.sql first.`,
    );
  }
}

async function listSupabaseRows(tableName: string, selectClause: string) {
  if (!supabaseAdmin) return [];

  const rows: Record<string, unknown>[] = [];
  const pageSize = 1000;

  for (let start = 0; ; start += pageSize) {
    const end = start + pageSize - 1;
    const { data, error } = await supabaseAdmin.from(tableName).select(selectClause).range(start, end);
    if (error) {
      throw new Error(`${tableName}: ${error.message}`);
    }

    const chunk = ((data || []) as unknown) as Record<string, unknown>[];
    rows.push(...chunk);
    if (chunk.length < pageSize) {
      break;
    }
  }

  return rows;
}

async function upsertSupabaseTable(
  tableName: string,
  rows: Record<string, unknown>[],
  onConflict: string,
) {
  if (!supabaseAdmin || rows.length === 0) return;

  const chunkSize = 500;
  for (let index = 0; index < rows.length; index += chunkSize) {
    const chunk = rows.slice(index, index + chunkSize);
    const { error } = await supabaseAdmin.from(tableName).upsert(chunk, { onConflict });
    if (error) {
      throw new Error(`${tableName}: ${error.message}`);
    }
  }
}

async function replaceSupabaseTable(
  tableName: string,
  rows: Record<string, unknown>[],
  onConflict: string,
) {
  if (!supabaseAdmin) return;

  const { error } = await supabaseAdmin.from(tableName).delete().not(onConflict, 'is', null);
  if (error) {
    throw new Error(`${tableName}: ${error.message}`);
  }

  await upsertSupabaseTable(tableName, rows, onConflict);
}

async function restoreSqliteFromSupabase() {
  if (!isSupabasePersistenceEnabled()) return;

  await ensureSupabaseReady();
  const db = openDatabase();

  try {
    ensureSchema(db);
    for (const table of SUPABASE_SYNC_TABLES) {
      db.run(`DELETE FROM ${table.name}`);
      const rows = await listSupabaseRows(table.name, table.select);
      for (const row of rows) {
        db.run(table.insert, valuesFromRow(row, table.select));
      }
    }
    // better-sqlite3 写即落盘，无需再全量导出。
  } finally {
    db.close();
  }
}

async function syncSqliteToSupabase(db: SqlDatabase) {
  if (!isSupabasePersistenceEnabled()) return;

  await ensureSupabaseReady();
  for (const table of SUPABASE_SYNC_TABLES) {
    const rows = runQuery<Record<string, unknown>>(db, `SELECT ${table.select} FROM ${table.name}`);
    if ('replaceOnSync' in table && table.replaceOnSync) {
      await replaceSupabaseTable(table.name, rows, table.onConflict);
      continue;
    }
    await upsertSupabaseTable(table.name, rows, table.onConflict);
  }
}

function runQuery<T extends Record<string, unknown>>(db: SqlDatabase, sql: string, params: unknown[] = []): T[] {
  return db.prepare(sql).all(...params) as T[];
}

function getOne<T extends Record<string, unknown>>(db: SqlDatabase, sql: string, params: unknown[] = []): T | null {
  return (db.prepare(sql).get(...params) as T | undefined) ?? null;
}

// ─── SQLite 常驻实例 + 事务 + 去抖合并落盘 ───
// better-sqlite3 是原生 SQLite：写操作即时增量落盘、无全量导出，不再需要去抖合并/节流。
// 保留全局串行队列：读写串行、写走事务（异常自动回滚），避免并发写事务相互干扰。
let residentDb: SqlDatabase | null = null;
let activeWriteTransaction = false;

// 「是否在数据库操作内部」必须用 AsyncLocalStorage 按异步上下文判定，不能用全局计数器：
// 全局计数无法区分真正的嵌套延续与恰好并发的其它请求，后者会在写事务未提交时直通执行，
// 把不相关的读写串进别人的事务（线上表现为 cannot commit - no transaction is active）。
const dbExecutionContext = new AsyncLocalStorage<{ nested: true }>();

function getResidentDb(): SqlDatabase {
  if (!residentDb) residentDb = openDatabase();
  return residentDb;
}

function enqueueDb<T>(op: () => Promise<T> | T): Promise<T> {
  if (dbExecutionContext.getStore()) {
    // 同一逻辑操作的嵌套延续（例如写事务中嵌套读写），直接执行，避免在串行队列中等待自身而死锁。
    return Promise.resolve().then(op);
  }
  const run = () => dbExecutionContext.run({ nested: true }, op);
  const result = writeQueue.then(run, run);
  writeQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function withReadDb<T>(task: (db: SqlDatabase) => Promise<T> | T): Promise<T> {
  return enqueueDb(async () => {
    const db = await getResidentDb();
    return await task(db);
  });
}

async function withWriteDb<T>(task: (db: SqlDatabase) => Promise<T> | T): Promise<T> {
  return enqueueDb(async () => {
    const db = await getResidentDb();
    if (activeWriteTransaction) {
      // 嵌套在外层写事务内：不开启嵌套事务，直接执行（由外层统一提交/回滚）
      return await task(db);
    }
    activeWriteTransaction = true;
    try {
      db.run('BEGIN IMMEDIATE');
      const result = await task(db);
      db.run('COMMIT');
      return result;
    } catch (error) {
      try {
        db.run('ROLLBACK');
      } catch {
        // 忽略回滚失败（例如事务已因 SQL 错误自动中止）
      }
      throw error;
    } finally {
      activeWriteTransaction = false;
    }
  });
}

function ensureSchema(db: SqlDatabase) {
  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      email TEXT,
      created_at TEXT NOT NULL
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS user_migrations (
      legacy_user_id INTEGER PRIMARY KEY,
      supabase_user_id TEXT NOT NULL UNIQUE,
      username TEXT NOT NULL,
      migrated_at TEXT NOT NULL
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS images (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      model_name TEXT NOT NULL,
      dimensions TEXT NOT NULL,
      image_path TEXT NOT NULL,
      category TEXT NOT NULL,
      reference_images TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS canvases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      data TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS prompt_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_prompt_templates_user_id ON prompt_templates(user_id)');

  db.run(`
    CREATE TABLE IF NOT EXISTS generations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      username TEXT NOT NULL,
      prompt TEXT NOT NULL,
      model_id TEXT NOT NULL,
      model_name TEXT NOT NULL,
      dimensions TEXT NOT NULL,
      image_size TEXT NOT NULL DEFAULT '',
      image_path TEXT NOT NULL,
      credits_used INTEGER NOT NULL,
      api_request_ms INTEGER NOT NULL DEFAULT 0,
      reference_images TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS user_credits (
      user_id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      total_credits INTEGER NOT NULL,
      used_credits INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS generation_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      username TEXT NOT NULL,
      prompt TEXT NOT NULL,
      model_id TEXT NOT NULL,
      model_name TEXT NOT NULL,
      dimensions TEXT NOT NULL,
      image_size TEXT NOT NULL DEFAULT '',
      image_path TEXT NOT NULL DEFAULT '',
      credits_used INTEGER NOT NULL DEFAULT 0,
      api_request_ms INTEGER NOT NULL DEFAULT 0,
      reference_images TEXT NOT NULL DEFAULT '[]',
      result_status TEXT NOT NULL,
      result_message TEXT NOT NULL DEFAULT '',
      error_detail TEXT NOT NULL DEFAULT '',
      reference_image_types TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_generation_requests_created_at ON generation_requests(created_at DESC)');

  const generationRequestColumns = new Set(
    runQuery<Record<string, unknown>>(db, 'PRAGMA table_info(generation_requests)').map((row) => String(row.name || '')),
  );
  if (!generationRequestColumns.has('error_detail')) {
    db.run("ALTER TABLE generation_requests ADD COLUMN error_detail TEXT NOT NULL DEFAULT ''");
  }
  if (!generationRequestColumns.has('reference_image_types')) {
    db.run("ALTER TABLE generation_requests ADD COLUMN reference_image_types TEXT NOT NULL DEFAULT ''");
  }

  db.run('CREATE INDEX IF NOT EXISTS idx_generations_user_id ON generations(user_id)');
  db.run('CREATE INDEX IF NOT EXISTS idx_generations_created_at ON generations(created_at DESC)');
  db.run('CREATE INDEX IF NOT EXISTS idx_generations_user_created_at ON generations(user_id, created_at DESC)');
  db.run('CREATE INDEX IF NOT EXISTS idx_images_user_id ON images(user_id)');
  db.run('CREATE INDEX IF NOT EXISTS idx_images_user_category_created_at ON images(user_id, category, created_at DESC)');

  db.run(`
    CREATE TABLE IF NOT EXISTS invite_codes (
      code TEXT PRIMARY KEY,
      credits INTEGER NOT NULL,
      issued_credits INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      redeemed_by TEXT,
      redeemed_at TEXT,
      low_balance_since TEXT
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS credit_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      operator_user_id TEXT NOT NULL,
      operator_username TEXT NOT NULL,
      target_user_id TEXT NOT NULL,
      target_username TEXT NOT NULL,
      amount INTEGER NOT NULL,
      bucket TEXT NOT NULL DEFAULT 'general',
      before_total INTEGER NOT NULL,
      after_total INTEGER NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_credit_audit_log_target ON credit_audit_log(target_user_id, created_at DESC)');
  db.run('CREATE INDEX IF NOT EXISTS idx_credit_audit_log_created ON credit_audit_log(created_at DESC)');

  const generationColumns = new Set(
    runQuery<Record<string, unknown>>(db, 'PRAGMA table_info(generations)').map((row) => String(row.name || '')),
  );
  if (!generationColumns.has('image_size')) {
    db.run("ALTER TABLE generations ADD COLUMN image_size TEXT NOT NULL DEFAULT ''");
  }
  if (!generationColumns.has('api_request_ms')) {
    db.run('ALTER TABLE generations ADD COLUMN api_request_ms INTEGER NOT NULL DEFAULT 0');
  }
  if (!generationColumns.has('request_id')) {
    db.run("ALTER TABLE generations ADD COLUMN request_id TEXT NOT NULL DEFAULT ''");
  }
  db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_generations_request_id ON generations(request_id) WHERE request_id != ''");

  const inviteCodeColumns = new Set(
    runQuery<Record<string, unknown>>(db, 'PRAGMA table_info(invite_codes)').map((row) => String(row.name || '')),
  );
  if (!inviteCodeColumns.has('issued_credits')) {
    db.run('ALTER TABLE invite_codes ADD COLUMN issued_credits INTEGER NOT NULL DEFAULT 0');
  }
  if (!inviteCodeColumns.has('low_balance_since')) {
    db.run('ALTER TABLE invite_codes ADD COLUMN low_balance_since TEXT');
  }
  db.run('UPDATE invite_codes SET issued_credits = credits WHERE issued_credits = 0');
}

function lastInsertId(db: SqlDatabase) {
  const row = getOne<{ id: number }>(db, 'SELECT last_insert_rowid() AS id');
  return Number(row?.id || 0);
}

function getSetting(db: SqlDatabase, key: string, fallback: string) {
  const row = getOne<{ value: string }>(db, 'SELECT value FROM app_settings WHERE key = ?', [key]);
  if (row?.value !== undefined) return String(row.value);

  db.run('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)', [key, fallback, nowIso()]);
  return fallback;
}

function setSetting(db: SqlDatabase, key: string, value: string) {
  db.run(
    `
      INSERT INTO app_settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `,
    [key, value, nowIso()],
  );
}

function claimSqliteSetting(db: SqlDatabase, key: string, value: string) {
  const existing = getOne<{ value: string }>(db, 'SELECT value FROM app_settings WHERE key = ?', [key]);
  if (existing) return { claimed: false, value: String(existing.value) };

  db.run('INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)', [key, value, nowIso()]);
  const stored = getOne<{ value: string }>(db, 'SELECT value FROM app_settings WHERE key = ?', [key]);
  return { claimed: stored?.value === value, value: String(stored?.value || '') };
}

function promoCouponSettingKey(userId: string) {
  return `${PROMO_COUPON_SETTING_PREFIX}${userId}`;
}

function parsePromoCouponRecord(raw: string): PromoCouponRecord | null {
  const value = parseJsonSetting<Partial<PromoCouponRecord> | null>(raw, null);
  if (!value || typeof value !== 'object') return null;

  const couponId = normalizeString(value.couponId);
  const issuedAt = normalizeString(value.issuedAt);
  let expiresAt = normalizeString(value.expiresAt);
  let nextEligibleAt = normalizeString(value.nextEligibleAt);
  if (!couponId || !issuedAt || !expiresAt || !nextEligibleAt) return null;

  if (value.scheduleVersion !== 2) {
    const migratedSchedule = getPromoCouponSchedule(issuedAt, 2);
    expiresAt = migratedSchedule.expiresAt;
    nextEligibleAt = migratedSchedule.nextEligibleAt;
  }

  return {
    couponId,
    discountPercent: normalizePromoDiscountPercent(value.discountPercent),
    issuedAt,
    expiresAt,
    nextEligibleAt,
    popupSeenAt: normalizeString(value.popupSeenAt) || undefined,
    redemptionCode: normalizeString(value.redemptionCode) || undefined,
    scheduleVersion: 2,
    source: value.source === 'welcome' ? 'welcome' : 'scheduled',
  } satisfies PromoCouponRecord;
}

function serializePromoCouponRecord(record: PromoCouponRecord) {
  return JSON.stringify(record);
}

function randomCouponIntervalDays() {
  const randomByte = Number.parseInt(randomHex(1), 16);
  return randomByte % 2 === 0 ? 2 : 3;
}

function isPromoCouponActive(record: PromoCouponRecord | null, now = nowIso()) {
  if (!record) return false;
  const expiresAt = new Date(record.expiresAt).getTime();
  const current = new Date(now).getTime();
  if (!Number.isFinite(expiresAt) || !Number.isFinite(current)) return false;
  return current < expiresAt;
}

function toPromoCouponPayload(record: PromoCouponRecord | null, options?: { shouldPopup?: boolean }): PromoCouponPayload {
  const discountPercent = normalizePromoDiscountPercent(record?.discountPercent);
  const couponVariant = discountPercent === 5 ? '95' : '90';
  return {
    couponId: record?.couponId || '',
    discountPercent,
    issuedAt: record?.issuedAt || '',
    expiresAt: record?.expiresAt || '',
    nextEligibleAt: record?.nextEligibleAt || '',
    purchaseUrl: normalizeString(process.env[`PROMO_COUPON_${couponVariant}_URL`]) || PROMO_PURCHASE_URL,
    redemptionCode: normalizeString(record?.redemptionCode),
    active: isPromoCouponActive(record),
    shouldPopup: Boolean(options?.shouldPopup),
  };
}

function shouldShowPromoCouponPopup(record: PromoCouponRecord | null, now = nowIso()) {
  if (!record || !isPromoCouponActive(record, now) || record.popupSeenAt) return false;
  return true;
}

function issuePromoCoupon(now = nowIso(), source: PromoCouponRecord['source'] = 'scheduled'): PromoCouponRecord {
  const discountPercent = pickPromoDiscountPercent(crypto.randomInt(100));
  const schedule = getPromoCouponSchedule(now, randomCouponIntervalDays());
  return {
    couponId: `${getPromoCouponPrefix(discountPercent)}-${randomHex(3).toUpperCase()}`,
    discountPercent,
    issuedAt: now,
    expiresAt: schedule.expiresAt,
    nextEligibleAt: schedule.nextEligibleAt,
    scheduleVersion: 2,
    source,
  };
}

async function getOrRefreshSupabasePromoCoupon(user: AuthUser) {
  if (isAdminUser(user)) {
    return toPromoCouponPayload(null);
  }

  const db = await getSupabaseDb();
  const settingKey = promoCouponSettingKey(user.userId);
  const now = nowIso();
  let record = parsePromoCouponRecord(await db.getSetting(settingKey, ''));

  if (!record) {
    record = issuePromoCoupon(now, 'welcome');
    await db.setSetting(settingKey, serializePromoCouponRecord(record));
  }

  if (!isPromoCouponActive(record, now) && new Date(now).getTime() >= new Date(record.nextEligibleAt).getTime()) {
    record = issuePromoCoupon(now);
    await db.setSetting(settingKey, serializePromoCouponRecord(record));
  }

  return toPromoCouponPayload(record, {
    shouldPopup: shouldShowPromoCouponPopup(record, now),
  });
}

async function getOrRefreshSqlitePromoCoupon(db: SqlDatabase, user: AuthUser) {
  if (isAdminUser(user)) {
    return toPromoCouponPayload(null);
  }

  const settingKey = promoCouponSettingKey(user.userId);
  const now = nowIso();
  let record = parsePromoCouponRecord(getSetting(db, settingKey, ''));

  if (!record) {
    record = issuePromoCoupon(now, 'welcome');
    setSetting(db, settingKey, serializePromoCouponRecord(record));
  }

  if (!isPromoCouponActive(record, now) && new Date(now).getTime() >= new Date(record.nextEligibleAt).getTime()) {
    record = issuePromoCoupon(now);
    setSetting(db, settingKey, serializePromoCouponRecord(record));
  }

  return toPromoCouponPayload(record, {
    shouldPopup: shouldShowPromoCouponPopup(record, now),
  });
}

async function getOrRefreshPromoCoupon(user: AuthUser) {
  if (USE_SUPABASE) {
    return getOrRefreshSupabasePromoCoupon(user);
  }

  return withWriteDb((db) => {
    ensureSchema(db);
    return getOrRefreshSqlitePromoCoupon(db, user);
  });
}

function promoCouponCodesFilePath(discountPercent: PromoCouponDiscountPercent) {
  const couponVariant = discountPercent === 5 ? '95' : '90';
  const configured = normalizeString(process.env[`PROMO_COUPON_${couponVariant}_CODES_FILE`]);
  if (!configured) return path.join(DATA_DIR, 'promo-coupon-codes', `${couponVariant}.txt`);
  return path.isAbsolute(configured) ? configured : path.resolve(ROOT_DIR, configured);
}

function promoCouponCodePoolSettingKey(discountPercent: PromoCouponDiscountPercent) {
  return `${PROMO_COUPON_CODE_POOL_SETTING_PREFIX}${discountPercent}`;
}

function loadPromoCouponCodes(discountPercent: PromoCouponDiscountPercent) {
  const cached = promoCouponCodeCache.get(discountPercent);
  if (cached) return cached;

  const pending = fs
    .readFile(promoCouponCodesFilePath(discountPercent), 'utf8')
    .then(parsePromoCouponCodes)
    .catch((error: unknown) => {
      promoCouponCodeCache.delete(discountPercent);
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`优惠券码池读取失败：${message}`);
    });
  promoCouponCodeCache.set(discountPercent, pending);
  return pending;
}

async function reservePromoCouponCode(
  user: AuthUser,
  record: PromoCouponRecord,
  storedPool: string,
  claimSetting: (key: string, value: string) => Promise<{ claimed: boolean; value: string }> | { claimed: boolean; value: string },
) {
  if (record.redemptionCode) return record.redemptionCode;

  const discountPercent = normalizePromoDiscountPercent(record.discountPercent);
  const storedCodes = parsePromoCouponCodes(storedPool);
  const codes = storedCodes.length > 0 ? storedCodes : await loadPromoCouponCodes(discountPercent);
  const orderedCodes = orderPromoCouponCodes(codes, `${user.userId}:${record.couponId}`);
  const expectedClaim = {
    userId: user.userId,
    couponId: record.couponId,
    discountPercent,
    claimedAt: nowIso(),
  };
  const claimValue = serializePromoCouponCodeClaim(expectedClaim);

  for (const code of orderedCodes) {
    const result = await claimSetting(promoCouponCodeClaimKey(discountPercent, code), claimValue);
    if (result.claimed || isSamePromoCouponClaim(parsePromoCouponCodeClaim(result.value), expectedClaim)) {
      return code;
    }
  }

  throw new Error(`${discountPercent === 5 ? '95 折' : '9 折'}优惠券已领完，请稍后再试`);
}

async function claimPromoCoupon(user: AuthUser) {
  await getOrRefreshPromoCoupon(user);
  if (isAdminUser(user)) return toPromoCouponPayload(null);

  if (USE_SUPABASE) {
    const db = await getSupabaseDb();
    const settingKey = promoCouponSettingKey(user.userId);
    const record = parsePromoCouponRecord(await db.getSetting(settingKey, ''));
    if (!record || !isPromoCouponActive(record)) return toPromoCouponPayload(record);
    if (!record.redemptionCode) {
      const discountPercent = normalizePromoDiscountPercent(record.discountPercent);
      const storedPool = await db.getSetting(promoCouponCodePoolSettingKey(discountPercent), '');
      record.redemptionCode = await reservePromoCouponCode(user, record, storedPool, db.claimSetting);
      await db.setSetting(settingKey, serializePromoCouponRecord(record));
    }
    return toPromoCouponPayload(record);
  }

  return withWriteDb(async (db) => {
    ensureSchema(db);
    const settingKey = promoCouponSettingKey(user.userId);
    const record = parsePromoCouponRecord(getSetting(db, settingKey, ''));
    if (!record || !isPromoCouponActive(record)) return toPromoCouponPayload(record);
    if (!record.redemptionCode) {
      const discountPercent = normalizePromoDiscountPercent(record.discountPercent);
      const storedPool = getSetting(db, promoCouponCodePoolSettingKey(discountPercent), '');
      record.redemptionCode = await reservePromoCouponCode(
        user,
        record,
        storedPool,
        (key, value) => claimSqliteSetting(db, key, value),
      );
      setSetting(db, settingKey, serializePromoCouponRecord(record));
    }
    return toPromoCouponPayload(record);
  });
}

async function acknowledgeSupabasePromoCoupon(user: AuthUser) {
  if (isAdminUser(user)) {
    return toPromoCouponPayload(null);
  }

  const db = await getSupabaseDb();
  const settingKey = promoCouponSettingKey(user.userId);
  const now = nowIso();
  const record = parsePromoCouponRecord(await db.getSetting(settingKey, ''));

  if (!record) {
    return toPromoCouponPayload(null);
  }

  if (!record.popupSeenAt) {
    record.popupSeenAt = now;
    await db.setSetting(settingKey, serializePromoCouponRecord(record));
  }

  return toPromoCouponPayload(record, {
    shouldPopup: shouldShowPromoCouponPopup(record, now),
  });
}

async function acknowledgePromoCoupon(user: AuthUser) {
  if (USE_SUPABASE) {
    return acknowledgeSupabasePromoCoupon(user);
  }

  return withWriteDb((db) => {
    ensureSchema(db);
    if (isAdminUser(user)) {
      return toPromoCouponPayload(null);
    }

    const settingKey = promoCouponSettingKey(user.userId);
    const now = nowIso();
    const record = parsePromoCouponRecord(getSetting(db, settingKey, ''));
    if (!record) {
      return toPromoCouponPayload(null);
    }

    if (!record.popupSeenAt) {
      record.popupSeenAt = now;
      setSetting(db, settingKey, serializePromoCouponRecord(record));
    }

    return toPromoCouponPayload(record, {
      shouldPopup: shouldShowPromoCouponPopup(record, now),
    });
  });
}

function normalizeApiKeyRecord(value: Partial<PublicApiKeyRecord>): PublicApiKeyRecord | null {
  const id = normalizeString(value.id);
  const keyHash = normalizeString(value.keyHash);
  if (!id || !keyHash) return null;

  const totalCredits = Math.max(0, Math.floor(Number(value.totalCredits || 0)));
  const usedCredits = Math.max(0, Math.floor(Number(value.usedCredits || 0)));
  return {
    id,
    name: normalizeString(value.name) || 'API Key',
    keyHash,
    keyPreview: normalizeString(value.keyPreview) || 'px_...',
    encryptedKey: normalizeString(value.encryptedKey) || undefined,
    totalCredits,
    usedCredits: Math.min(usedCredits, totalCredits),
    createdAt: normalizeString(value.createdAt) || nowIso(),
    createdBy: normalizeString(value.createdBy) || 'admin',
    revokedAt: normalizeString(value.revokedAt) || undefined,
    ownerUserId: normalizeString(value.ownerUserId) || undefined,
    ownerUsername: normalizeString(value.ownerUsername) || undefined,
    billingMode: value.billingMode === 'account' ? 'account' : 'legacy',
    pausedAt: normalizeString(value.pausedAt) || undefined,
    lastUsedAt: normalizeString(value.lastUsedAt) || undefined,
    rotatedFromId: normalizeString(value.rotatedFromId) || undefined,
    // Legacy Junliai-only keys now follow the same managed routes as the website.
    providerRouting: normalizePublicApiProviderRouting(value.providerRouting),
  };
}

function normalizeApiKeyRecords(value: unknown): PublicApiKeyRecord[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => normalizeApiKeyRecord(item as Partial<PublicApiKeyRecord>))
    .filter((item): item is PublicApiKeyRecord => Boolean(item));
}

function serializeApiKeyRecords(records: PublicApiKeyRecord[]) {
  return JSON.stringify(records.map((item) => normalizeApiKeyRecord(item)).filter(Boolean));
}

function publicApiKeyRecord(record: PublicApiKeyRecord, ownerCredits?: CreditValues) {
  const plainKey = decryptPublicApiKey(record.encryptedKey);
  const credits = resolveApiKeyDisplayCredits(record, ownerCredits);
  return {
    id: record.id,
    name: record.name,
    keyPreview: record.keyPreview,
    plainKey,
    copyable: Boolean(plainKey),
    totalCredits: credits.totalCredits,
    usedCredits: credits.usedCredits,
    remainingCredits: credits.remainingCredits,
    createdAt: record.createdAt,
    createdBy: record.createdBy,
    revokedAt: record.revokedAt || '',
    billingMode: record.billingMode || 'legacy',
    quotaSource: credits.quotaSource,
    ownerUserId: record.ownerUserId || '',
    ownerUsername: record.ownerUsername || '',
    pausedAt: record.pausedAt || '',
    lastUsedAt: record.lastUsedAt || '',
  };
}

async function publicApiKeyRecordsForAdmin(records: PublicApiKeyRecord[]) {
  const ownerIds = new Set(
    records
      .filter((record) => record.billingMode === 'account' && record.ownerUserId)
      .map((record) => record.ownerUserId!),
  );
  const ownerCredits = new Map<string, CreditValues>();

  if (ownerIds.size > 0) {
    if (USE_SUPABASE) {
      const db = await getSupabaseDb();
      const creditRows = await db.getAllCreditRows();
      for (const row of creditRows) {
        if (!ownerIds.has(row.user_id)) continue;
        ownerCredits.set(row.user_id, {
          totalCredits: row.total_credits,
          usedCredits: row.used_credits,
        });
      }
    } else {
      await withReadDb((db) => {
        ensureSchema(db);
        for (const row of runQuery<Record<string, unknown>>(
          db,
          'SELECT user_id, total_credits, used_credits FROM user_credits',
        )) {
          const userId = String(row.user_id || '');
          if (!ownerIds.has(userId)) continue;
          ownerCredits.set(userId, {
            totalCredits: Number(row.total_credits || 0),
            usedCredits: Number(row.used_credits || 0),
          });
        }
      });
    }
  }

  return records.map((record) =>
    publicApiKeyRecord(record, record.ownerUserId ? ownerCredits.get(record.ownerUserId) : undefined),
  );
}

function userApiKeyRecord(record: PublicApiKeyRecord) {
  return {
    id: record.id,
    name: record.name,
    keyPreview: record.keyPreview,
    createdAt: record.createdAt,
    pausedAt: record.pausedAt || '',
    revokedAt: record.revokedAt || '',
    lastUsedAt: record.lastUsedAt || '',
    status: record.revokedAt ? 'revoked' : record.pausedAt ? 'paused' : 'active',
  };
}

function generatePublicApiKey() {
  return `px_${randomHex(24)}`;
}

function generateUserApiKey() {
  return `px_live_${randomHex(24)}`;
}

function hashPublicApiKey(key: string) {
  return crypto.createHash('sha256').update(key).digest('hex');
}

function previewPublicApiKey(key: string) {
  return `${key.slice(0, 8)}...${key.slice(-6)}`;
}

function getPublicApiKeyCipherKey() {
  return crypto.createHash('sha256').update(`pixory-public-api-key:${tokenSecret}`).digest();
}

function encryptPublicApiKey(key: string) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getPublicApiKeyCipherKey(), iv);
  const encrypted = Buffer.concat([cipher.update(key, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}.${authTag.toString('hex')}.${encrypted.toString('hex')}`;
}

function decryptPublicApiKey(payload: string | undefined) {
  const normalized = normalizeString(payload);
  if (!normalized) return '';

  const parts = normalized.split('.');
  if (parts.length !== 3) return '';

  try {
    const [ivHex, authTagHex, encryptedHex] = parts;
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      getPublicApiKeyCipherKey(),
      Buffer.from(ivHex, 'hex'),
    );
    decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(encryptedHex, 'hex')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  } catch {
    return '';
  }
}

let publicApiKeyRecordsCache: PublicApiKeyRecord[] | null = null;
let publicApiKeyRecordsLoad: Promise<PublicApiKeyRecord[]> | null = null;
let publicApiKeyRecordsCacheAt = 0;
const PUBLIC_API_KEY_RECORDS_CACHE_TTL_MS = 5_000;

function clonePublicApiKeyRecords(records: PublicApiKeyRecord[]) {
  return normalizeApiKeyRecords(records);
}

async function readPublicApiKeyRecords(): Promise<PublicApiKeyRecord[]> {
  if (publicApiKeyRecordsCache && Date.now() - publicApiKeyRecordsCacheAt < PUBLIC_API_KEY_RECORDS_CACHE_TTL_MS) {
    return clonePublicApiKeyRecords(publicApiKeyRecordsCache);
  }
  if (!publicApiKeyRecordsLoad) {
    publicApiKeyRecordsLoad = (async () => {
      let raw: string;
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        raw = await db.getSetting(PUBLIC_API_KEYS_SETTING_KEY, '[]');
      } else {
        raw = await withReadDb((db) => {
          ensureSchema(db);
          return getSetting(db, PUBLIC_API_KEYS_SETTING_KEY, '[]');
        });
      }
      const records = normalizeApiKeyRecords(parseJsonSetting(raw, []));
      publicApiKeyRecordsCache = records;
      publicApiKeyRecordsCacheAt = Date.now();
      return records;
    })().finally(() => {
      publicApiKeyRecordsLoad = null;
    });
  }
  return clonePublicApiKeyRecords(await publicApiKeyRecordsLoad);
}

async function ownedApiKeyUserIds(userId: string): Promise<string[]> {
  const records = await readPublicApiKeyRecords();
  return records
    .filter((record) => record.billingMode === 'account' && record.ownerUserId === userId)
    .map((record) => `api-key:${record.id}`);
}

async function writePublicApiKeyRecords(records: PublicApiKeyRecord[]) {
  const serialized = serializeApiKeyRecords(records);
  if (USE_SUPABASE) {
    const db = await getSupabaseDb();
    await db.setSetting(PUBLIC_API_KEYS_SETTING_KEY, serialized);
    publicApiKeyRecordsCache = clonePublicApiKeyRecords(records);
    publicApiKeyRecordsCacheAt = Date.now();
    return;
  }

  await withWriteDb((db) => {
    ensureSchema(db);
    setSetting(db, PUBLIC_API_KEYS_SETTING_KEY, serialized);
  });
  publicApiKeyRecordsCache = clonePublicApiKeyRecords(records);
  publicApiKeyRecordsCacheAt = Date.now();
}

async function backupPublicApiKeyRecords(records: PublicApiKeyRecord[]) {
  if (records.length === 0) return;
  const payload = JSON.stringify({ backedUpAt: nowIso(), records });

  if (USE_SUPABASE) {
    const db = await getSupabaseDb();
    await db.setSetting(PUBLIC_API_KEYS_BACKUP_SETTING_KEY, payload);
    return;
  }

  await withWriteDb((db) => {
    ensureSchema(db);
    setSetting(db, PUBLIC_API_KEYS_BACKUP_SETTING_KEY, payload);
  });
}

async function createPublicApiKeyUnlocked(name: string, totalCredits: number, createdBy: string) {
  const plainKey = generatePublicApiKey();
  const record: PublicApiKeyRecord = {
    id: randomHex(8),
    name: normalizeString(name) || 'API Key',
    keyHash: hashPublicApiKey(plainKey),
    keyPreview: previewPublicApiKey(plainKey),
    encryptedKey: encryptPublicApiKey(plainKey),
    totalCredits: Math.max(1, Math.floor(totalCredits)),
    usedCredits: 0,
    createdAt: nowIso(),
    createdBy,
  };
  const records = await readPublicApiKeyRecords();
  await backupPublicApiKeyRecords(records);
  await writePublicApiKeyRecords([record, ...records]);
  return { plainKey, record };
}

async function createUserApiKeyUnlocked(
  name: string,
  ownerUserId: string,
  ownerUsername: string,
  rotatedFromId?: string,
) {
  const records = await readPublicApiKeyRecords();
  const ownedActiveKeys = records.filter(
    (record) => record.ownerUserId === ownerUserId && record.billingMode === 'account' && !record.revokedAt,
  );
  if (ownedActiveKeys.length >= 5) {
    throw new Error('\u6bcf\u4e2a\u8d26\u53f7\u6700\u591a\u4fdd\u7559 5 \u4e2a\u672a\u6ce8\u9500\u7684 API Key');
  }

  const plainKey = generateUserApiKey();
  const record: PublicApiKeyRecord = {
    id: randomHex(8),
    name: normalizeString(name).slice(0, 40) || 'API Key',
    keyHash: hashPublicApiKey(plainKey),
    keyPreview: previewPublicApiKey(plainKey),
    totalCredits: 0,
    usedCredits: 0,
    createdAt: nowIso(),
    createdBy: ownerUsername,
    ownerUserId,
    ownerUsername,
    billingMode: 'account',
    rotatedFromId,
  };
  await backupPublicApiKeyRecords(records);
  await writePublicApiKeyRecords([record, ...records]);
  return { plainKey, record };
}

async function updateOwnedUserApiKeyUnlocked(
  id: string,
  ownerUserId: string,
  action: 'pause' | 'resume' | 'revoke',
) {
  const records = await readPublicApiKeyRecords();
  const index = records.findIndex(
    (record) => record.id === id && record.ownerUserId === ownerUserId && record.billingMode === 'account',
  );
  if (index < 0) return null;
  const record = records[index];
  if (record.revokedAt && action !== 'revoke') {
    throw new Error('API Key \u5df2\u6ce8\u9500');
  }
  const timestamp = nowIso();
  records[index] = action === 'pause'
    ? { ...record, pausedAt: record.pausedAt || timestamp }
    : action === 'resume'
      ? { ...record, pausedAt: undefined }
      : { ...record, pausedAt: undefined, revokedAt: record.revokedAt || timestamp };
  await writePublicApiKeyRecords(records);
  return records[index];
}

async function revokePublicApiKeyUnlocked(id: string) {
  const targetId = normalizeString(id);
  if (!targetId) return null;

  const records = await readPublicApiKeyRecords();
  const revokedAt = nowIso();
  let found = false;
  const nextRecords = records.map((record) => {
    if (record.id !== targetId) return record;
    found = true;
    return { ...record, revokedAt: record.revokedAt || revokedAt };
  });

  if (!found) return null;
  await backupPublicApiKeyRecords(records);
  await writePublicApiKeyRecords(nextRecords);

  const persistedRecords = await readPublicApiKeyRecords();
  return persistedRecords.find((record) => record.id === targetId) || nextRecords.find((record) => record.id === targetId) || null;
}

async function deductPublicApiKeyCreditsUnlocked(id: string, credits: number) {
  const targetId = normalizeString(id);
  const requestedCredits = Math.max(0, Math.floor(credits));
  if (!targetId || requestedCredits <= 0) return null;

  const records = await readPublicApiKeyRecords();
  const index = records.findIndex((record) => record.id === targetId);
  if (index < 0) return null;

  const record = records[index];
  if (record.billingMode === 'account' && record.ownerUserId) {
    throw new Error('账户共享型 API Key 请在用户管理中调整所属账户积分');
  }
  const remainingCredits = Math.max(0, record.totalCredits - record.usedCredits);
  const deductedCredits = Math.min(requestedCredits, remainingCredits);
  if (deductedCredits <= 0) {
    throw new Error('API Key has no remaining credits to deduct');
  }

  records[index] = {
    ...record,
    usedCredits: record.usedCredits + deductedCredits,
  };
  await backupPublicApiKeyRecords(records.map((item, itemIndex) => itemIndex === index ? record : item));
  await writePublicApiKeyRecords(records);

  const persistedRecords = await readPublicApiKeyRecords();
  return {
    record: persistedRecords.find((item) => item.id === targetId) || records[index],
    deductedCredits,
  };
}

async function rechargePublicApiKeyCreditsUnlocked(id: string, credits: number) {
  const targetId = normalizeString(id);
  const rechargedCredits = Math.max(0, Math.floor(credits));
  if (!targetId || rechargedCredits <= 0) return null;

  const records = await readPublicApiKeyRecords();
  const index = records.findIndex((record) => record.id === targetId);
  if (index < 0) return null;
  if (records[index].billingMode === 'account' && records[index].ownerUserId) {
    throw new Error('账户共享型 API Key 请在用户管理中调整所属账户积分');
  }

  const previousRecords = records.map((item) => ({ ...item }));
  records[index] = {
    ...records[index],
    totalCredits: records[index].totalCredits + rechargedCredits,
  };
  await backupPublicApiKeyRecords(previousRecords);
  await writePublicApiKeyRecords(records);

  const persistedRecords = await readPublicApiKeyRecords();
  return {
    record: persistedRecords.find((item) => item.id === targetId) || records[index],
    rechargedCredits,
  };
}

async function deletePublicApiKeyUnlocked(id: string) {
  const targetId = normalizeString(id);
  if (!targetId) return false;

  const records = await readPublicApiKeyRecords();
  const nextRecords = records.filter((record) => record.id !== targetId);
  if (nextRecords.length === records.length) return false;

  await backupPublicApiKeyRecords(records);
  await writePublicApiKeyRecords(nextRecords);
  return true;
}

async function reserveAccountApiKeyCredits(record: PublicApiKeyRecord, credits: number, bucket: CreditBucket) {
  const ownerUserId = record.ownerUserId!;
  if (USE_SUPABASE) {
    const db = await getSupabaseDb();
    await db.ensureUserCredits(ownerUserId, record.ownerUsername || record.createdBy, 0);
  } else {
    await withWriteDb((db) => {
      ensureSchema(db);
      ensureUserCredits(db, ownerUserId, record.ownerUsername || record.createdBy, 0);
    });
  }
  const balance = await getUserCreditDetails(ownerUserId);
  const available = availableCreditsForBucket(balance.creditBalances, bucket);
  if (available < credits) {
    throw new Error(`API Key \u6240\u5c5e\u8d26\u53f7\u79ef\u5206\u4e0d\u8db3\uff0c\u9700\u8981 ${credits}\uff0c\u53ef\u7528 ${available}`);
  }
  return debitUserCredits(ownerUserId, bucket, credits);
}

async function reservePublicApiKeyCreditsUnlocked(plainKey: string, credits: number, bucket: CreditBucket) {
  const keyHash = hashPublicApiKey(plainKey);
  const records = await readPublicApiKeyRecords();
  const index = records.findIndex((record) => record.keyHash === keyHash);
  if (index < 0) {
    throw new Error('API Key 无效');
  }

  const record = records[index];
  if (record.revokedAt) {
    throw new Error('API Key \u5df2\u6ce8\u9500');
  }
  if (record.pausedAt) throw new Error('API Key \u5df2\u6682\u505c');
  if (record.billingMode === 'account' && record.ownerUserId) {
    const balance = await reserveAccountApiKeyCredits(record, credits, bucket);
    records[index] = { ...record, lastUsedAt: nowIso() };
    await writePublicApiKeyRecords(records);
    return { ...records[index], totalCredits: balance.totalCredits, usedCredits: balance.usedCredits, accountDebit: balance.debit };
  }
  const remainingCredits = Math.max(0, record.totalCredits - record.usedCredits);
  if (remainingCredits < credits) {
    throw new Error(`API Key 额度不足，需要 ${credits}，剩余 ${remainingCredits}`);
  }

  const nextRecord = {
    ...record,
    usedCredits: record.usedCredits + credits,
    lastUsedAt: nowIso(),
  };
  records[index] = nextRecord;
  await writePublicApiKeyRecords(records);
  return nextRecord;
}

async function getPublicApiKeyBalance(plainKey: string) {
  const keyHash = hashPublicApiKey(plainKey);
  const records = await readPublicApiKeyRecords();
  const record = records.find((item) => item.keyHash === keyHash);
  if (!record || record.revokedAt || record.pausedAt) return null;

  if (record.billingMode === 'account' && record.ownerUserId) {
    if (USE_SUPABASE) {
      const db = await getSupabaseDb();
      await db.ensureUserCredits(record.ownerUserId, record.ownerUsername || record.createdBy, 0);
      return db.getUserCredits(record.ownerUserId);
    }
    return withReadDb((db) => {
      ensureSchema(db);
      return getUserCredits(db, record.ownerUserId!);
    });
  }

  return {
    totalCredits: record.totalCredits,
    usedCredits: record.usedCredits,
    remainingCredits: Math.max(0, record.totalCredits - record.usedCredits),
  };
}

function normalizePublicAsyncTask(value: Partial<PublicAsyncGenerationTask>): PublicAsyncGenerationTask | null {
  const id = normalizeString(value.id);
  const upstreamId = normalizeString(value.upstreamId);
  const apiKeyId = normalizeString(value.apiKeyId);
  const apiKeyHash = normalizeString(value.apiKeyHash);
  if (!id || !apiKeyId || !apiKeyHash) return null;

  const rawStatus = normalizeString(value.status).toLowerCase();
  let status: PublicAsyncGenerationTask['status'] =
    rawStatus === 'succeeded' || rawStatus === 'failed' || rawStatus === 'running' ? rawStatus : 'queued';
  if (status === 'running' && !upstreamId) status = 'queued';
  return {
    id,
    upstreamId: upstreamId || undefined,
    apiKeyId,
    apiKeyHash,
    status,
    generationStatus: normalizeString(value.generationStatus) || (status === 'queued' ? 'pending' : status),
    progress: Math.max(0, Math.min(100, Number(value.progress || 0))),
    retryAfterSeconds: Math.max(0, Number(value.retryAfterSeconds ?? 3)),
    creditsUsed: Math.max(0, Math.floor(Number(value.creditsUsed || 0))),
    refunded: Boolean(value.refunded),
    accountDebit: value.accountDebit ? normalizeCreditBalances(value.accountDebit) : undefined,
    prompt: normalizeString(value.prompt),
    modelId: normalizeString(value.modelId),
    modelName: normalizeString(value.modelName),
    dimensions: normalizeString(value.dimensions) || '1:1',
    imageSize: normalizeString(value.imageSize),
    quality: normalizeString(value.quality) || undefined,
    optimizeChineseText: Boolean(value.optimizeChineseText),
    providerRouting: normalizePublicApiProviderRouting(value.providerRouting),
    referenceImages: Array.isArray(value.referenceImages)
      ? value.referenceImages.map(normalizeString).filter(Boolean)
      : [],
    temporaryReferenceImages: Array.isArray(value.temporaryReferenceImages)
      ? value.temporaryReferenceImages.map(normalizeString).filter(Boolean)
      : [],
    createdAt: normalizeString(value.createdAt) || nowIso(),
    updatedAt: normalizeString(value.updatedAt) || nowIso(),
    imagePath: normalizeString(value.imagePath) || undefined,
    error: normalizeString(value.error) || undefined,
  };
}

function normalizePublicAsyncTasks(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => normalizePublicAsyncTask(item as Partial<PublicAsyncGenerationTask>))
    .filter((item): item is PublicAsyncGenerationTask => Boolean(item));
}

let publicAsyncTasksCache: PublicAsyncGenerationTask[] | null = null;
let publicAsyncTasksLoad: Promise<PublicAsyncGenerationTask[]> | null = null;

function clonePublicAsyncTasks(tasks: PublicAsyncGenerationTask[]) {
  return normalizePublicAsyncTasks(tasks);
}

async function readPublicAsyncTasks(): Promise<PublicAsyncGenerationTask[]> {
  if (USE_SUPABASE) {
    if (publicAsyncTasksCache) return clonePublicAsyncTasks(publicAsyncTasksCache);
    if (!publicAsyncTasksLoad) {
      publicAsyncTasksLoad = (async () => {
        const db = await getSupabaseDb();
        const raw = await db.getSetting(PUBLIC_ASYNC_TASKS_SETTING_KEY, '[]');
        const tasks = normalizePublicAsyncTasks(parseJsonSetting(raw, []));
        publicAsyncTasksCache = tasks;
        return tasks;
      })().finally(() => {
        publicAsyncTasksLoad = null;
      });
    }
    return clonePublicAsyncTasks(await publicAsyncTasksLoad);
  }

  return withReadDb((db) => {
    ensureSchema(db);
    return normalizePublicAsyncTasks(parseJsonSetting(getSetting(db, PUBLIC_ASYNC_TASKS_SETTING_KEY, '[]'), []));
  });
}

async function writePublicAsyncTasks(tasks: PublicAsyncGenerationTask[]) {
  const retentionCutoff = Date.now() - 7 * 24 * 60 * 60 * 1_000;
  const retained = tasks
    .filter((task) => {
      const updatedAt = new Date(task.updatedAt).getTime();
      return task.status === 'queued' || task.status === 'running' || !Number.isFinite(updatedAt) || updatedAt >= retentionCutoff;
    })
    .slice(-2_000);
  const serialized = JSON.stringify(retained);

  if (USE_SUPABASE) {
    const db = await getSupabaseDb();
    await db.setSetting(PUBLIC_ASYNC_TASKS_SETTING_KEY, serialized);
    publicAsyncTasksCache = clonePublicAsyncTasks(retained);
    return;
  }

  await withWriteDb((db) => {
    ensureSchema(db);
    setSetting(db, PUBLIC_ASYNC_TASKS_SETTING_KEY, serialized);
  });
}

let publicAsyncTaskMutationQueue: Promise<unknown> = Promise.resolve();

function withPublicAsyncTaskMutationLock<T>(operation: () => Promise<T>): Promise<T> {
  const result = publicAsyncTaskMutationQueue.then(operation, operation);
  publicAsyncTaskMutationQueue = result.then(() => undefined, () => undefined);
  return result;
}

async function refundPublicApiKeyCreditsUnlocked(keyId: string, credits: number, accountDebit?: CreditDebit) {
  const records = await readPublicApiKeyRecords();
  const target = records.find((record) => record.id === keyId);
  if (target?.billingMode === 'account' && target.ownerUserId) {
    await refundUserCredits(
      target.ownerUserId,
      accountDebit || { gpt: 0, banana: 0, general: Math.max(0, Math.floor(credits)) },
    );
    return;
  }
  await writePublicApiKeyRecords(
    records.map((record) =>
      record.id === keyId ? { ...record, usedCredits: Math.max(0, record.usedCredits - credits) } : record,
    ),
  );
}

let publicApiKeyMutationQueue: Promise<unknown> = Promise.resolve();

function withPublicApiKeyMutationLock<T>(operation: () => Promise<T>): Promise<T> {
  const result = publicApiKeyMutationQueue.then(operation, operation);
  publicApiKeyMutationQueue = result.then(() => undefined, () => undefined);
  return result;
}

function createPublicApiKey(name: string, totalCredits: number, createdBy: string) {
  return withPublicApiKeyMutationLock(() => createPublicApiKeyUnlocked(name, totalCredits, createdBy));
}

function revokePublicApiKey(id: string) {
  return withPublicApiKeyMutationLock(() => revokePublicApiKeyUnlocked(id));
}

function deductPublicApiKeyCredits(id: string, credits: number) {
  return withPublicApiKeyMutationLock(() => deductPublicApiKeyCreditsUnlocked(id, credits));
}

function rechargePublicApiKeyCredits(id: string, credits: number) {
  return withPublicApiKeyMutationLock(() => rechargePublicApiKeyCreditsUnlocked(id, credits));
}

function deletePublicApiKey(id: string) {
  return withPublicApiKeyMutationLock(() => deletePublicApiKeyUnlocked(id));
}

function reservePublicApiKeyCredits(plainKey: string, credits: number, bucket: CreditBucket) {
  return withPublicApiKeyMutationLock(() => reservePublicApiKeyCreditsUnlocked(plainKey, credits, bucket));
}

function refundPublicApiKeyCredits(keyId: string, credits: number, accountDebit?: CreditDebit) {
  return withPublicApiKeyMutationLock(() => refundPublicApiKeyCreditsUnlocked(keyId, credits, accountDebit));
}

async function refundPublicApiKeyCreditsWithRetry(keyId: string, credits: number, accountDebit?: CreditDebit) {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await refundPublicApiKeyCredits(keyId, credits, accountDebit);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('API key credit refund failed');
}

function getAdminApiCreditMapSqlite(db: SqlDatabase) {
  const fallback = defaultAdminApiCreditPools();
  const raw = getSetting(db, API_CREDIT_POOL_SETTING_KEY, serializeAllocationMap(fallback));
  const map = normalizeAllocationMap(parseJsonSetting(raw, fallback));
  setSetting(db, API_CREDIT_POOL_SETTING_KEY, serializeAllocationMap(map));
  return map;
}

function setAdminApiCreditMapSqlite(db: SqlDatabase, map: ApiCreditAllocationMap) {
  setSetting(db, API_CREDIT_POOL_SETTING_KEY, serializeAllocationMap(normalizeAllocationMap(map)));
}

function getScopedApiCreditMapSqlite(db: SqlDatabase, settingKey: string) {
  const raw = getSetting(db, settingKey, serializeAllocationMap(normalizeAllocationMap({})));
  return normalizeAllocationMap(parseJsonSetting(raw, {}));
}

function setScopedApiCreditMapSqlite(db: SqlDatabase, settingKey: string, map: ApiCreditAllocationMap) {
  setSetting(db, settingKey, serializeAllocationMap(normalizeAllocationMap(map)));
}

function deductAdminApiCreditPools(map: ApiCreditAllocationMap, requested: ApiCreditAllocationMap) {
  for (const poolId of apiCreditPoolIds()) {
    if (requested[poolId].totalCredits > map[poolId].remainingCredits) {
      const poolName = API_CREDIT_POOL_DEFINITIONS.find((item) => item.id === poolId)?.name || poolId;
      throw new Error(`${poolName} available credits are not enough`);
    }
  }

  for (const poolId of apiCreditPoolIds()) {
    map[poolId].usedCredits += requested[poolId].totalCredits;
    map[poolId].remainingCredits = Math.max(0, map[poolId].totalCredits - map[poolId].usedCredits);
  }
}

function returnAdminApiCreditPools(map: ApiCreditAllocationMap, returned: ApiCreditAllocationMap) {
  for (const poolId of apiCreditPoolIds()) {
    map[poolId].usedCredits = Math.max(0, map[poolId].usedCredits - returned[poolId].remainingCredits);
    map[poolId].remainingCredits = Math.max(0, map[poolId].totalCredits - map[poolId].usedCredits);
  }
}

function deductUserApiCreditPool(map: ApiCreditAllocationMap, poolId: ApiCreditPoolId, creditsUsed: number) {
  const pool = map[poolId] || emptyApiCreditAllocation(poolId);
  if (pool.remainingCredits < creditsUsed) {
    const poolName = API_CREDIT_POOL_DEFINITIONS.find((item) => item.id === poolId)?.name || poolId;
    throw new Error(`${poolName} credits are not enough, need ${creditsUsed}, remaining ${pool.remainingCredits}`);
  }

  pool.usedCredits += creditsUsed;
  pool.remainingCredits = Math.max(0, pool.totalCredits - pool.usedCredits);
  map[poolId] = pool;
}

async function getAdminApiCreditMapSupabase() {
  const db = await getSupabaseDb();
  const fallback = defaultAdminApiCreditPools();
  const raw = await db.getSetting(API_CREDIT_POOL_SETTING_KEY, serializeAllocationMap(fallback));
  const map = normalizeAllocationMap(parseJsonSetting(raw, fallback));
  await db.setSetting(API_CREDIT_POOL_SETTING_KEY, serializeAllocationMap(map));
  return map;
}

async function setAdminApiCreditMapSupabase(map: ApiCreditAllocationMap) {
  const db = await getSupabaseDb();
  await db.setSetting(API_CREDIT_POOL_SETTING_KEY, serializeAllocationMap(normalizeAllocationMap(map)));
}

async function getScopedApiCreditMapSupabase(settingKey: string) {
  const db = await getSupabaseDb();
  const raw = await db.getSetting(settingKey, serializeAllocationMap(normalizeAllocationMap({})));
  return normalizeAllocationMap(parseJsonSetting(raw, {}));
}

async function setScopedApiCreditMapSupabase(settingKey: string, map: ApiCreditAllocationMap) {
  const db = await getSupabaseDb();
  await db.setSetting(settingKey, serializeAllocationMap(normalizeAllocationMap(map)));
}

function inviteApiCreditSettingKey(code: string) {
  return `${INVITE_API_CREDIT_SETTING_PREFIX}${code}`;
}

function userApiCreditSettingKey(userId: string) {
  return `${USER_API_CREDIT_SETTING_PREFIX}${userId}`;
}

function lowBalanceSinceForCredits(credits: number, existingValue: unknown) {
  if (credits <= 0 || credits >= INVITE_RECLAIM_THRESHOLD) return null;
  return normalizeString(existingValue) || nowIso();
}

function unifiedRemainingFromApiCreditMap(map: ApiCreditAllocationMap) {
  return sumApiCreditTotals(map) > 0 ? sumApiCreditRemaining(map) : 0;
}

function parseStoredApiCreditMap(value: string) {
  return normalizeAllocationMap(parseJsonSetting(value, {}));
}

function unifiedMigrationSummary(settings: Array<{ key: string; value: string }>) {
  const adminSetting = settings.find((item) => item.key === API_CREDIT_POOL_SETTING_KEY);
  const adminRemaining = adminSetting ? unifiedRemainingFromApiCreditMap(parseStoredApiCreditMap(adminSetting.value)) : 0;
  const userSettings = settings.filter((item) => item.key.startsWith(USER_API_CREDIT_SETTING_PREFIX));
  const inviteSettings = settings.filter((item) => item.key.startsWith(INVITE_API_CREDIT_SETTING_PREFIX));

  return {
    adminRemaining,
    userSettings,
    inviteSettings,
  };
}

function getLegacyApiCreditSettingsSqlite(db: SqlDatabase) {
  return runQuery<{ key: string; value: string }>(
    db,
    `
      SELECT key, value
      FROM app_settings
      WHERE key = ?
        OR key LIKE ?
        OR key LIKE ?
      ORDER BY key ASC
    `,
    [API_CREDIT_POOL_SETTING_KEY, `${USER_API_CREDIT_SETTING_PREFIX}%`, `${INVITE_API_CREDIT_SETTING_PREFIX}%`],
  ).map((row) => ({ key: String(row.key || ''), value: String(row.value || '') }));
}

function migrateLegacyApiCreditsSqlite(db: SqlDatabase) {
  const existing = getOne<{ value: string }>(
    db,
    'SELECT value FROM app_settings WHERE key = ?',
    [UNIFIED_CREDIT_MIGRATION_SETTING_KEY],
  );
  if (existing?.value) return;

  const settings = getLegacyApiCreditSettingsSqlite(db);
  const summary = unifiedMigrationSummary(settings);
  const migratedAt = nowIso();

  setSetting(
    db,
    UNIFIED_CREDIT_MIGRATION_BACKUP_SETTING_KEY,
    JSON.stringify({
      migratedAt,
      settings,
    }),
  );

  if (summary.adminRemaining > 0) {
    const admin = getAdminCreditOwner(db);
    if (admin?.user_id) {
      const adminCredits = getUserCredits(db, String(admin.user_id));
      setUserTotalCredits(db, String(admin.user_id), adminCredits.usedCredits + summary.adminRemaining);
    }
  }

  for (const setting of summary.userSettings) {
    const userId = setting.key.slice(USER_API_CREDIT_SETTING_PREFIX.length);
    if (!userId) continue;

    const remainingCredits = unifiedRemainingFromApiCreditMap(parseStoredApiCreditMap(setting.value));
    if (remainingCredits <= 0) continue;

    const credits = getUserCredits(db, userId);
    setUserTotalCredits(db, userId, credits.usedCredits + remainingCredits);
  }

  for (const setting of summary.inviteSettings) {
    const code = setting.key.slice(INVITE_API_CREDIT_SETTING_PREFIX.length);
    if (!code) continue;

    const remainingCredits = unifiedRemainingFromApiCreditMap(parseStoredApiCreditMap(setting.value));
    const invite = getOne<Record<string, unknown>>(db, 'SELECT code, low_balance_since FROM invite_codes WHERE code = ?', [code]);
    if (!invite?.code) continue;

    db.run('UPDATE invite_codes SET credits = ?, low_balance_since = ? WHERE code = ?', [
      remainingCredits,
      lowBalanceSinceForCredits(remainingCredits, invite.low_balance_since),
      code,
    ]);
  }

  setSetting(
    db,
    UNIFIED_CREDIT_MIGRATION_SETTING_KEY,
    JSON.stringify({
      migratedAt,
      adminRemaining: summary.adminRemaining,
      userSettings: summary.userSettings.length,
      inviteSettings: summary.inviteSettings.length,
    }),
  );
}

async function getLegacyApiCreditSettingsSupabase() {
  if (!supabaseAdmin) {
    throw new Error('Supabase admin client is not configured');
  }

  const settings: Array<{ key: string; value: string }> = [];
  const adminSetting = await supabaseAdmin
    .from('app_settings')
    .select('key, value')
    .eq('key', API_CREDIT_POOL_SETTING_KEY)
    .maybeSingle();
  if (adminSetting.error) throw new Error(`Fetch API credit pool setting failed: ${adminSetting.error.message}`);
  if (adminSetting.data) {
    settings.push({
      key: String((adminSetting.data as Record<string, unknown>).key || ''),
      value: String((adminSetting.data as Record<string, unknown>).value || ''),
    });
  }

  for (const prefix of [USER_API_CREDIT_SETTING_PREFIX, INVITE_API_CREDIT_SETTING_PREFIX]) {
    const { data, error } = await supabaseAdmin
      .from('app_settings')
      .select('key, value')
      .like('key', `${prefix}%`);
    if (error) throw new Error(`Fetch ${prefix} settings failed: ${error.message}`);
    for (const row of (data || []) as Array<Record<string, unknown>>) {
      settings.push({
        key: String(row.key || ''),
        value: String(row.value || ''),
      });
    }
  }

  return settings;
}

async function runUnifiedCreditMigrationSupabase() {
  if (!USE_SUPABASE) return;
  if (!supabaseAdmin) {
    throw new Error('Supabase admin client is not configured');
  }

  const existing = await supabaseAdmin
    .from('app_settings')
    .select('value')
    .eq('key', UNIFIED_CREDIT_MIGRATION_SETTING_KEY)
    .maybeSingle();
  if (existing.error) throw new Error(`Fetch unified migration marker failed: ${existing.error.message}`);
  if (existing.data) return;

  const db = await getSupabaseDb();
  const settings = await getLegacyApiCreditSettingsSupabase();
  const summary = unifiedMigrationSummary(settings);
  const migratedAt = nowIso();

  await db.setSetting(
    UNIFIED_CREDIT_MIGRATION_BACKUP_SETTING_KEY,
    JSON.stringify({
      migratedAt,
      settings,
    }),
  );

  if (summary.adminRemaining > 0) {
    const admin = await db.getAdminCreditOwner();
    if (admin?.user_id) {
      const adminCredits = await db.getUserCredits(String(admin.user_id));
      await db.setUserTotalCredits(String(admin.user_id), adminCredits.usedCredits + summary.adminRemaining);
    }
  }

  for (const setting of summary.userSettings) {
    const userId = setting.key.slice(USER_API_CREDIT_SETTING_PREFIX.length);
    if (!userId) continue;

    const remainingCredits = unifiedRemainingFromApiCreditMap(parseStoredApiCreditMap(setting.value));
    if (remainingCredits <= 0) continue;

    const credits = await db.getUserCredits(userId);
    await db.setUserTotalCredits(userId, credits.usedCredits + remainingCredits);
  }

  for (const setting of summary.inviteSettings) {
    const code = setting.key.slice(INVITE_API_CREDIT_SETTING_PREFIX.length);
    if (!code) continue;

    const remainingCredits = unifiedRemainingFromApiCreditMap(parseStoredApiCreditMap(setting.value));
    const invite = await db.getInviteCode(code);
    if (!invite?.code) continue;

    await db.updateInviteCodeCredits(
      code,
      remainingCredits,
      lowBalanceSinceForCredits(remainingCredits, invite.low_balance_since),
    );
  }

  await db.setSetting(
    UNIFIED_CREDIT_MIGRATION_SETTING_KEY,
    JSON.stringify({
      migratedAt,
      adminRemaining: summary.adminRemaining,
      userSettings: summary.userSettings.length,
      inviteSettings: summary.inviteSettings.length,
    }),
  );

  console.log(
    `[credits:migration] unified adminRemaining=${summary.adminRemaining} users=${summary.userSettings.length} invites=${summary.inviteSettings.length}`,
  );
}

function getAdminCreditSummary(db: SqlDatabase) {
  const fallback = toCreditSummary(
    getOne<Record<string, unknown>>(
      db,
      "SELECT total_credits, used_credits FROM user_credits WHERE username = 'admin' ORDER BY created_at ASC LIMIT 1",
    ),
  );
  const raw = getSetting(db, ADMIN_CREDIT_POOL_SETTING_KEY, JSON.stringify(fallback));
  try {
    const parsed = JSON.parse(raw) as Partial<{
      totalCredits: number;
      usedCredits: number;
      remainingCredits: number;
    }>;
    const totalCredits = Math.max(0, Math.floor(Number(parsed.totalCredits || 0)));
    const usedCredits = Math.max(0, Math.floor(Number(parsed.usedCredits || 0)));
    return { totalCredits, usedCredits, remainingCredits: Math.max(0, totalCredits - usedCredits) };
  } catch {
    return fallback;
  }
}

function getUserCredits(db: SqlDatabase, userId: string) {
  return toCreditSummary(getOne<Record<string, unknown>>(db, 'SELECT total_credits, used_credits FROM user_credits WHERE user_id = ?', [userId]));
}

function userCreditPoolsSettingKey(userId: string) {
  return `${USER_CREDIT_POOLS_SETTING_PREFIX}${userId}`;
}

function getUserCreditDetailsSqlite(db: SqlDatabase, userId: string) {
  const summary = getUserCredits(db, userId);
  const key = userCreditPoolsSettingKey(userId);
  const raw = getSetting(db, key, '');
  const balances = reconcileCreditBalances(parseJsonSetting(raw, {}), summary.remainingCredits);
  const serialized = JSON.stringify(balances);
  if (serialized !== raw) setSetting(db, key, serialized);
  return { ...summary, remainingCredits: totalCreditBalance(balances), creditBalances: balances };
}

let userCreditMutationQueue: Promise<unknown> = Promise.resolve();

function withUserCreditMutationLock<T>(operation: () => Promise<T>): Promise<T> {
  const result = userCreditMutationQueue.then(operation, operation);
  userCreditMutationQueue = result.then(() => undefined, () => undefined);
  return result;
}

async function getUserCreditDetailsUnlocked(userId: string) {
  if (USE_SUPABASE) {
    const db = await getSupabaseDb();
    const summary = await db.getUserCredits(userId);
    const key = userCreditPoolsSettingKey(userId);
    const raw = await db.getSetting(key, '');
    const balances = reconcileCreditBalances(parseJsonSetting(raw, {}), summary.remainingCredits);
    const serialized = JSON.stringify(balances);
    if (serialized !== raw) await db.setSetting(key, serialized);
    return { ...summary, remainingCredits: totalCreditBalance(balances), creditBalances: balances };
  }
  return withWriteDb((db) => {
    ensureSchema(db);
    return getUserCreditDetailsSqlite(db, userId);
  });
}

function getUserCreditDetails(userId: string) {
  return withUserCreditMutationLock(() => getUserCreditDetailsUnlocked(userId));
}

// ─── 生成计费：成功才扣款 + 并发预留 ───
// 生成开始前只校验并预留积分（防止并发超支），真正扣款推迟到生成成功之后。
// 失败/中断只会释放预留、从未扣过款，因此进程被杀也不会误扣积分（比「先扣后退」更稳）。
const creditReservations = new Map<string, number>();

function creditReservationKey(userId: string, bucket: CreditBucket) {
  return `${userId}:${bucket}`;
}

function reservedCreditAmount(userId: string, bucket: CreditBucket) {
  return creditReservations.get(creditReservationKey(userId, bucket)) || 0;
}

function reserveCreditFor(userId: string, bucket: CreditBucket, amount: number, balances: CreditBalances): boolean {
  const available = availableCreditsForBucket(balances, bucket) - reservedCreditAmount(userId, bucket);
  if (available < amount) return false;
  const key = creditReservationKey(userId, bucket);
  creditReservations.set(key, reservedCreditAmount(userId, bucket) + amount);
  return true;
}

function releaseCreditReservation(userId: string, bucket: CreditBucket, amount: number) {
  const key = creditReservationKey(userId, bucket);
  const current = creditReservations.get(key) || 0;
  const next = Math.max(0, current - amount);
  if (next === 0) creditReservations.delete(key);
  else creditReservations.set(key, next);
}

function creditAudit(
  action: 'debit' | 'refund' | 'reserve' | 'release',
  userId: string,
  username: string,
  bucket: CreditBucket,
  amount: number,
  extra: Record<string, unknown> = {},
  requestId = '',
) {
  console.log(JSON.stringify({
    type: 'credit-audit',
    action,
    userId,
    username,
    bucket,
    amount,
    ts: nowIso(),
    requestId,
    ...extra,
  }));
}

type AdminCreditAuditAction = 'recharge' | 'deduct' | 'invite_recharge';

interface AdminCreditAuditEntry {
  action: AdminCreditAuditAction;
  operatorUserId: string;
  operatorUsername: string;
  targetUserId: string;
  targetUsername: string;
  amount: number;
  bucket?: CreditBucket;
  beforeTotal: number;
  afterTotal: number;
  detail?: string;
}

// 管理员手动调积分（充值/扣减/邀请码充值）的落库审计流水。
// 消费类动作（debit/refund/reserve/release）走 creditAudit 控制台日志 + generations 表追溯，
// 但 admin 调积分此前无持久记录，这里补上以便回答「积分从哪来 / 谁操作的」。
function persistCreditAuditSqlite(db: SqlDatabase, entry: AdminCreditAuditEntry) {
  db.run(
    `INSERT INTO credit_audit_log
      (action, operator_user_id, operator_username, target_user_id, target_username, amount, bucket, before_total, after_total, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      entry.action,
      entry.operatorUserId,
      entry.operatorUsername,
      entry.targetUserId,
      entry.targetUsername,
      Math.max(0, Math.floor(entry.amount)),
      entry.bucket || 'general',
      Math.max(0, Math.floor(entry.beforeTotal)),
      Math.max(0, Math.floor(entry.afterTotal)),
      entry.detail || '',
      nowIso(),
    ],
  );
}

function adminOperatorIdentity(req: Request) {
  return {
    operatorUserId: String(req.authUser?.userId || ''),
    operatorUsername: String(req.authUser?.username || ''),
  };
}

async function debitUserCredits(userId: string, bucket: CreditBucket, amount: number) {
  return withUserCreditMutationLock(async () => {
    if (USE_SUPABASE) {
      const db = await getSupabaseDb();
      const current = await getUserCreditDetailsUnlocked(userId);
      const charged = debitCreditBalances(current.creditBalances, bucket, amount);
      await db.incrementUsedCredits(userId, totalCreditBalance(charged.debit));
      await db.setSetting(userCreditPoolsSettingKey(userId), JSON.stringify(charged.balances));
      const summary = await db.getUserCredits(userId);
      creditAudit('debit', userId, '', bucket, amount, { remainingCredits: summary.remainingCredits, supabase: true });
      return { ...summary, remainingCredits: totalCreditBalance(charged.balances), creditBalances: charged.balances, debit: charged.debit };
    }
    const result = await withWriteDb((db) => {
      ensureSchema(db);
      const current = getUserCreditDetailsSqlite(db, userId);
      const charged = debitCreditBalances(current.creditBalances, bucket, amount);
      incrementUserUsedCredits(db, userId, totalCreditBalance(charged.debit));
      setSetting(db, userCreditPoolsSettingKey(userId), JSON.stringify(charged.balances));
      const summary = getUserCredits(db, userId);
      creditAudit('debit', userId, '', bucket, amount, { remainingCredits: summary.remainingCredits, supabase: false });
      return { ...summary, remainingCredits: totalCreditBalance(charged.balances), creditBalances: charged.balances, debit: charged.debit };
    });
    return result;
  });
}

async function refundUserCredits(userId: string, debit: CreditDebit) {
  return withUserCreditMutationLock(async () => {
    const refundAmount = totalCreditBalance(normalizeCreditBalances(debit));
    if (USE_SUPABASE) {
      const db = await getSupabaseDb();
      const current = await getUserCreditDetailsUnlocked(userId);
      const balances = refundCreditBalances(current.creditBalances, debit);
      await db.incrementUsedCredits(userId, -Math.min(current.usedCredits, refundAmount));
      await db.setSetting(userCreditPoolsSettingKey(userId), JSON.stringify(balances));
      creditAudit('refund', userId, '', 'general', refundAmount, { debit, supabase: true, remainingCredits: totalCreditBalance(balances) });
      return { ...(await db.getUserCredits(userId)), remainingCredits: totalCreditBalance(balances), creditBalances: balances };
    }
    const result = await withWriteDb((db) => {
      ensureSchema(db);
      const current = getUserCreditDetailsSqlite(db, userId);
      const balances = refundCreditBalances(current.creditBalances, debit);
      db.run('UPDATE user_credits SET used_credits = MAX(0, used_credits - ?), updated_at = ? WHERE user_id = ?', [
        Math.min(current.usedCredits, refundAmount),
        nowIso(),
        userId,
      ]);
      setSetting(db, userCreditPoolsSettingKey(userId), JSON.stringify(balances));
      return { ...getUserCredits(db, userId), remainingCredits: totalCreditBalance(balances), creditBalances: balances };
    });
    return result;
  });
}

async function refundUserCreditsWithRetry(userId: string, debit: CreditDebit) {
  let lastError: unknown;
  const delaysMs = [0, 1_000, 3_000, 8_000, 15_000];
  for (let attempt = 0; attempt < delaysMs.length; attempt += 1) {
    try {
      if (delaysMs[attempt] > 0) await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]));
      return await refundUserCredits(userId, debit);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Credit refund failed');
}

async function rechargeUserCreditPools(userId: string, additions: CreditBalances) {
  return withUserCreditMutationLock(async () => {
    const normalized = normalizeCreditBalances(additions);
    const added = totalCreditBalance(normalized);
    if (USE_SUPABASE) {
      const db = await getSupabaseDb();
      const current = await getUserCreditDetailsUnlocked(userId);
      const balances = {
        gpt: current.creditBalances.gpt + normalized.gpt,
        banana: current.creditBalances.banana + normalized.banana,
        general: current.creditBalances.general + normalized.general,
      };
      await db.setUserTotalCredits(userId, current.totalCredits + added);
      await db.setSetting(userCreditPoolsSettingKey(userId), JSON.stringify(balances));
      return { ...(await db.getUserCredits(userId)), remainingCredits: totalCreditBalance(balances), creditBalances: balances };
    }
    const result = await withWriteDb((db) => {
      ensureSchema(db);
      const current = getUserCreditDetailsSqlite(db, userId);
      const balances = {
        gpt: current.creditBalances.gpt + normalized.gpt,
        banana: current.creditBalances.banana + normalized.banana,
        general: current.creditBalances.general + normalized.general,
      };
      setUserTotalCredits(db, userId, current.totalCredits + added);
      setSetting(db, userCreditPoolsSettingKey(userId), JSON.stringify(balances));
      return { ...getUserCredits(db, userId), remainingCredits: totalCreditBalance(balances), creditBalances: balances };
    });
    return result;
  });
}

function isInviteManagedUser(db: SqlDatabase, userId: string) {
  if (normalizeString(userId).startsWith('invite-')) return true;

  const creditOwner = getOne<Record<string, unknown>>(db, 'SELECT username FROM user_credits WHERE user_id = ?', [userId]);
  return normalizeString(creditOwner?.username).startsWith('invite-');
}

function ensureUserCredits(db: SqlDatabase, userId: string, username: string, totalCredits = 0) {
  const existing = getOne<Record<string, unknown>>(db, 'SELECT user_id FROM user_credits WHERE user_id = ?', [userId]);
  if (existing) {
    db.run('UPDATE user_credits SET username = ?, updated_at = ? WHERE user_id = ?', [username, nowIso(), userId]);
    return;
  }

  db.run(
    'INSERT INTO user_credits (user_id, username, total_credits, used_credits, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
    [userId, username, totalCredits, nowIso(), nowIso()],
  );
}

function setUserTotalCredits(db: SqlDatabase, userId: string, totalCredits: number) {
  db.run('UPDATE user_credits SET total_credits = ?, updated_at = ? WHERE user_id = ?', [
    Math.max(0, Math.floor(totalCredits)),
    nowIso(),
    userId,
  ]);
}

function incrementUserUsedCredits(db: SqlDatabase, userId: string, amount: number) {
  db.run('UPDATE user_credits SET used_credits = used_credits + ?, updated_at = ? WHERE user_id = ?', [
    Math.max(0, Math.floor(amount)),
    nowIso(),
    userId,
  ]);
}

function adjustUserTotalCredits(db: SqlDatabase, userId: string, delta: number) {
  const credits = getUserCredits(db, userId);
  setUserTotalCredits(db, userId, credits.totalCredits + delta);
}

function getAdminCreditOwner(db: SqlDatabase) {
  return getOne<{ user_id: string }>(
    db,
    "SELECT user_id FROM user_credits WHERE username = 'admin' ORDER BY created_at ASC LIMIT 1",
  );
}

function adjustAdminTotalCredits(db: SqlDatabase, delta: number) {
  const current = getAdminCreditSummary(db);
  const totalCredits = Math.max(current.usedCredits, current.totalCredits + Math.floor(delta));
  setSetting(db, ADMIN_CREDIT_POOL_SETTING_KEY, JSON.stringify({
    totalCredits,
    usedCredits: current.usedCredits,
    remainingCredits: Math.max(0, totalCredits - current.usedCredits),
  }));
}

function syncInviteCodeBalanceForUser(db: SqlDatabase, userId: string) {
  const invite = getOne<Record<string, unknown>>(
    db,
    `
      SELECT code, credits, low_balance_since
      FROM invite_codes
      WHERE redeemed_by = ?
      ORDER BY datetime(redeemed_at) DESC, datetime(created_at) DESC
      LIMIT 1
    `,
    [userId],
  );
  if (!invite?.code) return;

  if (!isInviteManagedUser(db, userId)) {
    if (invite.low_balance_since) {
      db.run('UPDATE invite_codes SET low_balance_since = NULL WHERE code = ?', [String(invite.code)]);
    }
    return;
  }

  const credits = getUserCredits(db, userId);
  const remainingCredits = credits.remainingCredits;
  const currentCredits = Number(invite.credits || 0);
  const existingLowBalanceSince = invite.low_balance_since ? String(invite.low_balance_since) : '';
  const nextLowBalanceSince =
    remainingCredits > 0 && remainingCredits < INVITE_RECLAIM_THRESHOLD
      ? existingLowBalanceSince || nowIso()
      : null;

  if (currentCredits === remainingCredits && String(invite.low_balance_since || '') === String(nextLowBalanceSince || '')) {
    return;
  }

  db.run('UPDATE invite_codes SET credits = ?, low_balance_since = ? WHERE code = ?', [
    remainingCredits,
    nextLowBalanceSince,
    String(invite.code),
  ]);
}

function syncRedeemedInviteCodeBalances(db: SqlDatabase) {
  const redeemedUsers = runQuery<Record<string, unknown>>(
    db,
    'SELECT DISTINCT redeemed_by FROM invite_codes WHERE redeemed_by IS NOT NULL AND redeemed_by != \'\'',
  );

  for (const row of redeemedUsers) {
    const userId = String(row.redeemed_by || '');
    if (userId) {
      syncInviteCodeBalanceForUser(db, userId);
    }
  }
}

function reclaimLowBalanceInviteCodes(db: SqlDatabase) {
  ensureSchema(db);
  const invites = runQuery<Record<string, unknown>>(
    db,
    `
      SELECT code, credits, redeemed_by, low_balance_since
      FROM invite_codes
      WHERE credits > 0 AND low_balance_since IS NOT NULL
    `,
  );

  for (const invite of invites) {
    const lowBalanceSince = String(invite.low_balance_since || '');
    if (!lowBalanceSince) continue;

    const reclaimAt = new Date(addDaysIso(lowBalanceSince, INVITE_RECLAIM_DAYS));
    if (Number.isNaN(reclaimAt.getTime()) || reclaimAt.getTime() > Date.now()) {
      continue;
    }

    const creditsToReturn = Number(invite.credits || 0);
    if (creditsToReturn <= 0) continue;

    // 已按需求停用“邀请码余额耗尽后自动处理用户和邀请码记录”的逻辑。
    // 如需恢复自动回收，请取消下面这段代码的注释。
    /*
    const redeemedBy = invite.redeemed_by ? String(invite.redeemed_by) : '';
    if (redeemedBy) {
      if (!isInviteManagedUser(db, redeemedBy)) {
        db.run('UPDATE invite_codes SET low_balance_since = NULL WHERE code = ?', [String(invite.code)]);
        continue;
      }

      const userCredits = getUserCredits(db, redeemedBy);
      setUserTotalCredits(db, redeemedBy, userCredits.usedCredits);
    }

    db.run('UPDATE invite_codes SET credits = 0, low_balance_since = NULL WHERE code = ?', [String(invite.code)]);
    adjustAdminTotalCredits(db, creditsToReturn);
    */
  }
}

function purgeExpiredImageDataSqlite(db: SqlDatabase, retentionDays = IMAGE_RETENTION_DAYS) {
  ensureSchema(db);
  const cutoffIso = subtractDaysIso(retentionDays);
  const deletedImages = Number(
    getOne<{ total: number }>(
      db,
      'SELECT COUNT(*) AS total FROM images WHERE datetime(created_at) < datetime(?)',
      [cutoffIso],
    )?.total || 0,
  );

  // 生图明细（generations）与请求记录（generation_requests）按独立的长保留期清理，
  // 不再为了「累计统计」永久保留——累计排名（user_generation_stats）已移除。
  // 超期行直接删除，避免明细表与随之而来的每日加密快照无限增长。
  const historyCutoffIso = subtractDaysIso(GENERATION_HISTORY_RETENTION_DAYS);
  const deletedGenerations = Number(
    getOne<{ total: number }>(
      db,
      'SELECT COUNT(*) AS total FROM generations WHERE datetime(created_at) < datetime(?)',
      [historyCutoffIso],
    )?.total || 0,
  );
  const deletedGenerationRequests = Number(
    getOne<{ total: number }>(
      db,
      'SELECT COUNT(*) AS total FROM generation_requests WHERE datetime(created_at) < datetime(?)',
      [historyCutoffIso],
    )?.total || 0,
  );

  if (deletedImages > 0) {
    db.run('DELETE FROM images WHERE datetime(created_at) < datetime(?)', [cutoffIso]);
  }
  if (deletedGenerations > 0) {
    db.run('DELETE FROM generations WHERE datetime(created_at) < datetime(?)', [historyCutoffIso]);
  }
  if (deletedGenerationRequests > 0) {
    db.run('DELETE FROM generation_requests WHERE datetime(created_at) < datetime(?)', [historyCutoffIso]);
  }

  return {
    deletedGenerations,
    deletedImages,
    deletedGenerationRequests,
    cutoffIso,
  };
}

function backfillMissingGenerationsFromRequestsSqlite(db: SqlDatabase) {
  ensureSchema(db);
  const missing = Number(
    getOne<{ c: number }>(
      db,
      `SELECT COUNT(*) AS c FROM generation_requests r
       WHERE r.result_status = 'success'
         AND r.image_path != ''
         AND r.username != 'demo'
         AND NOT EXISTS (
           SELECT 1 FROM generations g WHERE g.user_id = r.user_id AND g.image_path = r.image_path
         )`,
    )?.c || 0,
  );
  if (missing === 0) return 0;

  db.run(
    `
      INSERT INTO generations (
        user_id, username, prompt, model_id, model_name, dimensions,
        image_size, image_path, credits_used, api_request_ms, reference_images, created_at
      )
      SELECT
        r.user_id, r.username, r.prompt, r.model_id, r.model_name, r.dimensions,
        r.image_size, r.image_path, r.credits_used, r.api_request_ms, r.reference_images, r.created_at
      FROM generation_requests r
      WHERE r.result_status = 'success'
        AND r.image_path != ''
        AND r.username != 'demo'
        AND NOT EXISTS (
          SELECT 1 FROM generations g WHERE g.user_id = r.user_id AND g.image_path = r.image_path
        )
    `,
  );
  return missing;
}

async function purgeExpiredReferenceFiles(retentionDays = IMAGE_RETENTION_DAYS) {
  if (IS_VERCEL) {
    return 0;
  }

  const cutoffTime = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const entries = await fs.readdir(REFERENCES_DIR, { withFileTypes: true }).catch(() => []);
  let deletedFiles = 0;

  for (const entry of entries) {
    if (!entry.isFile()) continue;

    const filePath = path.join(REFERENCES_DIR, entry.name);
    const stats = await fs.stat(filePath).catch(() => null);
    if (!stats || stats.mtimeMs >= cutoffTime) continue;

    await fs.unlink(filePath).catch(() => undefined);
    deletedFiles += 1;
  }

  return deletedFiles;
}

async function purgeExpiredGeneratedFiles(retentionDays = IMAGE_RETENTION_DAYS) {
  if (IS_VERCEL) {
    return 0;
  }

  const cutoffTime = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const entries = await fs.readdir(GENERATED_DIR, { withFileTypes: true }).catch(() => []);
  let deletedFiles = 0;

  for (const entry of entries) {
    if (!entry.isFile()) continue;

    const filePath = path.join(GENERATED_DIR, entry.name);
    const stats = await fs.stat(filePath).catch(() => null);
    if (!stats || stats.mtimeMs >= cutoffTime) continue;

    const thumbnailFile = path.join(THUMBNAILS_DIR, `${entry.name.replace(/\.[^.]+$/, '')}.webp`);
    if (!(await pathExists(thumbnailFile))) continue;

    await fs.unlink(filePath).catch(() => undefined);
    deletedFiles += 1;
  }

  return deletedFiles;
}

async function purgeExpiredThumbnailFiles(retentionDays = THUMBNAIL_RETENTION_DAYS) {
  if (IS_VERCEL) return 0;

  const cutoffTime = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const entries = await fs.readdir(THUMBNAILS_DIR, { withFileTypes: true }).catch(() => []);
  let deletedFiles = 0;

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const filePath = path.join(THUMBNAILS_DIR, entry.name);
    const stats = await fs.stat(filePath).catch(() => null);
    if (!stats || stats.mtimeMs >= cutoffTime) continue;
    await fs.unlink(filePath).catch(() => undefined);
    deletedFiles += 1;
  }

  return deletedFiles;
}

async function enforceDiskPressure(reason: string) {
  let usagePercent = await getDiskUsagePercent();
  let deletedEmergencyFiles = 0;

  if (usagePercent >= DISK_WARNING_PERCENT) {
    console.warn(
      `[disk-usage:${reason}] usage=${usagePercent.toFixed(1)}% warning=${DISK_WARNING_PERCENT}% emergency=${DISK_EMERGENCY_PERCENT}%`,
    );
  }
  if (usagePercent < DISK_EMERGENCY_PERCENT || IS_VERCEL) {
    return { diskUsagePercent: usagePercent, deletedEmergencyFiles };
  }

  const candidates = await Promise.all(
    (await fs.readdir(GENERATED_DIR, { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const filePath = path.join(GENERATED_DIR, entry.name);
        const stats = await fs.stat(filePath).catch(() => null);
        return stats ? { filePath, mtimeMs: stats.mtimeMs } : null;
      }),
  );

  for (const candidate of candidates.filter((item): item is { filePath: string; mtimeMs: number } => Boolean(item)).sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    await fs.unlink(candidate.filePath).catch(() => undefined);
    deletedEmergencyFiles += 1;
    usagePercent = await getDiskUsagePercent();
    if (usagePercent <= DISK_EMERGENCY_TARGET_PERCENT) break;
  }

  console.warn(
    `[disk-emergency:${reason}] deletedOriginals=${deletedEmergencyFiles} usage=${usagePercent.toFixed(1)}% target=${DISK_EMERGENCY_TARGET_PERCENT}%`,
  );
  return { diskUsagePercent: usagePercent, deletedEmergencyFiles };
}

async function runImageRetentionCleanup(reason: string, retentionDays = IMAGE_RETENTION_DAYS) {
  if (imageCleanupPromise) {
    return imageCleanupPromise;
  }

  imageCleanupPromise = (async () => {
    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        const result = await db.purgeExpiredImageData(retentionDays);
        const deletedReferenceFiles = await purgeExpiredReferenceFiles(1);
        const deletedGeneratedFiles = await purgeExpiredGeneratedFiles(ORIGINAL_IMAGE_RETENTION_DAYS);
        const deletedThumbnailFiles = await purgeExpiredThumbnailFiles(retentionDays);
        const diskPressure = await enforceDiskPressure(reason);
        if (result.deletedGenerations > 0 || result.deletedImages > 0 || deletedReferenceFiles > 0 || deletedGeneratedFiles > 0 || deletedThumbnailFiles > 0 || diskPressure.deletedEmergencyFiles > 0) {
          console.log(
            `[image-cleanup:${reason}] cutoff=${result.cutoffIso} generations=${result.deletedGenerations} images=${result.deletedImages} referenceFiles=${deletedReferenceFiles} generatedFiles=${deletedGeneratedFiles} thumbnailFiles=${deletedThumbnailFiles} emergencyOriginals=${diskPressure.deletedEmergencyFiles}`,
          );
        }
        return {
          ...result,
          deletedReferenceFiles,
          deletedGeneratedFiles,
          deletedThumbnailFiles,
          ...diskPressure,
        };
      }

      const result = await withWriteDb((db) => purgeExpiredImageDataSqlite(db, retentionDays));
      const deletedReferenceFiles = await purgeExpiredReferenceFiles(1);
      const deletedGeneratedFiles = await purgeExpiredGeneratedFiles(ORIGINAL_IMAGE_RETENTION_DAYS);
      const deletedThumbnailFiles = await purgeExpiredThumbnailFiles(retentionDays);
      const diskPressure = await enforceDiskPressure(reason);
      if (result.deletedGenerations > 0 || result.deletedGenerationRequests > 0 || result.deletedImages > 0 || deletedReferenceFiles > 0 || deletedGeneratedFiles > 0 || deletedThumbnailFiles > 0 || diskPressure.deletedEmergencyFiles > 0) {
        console.log(
          `[image-cleanup:${reason}] cutoff=${result.cutoffIso} generations=${result.deletedGenerations} generationRequests=${result.deletedGenerationRequests} images=${result.deletedImages} referenceFiles=${deletedReferenceFiles} generatedFiles=${deletedGeneratedFiles} thumbnailFiles=${deletedThumbnailFiles} emergencyOriginals=${diskPressure.deletedEmergencyFiles}`,
        );
      }
      return {
        ...result,
        deletedReferenceFiles,
        deletedGeneratedFiles,
        deletedThumbnailFiles,
        ...diskPressure,
      };
    } catch (error) {
      console.error(`[image-cleanup:${reason}] failed`, error);
      if (reason.startsWith('manual')) {
        throw error;
      }
      return {
        cutoffIso: subtractDaysIso(retentionDays),
        deletedGenerations: 0,
        deletedGenerationRequests: 0,
        deletedImages: 0,
        deletedReferenceFiles: 0,
        deletedGeneratedFiles: 0,
        deletedThumbnailFiles: 0,
        deletedEmergencyFiles: 0,
        diskUsagePercent: 0,
      };
    } finally {
      imageCleanupPromise = null;
    }
  })();

  return imageCleanupPromise;
}

async function ensureRuntimeSchema() {
  // bcrypt 哈希按事件循环分片执行，必须在事务外完成；进程每次启动只算一次，开销可忽略。
  const adminPasswordHash = await bcrypt.hash('admin654', 10);
  await withWriteDb((db) => {
    ensureSchema(db);

    const adminUsername = 'admin';
    let adminUser = getOne<{ id: number; username: string }>(db, 'SELECT id, username FROM users WHERE username = ?', [
      adminUsername,
    ]);

    if (!adminUser) {
      db.run('INSERT INTO users (username, password_hash, email, created_at) VALUES (?, ?, ?, ?)', [
        adminUsername,
        adminPasswordHash,
        'admin@example.com',
        nowIso(),
      ]);
      adminUser = { id: lastInsertId(db), username: adminUsername };
    }

    const adminUserId = resolveExternalUserId(db, adminUser.id, adminUsername);
    ensureUserCredits(db, adminUserId, adminUsername, 0);
    const adminCredits = getUserCredits(db, adminUserId);
    if (adminCredits.totalCredits === 0 && adminCredits.usedCredits === 0) {
      const outstandingInviteCredits = Number(
        getOne<{ credits: number }>(db, 'SELECT COALESCE(SUM(credits), 0) AS credits FROM invite_codes')?.credits || 0,
      );
      setUserTotalCredits(db, adminUserId, Math.max(0, ADMIN_INITIAL_CREDITS - outstandingInviteCredits));
    }
    migrateLegacyApiCreditsSqlite(db);
    syncRedeemedInviteCodeBalances(db);
    reclaimLowBalanceInviteCodes(db);

    // 历史记录回填：把 generation_requests 中成功、但被旧保留策略误删的记录补回 generations，
    // 使「后台累计成功张数」与「用户历史记录」保持一致（幂等，按 user_id + image_path 去重）。
    try {
      const restored = backfillMissingGenerationsFromRequestsSqlite(db);
      if (restored > 0) {
        console.log(`[history-backfill] restored ${restored} missing generation record(s)`);
      }
    } catch (error) {
      console.warn('[history-backfill] failed', error);
    }
  });
}

// 纯同步函数：写事务内禁止出现真正的异步等待（其它操作会趁隙串入未提交的事务）。
function resolveExternalUserId(db: SqlDatabase, legacyUserId: number, username: string) {
  const existing = getOne<{ supabase_user_id: string }>(
    db,
    'SELECT supabase_user_id FROM user_migrations WHERE legacy_user_id = ?',
    [legacyUserId],
  );

  if (existing?.supabase_user_id) {
    return existing.supabase_user_id;
  }

  const externalUserId = crypto.randomUUID();
  db.run(
    'INSERT INTO user_migrations (legacy_user_id, supabase_user_id, username, migrated_at) VALUES (?, ?, ?, ?)',
    [legacyUserId, externalUserId, username, nowIso()],
  );
  return externalUserId;
}

// 鈹€鈹€鈹€ 鑾峰彇鐢ㄦ埛绉垎锛堢粺涓€鎺ュ彛锛?鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

async function getPublicUser(user: AuthUser) {
  const credits = await getUserCreditDetails(user.userId);

  return {
    ...toPublicUser(user),
    creditsRemaining: credits.remainingCredits,
    creditBalances: credits.creditBalances,
  };
}

// 鈹€鈹€鈹€ Visionary API 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

function stringifyApiErrorValue(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (!value || typeof value !== 'object') return '';

  const record = value as Record<string, unknown>;
  return (
    stringifyApiErrorValue(record.message) ||
    stringifyApiErrorValue(record.error) ||
    stringifyApiErrorValue(record.detail) ||
    stringifyApiErrorValue(record.failure_reason) ||
    stringifyApiErrorValue(record.reason)
  );
}

function sanitizeExternalErrorMessage(value: string, fallback = '图像服务返回异常，请稍后重试') {
  const normalized = normalizeString(value)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
  const raw = normalizeString(value);
  const lower = `${raw} ${normalized}`.toLowerCase();

  // Never expose implementation details returned by an upstream provider (for
  // example Prisma/PostgreSQL shutdown messages) to end users. These errors
  // are transient provider failures and do not indicate a problem with the
  // user's API key or credits.
  if (
    lower.includes('prisma.') ||
    lower.includes('error querying the database') ||
    lower.includes('database system is shutting down') ||
    lower.includes('database connection') ||
    lower.includes('connection terminated unexpectedly')
  ) {
    return '图像服务暂时不可用，请稍后重试';
  }

  // 上游把整段 JSON 错误报文塞进来时（如 `... 422 {"error":{"message":"当前提示词暂时无法生成，
  // 请更换提示词后重试"}} (HTTP 502)`），只展示其中的 message，不展示外层包装。
  const embedded = extractUpstreamErrorMessage(value);
  if (embedded) return embedded;

  if (
    lower.includes('502 bad gateway') ||
    lower.includes('503 service unavailable') ||
    lower.includes('504 gateway time-out') ||
    lower.includes('504 gateway timeout')
  ) {
    return '当前模型太拥挤了，请稍后重试或试试其他模型';
  }
  if (/<\/?[a-z][\s\S]*>/i.test(raw)) {
    return normalized && normalized.length <= 180 ? normalized : fallback;
  }

  // 透传真实错误前清洗渠道/供应商/模型等内部标识；清洗后无有效信息则用兜底文案。
  const display = sanitizeUpstreamErrorForDisplay(value);
  return display || fallback;
}

function getVisionaryErrorMessage(payload: unknown, fallback: string) {
  const message = stringifyApiErrorValue(payload);
  if (message) return sanitizeExternalErrorMessage(message, fallback);
  return sanitizeExternalErrorMessage(fallback, '图像服务返回异常，请稍后重试');
}

async function parseVisionaryJsonResponse<T>(response: globalThis.Response, fallback: string): Promise<T> {
  const responseText = await response.text().catch(() => '');
  let payload: T | null = null;
  if (responseText) {
    try {
      payload = JSON.parse(responseText) as T;
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    const error = new Error(
      getVisionaryErrorMessage(payload || responseText, `${fallback} (${response.status})`),
    ) as Error & { safeToFallback: boolean; status: number };
    error.safeToFallback = true;
    error.status = response.status;
    throw error;
  }

  if (!payload) {
    const error = new Error(`${fallback}: 图像服务返回了非 JSON 响应，请稍后重试`) as Error & {
      safeToFallback: boolean;
    };
    error.safeToFallback = false;
    throw error;
  }

  return payload;
}

function getPublicApiErrorStatus(message: string) {
  if (/invalid|无效|停用|revoked/i.test(message)) return 401;
  if (/积分不足|额度不足|余额不足|credits?.*(not enough|insufficient)|insufficient/i.test(message)) return 402;
  if (/queue capacity|queue is full|队列已满/i.test(message)) return 429;
  return 500;
}

function getNetworkErrorCode(error: unknown) {
  if (!error || typeof error !== 'object') return '';
  const cause = (error as { cause?: unknown }).cause;
  if (cause && typeof cause === 'object') {
    return normalizeString((cause as { code?: unknown }).code);
  }
  return normalizeString((error as { code?: unknown }).code);
}

function isRetryableConnectError(error: unknown) {
  return [
    'UND_ERR_CONNECT_TIMEOUT',
    'EAI_AGAIN',
    'ENETUNREACH',
    'EHOSTUNREACH',
    'ECONNREFUSED',
  ].includes(getNetworkErrorCode(error));
}

async function fetchVisionaryWithConnectRetry(url: string, init: RequestInit) {
  const maxAttempts = 3;
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fetch(url, init);
    } catch (error) {
      lastError = error;
      if (!isRetryableConnectError(error) || attempt >= maxAttempts) break;
      console.warn(
        `[visionary] connect failed (${getNetworkErrorCode(error)}), retry ${attempt + 1}/${maxAttempts}`,
      );
      await new Promise((resolve) => setTimeout(resolve, attempt * 600));
    }
  }

  if (isRetryableConnectError(lastError)) {
    throw new Error('图像服务连接超时，已自动重试，请稍后再试');
  }
  throw lastError;
}

async function callVisionaryGeneration({
  prompt,
  modelId,
  ratio,
  imageSize,
  quality,
  optimizeChineseText,
  images,
}: {
  prompt: string;
  modelId: string;
  ratio: string;
  imageSize: string;
  quality: string;
  optimizeChineseText: boolean;
  images: string[];
}) {
  if (modelId === 'Nano_Banana_Pro' && imageSize === '1K') {
    const apiKey = VISIONARY_NANO_LITE_API_KEY || VISIONARY_BANANA_PRO_API_KEY || VISIONARY_FALLBACK_API_KEY;
    if (!apiKey) {
      const error = new Error('香蕉生图渠道暂时不可用') as Error & { safeToFallback: boolean };
      error.safeToFallback = true;
      throw error;
    }
    return generateVisionaryNanoLite(
      { prompt, ratio, images },
      { baseUrl: VISIONARY_API_BASE_URL, apiKey },
    );
  }

  const task = await callVisionaryAsyncGeneration({
    prompt,
    modelId,
    ratio,
    imageSize,
    quality,
    optimizeChineseText,
    images,
  });
  const taskId = normalizeString(task.id || task.taskId);
  if (!taskId) {
    const error = new Error('Image provider returned no task id') as Error & { safeToFallback: boolean };
    error.safeToFallback = false;
    throw error;
  }

  const payload = task.status === 'succeeded'
    ? task
    : await pollVisionaryAsyncUntilComplete(taskId, modelId, imageSize);
  const imageUrl =
    payload.results?.find((item) => item.url || item.content)?.url ||
    payload.results?.[0]?.content;
  if (!imageUrl) {
    const error = new Error(`Image provider returned no image URL, task id: ${taskId}`) as Error & {
      safeToFallback: boolean;
    };
    error.safeToFallback = false;
    throw error;
  }

  return imageUrl;
}

// 鈹€鈹€鈹€ Visionary 寮傛鎺ュ彛璋冪敤 鈹€鈹€鈹€

let imageProviderRouter: ReturnType<typeof createImageProviderRouter> | null = null;
let providerMetrics: ReturnType<typeof createProviderMetrics> | null = null;
let providerRiskMonitor: ReturnType<typeof createProviderRiskMonitor> | null = null;
let providerRouting: ReturnType<typeof createProviderRouting> | null = null;
const imageChannelFailover = createImageChannelFailover({
  cooldownMs: IMAGE_CHANNEL_RETRY_COOLDOWN_MS,
});

function imageAttemptConfiguration(input: ImageGenerationInput) {
  return `${input.imageSize || 'STANDARD'} / ${input.quality || 'default'} / ${input.ratio || '1:1'}`;
}

function safeToTryNextProvider(error: unknown) {
  return Boolean(error && typeof error === 'object' && (error as { safeToFallback?: unknown }).safeToFallback);
}

function imageErrorText(error: unknown) {
  return error instanceof Error ? error.message : String(error || 'Unknown image provider error');
}

// 与 image-provider-router 里的 errorCauseText 同理：undici 网络失败统一抛
// "fetch failed"，真实 code/message 在 error.cause（ECONNRESET 等）。合并 status + cause
// 后写入 generation_requests.error_detail，admin 后台才能看到根因而不是两个模糊字。
function imageErrorDetail(error: unknown) {
  const message = imageErrorText(error);
  const cause = error && typeof error === 'object' ? (error as { cause?: unknown }).cause : undefined;
  const status = Number((error as { status?: unknown } | null)?.status);
  const parts: string[] = [];
  if (Number.isFinite(status) && status > 0) parts.push(`HTTP ${status}`);
  let causeText = '';
  if (cause instanceof Error) {
    const code = (cause as { code?: string }).code;
    causeText = code ? `${code}: ${cause.message}` : cause.message;
  } else if (cause && typeof cause === 'object') {
    const record = cause as Partial<Record<'code' | 'message', string>>;
    if (record.code || record.message) causeText = `${record.code || ''} ${record.message || ''}`.trim();
  } else if (cause != null) {
    causeText = String(cause);
  }
  if (causeText) parts.push(causeText);
  const suffix = parts.join('; ');
  if (!suffix || message.toLowerCase().includes(suffix.toLowerCase())) return message;
  return `${message} (${suffix})`;
}

async function recordImageChannelAttempt({
  traceId,
  input,
  provider,
  sourceModel,
  startedAt,
  success,
  error,
}: {
  traceId: string;
  input: ImageGenerationInput;
  provider: string;
  sourceModel: string;
  startedAt: number;
  success: boolean;
  error?: unknown;
}) {
  const attempt = {
    traceId,
    modelId: input.modelId,
    provider,
    configuration: imageAttemptConfiguration(input),
    durationMs: Math.max(0, Date.now() - startedAt),
    success,
    failureReason: success ? undefined : safeToTryNextProvider(error) ? 'explicit_failure' : 'uncertain',
    errorMessage: success ? undefined : imageErrorDetail(error),
    sourceModel,
    prompt: input.prompt,
    requestContext: input.requestContext,
  };
  const requestId = await tryRecordGenerationRequest(attempt);
  if (success && requestId && input.requestContext) input.requestContext.successfulRequestId = requestId;
  // 「不确定」的尝试同样落了一行诊断记录；记下它的 id，后台对账迟到成功/失败时可翻转该行。
  if (!success && requestId && input.requestContext && isIndeterminateGenerationError(error)) {
    input.requestContext.indeterminateRequestId = requestId;
  }
  await tryRecordProviderDiagnostics({
    traceId: attempt.traceId,
    modelId: attempt.modelId,
    provider: attempt.provider,
    configuration: attempt.configuration,
    durationMs: attempt.durationMs,
    success: attempt.success,
    failureReason: attempt.failureReason,
    errorMessage: attempt.errorMessage,
    sourceModel: attempt.sourceModel,
    prompt: attempt.prompt,
    requestContext: attempt.requestContext,
  });
}

type ProviderDiagnosticAttempt = {
  traceId: string;
  modelId: string;
  provider: string;
  configuration: string;
  durationMs: number;
  success: boolean;
  failureReason?: string;
  errorMessage?: string;
  sourceModel: string;
  prompt: string;
  requestContext?: { userId: string; username: string; creditsUsed: number };
};

async function tryRecordProviderDiagnostics(attempt: ProviderDiagnosticAttempt) {
  const tasks: Promise<unknown>[] = [];
  if (providerMetrics) tasks.push(providerMetrics.record(attempt));
  if (providerRiskMonitor) tasks.push(providerRiskMonitor.record(attempt));
  await Promise.all(tasks.map((task) => task.catch((error) => {
    console.warn('[provider-diagnostics] failed to persist attempt:', error);
  })));
}

// 视频上游调用（Uselg 渠道）也写入 providerMetrics，使看板「今日模型与接口调用」能一并统计视频。
async function recordVideoProviderMetric(attempt: {
  modelId: VideoModelId;
  resolution: VideoResolution;
  seconds: number;
  durationMs: number;
  success: boolean;
}) {
  if (!providerMetrics) return;
  try {
    await providerMetrics.record({
      modelId: attempt.modelId,
      provider: 'Uselg',
      configuration: `${attempt.resolution}/${attempt.seconds}s/video`,
      durationMs: attempt.durationMs,
      success: attempt.success,
    });
  } catch (error) {
    console.warn('[provider-metrics] failed to record video attempt:', error);
  }
}

async function callMeasuredImageChannel(
  input: ImageGenerationInput,
  traceId: string,
  provider: string,
  sourceModel: string,
  call: () => Promise<string>,
) {
  const startedAt = Date.now();
  try {
    const source = await call();
    await recordImageChannelAttempt({ traceId, input, provider, sourceModel, startedAt, success: true });
    return source;
  } catch (error) {
    await recordImageChannelAttempt({ traceId, input, provider, sourceModel, startedAt, success: false, error });
    throw error;
  }
}

// GPT-image-2 与 GPT-image-2.5-* 同属 gpt-image 系列，共享 image2Routes 渠道分发。
function isGptImage2Family(modelId: string) {
  return modelId === 'gpt-image-2'
    || modelId === 'GPT-image-2.5-Flare'
    || modelId === 'GPT-image-2.5-Sunburst'
    || modelId === 'GPT-image-2.6-Flare'
    || modelId === 'GPT-image-2.6-Sunburst'
    || modelId === 'gpt-image-2-adobe';
}

// 把 image2Routes 里的渠道映射到 junliai 上游模型名。
// GPT-image-2：junliai-economy → gpt-image-2（1K 标准），junliai-firefly → firefly-gpt-image-2（2K/4K），
//              junliai-cf → gpt-image-2-cf（超分放大，1K/2K/4K）。
// GPT-image-2.5-*：junliai-economy → gpt-image-2.5-{flare|sunburst}（仅 1K），
//                 junliai-firefly → gpt-image-2.5-{flare|sunburst}-firefly（仅 2K/4K），
//                 junliai-cf → gpt-image-2.5-{flare|sunburst}-cf（超分放大，1K/2K/4K）。
// GPT-image-2.6-*：junliai-economy → gpt-image-2.6-{flare|sunburst}（仅 1K），
//                 junliai-firefly → gpt-image-2.6-{flare|sunburst}-firefly（仅 2K/4K），
//                 junliai-cf → gpt-image-2.6-{flare|sunburst}-cf（超分放大，1K/2K/4K）。
function resolveJunliaiUpstreamModel(channelId: string, modelId: string, imageSize: string) {
  if (modelId === 'GPT-image-2.6-Flare' || modelId === 'GPT-image-2.6-Sunburst') {
    const variant = modelId === 'GPT-image-2.6-Flare' ? 'flare' : 'sunburst';
    if (channelId === 'junliai-economy') {
      return imageSize === '1K' ? `gpt-image-2.6-${variant}` : '';
    }
    if (channelId === 'junliai-firefly') {
      return imageSize === '2K' || imageSize === '4K' ? `gpt-image-2.6-${variant}-firefly` : '';
    }
    if (channelId === 'junliai-cf') {
      return `gpt-image-2.6-${variant}-cf`;
    }
    return '';
  }
  if (modelId === 'GPT-image-2.5-Flare' || modelId === 'GPT-image-2.5-Sunburst') {
    const variant = modelId === 'GPT-image-2.5-Flare' ? 'flare' : 'sunburst';
    if (channelId === 'junliai-economy') {
      return imageSize === '1K' ? `gpt-image-2.5-${variant}` : '';
    }
    if (channelId === 'junliai-gpt-image-25') {
      return imageSize === '1K' ? 'gpt-image-2.5' : '';
    }
    if (channelId === 'junliai-firefly') {
      return imageSize === '2K' || imageSize === '4K' ? `gpt-image-2.5-${variant}-firefly` : '';
    }
    if (channelId === 'junliai-cf') {
      return `gpt-image-2.5-${variant}-cf`;
    }
    return '';
  }
  if (channelId === 'junliai-economy') return JUNLIAI_GPT_IMAGE_2_STANDARD_MODEL;
  if (channelId === 'junliai-firefly') return JUNLIAI_MODEL;
  if (channelId === 'junliai-cf') return 'gpt-image-2-cf';
  return '';
}

async function callConfiguredImageChannel(
  input: ImageGenerationInput,
  channelId: string,
  traceId: string,
) {
  // Banana 2.1：单一上游，走 Gemini 原生 generateContent（与 uselg/Flux 文档契约一致）。
  if (input.modelId === 'Nano_Banana_2_1' && channelId === BANANA_21_CHANNEL_ID) {
    if (!BANANA_21_API_KEY) {
      const error = new Error('Banana 2.1 upstream key is not configured') as Error & { safeToFallback: boolean };
      error.safeToFallback = false;
      throw error;
    }
    return callMeasuredImageChannel(
      input,
      traceId,
      `Flux · ${BANANA_21_MODEL}`,
      BANANA_21_MODEL,
      async () => {
        const generated = await generateFluxBanana(
          {
            prompt: input.prompt,
            ratio: input.ratio,
            imageSize: input.imageSize,
            images: input.images,
            inlineImages: input.inlineImages,
            model: BANANA_21_MODEL,
          },
          {
            baseUrl: BANANA_21_API_BASE_URL,
            apiKey: BANANA_21_API_KEY,
            maxConcurrent: FLUX_BANANA_MAX_CONCURRENCY,
            timeoutMs: BANANA_21_TIMEOUT_MS,
          },
        );
        return generated.source;
      },
    );
  }
  // Banana 3：与 2.1 同为单一上游，走 Gemini 原生 generateContent，不做渠道回落。
  if (input.modelId === 'Nano_Banana_3' && channelId === BANANA_3_CHANNEL_ID) {
    if (!BANANA_3_API_KEY) {
      const error = new Error('Banana 3 upstream key is not configured') as Error & { safeToFallback: boolean };
      error.safeToFallback = false;
      throw error;
    }
    return callMeasuredImageChannel(
      input,
      traceId,
      `Flux · ${BANANA_3_MODEL}`,
      BANANA_3_MODEL,
      async () => {
        const generated = await generateFluxBanana(
          {
            prompt: input.prompt,
            ratio: input.ratio,
            imageSize: input.imageSize,
            images: input.images,
            inlineImages: input.inlineImages,
            model: BANANA_3_MODEL,
            // banana-3 官方要求 TEXT+IMAGE（而非仅 IMAGE），见「客户指令指南」。
            responseModalities: ['TEXT', 'IMAGE'],
            // 参考图标记为 BASE_IMAGE（原图）；蒙版场景由后续功能单独传 MASK。
            referenceType: 'BASE_IMAGE',
            background: input.background,
            task: input.task,
            mask: input.mask,
          },
          {
            baseUrl: BANANA_3_API_BASE_URL,
            apiKey: BANANA_3_API_KEY,
            maxConcurrent: FLUX_BANANA_MAX_CONCURRENCY,
            timeoutMs: BANANA_3_TIMEOUT_MS,
          },
        );
        // 回传上游实际返回张数，供拆图层（background=AUTO）按张计费结算。
        if (input.requestContext) input.requestContext.generatedImageCount = generated.imageCount;
        return generated.source;
      },
    );
  }
  if (input.modelId === 'Nano_Banana_Pro') {
    if (channelId === 'schat-nano-banana-2') {
      return callMeasuredImageChannel(
        input,
        traceId,
        'Schat · Nano Banana 2',
        SCHAT_NANO_BANANA_2_MODEL,
        () => generateSchatImage(input, {
          baseUrl: SCHAT_BASE_URL,
          apiKey: SCHAT_API_KEY,
          model: SCHAT_NANO_BANANA_2_MODEL,
          timeoutMs: SCHAT_TIMEOUT_MS,
        }),
      );
    }
    if (channelId === 'flux' || channelId === 'flux-flash') {
      if (!FLUX_BANANA_API_KEY) {
        const error = new Error('Flux banana key is not configured') as Error & { safeToFallback: boolean };
        error.safeToFallback = true;
        throw error;
      }
      const startedAt = Date.now();
      try {
        const fluxInput = channelId === 'flux-flash'
          ? { ...input, model: FLUX_BANANA_FLASH_MODEL }
          : input;
        const fluxRequest = {
          ...fluxInput,
          inlineImages: input.inlineImages,
        };
        const selected = await generateFluxBanana(fluxRequest, {
          baseUrl: FLUX_BANANA_API_BASE_URL,
          apiKey: FLUX_BANANA_API_KEY,
          maxConcurrent: FLUX_BANANA_MAX_CONCURRENCY,
          timeoutMs: FLUX_BANANA_TIMEOUT_MS,
        });
        const diagnosticWrite = recordImageChannelAttempt({
          traceId,
          input,
          provider: `Flux · ${selected.model}`,
          sourceModel: selected.model,
          startedAt,
          success: true,
        });
        if (input.requestContext) input.requestContext.diagnosticWrite = diagnosticWrite;
        return selected.source;
      } catch (error) {
        const fallbackModel = channelId === 'flux-flash'
          ? FLUX_BANANA_FLASH_MODEL
          : selectFluxBananaModel(input.imageSize);
        const diagnosticWrite = recordImageChannelAttempt({
          traceId,
          input,
          provider: `Flux · ${fallbackModel}`,
          sourceModel: (error as { sourceModel?: string })?.sourceModel || fallbackModel,
          startedAt,
          success: false,
          error,
        });
        if (input.requestContext) input.requestContext.diagnosticWrite = diagnosticWrite;
        throw error;
      }
    }
    if (channelId === 'visionary') {
      const sourceModel = input.imageSize === '1K' ? 'nano-banana-2-lite' : 'nano-banana-pro';
      return callMeasuredImageChannel(
        input,
        traceId,
        'Visionary',
        sourceModel,
        () => callVisionaryGeneration(input),
      );
    }
    if (channelId === 'junliai' && imageProviderRouter) {
      return imageProviderRouter.generate({
        ...input,
        providerRouting: 'junliai_only',
        upstreamModelOverride: 'nano-banana-pro',
        traceId,
      });
    }
    if (channelId === 'junliai-nano-banana-2' && imageProviderRouter) {
      return imageProviderRouter.generate({
        ...input,
        providerRouting: 'junliai_only',
        upstreamModelOverride: 'nano-banana-2',
        traceId,
      });
    }
  }

  if (isGptImage2Family(input.modelId)) {
    if (channelId === 'schat-gpt-image-2' && input.modelId === 'gpt-image-2') {
      return callMeasuredImageChannel(
        input,
        traceId,
        'Schat · GPT Image 2',
        SCHAT_GPT_IMAGE_2_MODEL,
        () => generateSchatImage(input, {
          baseUrl: SCHAT_BASE_URL,
          apiKey: SCHAT_API_KEY,
          model: SCHAT_GPT_IMAGE_2_MODEL,
          timeoutMs: SCHAT_TIMEOUT_MS,
        }),
      );
    }
    if (channelId === 'visionary') {
      return callMeasuredImageChannel(
        input,
        traceId,
        'Visionary',
        'gpt-image-2',
        () => callVisionaryGeneration(input),
      );
    }
    if (channelId === 'uselg') {
      return callMeasuredImageChannel(
        input,
        traceId,
        'Uselg · Flux',
        USSELG_MODEL,
        () => generateSchatImage(input, {
          baseUrl: USSELG_BASE_URL,
          apiKey: selectUselgApiKey(input.imageSize),
          model: USSELG_MODEL,
          // Avoid the provider's short-lived image URL. Inline output is
          // transferred directly into our durable storage pipeline.
          responseFormat: 'b64_json',
          timeoutMs: USSELG_TIMEOUT_MS,
        }),
      );
    }
    if (channelId === 'uselg-flare' && input.modelId === 'GPT-image-2.5-Flare') {
      const apiKey = selectUselgApiKey(input.imageSize);
      if (!apiKey) {
        const error = new Error('Uselg gpt-image-2.5-flare key is not configured') as Error & { safeToFallback: boolean };
        error.safeToFallback = true;
        throw error;
      }
      return callMeasuredImageChannel(
        input,
        traceId,
        'Uselg · gpt-image-2.5-flare',
        USSELG_GPT_IMAGE_25_FLARE_MODEL,
        () => generateSchatImage(input, {
          baseUrl: USSELG_BASE_URL,
          apiKey,
          model: USSELG_GPT_IMAGE_25_FLARE_MODEL,
          responseFormat: 'b64_json',
          timeoutMs: USSELG_TIMEOUT_MS,
        }),
      );
    }
    if (channelId === 'uselg-sunburst' && input.modelId === 'GPT-image-2.5-Sunburst') {
      const apiKey = selectUselgApiKey(input.imageSize);
      if (!apiKey) {
        const error = new Error('Uselg gpt-image-2.5-sunburst key is not configured') as Error & { safeToFallback: boolean };
        error.safeToFallback = true;
        throw error;
      }
      return callMeasuredImageChannel(
        input,
        traceId,
        'Uselg · gpt-image-2.5-sunburst',
        USSELG_GPT_IMAGE_25_SUNBURST_MODEL,
        () => generateSchatImage(input, {
          baseUrl: USSELG_BASE_URL,
          apiKey,
          model: USSELG_GPT_IMAGE_25_SUNBURST_MODEL,
          responseFormat: 'b64_json',
          timeoutMs: USSELG_TIMEOUT_MS,
        }),
      );
    }
    const upstreamModel = resolveJunliaiUpstreamModel(channelId, input.modelId, input.imageSize);
    if (upstreamModel && imageProviderRouter) {
      return imageProviderRouter.generate({
        ...input,
        providerRouting: 'junliai_only',
        upstreamModelOverride: upstreamModel,
        traceId,
      });
    }
  }

  // Grok Image：只有 junliai 的 grok-image 上游一条路，不做跨渠道回落。
  if (input.modelId === 'Grok_Image' && channelId === 'junliai-grok' && imageProviderRouter) {
    return imageProviderRouter.generate({
      ...input,
      providerRouting: 'junliai_only',
      upstreamModelOverride: GROK_IMAGE_MODEL,
      traceId,
    });
  }

  const error = new Error(`Image channel ${channelId} is unavailable`) as Error & { safeToFallback: boolean };
  error.safeToFallback = true;
  throw error;
}

async function callImageGeneration(input: ImageGenerationInput) {
  const effectiveInput = {
    ...input,
    // AI 增强只参与 PIXORY 计费；图片后端始终接收 false，避免触发其原生增强流程。
    optimizeChineseText: false,
    // Banana Pro 的「AI增强」在 junliai 侧对应 deai（去AI特征）参数，开启时一并透传。
    deai: Boolean(input.deai || input.optimizeChineseText),
  };
  if (effectiveInput.providerRouting === 'junliai_dedicated') {
    if (!imageProviderRouter) throw new Error('Junli image provider is unavailable');
    return imageProviderRouter.generate({
      ...effectiveInput,
      modelId: 'Nano_Banana_Pro',
      providerRouting: 'junliai_dedicated',
      upstreamModelOverride: 'nano-banana-pro',
      traceId: crypto.randomUUID(),
    });
  }
  // Banana 2.1 只有一条上游（Flux / uselg 的 gemini-nano-banana-2.1），
  // 按产品要求不做渠道回落：失败即报错，由上层退款给用户。
  if (effectiveInput.modelId === 'Nano_Banana_2_1') {
    return callConfiguredImageChannel(effectiveInput, BANANA_21_CHANNEL_ID, crypto.randomUUID());
  }
  // Banana 3：同样只有一条上游，失败即报错，由上层退款给用户。
  if (effectiveInput.modelId === 'Nano_Banana_3') {
    return callConfiguredImageChannel(effectiveInput, BANANA_3_CHANNEL_ID, crypto.randomUUID());
  }
  const routing = providerRouting ? await providerRouting.get() : DEFAULT_PROVIDER_ROUTING;
  const resolution = routingResolution(effectiveInput.imageSize);
  let configuredChannels: string[] = effectiveInput.modelId === 'Nano_Banana_Pro'
    ? enabledProviderIds(routing.bananaRoutes[resolution])
    : effectiveInput.modelId === 'Grok_Image'
      ? enabledProviderIds(routing.grokImageRoutes[resolution])
      : effectiveInput.modelId === 'GPT-image-2.6-Flare'
        ? enabledProviderIds(routing.flare26Routes[resolution])
        : effectiveInput.modelId === 'GPT-image-2.6-Sunburst'
          ? enabledProviderIds(routing.sunburst26Routes[resolution])
          : effectiveInput.modelId === 'GPT-image-2.5-Flare'
            ? enabledProviderIds(routing.flareRoutes[resolution])
            : effectiveInput.modelId === 'GPT-image-2.5-Sunburst'
              ? enabledProviderIds(routing.sunburstRoutes[resolution])
              : effectiveInput.modelId === 'gpt-image-2-adobe'
                ? enabledProviderIds(routing.image2Routes[resolution])
                  .filter((channelId) => channelId === 'junliai-firefly')
                : enabledProviderIds(routing.image2Routes[resolution]);
  // 2K / 4K 高质量（quality=high）永不走 cf 超分渠道，直接走其他渠道（firefly / uselg / visionary 等），
  // 避免高画质输出被超分放大链路影响。
  if (
    (effectiveInput.imageSize === '2K' || effectiveInput.imageSize === '4K')
    && normalizeGptImageQuality(effectiveInput.quality, effectiveInput.imageSize) === 'high'
  ) {
    configuredChannels = configuredChannels.filter((channelId) => channelId !== 'junliai-cf');
  }
  if (configuredChannels.length === 0) {
    throw new Error('管理员已停用当前模型的全部生图渠道');
  }
  const routeKey = [
    effectiveInput.modelId,
    resolution,
    effectiveInput.ratio || '1:1',
    effectiveInput.quality || 'default',
  ].join(':');
  const channels = imageChannelFailover.candidates(routeKey, configuredChannels);

  const traceId = crypto.randomUUID();
  let sawServiceFailure = false;
  let sawReferenceError = '';
  for (const channelId of channels) {
    try {
      const source = await callConfiguredImageChannel(effectiveInput, channelId, traceId);
      imageChannelFailover.markSuccess(routeKey, channelId);
      return source;
    } catch (error) {
      console.warn(`[image-channel] traceId=${traceId} ${channelId} failed: ${imageErrorText(error)}`);
      // 「不确定」的异步任务（带 taskId 可幂等续查）：不换渠道、不立即判失败，
      // 把当前渠道信息回填到 resume 上后原样抛给上层，由 /api/generate 登记后台对账。
      if (isIndeterminateGenerationError(error)) {
        const resume = resumeFromError(error);
        if (resume && !resume.channelId) resume.channelId = channelId;
        imageChannelFailover.markFailure(routeKey, channelId);
        throw error;
      }
      const publicError = classifyPublicImageError(imageErrorText(error));
      if (publicError.category === 'sensitive_prompt') {
        throw new Error(publicError.message);
      }
      if (publicError.category.startsWith('reference_image')) {
        // 参考图错误是本渠道不支持/处理不了该参考图，换成支持参考图的渠道仍可能成功，
        // 因此不立即报错，继续尝试下一个渠道（更有利于客户）；这类错误并非渠道健康问题，
        // 不将该渠道计入冷却，避免误伤其他用户的请求。
        sawReferenceError = sawReferenceError || publicError.message;
      } else {
        imageChannelFailover.markFailure(routeKey, channelId);
      }
      const errorStatus = Number((error as { status?: unknown } | null)?.status);
      if (publicError.category === 'service_unavailable' || (errorStatus >= 500 && errorStatus < 600)) {
        sawServiceFailure = true;
      }
      if (!safeToTryNextProvider(error)) {
        throw new Error('IMAGE_MODEL_BUSY');
      }
      // 连接被对端断开（UND_ERR_SOCKET/terminated）时快速失败，
      // 不重试当前渠道、不等待冷却，立即尝试下一个渠道。
      if (isConnectionTerminatedError(error)) {
        imageChannelFailover.markFailure(routeKey, channelId);
        continue;
      }
    }
  }
  if (sawReferenceError) throw new Error(sawReferenceError);
  throw new Error(sawServiceFailure ? 'IMAGE_SERVICE_UNAVAILABLE' : 'IMAGE_MODEL_BUSY');
}

async function callVisionaryAsyncGeneration({
  prompt,
  modelId,
  ratio,
  imageSize,
  quality,
  optimizeChineseText,
  images,
}: {
  prompt: string;
  modelId: string;
  ratio: string;
  imageSize: string;
  quality: string;
  optimizeChineseText: boolean;
  images: string[];
}) {
  const apiKey = getVisionaryApiKey(modelId, imageSize);
  if (!apiKey) {
    throw new Error(`${getVisionaryApiKeyLabel(modelId, imageSize)} is not configured`);
  }

  const aspectRatio = ratio || '1:1';
  const visionaryAspectRatio =
    modelId === 'gpt-image-2' ? getGptImageAspectRatio(aspectRatio, imageSize) : aspectRatio;

  const requestBody =
    modelId === 'gpt-image-2'
      ? {
          model: 'gpt-image-2',
          prompt,
          images,
          aspectRatio: visionaryAspectRatio,
          imageSize: imageSize === 'STANDARD' ? undefined : imageSize,
          quality: normalizeGptQuality(quality, imageSize),
        }
      : {
          model: 'nano-banana-pro',
          prompt,
          images,
          aspectRatio: visionaryAspectRatio,
          imageSize: imageSize || '2K',
          optimizeChineseText,
        };

  const response = await fetchVisionaryWithConnectRetry(
    `${VISIONARY_API_BASE_URL}/v1/async/images/generations`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Idempotency-Key': `async_${Date.now()}_${randomHex(8)}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestBody),
    },
  );

  const payload = await parseVisionaryJsonResponse<VisionaryAsyncTaskResponse>(
    response,
    '提交图像生成任务失败',
  );

  const taskId = normalizeString(payload?.id || payload?.taskId);
  if (!taskId) {
    const error = new Error('Image provider returned no task id') as Error & { safeToFallback: boolean };
    error.safeToFallback = false;
    throw error;
  }

  return { ...payload, id: taskId };
}

async function queryVisionaryAsyncStatus(taskId: string, modelId: string, imageSize: string) {
  const apiKey = getVisionaryApiKey(modelId, imageSize);
  if (!apiKey) {
    throw new Error(`${getVisionaryApiKeyLabel(modelId, imageSize)} is not configured`);
  }

  const response = await fetchVisionaryWithConnectRetry(
    `${VISIONARY_API_BASE_URL}/v1/async/images/generations/${taskId}`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
    },
  );

  return parseVisionaryJsonResponse<VisionaryAsyncTaskResponse>(
    response,
    '查询图像生成任务失败',
  );
}

async function pollVisionaryAsyncUntilComplete(
  taskId: string,
  modelId: string,
  imageSize: string,
  options: { maxPolls?: number; onStatus?: (status: VisionaryAsyncTaskResponse) => void } = {},
): Promise<VisionaryAsyncTaskResponse> {
  const { maxPolls = 120, onStatus } = options;

  for (let poll = 0; poll < maxPolls; poll += 1) {
    let status: VisionaryAsyncTaskResponse;
    try {
      status = await queryVisionaryAsyncStatus(taskId, modelId, imageSize);
    } catch (error) {
      if (error && typeof error === 'object') {
        (error as { safeToFallback?: boolean }).safeToFallback = false;
      }
      throw error;
    }
    if (onStatus) onStatus(status);

    if (status.status === 'succeeded') {
      return status;
    }
    if (status.status === 'failed') {
      const error = new Error(
        getVisionaryErrorMessage(status, `Async generation failed: ${status.generationStatus || 'unknown'}`),
      ) as Error & { safeToFallback: boolean };
      error.safeToFallback = true;
      throw error;
    }

    // Most image tasks are already progressing when the first status request
    // returns. A five-second default adds visible latency when the provider
    // omits retryAfterSeconds, so use a shorter cadence while respecting an
    // explicit provider hint.
    const delayMs = (status.retryAfterSeconds || 2) * 1000;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  const error = new Error(`Async generation timed out after ${maxPolls} polls`) as Error & {
    safeToFallback: boolean;
  };
  error.safeToFallback = false;
  throw error;
}

// 鈹€鈹€鈹€ SVG 鍗犱綅鍥?鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

function sanitizeSvgText(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function hashColor(value: string, offset: number) {
  let hash = 0;
  for (const char of value) {
    hash = (hash * 31 + char.charCodeAt(0) + offset) % 360;
  }
  return `hsl(${hash}, 78%, ${offset % 2 === 0 ? 58 : 46}%)`;
}

function svgSize(dimensions: string) {
  if (dimensions === '3:2') {
    return { width: 1200, height: 800 };
  }
  if (dimensions === '2:3') {
    return { width: 800, height: 1200 };
  }
  return { width: 1024, height: 1024 };
}

function buildSvg(prompt: string, modelName: string, dimensions: string) {
  const { width, height } = svgSize(dimensions);
  const safePrompt = sanitizeSvgText(prompt).slice(0, 140);
  const safeModel = sanitizeSvgText(modelName);
  const primary = hashColor(prompt, 17);
  const secondary = hashColor(`${prompt}:${modelName}`, 71);
  const accent = hashColor(`${dimensions}:${prompt}`, 143);

  return `
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${primary}" />
      <stop offset="55%" stop-color="${secondary}" />
      <stop offset="100%" stop-color="#050816" />
    </linearGradient>
    <radialGradient id="orb" cx="28%" cy="24%" r="65%">
      <stop offset="0%" stop-color="rgba(255,255,255,0.75)" />
      <stop offset="100%" stop-color="rgba(255,255,255,0)" />
    </radialGradient>
  </defs>
  <rect width="100%" height="100%" fill="url(#bg)" />
  <circle cx="${Math.round(width * 0.25)}" cy="${Math.round(height * 0.24)}" r="${Math.round(
    Math.min(width, height) * 0.16,
  )}" fill="url(#orb)" />
  <path d="M 0 ${Math.round(height * 0.78)} Q ${Math.round(width * 0.22)} ${Math.round(
    height * 0.62,
  )}, ${Math.round(width * 0.45)} ${Math.round(height * 0.74)} T ${width} ${Math.round(
    height * 0.64,
  )} L ${width} ${height} L 0 ${height} Z" fill="${accent}" opacity="0.72" />
  <rect x="${Math.round(width * 0.08)}" y="${Math.round(height * 0.1)}" width="${Math.round(
    width * 0.84,
  )}" height="${Math.round(height * 0.8)}" rx="34" fill="rgba(8,11,24,0.16)" stroke="rgba(255,255,255,0.18)" />
  <text x="${Math.round(width * 0.1)}" y="${Math.round(height * 0.17)}" fill="white" font-size="${Math.round(
    Math.min(width, height) * 0.034,
  )}" font-family="Segoe UI, Arial, sans-serif" font-weight="700">PIXORY</text>
  <text x="${Math.round(width * 0.1)}" y="${Math.round(height * 0.26)}" fill="rgba(255,255,255,0.95)" font-size="${Math.round(
    Math.min(width, height) * 0.068,
  )}" font-family="Segoe UI, Arial, sans-serif" font-weight="700">${safePrompt}</text>
  <text x="${Math.round(width * 0.1)}" y="${Math.round(height * 0.34)}" fill="rgba(255,255,255,0.72)" font-size="${Math.round(
    Math.min(width, height) * 0.03,
  )}" font-family="Consolas, monospace">${safeModel} / ${dimensions}</text>
</svg>`.trim();
}

// 鈹€鈹€鈹€ 鍙傝€冨浘鐗囨寔涔呭寲 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

function fileExtensionFromMimeType(mimeType: string) {
  if (mimeType === 'image/jpeg') return 'jpg';
  if (mimeType === 'image/webp') return 'webp';
  if (mimeType === 'image/gif') return 'gif';
  if (mimeType === 'image/svg+xml') return 'svg';
  return 'png';
}

function fileExtensionFromUrl(value: string) {
  try {
    const parsed = new URL(value);
    const extension = path.extname(parsed.pathname || '').replace('.', '').toLowerCase();
    if (extension === 'jpeg') return 'jpg';
    if (['jpg', 'png', 'webp', 'gif', 'svg'].includes(extension)) return extension;
  } catch {
    // Ignore invalid URLs and fall back to png.
  }

  return 'png';
}

async function createGeneratedThumbnail(buffer: Buffer, fileName: string) {
  const thumbnailName = `${fileName.replace(/\.[^.]+$/, '')}.webp`;
  const target = path.join(THUMBNAILS_DIR, thumbnailName);
  const qualities = [72, 60, 48, 36, 28, 20];
  let thumbnail = Buffer.alloc(0);

  for (const quality of qualities) {
    thumbnail = await sharp(buffer, { failOn: 'none', limitInputPixels: 100_000_000 })
      .rotate()
      .resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true })
      .webp({ quality, effort: 4 })
      .toBuffer();
    if (thumbnail.byteLength <= 100 * 1024) break;
  }

  await fs.writeFile(target, thumbnail);
  return `/uploads/thumbnails/${thumbnailName}`;
}

// 本地磁盘兜底：未配置 R2 的开发环境，以及 R2 彻底不可用时的降级路径。
// 目录归属 GENERATED_DIR，因此沿用既有的保留策略（IMAGE_RETENTION_DAYS）
// 与磁盘压力保护（enforceDiskPressure），不会无限增长。
async function writeGeneratedImageLocally(fileName: string, buffer: Buffer, thumbnailBuffer: Buffer | null) {
  const localPath = path.join(GENERATED_DIR, fileName);
  await fs.writeFile(localPath, buffer);
  if (thumbnailBuffer) {
    const thumbnailName = `${fileName.replace(/\.[^.]+$/, '')}.webp`;
    try {
      await fs.writeFile(path.join(THUMBNAILS_DIR, thumbnailName), thumbnailBuffer);
    } catch (error) {
      console.warn(`[local-upload] thumbnail failed for ${fileName}:`, error);
    }
  }
  return `/uploads/generated/${fileName}`;
}

// Upload verified bytes to R2, then read the public URL before reporting success.
async function writeGeneratedImageToR2(buffer: Buffer, extension: string) {
  const fileName = `generated-${Date.now()}-${randomHex(4)}.${extension}`;
  let thumbnailBuffer: Buffer | null = null;
  try {
    thumbnailBuffer = await sharp(buffer, { failOn: 'none', limitInputPixels: 100_000_000 })
      .rotate()
      .resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 60, effort: 2 })
      .toBuffer();
  } catch (error) {
    console.warn(`[thumbnail] failed for ${fileName}:`, error);
  }

  // 本地开发兜底：未配置 R2 时写入本地 uploads 目录，经 /uploads 静态服务访问
  if (!R2_STORAGE) {
    return writeGeneratedImageLocally(fileName, buffer, thumbnailBuffer);
  }

  let imageUrl = '';
  let lastR2Error: unknown = new Error(`R2 upload failed for ${fileName}`);
  const r2RetryDelaysMs = [0, 2_000, 5_000];
  for (let attempt = 0; attempt < r2RetryDelaysMs.length; attempt += 1) {
    if (r2RetryDelaysMs[attempt] > 0) {
      await new Promise((resolve) => setTimeout(resolve, r2RetryDelaysMs[attempt]));
    }
    try {
      imageUrl = await R2_STORAGE.putVerifiedObject(`generated/${fileName}`, buffer);
      // The thumbnail upload does not depend on public URL verification. Run
      // both network operations together so storage latency is paid once.
      const thumbnailUpload = thumbnailBuffer
        ? R2_STORAGE.putVerifiedObject(
            `thumbnails/${fileName.replace(/\.[^.]+$/, '')}.webp`,
            thumbnailBuffer,
            'image/webp',
          ).catch((error) => {
            console.warn(`[r2-upload] thumbnail upload failed for ${fileName}:`, error);
          })
        : Promise.resolve();
      // putVerifiedObject already performs a HEAD and checks the exact byte
      // length. Avoid downloading the full 4K image again through the public
      // CDN before returning the result.
      await thumbnailUpload;
      break;
    } catch (error) {
      lastR2Error = error;
      imageUrl = '';
      console.warn(`[r2-upload] generated image attempt ${attempt + 1}/${r2RetryDelaysMs.length} failed:`, error);
    }
  }

  // R2 全部重试失败：上游已经出图且已按次计费，此时抛错等于「用户没图 + 上游白花 + 后台只见一句模糊话」。
  // 降级写本地磁盘先把图交付，并保留失败原因到日志，供后续人工回迁 R2。
  if (!imageUrl) {
    if (!R2_LOCAL_FALLBACK || IS_VERCEL) throw lastR2Error;
    const reason = lastR2Error instanceof Error ? lastR2Error.message : String(lastR2Error);
    generatedImageLocalFallbacks.count += 1;
    generatedImageLocalFallbacks.lastAt = nowIso();
    generatedImageLocalFallbacks.lastReason = reason;
    console.error(
      `[r2-fallback] R2 upload failed for ${fileName}; serving the already-generated image from local disk (total=${generatedImageLocalFallbacks.count}):`,
      lastR2Error,
    );
    return writeGeneratedImageLocally(fileName, buffer, thumbnailBuffer);
  }

  return imageUrl;
}

async function backfillGeneratedThumbnails() {
  if (IS_VERCEL || R2_STORAGE) return;
  const entries = await fs.readdir(GENERATED_DIR, { withFileTypes: true }).catch(() => []);
  let created = 0;

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (ext === '.mp4' || ext === '.webm' || ext === '.mov' || ext === '.avi') continue;
    const thumbnailFile = path.join(THUMBNAILS_DIR, `${entry.name.replace(/\.[^.]+$/, '')}.webp`);
    if (await pathExists(thumbnailFile)) continue;
    try {
      const originalFile = path.join(GENERATED_DIR, entry.name);
      const [buffer, stats] = await Promise.all([fs.readFile(originalFile), fs.stat(originalFile)]);
      await createGeneratedThumbnail(buffer, entry.name);
      await fs.utimes(thumbnailFile, stats.atime, stats.mtime);
      created += 1;
    } catch (error) {
      console.error(`[thumbnail-backfill] failed for ${entry.name}`, error);
    }
  }

  if (created > 0) console.log(`[thumbnail-backfill] created=${created}`);
}

async function persistGeneratedImage(source: string) {
  const normalizedSource = normalizeString(source);
  if (!normalizedSource) {
    throw new Error('Generated image URL is empty');
  }

  if (normalizedSource.startsWith('data:image/')) {
    const mimeMatch = normalizedSource.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,/);
    const mimeType = mimeMatch?.[1] || 'image/png';
    const extension = fileExtensionFromMimeType(mimeType);
    const base64 = normalizedSource.split(',').pop() || '';
    if (!base64) {
      throw new Error('Generated image data is invalid');
    }

    const buffer = Buffer.from(base64, 'base64');
    if (!isValidImageBuffer(buffer, mimeType)) {
      throw new Error(generatedImageDownloadError(buffer, '图像服务返回的结果不是有效图片'));
    }

    return writeGeneratedImageToR2(buffer, extension);
  }

  if (!/^https?:\/\//i.test(normalizedSource)) {
    throw new Error('Generated image source must be an HTTPS URL or image data');
  }

  const { buffer, contentType } = await downloadGeneratedImage(
    normalizedSource,
    undefined,
    undefined,
    uselgDownloadHeaders(normalizedSource),
    uselgDownloadHeaderVariants(normalizedSource),
  );
  const extension = contentType.startsWith('image/')
    ? fileExtensionFromMimeType(contentType.split(';')[0])
    : fileExtensionFromUrl(normalizedSource);
  return writeGeneratedImageToR2(buffer, extension);
}

// 视频成片落盘：provider 已把视频下载为 buffer，这里直接写入 R2 generated/ 或本地兜底。
// 视频不做 sharp 缩略图（sharp 不支持视频），也不走图片有效性校验。
async function persistGeneratedVideo(buffer: Buffer, contentType: string) {
  const cleanType = (contentType || 'video/mp4').split(';')[0].trim().toLowerCase();
  const rawExtension = cleanType.startsWith('video/') ? cleanType.split('/')[1] : 'mp4';
  const extension = ['mp4', 'webm', 'mov'].includes(rawExtension) ? rawExtension : 'mp4';
  const fileName = `generated-${Date.now()}-${randomHex(4)}.${extension}`;

  if (!R2_STORAGE) {
    await fs.writeFile(path.join(GENERATED_DIR, fileName), buffer);
    return `/uploads/generated/${fileName}`;
  }

  try {
    return await R2_STORAGE.putVerifiedObject(`generated/${fileName}`, buffer, cleanType);
  } catch (error) {
    if (!R2_LOCAL_FALLBACK || IS_VERCEL) throw error;
    console.error(`[r2-fallback] R2 upload failed for video ${fileName}; serving from local disk:`, error);
    await fs.writeFile(path.join(GENERATED_DIR, fileName), buffer);
    return `/uploads/generated/${fileName}`;
  }
}

// Public API results are only successful after the image has been copied to
// durable R2 storage. Temporary upstream URLs are never returned.
async function persistPublicImageSource(source: string) {
  const normalizedSource = normalizeString(source);
  if (!normalizedSource) return '';
  try {
    return await persistGeneratedImage(normalizedSource);
  } catch (error) {
    console.error('[public-image] persist failed; refusing to return a temporary upstream URL:', error);
    throw error;
  }
}

async function persistReferenceImages(referenceImages: ReferenceUploadInput[], modelId?: string) {
  // Vercel 鐜涓嬩笉淇濆瓨鍙傝€冨浘鐗囧埌鏈湴鏂囦欢绯荤粺锛岀洿鎺ヨ繑鍥炲師濮?data URL
  if (IS_VERCEL || !STORE_REFERENCE_IMAGES) {
    return [];
  }

  const output: string[] = [];

  const maxCount = maxReferenceImageCountForModel(modelId);
  for (const item of referenceImages.slice(0, maxCount)) {
    const base64 = typeof item.data === 'string' ? item.data.split(',').pop() || '' : '';
    if (!base64) continue;

    const extension = fileExtensionFromMimeType(item.mimeType);
    const fileName = `reference-${Date.now()}-${randomHex(3)}.${extension}`;
    const target = path.join(REFERENCES_DIR, fileName);
    await fs.writeFile(target, Buffer.from(base64, 'base64'));
    output.push(`/uploads/references/${fileName}`);
  }

  return output;
}

// 鈹€鈹€鈹€ 鏈嶅姟鍣ㄥ惎鍔?鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

async function persistTemporaryReferenceImages(referenceImages: ReferenceUploadInput[], modelId?: string) {
  if (IS_VERCEL) {
    return [];
  }

  const output: string[] = [];

  const maxCount = maxReferenceImageCountForModel(modelId);
  for (const item of referenceImages.slice(0, maxCount)) {
    const data = normalizeString(item.data);
    if (!data.startsWith('data:image/')) continue;

    const base64 = data.split(',').pop() || '';
    if (!base64) continue;

    const buffer = Buffer.from(base64, 'base64');
    // GPT-image-2 上游单张参考图限 20MB，其余模型 25MB（口径在共享 lib）。
    if (buffer.byteLength > maxReferenceImageBytesForModel(modelId)) {
      const maxMB = maxReferenceImageMBForModel(modelId);
      throw new Error(`Each reference image must be ${maxMB} MB or smaller`);
    }
    if (!isValidImageBuffer(buffer, item.mimeType)) {
      throw new Error('Reference image data is not a valid supported image');
    }

    const extension = fileExtensionFromMimeType(item.mimeType);
    const fileName = `temp-reference-${Date.now()}-${randomHex(3)}.${extension}`;
    const target = path.join(REFERENCES_DIR, fileName);
    await fs.writeFile(target, buffer);
    output.push(`/uploads/references/${fileName}`);
  }

  return output;
}

async function cleanupTemporaryReferenceImages(referenceImages: string[]) {
  await Promise.all(
    referenceImages
      .filter((item) => item.startsWith('/uploads/references/temp-'))
      .map(async (item) => {
        const target = path.resolve(ROOT_DIR, item.replace(/^\/+/, ''));
        if (!target.startsWith(REFERENCES_DIR)) return;
        await fs.unlink(target).catch(() => undefined);
      }),
  );
}

// 视频任务的参考视频/参考音频：写临时文件换取公网可读 URL（上游要求 HTTP(S)），
// 生成结束（成功或失败）后在 finally 里删除，不在磁盘上长期堆积大文件。
const TEMP_REFERENCE_MEDIA_MAX_BYTES = 50 * 1024 * 1024;

function fileExtensionFromGeneralMimeType(mimeType: string, fallbackName = '') {
  const map: Record<string, string> = {
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'video/x-matroska': 'mkv',
    'audio/mpeg': 'mp3',
    'audio/mp3': 'mp3',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/wave': 'wav',
    'audio/x-m4a': 'm4a',
    'audio/mp4': 'm4a',
    'audio/aac': 'aac',
    'audio/ogg': 'ogg',
    'audio/flac': 'flac',
  };
  const mapped = map[mimeType.toLowerCase()];
  if (mapped) return mapped;
  const fromName = path.extname(fallbackName || '').replace('.', '').toLowerCase();
  return /^[a-z0-9]{2,5}$/.test(fromName) ? fromName : 'bin';
}

async function persistTemporaryReferenceMedia(
  inputs: ReferenceUploadInput[],
  kind: 'video' | 'audio',
) {
  if (IS_VERCEL) return [];

  const output: string[] = [];
  const prefix = kind === 'video' ? 'temp-refvideo' : 'temp-refaudio';
  for (const item of inputs.slice(0, 3)) {
    const data = normalizeString(item.data);
    if (!data.startsWith(`data:${kind}/`)) continue;

    const base64 = data.split(',').pop() || '';
    if (!base64) continue;

    const buffer = Buffer.from(base64, 'base64');
    if (buffer.byteLength > TEMP_REFERENCE_MEDIA_MAX_BYTES) {
      throw new Error(`每个参考${kind === 'video' ? '视频' : '音频'}不能超过 50MB`);
    }

    const extension = fileExtensionFromGeneralMimeType(item.mimeType || '', item.name || '');
    const fileName = `${prefix}-${Date.now()}-${randomHex(3)}.${extension}`;
    const target = path.join(REFERENCES_DIR, fileName);
    await fs.writeFile(target, buffer);
    output.push(`/uploads/references/${fileName}`);
  }
  return output;
}

function asPlainObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function normalizePublicReferenceImages(value: unknown) {
  const rawReferenceImages = Array.isArray(value) ? value : [];
  return rawReferenceImages
    .map((item: unknown) => {
      if (typeof item === 'string') return item;
      const record = asPlainObject(item);
      return (
        normalizeString(record.data) ||
        normalizeString(record.url) ||
        normalizeString(record.file_uri) ||
        normalizeString(record.fileUri)
      );
    })
    .filter(isReferenceImageInput);
}

function isReferenceImageInput(value: string) {
  return /^https?:\/\//i.test(value) || /^data:image\//i.test(value);
}

function isVideoModelHistoryId(modelId?: string) {
  if (!modelId) return false;
  if (modelId.startsWith('minimax_h3') || modelId.startsWith('minimax-h3')) return true;
  if (modelId === '全参MinimaxH3') return true;
  if (modelId.startsWith('grok-imagine-video-1.5')) return true;
  if (modelId.startsWith('muse-video') || modelId.startsWith('muse_video')) return true;
  return false;
}

function maxReferenceImageCountForModel(modelId?: string) {
  if (modelId === 'GPT-image-2.5-Flare' || modelId === 'GPT-image-2.5-Sunburst'
    || modelId === 'GPT-image-2.6-Flare' || modelId === 'GPT-image-2.6-Sunburst') {
    // 2.6 与 2.5 同口径（junli 文档虽标 15 张，但站点统一限 9 张，与 2.5 保持一致）。
    return MAX_GPT_IMAGE_25_REFERENCE_IMAGES;
  }
  // Grok Image 上游最多接受 3 张参考图。
  if (modelId === 'Grok_Image') return 3;
  if (isVideoModelHistoryId(modelId)) {
    return VIDEO_MAX_REFERENCE_IMAGES;
  }
  return MAX_REFERENCE_IMAGE_COUNT;
}

function validateReferenceImageSources(referenceImages: string[], modelId?: string) {
  const maxCount = maxReferenceImageCountForModel(modelId);
  if (referenceImages.length > maxCount) {
    throw new Error(`A maximum of ${maxCount} reference images is supported`);
  }

  // GPT-image-2 上游单张参考图限 20MB，其余模型 25MB（口径在共享 lib）。
  const maxMB = maxReferenceImageMBForModel(modelId);
  const maxBytes = maxMB * 1024 * 1024;

  for (const source of referenceImages) {
    const dataUrl = normalizeString(source);
    if (!dataUrl.startsWith('data:image/')) continue;
    const base64 = dataUrl.split(',', 2)[1] || '';
    if (Buffer.from(base64, 'base64').byteLength > maxBytes) {
      throw new Error(`Each reference image must be ${maxMB} MB or smaller`);
    }
  }
}

// URL 形式的参考图此前不做大小校验、直接透传给上游，最终由上游按自己的口径拒绝。
// 这里补一道兜底：能明确拿到 Content-Length 且超限时提前拦截；拿不到大小（HEAD 不支持/超时）则放行，
// 交给上游判定，避免误伤正常请求。
const REFERENCE_URL_PROBE_TIMEOUT_MS = 5000;

function probeReferenceImageSize(url: string): Promise<number | null> {
  return new Promise((resolve) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REFERENCE_URL_PROBE_TIMEOUT_MS);
    fetch(url, { method: 'HEAD', signal: controller.signal })
      .then((response) => {
        clearTimeout(timeout);
        if (!response.ok) {
          resolve(null);
          return;
        }
        const value = response.headers.get('content-length');
        const size = value ? Number(value) : NaN;
        resolve(Number.isFinite(size) && size >= 0 ? size : null);
      })
      .catch(() => {
        clearTimeout(timeout);
        resolve(null);
      });
  });
}

async function validateReferenceImageUrlSizes(referenceImages: string[], modelId?: string) {
  // GPT-image-2 上游单张参考图限 20MB，其余模型 25MB（口径在共享 lib）。
  const maxMB = maxReferenceImageMBForModel(modelId);
  const maxBytes = maxMB * 1024 * 1024;
  const urls = referenceImages
    .map((item) => normalizeString(item))
    .filter((item) => /^https?:\/\//i.test(item));
  if (urls.length === 0) return;

  await Promise.all(urls.map(async (url) => {
    const size = await probeReferenceImageSize(url);
    if (size !== null && size > maxBytes) {
      throw new Error(`Each reference image must be ${maxMB} MB or smaller`);
    }
  }));
}

function normalizeGeminiReferenceImages(value: unknown) {
  const rawReferenceImages = Array.isArray(value) ? value : [];
  return rawReferenceImages
    .map((item: unknown) => {
      if (typeof item === 'string') return item;
      const record = asPlainObject(item);
      return (
        normalizeString(record.data) ||
        normalizeString(record.url) ||
        normalizeString(record.file_uri) ||
        normalizeString(record.fileUri)
      );
    })
    .filter(isReferenceImageInput);
}

function extractGeminiTextParts(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap((item) => extractGeminiTextParts(item));

  const record = asPlainObject(value);
  const directText =
    normalizeString(record.text) ||
    normalizeString(record.prompt) ||
    normalizeString(record.message) ||
    (typeof record.content === 'string' ? normalizeString(record.content) : '');
  const current = directText ? [directText] : [];
  const parts = Array.isArray(record.parts) ? extractGeminiTextParts(record.parts) : [];
  const contents = Array.isArray(record.contents) ? extractGeminiTextParts(record.contents) : [];
  const content = record.content && typeof record.content !== 'string' ? extractGeminiTextParts(record.content) : [];
  return [...current, ...parts, ...contents, ...content];
}

function stripGeminiTransportParameters(value: string) {
  return value
    .replace(
      /\s*\[\s*(?:(?:分辨率|比例)\s*:\s*[^,\]]+\s*)(?:,\s*(?:分辨率|比例)\s*:\s*[^,\]]+\s*)?\]\s*$/i,
      '',
    )
    .trim();
}

function extractGeminiReferenceImages(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => extractGeminiReferenceImages(item));

  const record = asPlainObject(value);
  const inlineData = asPlainObject(record.inline_data || record.inlineData);
  const fileData = asPlainObject(record.file_data || record.fileData);
  const fileUri = normalizeString(fileData.file_uri || fileData.fileUri);
  const mimeType = normalizeString(inlineData.mime_type || inlineData.mimeType);
  const inlineBase64 = normalizeString(inlineData.data);
  const inlineImage = mimeType.startsWith('image/') && inlineBase64 ? `data:${mimeType};base64,${inlineBase64}` : '';
  const parts = Array.isArray(record.parts) ? extractGeminiReferenceImages(record.parts) : [];
  const contents = Array.isArray(record.contents) ? extractGeminiReferenceImages(record.contents) : [];
  const content = record.content ? extractGeminiReferenceImages(record.content) : [];
  return [fileUri, inlineImage, ...parts, ...contents, ...content].filter(isReferenceImageInput);
}

function toReferenceUploadInputs(dataUrls: string[]): ReferenceUploadInput[] {
  return dataUrls
    .map((data, index) => {
      const match = data.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,/);
      const mimeType = match?.[1] || '';
      if (!mimeType) return null;
      return {
        name: `gemini-reference-${index}.${fileExtensionFromMimeType(mimeType)}`,
        mimeType,
        data,
      };
    })
    .filter((item): item is ReferenceUploadInput => Boolean(item));
}

function parseGeminiModelAction(value: string) {
  const normalized = normalizeString(value);
  const [model, action = 'generateContent'] = normalized.split(':');
  return {
    model: model || 'nano-banana-pro',
    action,
  };
}

function mimeTypeFromImagePath(value: string) {
  const normalized = normalizeString(value).toLowerCase();
  if (normalized.includes('.jpg') || normalized.includes('.jpeg')) return 'image/jpeg';
  if (normalized.includes('.webp')) return 'image/webp';
  if (normalized.includes('.gif')) return 'image/gif';
  if (normalized.includes('.svg')) return 'image/svg+xml';
  return 'image/png';
}

async function readImageAsBase64(req: Request, imagePath: string) {
  const inlineMatch = normalizeString(imagePath).match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (inlineMatch) {
    return {
      mimeType: inlineMatch[1],
      data: inlineMatch[2].replace(/\s+/g, ''),
    };
  }

  const publicUrl = toPublicAssetUrl(req, imagePath) || imagePath;
  let buffer: Buffer | null = null;
  let mimeType = mimeTypeFromImagePath(publicUrl);

  try {
    const parsed = new URL(publicUrl);
    const localPath = path.resolve(ROOT_DIR, decodeURIComponent(parsed.pathname).replace(/^\/+/, ''));
    if (localPath.startsWith(UPLOADS_DIR)) {
      buffer = await fs.readFile(localPath);
    }
  } catch {
    const localPath = path.resolve(ROOT_DIR, imagePath.replace(/^\/+/, ''));
    if (localPath.startsWith(UPLOADS_DIR)) {
      buffer = await fs.readFile(localPath).catch(() => null);
    }
  }

  if (!buffer && /^https?:\/\//i.test(publicUrl)) {
    const response = await fetch(publicUrl);
    if (response.ok) {
      const contentType = normalizeString(response.headers.get('content-type')).split(';')[0];
      if (contentType.startsWith('image/')) mimeType = contentType;
      buffer = Buffer.from(await response.arrayBuffer());
    }
  }

  if (!buffer) return null;
  return {
    mimeType,
    data: buffer.toString('base64'),
  };
}

function storedAssetMatchesRequest(req: Request, storedSource: string, requestedSource: string) {
  const stored = normalizeString(storedSource);
  const requested = normalizeString(requestedSource);
  if (!stored || !requested) return false;
  if (stored === requested) return true;
  if ((toPublicAssetUrl(req, stored) || stored) === requested) return true;

  const storedKey = legacyAssetObjectKey(stored);
  const requestedKey = legacyAssetObjectKey(requested);
  return Boolean(storedKey && requestedKey && storedKey === requestedKey);
}

async function findOwnedAssetSource(req: Request, requestedSource: string) {
  const userId = req.authUser!.userId;
  const apiKeyUserIds = await ownedApiKeyUserIds(userId);
  if (USE_SUPABASE) {
    const db = await getSupabaseDb();
    const [generations, images] = await Promise.all([
      db.getUserGenerations(userId, apiKeyUserIds),
      db.getUserImages(userId),
    ]);
    return [...generations, ...images]
      .map((item) => normalizeString(item.image_path))
      .find((item) => storedAssetMatchesRequest(req, item, requestedSource)) || '';
  }

  const sources = await withReadDb((db) => {
    ensureSchema(db);
    const ownedIds = [userId, ...apiKeyUserIds];
    return runQuery<{ image_path: string }>(
      db,
      `
        SELECT image_path FROM generations WHERE user_id IN (${ownedIds.map(() => '?').join(',')})
        UNION
        SELECT image_path FROM images WHERE user_id = ?
      `,
      [...ownedIds, userId],
    );
  });
  return sources
    .map((item) => normalizeString(item.image_path))
    .find((item) => storedAssetMatchesRequest(req, item, requestedSource)) || '';
}

function parseInlineDataAsset(source: string) {
  const inlineMatch = normalizeString(source).match(/^data:((?:image|video)\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!inlineMatch) return null;
  return {
    contentType: inlineMatch[1],
    buffer: Buffer.from(inlineMatch[2].replace(/\s+/g, ''), 'base64'),
  };
}

function resolveLocalAssetPath(req: Request, source: string) {
  const publicUrl = toPublicAssetUrl(req, source) || source;
  try {
    const pathname = /^https?:\/\//i.test(publicUrl) ? new URL(publicUrl).pathname : source;
    const resolved = path.resolve(ROOT_DIR, decodeURIComponent(pathname).replace(/^\/+/, ''));
    const uploadsPrefix = `${path.resolve(UPLOADS_DIR)}${path.sep}`;
    if (resolved.startsWith(uploadsPrefix)) return resolved;
  } catch {
    return '';
  }
  return '';
}

function resolveRemoteAssetUrl(req: Request, source: string) {
  const objectKey = legacyAssetObjectKey(source);
  const remoteUrl = R2_STORAGE && objectKey
    ? R2_STORAGE.publicUrl(objectKey)
    : toPublicAssetUrl(req, source) || source;
  return /^https?:\/\//i.test(remoteUrl) ? remoteUrl : '';
}

async function toGeminiGenerateContentResponse(req: Request, result: PublicGenerateResult) {
  const imageUrl = result.image.imagePath;
  const inlineImage = await readImageAsBase64(req, imageUrl).catch(() => null);
  const parts: Array<Record<string, unknown>> = [
    {
      text: JSON.stringify({
        imagePath: imageUrl,
        usage: result.usage,
      }),
    },
  ];

  if (inlineImage) {
    parts.push({
      inline_data: {
        mime_type: inlineImage.mimeType,
        data: inlineImage.data,
      },
      inlineData: {
        mimeType: inlineImage.mimeType,
        data: inlineImage.data,
      },
    });
  }

  return {
    candidates: [
      {
        content: {
          role: 'model',
          parts,
        },
        finishReason: 'STOP',
        index: 0,
      },
    ],
    pixory: {
      image: result.image,
      usage: result.usage,
    },
  };
}

async function start() {
  if (!IS_VERCEL) {
    await ensureRuntimeDirectories();
  }

  if (!R2_STORAGE && IS_VERCEL) {
    throw new Error(
      'R2 image storage is required. Configure R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, and R2_PUBLIC_BASE_URL before starting the server.',
    );
  }

  if (USE_SUPABASE) {
    if (IS_VERCEL) {
      // Vercel Serverless 鐜锛氬垵濮嬪寲澶辫触鏃跺欢杩熷埌棣栦釜璇锋眰鍐嶉噸璇?
      try {
        const db = await getSupabaseDb();
        await db.ensureRuntimeSchema();
        await runUnifiedCreditMigrationSupabase();
      } catch (schemaError) {
        console.error('Supabase schema initialization failed (will retry on first request):', schemaError);
      }
    } else {
      void (async () => {
        const db = await getSupabaseDb();
        await db.ensureRuntimeSchema();
        await runUnifiedCreditMigrationSupabase();
      })().catch((schemaError) => {
        console.error('Supabase schema initialization failed (server remains available):', schemaError);
      });
    }
  } else if (!IS_VERCEL) {
    // SQLite 浠呭湪鎸佷箙鍖栨枃浠剁郴缁熺幆澧冧笅鍒濆鍖?    // await restoreSqliteFromSupabase();
    await ensureRuntimeSchema();
  } else if (IS_VERCEL) {
    throw new Error('SQLite persistence is not supported in the Vercel serverless runtime.');
  }

  const visionaryDocSyncStore = {
    get: async (key: string, fallback: string) => {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        return db.getSetting(key, fallback);
      }
      return withWriteDb((db) => {
        ensureSchema(db);
        return getSetting(db, key, fallback);
      });
    },
    set: async (key: string, value: string) => {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        await db.setSetting(key, value);
        return;
      }
      await withWriteDb((db) => {
        ensureSchema(db);
        setSetting(db, key, value);
      });
    },
  };
  activeModelCreditPricing = normalizeModelCreditPricing(parseJsonSetting(
    await visionaryDocSyncStore.get(
      MODEL_CREDIT_PRICING_SETTING_KEY,
      JSON.stringify({ ...DEFAULT_MODEL_CREDIT_PRICING, gptImage2: getActiveGptImagePricing() }),
    ),
    DEFAULT_MODEL_CREDIT_PRICING,
  ));
  const notificationService = createNotificationService(visionaryDocSyncStore);
  providerRouting = createProviderRouting({
    store: visionaryDocSyncStore,
    defaults: DEFAULT_PROVIDER_ROUTING,
  });
  providerMetrics = createProviderMetrics({
    store: visionaryDocSyncStore,
    timeZone: ADMIN_STATS_TIME_ZONE,
  });
  providerRiskMonitor = createProviderRiskMonitor({
    store: visionaryDocSyncStore,
    timeZone: ADMIN_STATS_TIME_ZONE,
  });
  imageProviderRouter = createImageProviderRouter({
    baseUrl: JUNLIAI_PRIMARY_ENABLED ? JUNLIAI_BASE_URL : '',
    authorization: JUNLIAI_API_KEY,
    primaryModel: JUNLIAI_MODEL,
    primaryModels: {
      'gpt-image-2': JUNLIAI_MODEL,
      Nano_Banana_Pro: 'nano-banana-pro',
      'GPT-image-2.5-Flare': 'gpt-image-2.5-flare',
      'GPT-image-2.5-Sunburst': 'gpt-image-2.5-sunburst',
      'GPT-image-2.6-Flare': 'gpt-image-2.6-flare',
      'GPT-image-2.6-Sunburst': 'gpt-image-2.6-sunburst',
    },
    primaryModelChains: {
      'gpt-image-2': [JUNLIAI_GPT_IMAGE_2_STANDARD_MODEL, JUNLIAI_MODEL],
      Nano_Banana_Pro: ['nano-banana-pro', 'nano-banana-2'],
      'GPT-image-2.5-Flare': ['gpt-image-2.5-flare', 'gpt-image-2.5'],
      'GPT-image-2.5-Sunburst': ['gpt-image-2.5-sunburst', 'gpt-image-2.5'],
      // junli 无通用 gpt-image-2.6 模型，2.6 无渠道内兜底链。
      'GPT-image-2.6-Flare': ['gpt-image-2.6-flare'],
      'GPT-image-2.6-Sunburst': ['gpt-image-2.6-sunburst'],
    },
    primaryModelCapabilities: {
      [JUNLIAI_GPT_IMAGE_2_STANDARD_MODEL]: {
        imageSizes: ['STANDARD', '1K'],
        ratios: ['auto', '1:1', '16:9', '9:16', '4:3', '3:4'],
        maxImages: 6,
      },
      [JUNLIAI_MODEL]: {
        imageSizes: ['STANDARD', '1K', '2K', '4K'],
        ratios: ['auto', '1:1', '5:4', '9:16', '21:9', '16:9', '4:3', '3:2', '4:5', '3:4', '2:3'],
        maxImages: 6,
      },
      'gpt-image-2.5-flare': {
        imageSizes: ['1K'],
        ratios: ['1:1', '16:9', '9:16', '5:4', '4:3', '3:2', '4:5', '3:4'],
        maxImages: 9,
      },
      'gpt-image-2.5': {
        imageSizes: ['1K'],
        ratios: ['auto', '1:1', '16:9', '9:16', '5:4', '4:3', '3:2', '4:5', '3:4', '2:3', '21:9', '3:1', '1:4'],
        maxImages: 9,
      },
      'gpt-image-2.5-flare-firefly': {
        imageSizes: ['1K', '2K', '4K'],
        ratios: ['1:1', '16:9', '9:16', '4:3', '3:2', '3:4', '2:3'],
        maxImages: 10,
      },
      'gpt-image-2.5-sunburst': {
        imageSizes: ['1K'],
        ratios: ['1:1', '16:9', '9:16', '4:3', '21:9', '3:1', '4:5', '3:4', '1:4'],
        maxImages: 9,
      },
      'gpt-image-2.5-sunburst-firefly': {
        imageSizes: ['1K', '2K', '4K'],
        ratios: ['1:1', '16:9', '9:16', '5:4', '4:3', '3:2', '3:1', '3:4'],
        maxImages: 10,
      },
      // junli 2.6 模型能力（源自 img.junliai.org 模型目录）：
      // 经济版仅 1K，firefly 支持 1K/2K/4K；参考图张数按站点口径收到 9。
      'gpt-image-2.6-flare': {
        imageSizes: ['1K'],
        ratios: ['1:1', '16:9', '9:16', '5:4', '4:3', '3:2', '4:5', '3:4'],
        maxImages: 9,
      },
      'gpt-image-2.6-sunburst': {
        imageSizes: ['1K'],
        ratios: ['1:1', '16:9', '9:16', '4:3', '21:9', '3:1', '4:5', '3:4', '1:4'],
        maxImages: 9,
      },
      'gpt-image-2.6-flare-firefly': {
        imageSizes: ['1K', '2K', '4K'],
        ratios: ['1:1', '16:9', '9:16', '4:3', '3:2', '5:4', '21:9', '4:5', '3:4', '2:3'],
        maxImages: 9,
      },
      'gpt-image-2.6-sunburst-firefly': {
        imageSizes: ['1K', '2K', '4K'],
        ratios: ['1:1', '16:9', '9:16', '4:3', '3:2', '21:9', '3:4', '2:3', '4:5', '4:1'],
        maxImages: 9,
      },
      // 新增「超分放大」cf 渠道（junli 1 积分/张，1K/2K/4K，最多 15 张参考图）。
      // 参考图张数按站点口径收到 9（gpt-image-2 收到 6），与同系列经济版一致。
      'gpt-image-2-cf': {
        imageSizes: ['STANDARD', '1K', '2K', '4K'],
        ratios: ['auto', '1:1', '16:9', '9:16', '4:3', '21:9', '3:4', '2:3'],
        maxImages: 6,
      },
      'gpt-image-2.5-flare-cf': {
        imageSizes: ['1K', '2K', '4K'],
        ratios: ['1:1', '16:9', '9:16', '4:3', '3:2', '21:9', '3:4', '2:3', '4:5'],
        maxImages: 9,
      },
      'gpt-image-2.5-sunburst-cf': {
        imageSizes: ['1K', '2K', '4K'],
        ratios: ['1:1', '16:9', '9:16', '4:3', '3:2', '21:9', '4:5', '3:4', '2:3'],
        maxImages: 9,
      },
      'gpt-image-2.6-flare-cf': {
        imageSizes: ['1K', '2K', '4K'],
        ratios: ['1:1', '16:9', '9:16', '4:3', '3:2', '21:9', '3:4', '2:3'],
        maxImages: 9,
      },
      'gpt-image-2.6-sunburst-cf': {
        imageSizes: ['1K', '2K', '4K'],
        ratios: ['1:1', '16:9', '9:16', '4:3', '3:2', '21:9', '3:4', '2:3'],
        maxImages: 9,
      },
      'grok-image': {
        imageSizes: ['1K', '2K'],
        ratios: ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9'],
        maxImages: 3,
      },
    },
    isPrimaryEnabled: async (input) => {
      const routing = await providerRouting!.get();
      const resolution = routingResolution(input.imageSize);
      if (input.modelId === 'GPT-image-2.6-Flare' || input.modelId === 'GPT-image-2.6-Sunburst') {
        const routes = input.modelId === 'GPT-image-2.6-Flare'
          ? routing.flare26Routes[resolution]
          : routing.sunburst26Routes[resolution];
        return isProviderEnabled(routes, 'junliai-economy')
          || isProviderEnabled(routes, 'junliai-firefly')
          || isProviderEnabled(routes, 'junliai-cf');
      }
      if (input.modelId === 'GPT-image-2.5-Flare' || input.modelId === 'GPT-image-2.5-Sunburst') {
        const routes = input.modelId === 'GPT-image-2.5-Flare'
          ? routing.flareRoutes[resolution]
          : routing.sunburstRoutes[resolution];
        return isProviderEnabled(routes, 'junliai-economy')
          || isProviderEnabled(routes, 'junliai-firefly')
          || isProviderEnabled(routes, 'junliai-gpt-image-25')
          || isProviderEnabled(routes, 'junliai-cf');
      }
      return input.modelId === 'Nano_Banana_Pro'
        ? isProviderEnabled(routing.bananaRoutes[resolution], 'junliai')
          || isProviderEnabled(routing.bananaRoutes[resolution], 'junliai-nano-banana-2')
        : input.modelId === 'Grok_Image'
          ? isProviderEnabled(routing.grokImageRoutes[resolution], 'junliai-grok')
          : isProviderEnabled(routing.image2Routes[resolution], 'junliai-economy')
            || isProviderEnabled(routing.image2Routes[resolution], 'junliai-firefly')
            || isProviderEnabled(routing.image2Routes[resolution], 'junliai-gpt-image-25')
            || isProviderEnabled(routing.image2Routes[resolution], 'junliai-cf');
    },
    isPrimaryModelEnabled: async (input, upstreamModel) => {
      const routing = await providerRouting!.get();
      const resolution = routingResolution(input.imageSize);
      if (input.modelId === 'Nano_Banana_Pro') {
        return upstreamModel === 'nano-banana-2'
          ? isProviderEnabled(routing.bananaRoutes[resolution], 'junliai-nano-banana-2')
          : isProviderEnabled(routing.bananaRoutes[resolution], 'junliai');
      }
      if (input.modelId === 'Grok_Image') {
        return isProviderEnabled(routing.grokImageRoutes[resolution], 'junliai-grok');
      }
      // GPT-image-2.5 Flare / Sunburst 有独立渠道组：变体主渠道 → junliai-economy，
      // 通用 gpt-image-2.5 → junliai-gpt-image-25，*firefly → junliai-firefly，*-cf → junliai-cf。
      if (input.modelId === 'GPT-image-2.6-Flare' || input.modelId === 'GPT-image-2.6-Sunburst') {
        const routes = input.modelId === 'GPT-image-2.6-Flare'
          ? routing.flare26Routes[resolution]
          : routing.sunburst26Routes[resolution];
        if (upstreamModel.endsWith('-cf')) {
          return isProviderEnabled(routes, 'junliai-cf');
        }
        if (upstreamModel.endsWith('-firefly')) {
          return isProviderEnabled(routes, 'junliai-firefly');
        }
        return isProviderEnabled(routes, 'junliai-economy');
      }
      if (input.modelId === 'GPT-image-2.5-Flare' || input.modelId === 'GPT-image-2.5-Sunburst') {
        const routes = input.modelId === 'GPT-image-2.5-Flare'
          ? routing.flareRoutes[resolution]
          : routing.sunburstRoutes[resolution];
        if (upstreamModel === 'gpt-image-2.5') {
          return isProviderEnabled(routes, 'junliai-gpt-image-25');
        }
        if (upstreamModel.endsWith('-cf')) {
          return isProviderEnabled(routes, 'junliai-cf');
        }
        if (upstreamModel.endsWith('-firefly')) {
          return isProviderEnabled(routes, 'junliai-firefly');
        }
        return isProviderEnabled(routes, 'junliai-economy');
      }
      // GPT-image-2 / GPT-image-2.5-* 系列：firefly 上游（前缀 firefly-* 或后缀 *-firefly）走 junliai-firefly，
      // *-cf 走 junliai-cf，其余走 junliai-economy
      if (upstreamModel.endsWith('-cf')) {
        return isProviderEnabled(routing.image2Routes[resolution], 'junliai-cf');
      }
      if (upstreamModel.startsWith('firefly-gpt-image-2') || upstreamModel.endsWith('-firefly')) {
        return isProviderEnabled(routing.image2Routes[resolution], 'junliai-firefly');
      }
      if (upstreamModel === 'gpt-image-2.5') {
        return isProviderEnabled(routing.image2Routes[resolution], 'junliai-gpt-image-25');
      }
      return isProviderEnabled(routing.image2Routes[resolution], 'junliai-economy');
    },
    timeoutMs: JUNLIAI_TIMEOUT_MS,
    failureThreshold: JUNLIAI_FAILURE_THRESHOLD,
    transientCooldownMs: JUNLIAI_TRANSIENT_COOLDOWN_MS,
    quotaCooldownMs: JUNLIAI_QUOTA_COOLDOWN_MS,
    authCooldownMs: JUNLIAI_AUTH_COOLDOWN_MS,
    store: {
      get: async (upstreamModel = JUNLIAI_MODEL) => {
        const raw = await visionaryDocSyncStore.get(
          `${JUNLIAI_CIRCUIT_SETTING_KEY}:${upstreamModel}`,
          '',
        );
        if (!raw) return null;
        try {
          return JSON.parse(raw);
        } catch {
          return null;
        }
      },
      set: (state, upstreamModel = JUNLIAI_MODEL) => visionaryDocSyncStore.set(
        `${JUNLIAI_CIRCUIT_SETTING_KEY}:${upstreamModel}`,
        JSON.stringify(state),
      ),
    },
    fallback: callVisionaryGeneration,
    onAttempt: async (attempt) => {
      const requestId = await tryRecordGenerationRequest(attempt);
      if (attempt.success && requestId && attempt.requestContext) {
        attempt.requestContext.successfulRequestId = requestId;
      }
      await tryRecordProviderDiagnostics({
        traceId: attempt.traceId,
        modelId: attempt.modelId,
        provider: attempt.provider,
        configuration: attempt.configuration,
        durationMs: attempt.durationMs,
        success: attempt.success,
        failureReason: attempt.failureReason,
        errorMessage: attempt.errorMessage,
        sourceModel: attempt.sourceModel,
        prompt: attempt.prompt,
        requestContext: attempt.requestContext,
      });
    },
  });
  if (USE_SUPABASE) {
    // 启动即探测 Supabase 表结构完整性：缺列会让写历史等操作每次都失败，
    // 必须在启动日志里第一时间暴露，而不是等用户报错后再排查。
    void getSupabaseDb()
      .then((db) => db.verifySchemaHealth())
      .then((issues) => {
        if (issues.length === 0) return;
        console.error(
          '[schema] Supabase 表结构不完整，生成历史/请求记录等写入会持续失败！'
          + '请在 Supabase Dashboard → SQL Editor 按 supabase-schema.sql 补齐后重启服务：\n'
          + issues.map((issue) => `  - ${issue}`).join('\n'),
        );
      })
      .catch((error) => console.warn('[schema] startup schema health check failed:', error));
  }
  if (USE_SUPABASE && !IS_VERCEL) {
    startBusinessDataBackupScheduler();
  } else if (!IS_VERCEL) {
    startSqliteBackupScheduler({
      sourceFile: DB_FILE,
      backupDir: path.join(DATA_DIR, 'sqlite-backups'),
      label: 'daily',
      retentionCount: Math.floor(boundedEnvNumber('SQLITE_BACKUP_RETENTION_COUNT', 7, 1, 1_000)),
      onBackup: async () => {
        await uploadLatestBackupToR2({
          backupDir: path.join(DATA_DIR, 'sqlite-backups'),
          bucketPrefix: process.env.R2_BACKUP_PREFIX || 'backups/sqlite',
          label: 'daily',
          retentionCount: Math.floor(boundedEnvNumber('R2_BACKUP_RETENTION_COUNT', 30, 1, 1_000)),
        });
      },
    });
  }

  const app = express();
  app.set('trust proxy', 'loopback');
  const hasDistBuild = !IS_VERCEL && (await pathExists(path.join(DIST_DIR, 'index.html')));
  let invitePopupClaimQueue: Promise<unknown> = Promise.resolve();

  app.use((req, res, next) => {
    const startedAt = Date.now();
    res.on('finish', () => {
      const durationMs = Date.now() - startedAt;
      if (durationMs >= 1_000) {
        console.warn(`[slow-request] ${req.method} ${req.path} status=${res.statusCode} duration=${durationMs}ms`);
      }
    });
    next();
  });

  app.use((req, res, next) => {
    const originHeader = req.headers.origin;
    if (originHeader && isAllowedOrigin(originHeader)) {
      res.setHeader('Access-Control-Allow-Origin', originHeader);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-API-Key, Idempotency-Key');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(async (req, res, next) => {
    const isMutation = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    const isDatabaseRoute = req.path.startsWith('/api') || req.path.startsWith('/v1');
    if (!isMutation || !isDatabaseRoute || !(await pathExists(DATABASE_MIGRATION_LOCK_FILE))) {
      next();
      return;
    }
    res.setHeader('Retry-After', '30');
    res.status(503).json({ error: 'Database migration is in progress. Please retry shortly.' });
  });

  // Job state, balances, and generation history change on every request. These
  // headers also prevent Cloudflare from replaying an older polling response.
  app.use((req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/v1')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
      res.setHeader('Surrogate-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
    }
    next();
  });

  app.use((req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/v1')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
      res.setHeader('Surrogate-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
    }
    next();
  });

  app.use((req, res, next) => {
    const rawHost = normalizeString(req.headers.host);
    const hostname = rawHost.replace(/:\d+$/, '');
    const acceptHeader = normalizeString(req.headers.accept).toLowerCase();
    const prefersHtml = acceptHeader.includes('text/html') || acceptHeader.includes('*/*');
    const isHtmlRequest = (req.method === 'GET' || req.method === 'HEAD') && prefersHtml;
    const isAssetRequest =
      req.path.startsWith('/api') || req.path.startsWith('/assets') || req.path.startsWith('/uploads');
    const isLocalHost =
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === DEFAULT_HOST ||
      hostname === '';
    const isCanonicalHost =
      hostname === CANONICAL_WEB_HOST || hostname === `www.${CANONICAL_WEB_HOST}`;

    if (CANONICAL_WEB_HOST && isHtmlRequest && !isAssetRequest && !isLocalHost && !isCanonicalHost) {
      res.redirect(301, `${CANONICAL_WEB_ORIGIN}${req.originalUrl}`);
      return;
    }

    next();
  });

  app.use(
    compression({
      threshold: 1024,
    }),
  );

  app.use(express.json({ limit: `${MAX_IMAGE_REQUEST_BODY_MB}mb` }));
  app.use(express.urlencoded({ extended: false, limit: '2mb' }));

  const generationLoadControlPayload = () => {
    const pressure = generationResourceMonitor.status();
    return {
      acceptingNewTasks: !pressure.paused,
      pressurePaused: pressure.paused,
      pressureReasons: pressure.reasons,
      cpuPercent: pressure.snapshot.cpuPercent,
      memoryUsedPercent: pressure.snapshot.memoryUsedPercent,
      availableMemoryMb: pressure.snapshot.availableMemoryMb,
      eventLoopLagMs: pressure.snapshot.eventLoopLagMs,
      sampledAt: pressure.snapshot.sampledAt,
      queue: generationWorkQueue.stats(),
    };
  };

  // 闈欐€佹枃浠舵湇鍔′粎鏈湴鐜
  if (!IS_VERCEL) {
    if (R2_STORAGE) {
      // 历史记录里存的是 /uploads/... 路径、对象却在 R2（见 legacyAssetObjectKey），所以默认 302 过去。
      // 例外：R2 上传失败后走本地兜底存下来的图（日志标记 [r2-fallback]），R2 里压根没有这个 key，
      // 照旧跳转只会拿到一个裂图。因此本地磁盘确实存在该文件时，交给下面的 express.static 直接读盘。
      app.get(/^\/uploads\/(?:generated|thumbnails)\/[^/]+$/, async (req, res, next) => {
        const key = legacyAssetObjectKey(req.path);
        if (!key) {
          next();
          return;
        }
        if (await pathExists(path.join(UPLOADS_DIR, key))) {
          next();
          return;
        }
        res.redirect(302, R2_STORAGE.publicUrl(key));
      });
    }
    app.use('/uploads', express.static(UPLOADS_DIR));
  }

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      userStorage: USE_SUPABASE ? 'Supabase' : 'SQLite',
      databaseProvider: DATABASE_PROVIDER,
      imageStorageProvider: R2_STORAGE ? 'r2' : 'local-filesystem',
      generatedImageStorage: {
        localFallbackEnabled: R2_LOCAL_FALLBACK,
        localFallbackCount: generatedImageLocalFallbacks.count,
        lastLocalFallbackAt: generatedImageLocalFallbacks.lastAt,
        lastLocalFallbackReason: generatedImageLocalFallbacks.lastReason,
      },
      loadControl: generationLoadControlPayload(),
    });
  });

  // 公开定价：API 文档页对未登录访客也要显示后台真实价格。
  // 只暴露价格与更新时间，不含渠道、密钥等任何敏感信息。
  app.get('/api/public/pricing', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ modelCreditPricing: activeModelCreditPricing });
  });

  app.get('/api/ready', async (_req, res) => {
    try {
      if (USE_SUPABASE) {
        await (await getSupabaseDb()).checkConnection();
      } else {
        await withReadDb((db) => {
          ensureSchema(db);
          db.exec('SELECT 1');
        });
      }
      res.json({
        ok: true,
        databaseProvider: DATABASE_PROVIDER,
        imageStorageProvider: R2_STORAGE ? 'r2' : 'local-filesystem',
        loadControl: generationLoadControlPayload(),
      });
    } catch (error) {
      console.error('[ready] database check failed:', error);
      res.status(503).json({ ok: false, databaseProvider: DATABASE_PROVIDER });
    }
  });

  // ─── 部署文件上传端点 ─────────────────────────────────────────────────
  // 只负责接收发布包并存入 .deploy-incoming 目录，
  // 由 auto-deploy-watcher.sh (cron) 独立处理部署，与业务进程解耦。
  const DEPLOY_SECRET = process.env.DEPLOY_SECRET;
  app.post(
    '/api/upload-release',
    express.raw({ type: 'application/octet-stream', limit: '100mb' }),
    async (req, res) => {
      if (DEPLOY_SECRET) {
        const provided = req.headers['x-deploy-secret'];
        if (!provided || provided !== DEPLOY_SECRET) {
          console.warn('[upload-release] 未授权的上传请求');
          res.status(401).json({ error: 'Unauthorized' });
          return;
        }
      }

      const incomingDir = path.join(ROOT_DIR, '.deploy-incoming');
      try {
        await fs.mkdir(incomingDir, { recursive: true });
        const archiveName = `release-${Date.now()}.tar.gz`;
        const archivePath = path.join(incomingDir, archiveName);
        await fs.writeFile(archivePath, req.body);
        console.log('[upload-release] 发布包已保存:', archivePath, '大小:', req.body.length);
        res.json({ ok: true, file: archiveName });
      } catch (err) {
        console.error('[upload-release] 保存发布包失败:', err);
        res.status(500).json({ error: 'Failed to save release archive' });
      }
    },
  );

  // 过渡期：旧端点 /api/deploy 转发到 upload-release，首次部署后即可移除
  app.post(
    '/api/deploy',
    express.raw({ type: 'application/octet-stream', limit: '100mb' }),
    async (req, res) => {
      if (DEPLOY_SECRET) {
        const provided = req.headers['x-deploy-secret'];
        if (!provided || provided !== DEPLOY_SECRET) {
          res.status(401).json({ error: 'Unauthorized' });
          return;
        }
      }
      const incomingDir = path.join(ROOT_DIR, '.deploy-incoming');
      try {
        await fs.mkdir(incomingDir, { recursive: true });
        const archiveName = `release-${Date.now()}.tar.gz`;
        const archivePath = path.join(incomingDir, archiveName);
        await fs.writeFile(archivePath, req.body);
        console.log('[deploy-legacy] 发布包已保存:', archivePath, '大小:', req.body.length);
        res.json({ ok: true, file: archiveName });
      } catch (err) {
        console.error('[deploy-legacy] 保存发布包失败:', err);
        res.status(500).json({ error: 'Failed to save release archive' });
      }
    },
  );

  // 部署状态查询端点（供 GitHub Actions 确认，数据由 cron 守护脚本写入）
    app.get('/api/deploy/status', async (_req, res) => {
      // 部署状态必须每次直读服务器文件，禁止 CDN、代理或浏览器缓存旧的 running 响应。
      res.set({
        'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
        Pragma: 'no-cache',
        Expires: '0',
        'Surrogate-Control': 'no-store',
      });
      const statusFile = '/tmp/nano-banana-deploy.status';
      const deployLog = '/tmp/nano-banana-deploy.log';
      try {
        const content = (await fs.readFile(statusFile, 'utf-8')).trim();
	        const code = Number.parseInt(content, 10);
	        const log = await fs.readFile(deployLog, 'utf-8').catch(() => '');
	        // 非数字内容（如 "running"）表示部署仍在进行中
	        if (Number.isNaN(code)) {
	          res.json({ status: content === 'running' ? 'running' : 'failed', log: log.slice(-4000) });
	        } else {
	          res.json({ status: 'completed', exitCode: code, ok: code === 0, log: log.slice(-4000) });
	        }
      } catch {
        const log = await fs.readFile(deployLog, 'utf-8').catch(() => '');
        const recent = log.slice(-4000);
        const failed = /错误:|失败|超时|exit=1|部署结束, exit=[1-9]/.test(recent);
        res.json({ status: failed ? 'failed' : 'running', log: recent });
      }
    });

  app.get('/api/notifications', requireAuth, async (req, res) => {
    try {
      res.json(await notificationService.listForUser(req.authUser!.userId));
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : '获取通知失败' });
    }
  });

  app.post('/api/notifications/read-all', requireAuth, async (req, res) => {
    try {
      await notificationService.markAllRead(req.authUser!.userId);
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : '更新通知失败' });
    }
  });

  app.post('/api/notifications/:id/read', requireAuth, async (req, res) => {
    try {
      await notificationService.mark(req.authUser!.userId, String(req.params.id), 'readIds');
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : '更新通知失败' });
    }
  });

  app.post('/api/notifications/:id/popup-shown', requireAuth, async (req, res) => {
    try {
      await notificationService.markPopupShownAndAllRead(req.authUser!.userId, String(req.params.id));
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : '更新通知失败' });
    }
  });

  app.get('/api/admin/notifications', requireAuth, requireAdmin, async (_req, res) => {
    try {
      res.json(await notificationService.listAdmin());
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : '获取通知失败' });
    }
  });

  app.post('/api/admin/notifications', requireAuth, requireAdmin, async (req, res) => {
    try {
      const notification = await notificationService.create(req.body || {}, req.authUser!.username);
      res.status(201).json({ notification });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : '创建通知失败' });
    }
  });

  app.put('/api/admin/notifications/:id', requireAuth, requireAdmin, async (req, res) => {
    try {
      const notification = await notificationService.update(String(req.params.id), req.body || {});
      if (!notification) {
        res.status(404).json({ error: '通知不存在' });
        return;
      }
      res.json({ notification });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : '更新通知失败' });
    }
  });

  app.post('/api/admin/notifications/:id/publish', requireAuth, requireAdmin, async (req, res) => {
    try {
      const notification = await notificationService.setStatus(String(req.params.id), 'published');
      if (!notification) {
        res.status(404).json({ error: '通知不存在' });
        return;
      }
      res.json({ notification });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : '发布通知失败' });
    }
  });

  app.post('/api/admin/notifications/:id/archive', requireAuth, requireAdmin, async (req, res) => {
    try {
      const notification = await notificationService.setStatus(String(req.params.id), 'archived');
      if (!notification) {
        res.status(404).json({ error: '通知不存在' });
        return;
      }
      res.json({ notification });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : '归档通知失败' });
    }
  });

  app.delete('/api/admin/notifications/:id', requireAuth, requireAdmin, async (req, res) => {
    try {
      const removed = await notificationService.remove(String(req.params.id));
      if (!removed) {
        res.status(404).json({ error: '通知不存在' });
        return;
      }
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : '删除通知失败' });
    }
  });

  app.post('/api/ui/invite-popup/claim', async (req, res) => {
    const clientIp = normalizeString(req.ip || req.socket.remoteAddress).replace(/^::ffff:/, '');
    if (!clientIp) {
      res.json({ shouldShow: false });
      return;
    }
    const settingKey = `${INVITE_POPUP_IP_SETTING_PREFIX}${sha256Digest(clientIp).slice(0, 40)}`;
    const claim = async () => {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        const existing = await db.getSetting(settingKey, '');
        if (existing) return false;
        await db.setSetting(settingKey, nowIso());
        return true;
      }
      return withWriteDb((db) => {
        ensureSchema(db);
        if (getSetting(db, settingKey, '')) return false;
        setSetting(db, settingKey, nowIso());
        return true;
      });
    };
    const result = invitePopupClaimQueue.then(claim, claim);
    invitePopupClaimQueue = result.then(() => undefined, () => undefined);
    try {
      res.json({ shouldShow: await result });
    } catch (error) {
      console.error('[invite-popup] claim failed:', error);
      res.json({ shouldShow: false });
    }
  });

  // 鈹€鈹€鈹€ 娉ㄥ唽 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  app.post('/api/auth/register', async (req, res) => {
    const username = normalizeString(req.body?.username);
    const password = normalizeString(req.body?.password);
    const email = normalizeString(req.body?.email) || null;

    if (!username || !password) {
      res.status(400).json({ error: 'Username and password are required' });
      return;
    }

    if (username.length < 3 || password.length < 6) {
      res.status(400).json({ error: 'Username must be 3+ chars and password 6+ chars' });
      return;
    }

    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();

        const existing = await db.findUserByUsername(username);
        if (existing) {
          res.status(409).json({ error: 'Username already exists' });
          return;
        }

        const passwordHash = await bcrypt.hash(password, 10);
        const user = await db.createUser(username, passwordHash, email);
        await db.ensureUserCredits(user.id, username, 0);

        const authUser = { userId: user.id, username };
        res.status(201).json({
          token: await issueExclusiveToken(authUser),
          user: await getPublicUser(authUser),
        });
        return;
      }

      // SQLite 模式：bcrypt 哈希耗时约百毫秒且按事件循环分片执行，必须在事务外完成，
      // 否则写锁窗口期内其它请求会串入这个未提交的事务。
      const passwordHash = await bcrypt.hash(password, 10);
      const result = await withWriteDb((db) => {
        ensureSchema(db);

        const existing = getOne<{ id: number }>(db, 'SELECT id FROM users WHERE username = ?', [username]);
        if (existing) {
          return null;
        }

        db.run(
          'INSERT INTO users (username, password_hash, email, created_at) VALUES (?, ?, ?, ?)',
          [username, passwordHash, email, nowIso()],
        );
        const legacyUserId = lastInsertId(db);
        const externalUserId = resolveExternalUserId(db, legacyUserId, username);
        ensureUserCredits(db, externalUserId, username, 0);
        return { authUser: { userId: externalUserId, username } };
      });

      if (!result) {
        res.status(409).json({ error: 'Username already exists' });
        return;
      }

      res.status(201).json({
        token: await issueExclusiveToken(result.authUser),
        user: await getPublicUser(result.authUser),
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Register failed' });
    }
  });

  // 鈹€鈹€鈹€ 鐧诲綍 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  app.post('/api/auth/login', async (req, res) => {
    const username = normalizeString(req.body?.username);
    const password = normalizeString(req.body?.password);

    if (!username || !password) {
      res.status(400).json({ error: 'Username and password are required' });
      return;
    }

    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();

        const record = await db.findUserByUsername(username);
        if (!record) {
          res.status(401).json({ error: 'Invalid username or password' });
          return;
        }

        const matches = await bcrypt.compare(password, record.password_hash);
        if (!matches) {
          res.status(401).json({ error: 'Invalid username or password' });
          return;
        }

        const authUser = { userId: record.id, username: record.username };
        const token = await issueExclusiveToken(authUser);
        void db.ensureUserCredits(record.id, record.username, 0).catch((error) => {
          console.error('[auth] background credit maintenance failed:', error);
        });

        res.json({
          token,
          user: await getPublicUser(authUser),
        });
        return;
      }

      // SQLite 妯″紡
      const readUser = await withReadDb(async (db) => {
        ensureSchema(db);
        const record = getOne<{
          id: number;
          username: string;
          password_hash: string;
          external_user_id: string | null;
          credit_user_id: string | null;
        }>(
          db,
          `
            SELECT
              u.id,
              u.username,
              u.password_hash,
              m.supabase_user_id AS external_user_id,
              c.user_id AS credit_user_id
            FROM users u
            LEFT JOIN user_migrations m ON m.legacy_user_id = u.id
            LEFT JOIN user_credits c ON c.user_id = m.supabase_user_id
            WHERE u.username = ?
          `,
          [username],
        );

        if (!record) return null;

        const matches = await bcrypt.compare(password, String(record.password_hash || ''));
        if (!matches) return null;

        return {
          legacyUserId: Number(record.id),
          username: String(record.username || username),
          externalUserId: normalizeString(record.external_user_id),
          hasCredits: Boolean(record.credit_user_id),
        };
      });

      const user = readUser && readUser.externalUserId && readUser.hasCredits
        ? { id: readUser.externalUserId, username: readUser.username }
        : readUser
          ? await withWriteDb((db) => {
              ensureSchema(db);
              const externalUserId = resolveExternalUserId(db, readUser.legacyUserId, readUser.username);
              ensureUserCredits(db, externalUserId, readUser.username, 0);
              return { id: externalUserId, username: readUser.username };
            })
          : null;

      if (!user) {
        res.status(401).json({ error: 'Invalid username or password' });
        return;
      }

      res.json({
        token: await issueExclusiveToken({ userId: user.id, username: user.username }),
        user: await getPublicUser({ userId: user.id, username: user.username }),
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Login failed' });
    }
  });

  // 鈹€鈹€鈹€ 閭€璇风爜鐧诲綍 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  app.post('/api/auth/invite', async (req, res) => {
    const code = normalizeString(req.body?.code).toUpperCase();

    if (!code) {
      res.status(400).json({ error: 'Invite code is required' });
      return;
    }

    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        await db.reclaimLowBalanceInviteCodes();

        const invite = await db.getInviteCode(code);
        if (!invite) {
          res.status(401).json({ error: 'Invalid invite code' });
          return;
        }

        const credits = invite.credits;
        const redeemedBy = invite.redeemed_by || '';
        if (!redeemedBy && credits <= 0) {
          res.status(401).json({ error: 'Invalid invite code' });
          return;
        }

        const username = `invite-${code.slice(-4).toLowerCase()}`;
        const inviteUser = await db.findOrCreateInviteUser(username);
        const userId = inviteUser.id;

        if (!redeemedBy) {
          await db.redeemInviteCode(code, userId);
          await db.ensureUserCredits(userId, username, credits);
        } else if (redeemedBy !== userId) {
          await db.migrateLegacyInviteUserId(redeemedBy, userId, username);
          await db.redeemInviteCode(code, userId);
          await db.ensureUserCredits(userId, username, 0);
        } else {
          await db.ensureUserCredits(userId, username, 0);
        }

        const authUser = { userId, username };
        res.json({
          token: await issueExclusiveToken(authUser),
          user: await getPublicUser(authUser),
        });
        return;
      }

      // SQLite 妯″紡
      const inviteUser = await withWriteDb((db) => {
        ensureSchema(db);
        reclaimLowBalanceInviteCodes(db);
        const invite = getOne<Record<string, unknown>>(db, 'SELECT * FROM invite_codes WHERE code = ?', [code]);
        if (!invite) return null;

        const credits = Number(invite.credits || 0);
        const redeemedBy = normalizeString(invite.redeemed_by);
        if (!redeemedBy && credits <= 0) return null;
        const digest = sha256Digest(code);
        const userId = redeemedBy || `invite-${digest}`;
        const username = `invite-${code.slice(-4).toLowerCase()}`;

        if (!redeemedBy) {
          db.run('UPDATE invite_codes SET redeemed_by = ?, redeemed_at = ? WHERE code = ?', [userId, nowIso(), code]);
          ensureUserCredits(db, userId, username, credits);
        } else {
          ensureUserCredits(db, userId, username, 0);
        }

        return { id: userId, username };
      });

      if (!inviteUser) {
        res.status(401).json({ error: 'Invalid invite code' });
        return;
      }

      res.json({
        token: await issueExclusiveToken({ userId: inviteUser.id, username: inviteUser.username }),
        user: await getPublicUser({ userId: inviteUser.id, username: inviteUser.username }),
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Invite login failed' });
    }
  });

  // 鈹€鈹€鈹€ 鑾峰彇褰撳墠鐢ㄦ埛 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  let inviteRedemptionQueue: Promise<unknown> = Promise.resolve();
  const withInviteRedemptionLock = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = inviteRedemptionQueue.then(operation, operation);
    inviteRedemptionQueue = result.then(() => undefined, () => undefined);
    return result;
  };

  app.post('/api/user/redeem-invite', requireAuth, async (req, res) => {
    if (isInviteLoginUser(req.authUser!)) {
      res.status(403).json({ error: '邀请码登录账号不能再次兑换邀请码' });
      return;
    }

    const inviteCode = normalizeString(req.body?.code).toUpperCase();
    if (!inviteCode) {
      res.status(400).json({ error: '请输入邀请码' });
      return;
    }

    try {
      const redeemedCredits = await withInviteRedemptionLock(async () => {
        if (USE_SUPABASE) {
          const db = await getSupabaseDb();
          return db.claimInviteCodeForUser(
            inviteCode,
            req.authUser!.userId,
            req.authUser!.username,
          );
        }

        return withWriteDb((db) => {
          ensureSchema(db);
          try {
            const invite = getOne<Record<string, unknown>>(
              db,
              'SELECT code, credits, redeemed_by FROM invite_codes WHERE code = ?',
              [inviteCode],
            );
            const credits = getInviteRedemptionCredits(invite);

            ensureUserCredits(db, req.authUser!.userId, req.authUser!.username, 0);
            adjustUserTotalCredits(db, req.authUser!.userId, credits);
            db.run(
              'UPDATE invite_codes SET credits = 0, redeemed_by = ?, redeemed_at = ?, low_balance_since = NULL WHERE code = ? AND (redeemed_by IS NULL OR redeemed_by = \'\') AND credits = ?',
              [req.authUser!.userId, nowIso(), inviteCode, credits],
            );
            return credits;
          } catch (error) {
            throw error;
          }
        });
      });

      res.json({
        redeemedCredits,
        user: await getPublicUser(req.authUser!),
      });
    } catch (error) {
      const errorCode = error instanceof Error ? error.message : '';
      if (errorCode === INVITE_REDEMPTION_ERRORS.notFound) {
        res.status(404).json({ error: '邀请码不存在' });
        return;
      }
      if (errorCode === INVITE_REDEMPTION_ERRORS.alreadyRedeemed) {
        res.status(409).json({ error: '该邀请码已经兑换，不能重复使用' });
        return;
      }
      if (errorCode === INVITE_REDEMPTION_ERRORS.noCredits) {
        res.status(409).json({ error: '该邀请码没有可兑换积分' });
        return;
      }
      res.status(500).json({ error: error instanceof Error ? error.message : '兑换邀请码失败' });
    }
  });

  // ─── 团队管理：把自己的通用积分划拨给团队成员 ───
  type TeamMemberEntry = {
    userId: string;
    username: string;
    email: string;
    addedAt: string;
  };

  const TEAM_MEMBER_LIMIT = 50;

  function teamMembersSettingKey(ownerUserId: string) {
    return `team_members_v1:${ownerUserId}`;
  }

  function parseTeamMemberEntries(raw: string): TeamMemberEntry[] {
    const parsed = parseJsonSetting<unknown>(raw, []);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const record = item as Record<string, unknown>;
      const userId = normalizeString(record.userId);
      if (!userId) return [];
      return [{
        userId,
        username: normalizeString(record.username),
        email: normalizeString(record.email),
        addedAt: normalizeString(record.addedAt),
      }];
    });
  }

  async function readTeamMemberEntries(ownerUserId: string): Promise<TeamMemberEntry[]> {
    const key = teamMembersSettingKey(ownerUserId);
    if (USE_SUPABASE) {
      const db = await getSupabaseDb();
      return parseTeamMemberEntries(await db.getSetting(key, '[]'));
    }
    return withReadDb((db) => {
      ensureSchema(db);
      const row = getOne<{ value: string }>(db, 'SELECT value FROM app_settings WHERE key = ?', [key]);
      return parseTeamMemberEntries(String(row?.value || '[]'));
    });
  }

  async function writeTeamMemberEntries(ownerUserId: string, members: TeamMemberEntry[]) {
    const key = teamMembersSettingKey(ownerUserId);
    const serialized = JSON.stringify(members);
    if (USE_SUPABASE) {
      const db = await getSupabaseDb();
      await db.setSetting(key, serialized);
      return;
    }
    await withWriteDb((db) => {
      ensureSchema(db);
      setSetting(db, key, serialized);
    });
  }

  // 防御：成员若缺少 user_credits 行，先补一条，避免入账后余额被对账清零
  async function ensureTeamMemberCreditAccount(userId: string, username: string) {
    if (USE_SUPABASE) {
      const db = await getSupabaseDb();
      await db.ensureUserCredits(userId, username, 0);
      return;
    }
    await withWriteDb((db) => {
      ensureSchema(db);
      ensureUserCredits(db, userId, username, 0);
    });
  }

  type TeamUserProfile = { userId: string; username: string; email: string };

  // 按用户名或邮箱匹配站内已注册账号
  async function findRegisteredTeamUser(identifier: string): Promise<TeamUserProfile | null> {
    const value = normalizeString(identifier).toLowerCase();
    if (!value) return null;
    if (USE_SUPABASE) {
      const db = await getSupabaseDb();
      const users = await db.getRegisteredUsers();
      const matched = users.find(
        (item) => String(item.username || '').toLowerCase() === value
          || String(item.email || '').toLowerCase() === value,
      );
      return matched
        ? { userId: matched.user_id, username: matched.username, email: normalizeString(matched.email) }
        : null;
    }
    return withReadDb((db) => {
      ensureSchema(db);
      const row = getOne<Record<string, unknown>>(
        db,
        `SELECT COALESCE(m.supabase_user_id, CAST(u.id AS TEXT)) AS user_id, u.username, u.email
         FROM users u
         LEFT JOIN user_migrations m ON m.legacy_user_id = u.id
         WHERE LOWER(u.username) = ? OR LOWER(COALESCE(u.email, '')) = ?
         LIMIT 1`,
        [value, value],
      );
      if (!row) return null;
      return {
        userId: normalizeString(row.user_id),
        username: normalizeString(row.username),
        email: normalizeString(row.email),
      };
    });
  }

  async function buildTeamOverview(ownerUserId: string, ownerUsername: string) {
    const [members, ownerCredits] = await Promise.all([
      readTeamMemberEntries(ownerUserId),
      getUserCreditDetails(ownerUserId),
    ]);
    const memberPayloads = await Promise.all(members.map(async (member) => {
      let generalCredits = 0;
      try {
        generalCredits = (await getUserCreditDetails(member.userId)).creditBalances.general;
      } catch (error) {
        console.error(`[team] load member credits failed (${member.userId}):`, error);
      }
      return { ...member, generalCredits };
    }));
    return {
      owner: {
        userId: ownerUserId,
        username: ownerUsername,
        generalCredits: ownerCredits.creditBalances.general,
        creditBalances: ownerCredits.creditBalances,
      },
      members: memberPayloads,
    };
  }

  app.get('/api/team', requireAuth, async (req, res) => {
    try {
      res.json(await buildTeamOverview(req.authUser!.userId, req.authUser!.username));
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : '加载团队信息失败' });
    }
  });

  app.post('/api/team/members', requireAuth, async (req, res) => {
    const identifier = normalizeString(req.body?.identifier);
    if (!identifier) {
      res.status(400).json({ error: '请输入成员的用户名或邮箱' });
      return;
    }
    const owner = req.authUser!;
    try {
      const candidate = await findRegisteredTeamUser(identifier);
      if (!candidate) {
        res.status(404).json({ error: '没有找到该账号，请确认用户名或邮箱' });
        return;
      }
      if (candidate.userId === owner.userId) {
        res.status(400).json({ error: '不能把自己添加为团队成员' });
        return;
      }
      const members = await readTeamMemberEntries(owner.userId);
      if (members.some((item) => item.userId === candidate.userId)) {
        res.status(409).json({ error: '该账号已在你的团队中' });
        return;
      }
      if (members.length >= TEAM_MEMBER_LIMIT) {
        res.status(400).json({ error: `团队成员最多 ${TEAM_MEMBER_LIMIT} 个` });
        return;
      }
      await writeTeamMemberEntries(owner.userId, [
        ...members,
        { ...candidate, addedAt: nowIso() },
      ]);
      res.status(201).json(await buildTeamOverview(owner.userId, owner.username));
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : '添加团队成员失败' });
    }
  });

  app.delete('/api/team/members/:memberUserId', requireAuth, async (req, res) => {
    const memberUserId = normalizeString(req.params.memberUserId);
    const owner = req.authUser!;
    try {
      const members = await readTeamMemberEntries(owner.userId);
      const nextMembers = members.filter((item) => item.userId !== memberUserId);
      if (nextMembers.length === members.length) {
        res.status(404).json({ error: '该账号不在你的团队中' });
        return;
      }
      await writeTeamMemberEntries(owner.userId, nextMembers);
      res.json(await buildTeamOverview(owner.userId, owner.username));
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : '移除团队成员失败' });
    }
  });

  app.post('/api/team/transfer', requireAuth, async (req, res) => {
    const owner = req.authUser!;
    const memberUserId = normalizeString(req.body?.memberUserId);
    const credits = Math.floor(Number(req.body?.credits));
    if (!memberUserId) {
      res.status(400).json({ error: '请选择要转入积分的成员' });
      return;
    }
    if (!Number.isFinite(credits) || credits <= 0) {
      res.status(400).json({ error: '转入积分必须是大于 0 的整数' });
      return;
    }
    try {
      const members = await readTeamMemberEntries(owner.userId);
      const member = members.find((item) => item.userId === memberUserId);
      if (!member) {
        res.status(404).json({ error: '该账号不在你的团队中' });
        return;
      }
      const ownerCredits = await getUserCreditDetails(owner.userId);
      if (ownerCredits.creditBalances.general < credits) {
        res.status(400).json({ error: `通用积分不足，当前可用 ${ownerCredits.creditBalances.general}` });
        return;
      }
      // 先扣自己的通用积分，再给成员账户加成；成员入账失败时把积分退回自己。
      const debited = await debitUserCredits(owner.userId, 'general', credits);
      try {
        await ensureTeamMemberCreditAccount(memberUserId, member.username);
        await rechargeUserCreditPools(memberUserId, { gpt: 0, banana: 0, general: credits });
      } catch (error) {
        await refundUserCredits(owner.userId, debited.debit).catch((refundError) => {
          console.error('[team] refund owner credits after transfer failure failed:', refundError);
        });
        throw error;
      }
      res.json({
        ...(await buildTeamOverview(owner.userId, owner.username)),
        transferredCredits: credits,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : '划转积分失败';
      if (message === 'INSUFFICIENT_BUCKET_CREDITS') {
        res.status(400).json({ error: '通用积分不足' });
        return;
      }
      res.status(500).json({ error: message });
    }
  });

  app.get('/api/auth/me', requireAuth, async (req, res) => {
    try {
      res.json({ user: await getPublicUser(req.authUser!) });
    } catch (error) {
      console.error('[auth] load current user failed:', error);
      res.status(503).json({ code: 'AUTH_PROFILE_UNAVAILABLE', error: 'User profile is temporarily unavailable' });
    }
  });

  // 鈹€鈹€鈹€ 妯″瀷鍒楄〃 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  app.get('/api/user/promo-coupon', requireAuth, async (req, res) => {
    try {
      const coupon = await getOrRefreshPromoCoupon(req.authUser!);
      res.json({ coupon });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Fetch promo coupon failed' });
    }
  });

  app.post('/api/user/promo-coupon/ack', requireAuth, async (req, res) => {
    try {
      const coupon = await acknowledgePromoCoupon(req.authUser!);
      res.json({ coupon });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Acknowledge promo coupon failed' });
    }
  });

  app.post('/api/user/promo-coupon/claim', requireAuth, async (req, res) => {
    try {
      const coupon = await claimPromoCoupon(req.authUser!);
      if (!coupon.active || !coupon.redemptionCode) {
        res.status(409).json({ error: '优惠券已失效，请刷新后重试' });
        return;
      }
      res.json({ coupon });
    } catch (error) {
      res.status(409).json({ error: error instanceof Error ? error.message : '优惠券领取失败，请稍后再试' });
    }
  });

  app.get('/api/models', requireAuth, async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      models: models.map((model) => ({
        ...model,
        // 默认按模型的默认出图档位给出参考价：GPT-image-2 是 STANDARD，Banana 2.1 / 3 默认 1K，其余按 2K。
        creditsCost: getModelCredits(
          model.id,
          model.id === 'gpt-image-2' ? 'STANDARD'
            : model.id === 'Nano_Banana_2_1' || model.id === 'Nano_Banana_3' ? '1K'
              : '2K',
        ),
      })),
      gptImagePricing: activeModelCreditPricing.gptImage2,
      modelCreditPricing: activeModelCreditPricing,
      providerRouting: await providerRouting!.get(),
    });
  });

  app.get('/api/chat/conversations', requireAuth, async (req, res) => {
    try {
      res.json({ conversations: await loadChatConversations(req.authUser!.userId), models: CHAT_MODELS });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : '会话加载失败' });
    }
  });

  app.get('/api/chat/memory', requireAuth, async (req, res) => {
    try {
      res.json({ memory: await loadChatMemory(req.authUser!.userId) });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : '长期记忆加载失败' });
    }
  });

  app.put('/api/chat/memory', requireAuth, async (req, res) => {
    try {
      const memory = await loadChatMemory(req.authUser!.userId);
      memory.enabled = req.body?.enabled !== false;
      await saveChatMemory(req.authUser!.userId, memory);
      res.json({ memory });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : '长期记忆设置失败' });
    }
  });

  app.post('/api/chat/memory/items', requireAuth, async (req, res) => {
    const content = normalizeString(req.body?.content).slice(0, 500);
    if (!content) {
      res.status(400).json({ error: '记忆内容不能为空' });
      return;
    }
    try {
      const memory = await loadChatMemory(req.authUser!.userId);
      if (memory.items.length >= 30) {
        res.status(400).json({ error: '最多保存 30 条长期记忆' });
        return;
      }
      memory.items.unshift({ id: crypto.randomUUID(), content, createdAt: nowIso() });
      await saveChatMemory(req.authUser!.userId, memory);
      res.status(201).json({ memory });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : '添加长期记忆失败' });
    }
  });

  app.delete('/api/chat/memory/items/:id', requireAuth, async (req, res) => {
    try {
      const memory = await loadChatMemory(req.authUser!.userId);
      memory.items = memory.items.filter((item) => item.id !== normalizeString(req.params.id));
      await saveChatMemory(req.authUser!.userId, memory);
      res.json({ memory });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : '删除长期记忆失败' });
    }
  });

  app.post('/api/chat/conversations', requireAuth, async (req, res) => {
    try {
      const createdAt = nowIso();
      const conversation: ChatConversation = { id: crypto.randomUUID(), title: '新对话', model: CHAT_MODEL, messages: [], createdAt, updatedAt: createdAt };
      const conversations = await loadChatConversations(req.authUser!.userId);
      await saveChatConversations(req.authUser!.userId, [conversation, ...conversations]);
      res.status(201).json({ conversation });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : '新建会话失败' });
    }
  });

  app.delete('/api/chat/conversations/:id', requireAuth, async (req, res) => {
    try {
      const id = normalizeString(req.params.id);
      const conversations = await loadChatConversations(req.authUser!.userId);
      if (!conversations.some((item) => item.id === id)) {
        res.status(404).json({ error: '会话不存在' });
        return;
      }
      await saveChatConversations(req.authUser!.userId, conversations.filter((item) => item.id !== id));
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : '删除会话失败' });
    }
  });

  app.post('/api/chat/conversations/:id/messages', requireAuth, async (req, res) => {
    const content = normalizeString(req.body?.content).slice(0, 8000);
    const model = normalizeString(req.body?.model);
    if (!content) {
      res.status(400).json({ error: '消息内容不能为空' });
      return;
    }
    if (model !== CHAT_MODEL) {
      res.status(400).json({ error: `不支持的对话模型：${model || '(empty)'}` });
      return;
    }
    if (!GEMINI_API_KEY) {
      res.status(503).json({ error: '对话模型尚未配置，请先设置 GEMINI_API_KEY' });
      return;
    }
    let chatCreditReservation: { bucket: CreditBucket; amount: number } | null = null;
    let chatCreditDebit: CreditDebit | null = null;
    try {
      const conversations = await loadChatConversations(req.authUser!.userId);
      const conversation = conversations.find((item) => item.id === normalizeString(req.params.id));
      if (!conversation) {
        res.status(404).json({ error: '会话不存在' });
        return;
      }
      const creditHold = await reserveChatCredits(req.authUser!);
      if (creditHold === null) {
        res.status(402).json({ error: `当前正式积分不足，本次对话需要 ${CHAT_MESSAGE_CREDITS} 积分。`, requiredCredits: CHAT_MESSAGE_CREDITS });
        return;
      }
      chatCreditReservation = creditHold.reservation;
      const userMessage: ChatMessage = { id: crypto.randomUUID(), role: 'user', content, createdAt: nowIso() };
      const history = [...conversation.messages, userMessage].slice(-40);
      const memory = await loadChatMemory(req.authUser!.userId);
      const rememberedContent = content.match(/^记住[：:]\s*(.+)$/s)?.[1]?.trim().slice(0, 500);
      if (rememberedContent && !memory.items.some((item) => item.content === rememberedContent) && memory.items.length < 30) {
        memory.items.unshift({ id: crypto.randomUUID(), content: rememberedContent, createdAt: nowIso() });
        await saveChatMemory(req.authUser!.userId, memory);
      }
      const memoryInstruction = memory.enabled && memory.items.length
        ? `\n用户的长期记忆：\n${memory.items.map((item) => `- ${item.content}`).join('\n')}\n仅在与当前问题有关时自然地使用这些信息。`
        : '';
      const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });
      const response = await ai.models.generateContent({
        model: CHAT_MODEL,
        contents: history.map((message) => ({ role: message.role === 'assistant' ? 'model' : 'user', parts: [{ text: message.content }] })),
        config: {
          systemInstruction: `你是 PIXORY-CHAT，一名可靠、清晰且富有创意的中文 AI 助手。优先直接回答用户问题；涉及图像创作时，给出可直接使用的高质量提示词。${memoryInstruction}`,
          maxOutputTokens: 4096,
        },
      });
      const answer = normalizeString(response.text);
      if (!answer) throw new Error('模型未返回有效内容');
      const assistantMessage: ChatMessage = { id: crypto.randomUUID(), role: 'assistant', content: answer, createdAt: nowIso() };
      conversation.messages = [...conversation.messages, userMessage, assistantMessage].slice(-CHAT_MAX_MESSAGES);
      conversation.title = conversation.messages.find((message) => message.role === 'user')?.content.slice(0, 24) || '新对话';
      conversation.updatedAt = assistantMessage.createdAt;
      await saveChatConversations(req.authUser!.userId, [conversation, ...conversations.filter((item) => item.id !== conversation.id)]);
      const charged = await debitUserCredits(req.authUser!.userId, chatCreditReservation.bucket, chatCreditReservation.amount);
      chatCreditDebit = charged.debit;
      releaseCreditReservation(req.authUser!.userId, chatCreditReservation.bucket, chatCreditReservation.amount);
      chatCreditReservation = null;
      res.json({ conversation, creditsUsed: CHAT_MESSAGE_CREDITS, creditsRemaining: charged.remainingCredits });
    } catch (error) {
      if (chatCreditDebit) {
        await refundChatCredits(req.authUser!.userId).catch((refundError) => console.error('[chat-credit-refund]', refundError));
        chatCreditDebit = null;
      } else if (chatCreditReservation) {
        releaseCreditReservation(req.authUser!.userId, chatCreditReservation.bucket, chatCreditReservation.amount);
        creditAudit('release', req.authUser!.userId, req.authUser!.username, chatCreditReservation.bucket, chatCreditReservation.amount, { chat: true, error: imageErrorText(error) });
        chatCreditReservation = null;
      }
      const message = error instanceof Error ? error.message : '消息发送失败';
      const lowerMessage = message.toLowerCase();
      const publicMessage = lowerMessage.includes('permission_denied') || lowerMessage.includes('denied access')
        ? 'Gemini 服务项目当前无权访问该模型，请联系管理员检查 API Key 或项目权限。失败请求不会扣除积分。'
        : lowerMessage.includes('api key') || lowerMessage.includes('api_key')
          ? 'Gemini 服务密钥无效或不可用，请联系管理员。失败请求不会扣除积分。'
          : lowerMessage.includes('resource_exhausted') || lowerMessage.includes('rate limit') || lowerMessage.includes('quota')
            ? 'Gemini 服务当前额度或请求频率已达上限，请稍后重试。失败请求不会扣除积分。'
            : 'Gemini 服务暂时不可用，请稍后重试。失败请求不会扣除积分。';
      console.error('[chat-generation]', message);
      res.status(502).json({ error: publicMessage });
    }
  });

  // 鈹€鈹€鈹€ 鍥剧墖鐢熸垚 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  const publicGenerateHandler = async (req: Request, res: Response) => {
    const apiKey = normalizeString(req.headers['x-api-key'] || req.headers.authorization?.replace(/^Bearer\s+/i, ''));
    const prompt = normalizeString(req.body?.prompt);
    const model = normalizeString(req.body?.model);
    const dimensions = normalizeString(req.body?.dimensions || req.body?.aspectRatio) || '1:1';
    const requestedImageSize = normalizeString(req.body?.imageSize) || inferImageSizeFromAspectRatio(dimensions);
    const requestedQuality = normalizeString(req.body?.quality).toLowerCase();
    const optimizeChineseText = Boolean(req.body?.optimizeChineseText);
    const rawReferenceImages = Array.isArray(req.body?.reference_images)
      ? req.body.reference_images
      : Array.isArray(req.body?.images)
        ? req.body.images
        : [];
    const referenceImages = rawReferenceImages
      .map((item: unknown) => {
        if (typeof item === 'string') return item;
        const record = asPlainObject(item);
        return normalizeString(record.data || record.url || record.file_uri || record.fileUri);
      })
      .filter(isReferenceImageInput);

    if (!apiKey) {
      res.status(401).json({ error: 'X-API-Key is required' });
      return;
    }

    if (!prompt) {
      res.status(400).json({ error: 'Prompt is required' });
      return;
    }
    const dedicatedPolicy = dedicatedJunliBananaPolicy(
      hashPublicApiKey(apiKey),
      requestedImageSize,
      optimizeChineseText,
    );
    const modelId = dedicatedPolicy?.modelId || normalizePublicModelId(model);
    if (!modelId) {
      res.status(400).json({
        error: `Unsupported model: ${model || '(empty)'}`,
        supportedModels: ['gpt-image-2', 'nano-banana-pro', 'nano-banana-2.1', 'nano-banana-3', 'grok-image'],
      });
      return;
    }

    let reservedKey: (PublicApiKeyRecord & { accountDebit?: CreditDebit }) | null = null;
    let creditsUsed = 0;

    try {
      await generationWorkQueue.enqueue(`public-sync:${Date.now()}:${randomHex(4)}`, 'image', async () => {
        validateReferenceImageSources(referenceImages, modelId);
        await validateReferenceImageUrlSizes(referenceImages, modelId);
        const ratio = normalizeRatio(dimensions, modelId);
        const modelName = modelNameFromId(modelId);
        const imageSize = dedicatedPolicy
          ? dedicatedPolicy.imageSize
          : await normalizeRoutedImageSize(requestedImageSize, modelId);
        const quality = isGptImage2Family(modelId) ? normalizeGptQuality(requestedQuality, imageSize) : '';
        const effectiveOptimizeChineseText = shouldEnhanceNanoBanana(modelId, imageSize, optimizeChineseText);
        creditsUsed = dedicatedPolicy
          ? dedicatedPolicy.credits
          : getModelCredits(modelId, imageSize, quality)
            + getNanoBananaEnhancementCredits(modelId, imageSize, effectiveOptimizeChineseText);
        reservedKey = await reservePublicApiKeyCredits(apiKey, creditsUsed, creditBucketForModel(modelId));

        const createdAt = nowIso();
        const requestContext: { userId: string; username: string; creditsUsed: number; successfulRequestId?: string } = {
          userId: `api-key:${reservedKey.id}`,
          username: `api-${reservedKey.name}`.slice(0, 80),
          creditsUsed,
        };
        const generatedImageSource = await callImageGeneration({
          prompt,
          modelId,
          ratio,
          imageSize,
          quality,
          optimizeChineseText: effectiveOptimizeChineseText,
          providerRouting: dedicatedPolicy?.providerRouting,
          images: Array.from(new Set(referenceImages)),
          requestContext,
        });
        const imagePath = await persistPublicImageSource(generatedImageSource);
        if (imagePath) {
          await recordPublicGenerationHistory({
            userId: requestContext.userId,
            username: requestContext.username,
            prompt,
            modelId,
            modelName,
            dimensions: ratio,
            imageSize,
            imagePath,
            creditsUsed,
            referenceImages,
            createdAt,
            requestId: requestContext.successfulRequestId,
          }).catch((historyError) => {
            console.error('[public-generate] failed to record generation history:', historyError);
          });
        }

        res.json({
          image: toPublicGeneratedImagePayload(req, {
            prompt,
            modelName,
            dimensions: ratio,
            imageSize,
            imagePath,
            referenceImages,
            createdAt,
          }),
          usage: {
            creditsUsed,
            remainingCredits: Math.max(0, reservedKey.totalCredits - reservedKey.usedCredits),
          },
        });
      });
    } catch (error) {
      if (reservedKey && creditsUsed > 0) {
        await refundPublicApiKeyCreditsWithRetry(reservedKey.id, creditsUsed, reservedKey.accountDebit).catch((refundError) => {
          console.error('[public-generate] failed to refund reserved API key credits:', refundError);
        });
      }

      console.error('[public-generate]', error);
      const rawMessage = error instanceof Error ? error.message : 'Generate failed';
      const status = error instanceof QueueCapacityError ? 429 : getPublicApiErrorStatus(rawMessage);
      res.status(status).json({
        error: error instanceof QueueCapacityError ? '当前任务较多，请稍后重试' : publicImageErrorMessage(rawMessage),
      });
    }
  };

  const geminiGenerateContentHandler = async (req: Request, res: Response) => {
    const { model, action } = parseGeminiModelAction(req.params.modelAction);
    if (action !== 'generateContent') {
      res.status(404).json({ error: `Unsupported Gemini action: ${action}` });
      return;
    }

    const geminiApiKey =
      normalizeString(req.query.key) ||
      normalizeString(req.headers['x-goog-api-key']) ||
      normalizeString(asPlainObject(req.body).api_key);
    if (geminiApiKey && !req.headers.authorization && !req.headers['x-api-key']) {
      req.headers.authorization = `Bearer ${geminiApiKey}`;
    }

    const rawPrompt =
      normalizeString(req.body?.prompt || req.body?.text || req.body?.message) ||
      extractGeminiTextParts(req.body).join('\n\n').trim();
    const prompt = stripGeminiTransportParameters(rawPrompt);
    const requestBody = asPlainObject(req.body);
    const generationConfig = asPlainObject(requestBody.generationConfig || requestBody.generation_config);
    const imageConfig = asPlainObject(generationConfig.imageConfig || generationConfig.image_config);
    const rawReferenceImages = Array.from(
      new Set([
        ...normalizeGeminiReferenceImages(req.body?.images),
        ...normalizeGeminiReferenceImages(req.body?.reference_images),
        ...extractGeminiReferenceImages(req.body),
      ]),
    );
    const referenceImages = rawReferenceImages.filter(isReferenceImageInput);
    const dimensions = normalizeString(
      requestBody.dimensions ||
      requestBody.aspectRatio ||
      requestBody.aspect_ratio ||
      imageConfig.aspectRatio ||
      imageConfig.aspect_ratio,
    ) || '1:1';
    const imageSize = normalizeString(
      requestBody.imageSize ||
      requestBody.image_size ||
      imageConfig.imageSize ||
      imageConfig.image_size,
    );
    req.body = {
      ...requestBody,
      prompt,
      model,
      dimensions,
      aspectRatio: dimensions,
      imageSize,
      images: referenceImages,
      reference_images: referenceImages,
    };

    const originalJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      const payload = asPlainObject(body);
      const image = asPlainObject(payload.image);
      if (normalizeString(image.imagePath)) {
        void toGeminiGenerateContentResponse(req, body as PublicGenerateResult)
          .then((geminiBody) => originalJson(geminiBody))
          .catch(() => originalJson(body));
        return res;
      }

      return originalJson(body);
    }) as Response['json'];

    await publicGenerateHandler(req, res);
  };

  const comfyuiGeminiHandler = async (req: Request, res: Response) => {
    const { action } = parseGeminiModelAction(req.params.modelAction);
    if (action !== 'generateContent') {
      res.status(404).json({ error: `Unsupported Gemini action: ${action}` });
      return;
    }

    const geminiApiKey =
      normalizeString(req.query.key) ||
      normalizeString(req.headers['x-goog-api-key']) ||
      normalizeString(asPlainObject(req.body).api_key);
    if (geminiApiKey && !req.headers.authorization && !req.headers['x-api-key']) {
      req.headers.authorization = `Bearer ${geminiApiKey}`;
    }

    const rawPrompt =
      normalizeString(req.body?.prompt || req.body?.text || req.body?.message) ||
      extractGeminiTextParts(req.body).join('\n\n').trim();
    const prompt = stripGeminiTransportParameters(rawPrompt);
    const requestBody = asPlainObject(req.body);
    const generationConfig = asPlainObject(requestBody.generationConfig || requestBody.generation_config);
    const imageConfig = asPlainObject(generationConfig.imageConfig || generationConfig.image_config);
    const rawReferenceImages = Array.from(
      new Set([
        ...normalizeGeminiReferenceImages(req.body?.images),
        ...normalizeGeminiReferenceImages(req.body?.reference_images),
        ...extractGeminiReferenceImages(req.body),
      ]),
    );
    const referenceImages = rawReferenceImages.filter(isReferenceImageInput);
    const dimensions = normalizeString(
      requestBody.dimensions ||
      requestBody.aspectRatio ||
      requestBody.aspect_ratio ||
      imageConfig.aspectRatio ||
      imageConfig.aspect_ratio,
    ) || '1:1';
    const imageSize = normalizeString(
      requestBody.imageSize ||
      requestBody.image_size ||
      imageConfig.imageSize ||
      imageConfig.image_size,
    );

    // Force model to Nano_Banana_Pro for ComfyUI plugin compatibility
    req.body = {
      ...requestBody,
      prompt,
      model: 'Nano_Banana_Pro',
      dimensions,
      aspectRatio: dimensions,
      imageSize,
      images: referenceImages,
      reference_images: referenceImages,
    };

    const originalJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      const payload = asPlainObject(body);
      const image = asPlainObject(payload.image);
      if (normalizeString(image.imagePath)) {
        void toGeminiGenerateContentResponse(req, body as PublicGenerateResult)
          .then((geminiBody) => originalJson(geminiBody))
          .catch(() => originalJson(body));
        return res;
      }
      return originalJson(body);
    }) as Response['json'];

    await publicGenerateHandler(req, res);
  };

  const openAiImagesGenerationHandler = async (req: Request, res: Response) => {
    const requestBody = asPlainObject(req.body);
    const requestedN = Math.max(1, Number(requestBody.n || 1));
    if (requestedN !== 1) {
      res.status(400).json({ error: { message: 'This endpoint currently supports n=1', type: 'invalid_request_error' } });
      return;
    }
    const size = normalizeString(requestBody.size);
    const ratioBySize: Record<string, string> = {
      '1024x1024': '1:1',
      '1536x1024': '3:2',
      '1024x1536': '2:3',
    };
    req.body = {
      ...requestBody,
      model: normalizeString(requestBody.model) || 'gpt-image-2',
      dimensions:
        normalizeString(requestBody.dimensions || requestBody.aspect_ratio || requestBody.aspectRatio) ||
        ratioBySize[size] ||
        '1:1',
      imageSize: normalizeString(requestBody.imageSize || requestBody.image_size) || 'STANDARD',
    };

    const responseFormat = normalizeString(requestBody.response_format).toLowerCase() || 'url';
    const originalJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      const payload = asPlainObject(body);
      const image = asPlainObject(payload.image);
      const imageUrl = normalizeString(image.imagePath);
      if (!imageUrl) {
        const message = normalizeString(payload.error) || 'Image generation failed';
        return originalJson({ error: { message, type: 'image_generation_error' } });
      }
      if (responseFormat !== 'b64_json') {
        return originalJson({
          created: Math.floor(Date.now() / 1000),
          data: [{ url: imageUrl, revised_prompt: normalizeString(image.prompt) || normalizeString(requestBody.prompt) }],
        });
      }

      void (async () => {
        const inlineImage = await readImageAsBase64(req, imageUrl);
        if (!inlineImage) throw new Error('Generated image result is unavailable');
        originalJson({
          created: Math.floor(Date.now() / 1000),
          data: [{ b64_json: inlineImage.data, revised_prompt: normalizeString(image.prompt) || normalizeString(requestBody.prompt) }],
        });
      })().catch((error) => {
        console.error('[openai-images-response]', error);
        if (!res.headersSent) {
          res.status(500);
          originalJson({ error: { message: 'Failed to encode generated image', type: 'server_error' } });
        }
      });
      return res;
    }) as Response['json'];

    await publicGenerateHandler(req, res);
  };

  const legacyPublicImageApiRemovedHandler = (_req: Request, res: Response) => {
    res.status(410).json({
      error: 'Legacy sync image generation endpoints are no longer supported. Use POST /v1/async/images/generations, then poll GET /v1/async/images/generations/:id.',
      endpoint: '/v1/async/images/generations',
      statusEndpoint: '/v1/async/images/generations/:id',
    });
  };

  [
    '/api/v1/generate',
    '/v1/api/generate',
    '/openapi/v1/images/generations',
    '/v1/chat/completions',
    '/v1/api/nano-banana',
    '/v1beta/models/:modelAction',
    '/v1/api/nano-banana/v1beta/models/:modelAction',
  ].forEach((path) => app.post(path, legacyPublicImageApiRemovedHandler));
  app.post('/v1/images/generations', openAiImagesGenerationHandler);

  // 鈹€鈹€鈹€ 寮傛鐢熸垚鎺ュ彛 鈹€鈹€鈹€

  const publicAsyncTransientResults = new EphemeralImageResultCache();

  function publicAsyncTaskPayload(req: Request, task: PublicAsyncGenerationTask) {
    const resultSource = task.imagePath || publicAsyncTransientResults.get(task.id);
    const imageUrl = resultSource ? toPublicImageResultUrl(req, resultSource) : '';
    return {
      id: task.id,
      taskId: task.id,
      object: 'image.generation.task',
      status: task.status,
      generationStatus: task.generationStatus,
      results: imageUrl ? [{ url: imageUrl }] : [],
      ...(task.status === 'succeeded' && !imageUrl ? { resultExpired: true } : {}),
      progress: task.status === 'succeeded' ? 100 : task.progress,
      retryAfterSeconds: task.status === 'succeeded' || task.status === 'failed' ? 0 : task.retryAfterSeconds,
      queuePosition: task.status === 'queued' ? generationWorkQueue.position(`public-async:${task.id}`) : 0,
      resourcePaused: task.status === 'queued' && generationResourceMonitor.isPaused(),
      ...(task.error ? { error: publicImageErrorMessage(task.error) } : {}),
    };
  }

  async function readPublicAsyncTask(taskId: string, apiKeyHash: string) {
    const tasks = await readPublicAsyncTasks();
    return tasks.find((item) => item.id === taskId && item.apiKeyHash === apiKeyHash) || null;
  }

  async function updatePublicAsyncTask(
    taskId: string,
    apiKeyHash: string,
    updater: (task: PublicAsyncGenerationTask) => Promise<PublicAsyncGenerationTask> | PublicAsyncGenerationTask,
  ) {
    return withPublicAsyncTaskMutationLock(async () => {
      const tasks = await readPublicAsyncTasks();
      const index = tasks.findIndex((item) => item.id === taskId && item.apiKeyHash === apiKeyHash);
      if (index < 0) return null;

      const task = tasks[index];
      const nextTask = await updater(task);
      tasks[index] = nextTask;
      await writePublicAsyncTasks(tasks);
      return nextTask;
    });
  }

  async function refreshPublicAsyncTask(taskId: string, apiKeyHash: string) {
    const task = await readPublicAsyncTask(taskId, apiKeyHash);
    if (!task) return null;
    if (task.status === 'succeeded' || (task.status === 'failed' && task.refunded)) return task;
    if (!task.upstreamId) return task;

    const upstream = await queryVisionaryAsyncStatus(task.upstreamId, task.modelId, task.imageSize);
    const upstreamStatus = normalizeString(upstream.status).toLowerCase();
    const nextStatus: PublicAsyncGenerationTask['status'] =
      upstreamStatus === 'succeeded' || upstreamStatus === 'failed' || upstreamStatus === 'running'
        ? upstreamStatus
        : 'queued';
    const baseNextTask: PublicAsyncGenerationTask = {
      ...task,
      status: nextStatus,
      generationStatus: normalizeString(upstream.generationStatus) || (nextStatus === 'queued' ? 'pending' : nextStatus),
      progress: Math.max(0, Math.min(100, Number(upstream.progress || 0))),
      retryAfterSeconds: Math.max(0, Number(upstream.retryAfterSeconds ?? 5)),
      updatedAt: nowIso(),
    };

    if (nextStatus === 'succeeded') {
      const existing = await readPublicAsyncTask(taskId, apiKeyHash);
      if (existing?.status === 'succeeded') return existing;

      const imageSource =
        upstream.results?.find((item) => item.url || item.content)?.url ||
        upstream.results?.[0]?.content;
      if (!imageSource) throw new Error('Visionary async task succeeded without an image URL');
      const persistedSource = await persistPublicImageSource(imageSource);
      const durableImageSource = /^(?:https?:\/\/|\/uploads\/)/i.test(normalizeString(persistedSource))
        ? normalizeString(persistedSource)
        : '';
      if (!durableImageSource) publicAsyncTransientResults.set(taskId, persistedSource);

      return updatePublicAsyncTask(taskId, apiKeyHash, (current) => {
        if (current.status === 'succeeded') return current;
        const nextTask: PublicAsyncGenerationTask = {
          ...current,
          status: 'succeeded',
          generationStatus: normalizeString(upstream.generationStatus) || 'succeeded',
          progress: 100,
          retryAfterSeconds: 0,
          imagePath: durableImageSource || undefined,
          updatedAt: nowIso(),
        };
        return nextTask;
      });
    }

    if (nextStatus === 'failed') {
      const error = publicImageErrorMessage(getVisionaryErrorMessage(upstream, '图像生成失败'));
      return updatePublicAsyncTask(taskId, apiKeyHash, async (current) => {
        if (current.status === 'failed' && current.refunded) return current;
        if (!current.refunded && current.creditsUsed > 0) {
          await refundPublicApiKeyCreditsWithRetry(current.apiKeyId, current.creditsUsed, current.accountDebit);
        }
        return {
          ...current,
          status: 'failed',
          generationStatus: normalizeString(upstream.generationStatus) || 'failed',
          progress: baseNextTask.progress,
          retryAfterSeconds: 0,
          error,
          refunded: true,
          updatedAt: nowIso(),
        };
      });
    }

    return updatePublicAsyncTask(taskId, apiKeyHash, (current) => ({
      ...current,
      status: nextStatus,
      generationStatus: baseNextTask.generationStatus,
      progress: baseNextTask.progress,
      retryAfterSeconds: baseNextTask.retryAfterSeconds,
      updatedAt: nowIso(),
    }));
  }

  async function monitorPublicAsyncTask(taskId: string, apiKeyHash: string) {
    try {
      for (let poll = 0; poll < 120; poll += 1) {
        try {
          const task = await refreshPublicAsyncTask(taskId, apiKeyHash);
          if (!task || task.status === 'succeeded' || task.status === 'failed') return;
          await new Promise((resolve) => setTimeout(resolve, Math.max(1, task.retryAfterSeconds) * 1_000));
        } catch (error) {
          console.warn(`[public-async] task ${taskId} poll ${poll + 1} failed:`, error);
          await new Promise((resolve) => setTimeout(resolve, 5_000));
        }
      }
      console.warn(`[public-async] task ${taskId} exceeded the background polling window`);
    } finally {
      const tasks = await readPublicAsyncTasks().catch(() => [] as PublicAsyncGenerationTask[]);
      const task = tasks.find((item) => item.id === taskId && item.apiKeyHash === apiKeyHash);
      await cleanupTemporaryReferenceImages(task?.temporaryReferenceImages || []);
    }
  }

  const activePublicAsyncTasks = new Set<string>();
  let publicAsyncQueuePump: Promise<void> | null = null;
  let publicAsyncQueuePumpRequested = false;

  async function failPublicAsyncTask(task: PublicAsyncGenerationTask, error: unknown) {
    const message = publicImageErrorMessage(error instanceof Error ? error.message : 'Async generation failed');
    await updatePublicAsyncTask(task.id, task.apiKeyHash, async (current) => {
      if (current.status === 'succeeded' || (current.status === 'failed' && current.refunded)) return current;
      if (!current.refunded && current.creditsUsed > 0) {
        await refundPublicApiKeyCreditsWithRetry(current.apiKeyId, current.creditsUsed, current.accountDebit);
      }
      return {
        ...current,
        status: 'failed',
        generationStatus: 'failed',
        retryAfterSeconds: 0,
        error: message,
        refunded: true,
        updatedAt: nowIso(),
      };
    });
    await cleanupTemporaryReferenceImages(task.temporaryReferenceImages || []);
  }

  async function executePublicAsyncTask(task: PublicAsyncGenerationTask) {
    try {
      let current = await readPublicAsyncTask(task.id, task.apiKeyHash);
      if (!current || current.status === 'succeeded' || current.status === 'failed') return;

      if (!current.upstreamId) {
        current = await updatePublicAsyncTask(current.id, current.apiKeyHash, (latest) => ({
          ...latest,
          status: 'running',
          generationStatus: 'running',
          progress: Math.max(1, latest.progress),
          retryAfterSeconds: 5,
          updatedAt: nowIso(),
        }));
        if (!current) return;
        const requestContext: { userId: string; username: string; creditsUsed: number; successfulRequestId?: string } = {
          userId: `api-key:${current.apiKeyId}`,
          username: `api-${current.apiKeyId}`,
          creditsUsed: current.creditsUsed,
        };
        const generatedImageSource = await callImageGeneration({
          prompt: current.prompt,
          modelId: current.modelId,
          ratio: current.dimensions,
          imageSize: current.imageSize,
          quality: current.quality || '',
          optimizeChineseText: Boolean(current.optimizeChineseText),
          deai: Boolean(current.deai),
          providerRouting: current.providerRouting,
          background: current.background,
          task: current.task,
          mask: current.mask,
          images: current.referenceImages,
          requestContext,
        });
        const persistedSource = await persistPublicImageSource(generatedImageSource);
        const durableImageSource = /^(?:https?:\/\/|\/uploads\/)/i.test(normalizeString(persistedSource))
          ? normalizeString(persistedSource)
          : '';
        if (!durableImageSource) publicAsyncTransientResults.set(current.id, persistedSource);
        current = await updatePublicAsyncTask(current.id, current.apiKeyHash, (latest) => {
          if (latest.status === 'succeeded') return latest;
          const completed: PublicAsyncGenerationTask = {
            ...latest,
            status: 'succeeded',
            generationStatus: 'succeeded',
            progress: 100,
            retryAfterSeconds: 0,
            imagePath: durableImageSource || undefined,
            updatedAt: nowIso(),
          };
          return completed;
        });
        // 只有图片落成持久地址（https/本地 uploads）才算有效历史，transient 结果不记入排名与统计。
        if (durableImageSource && current) {
          // username 统一用 key 名，与同步路径保持一致；key 已被删除时退回 id。
          const keyRecords = await readPublicApiKeyRecords().catch(() => [] as PublicApiKeyRecord[]);
          const historyKey = keyRecords.find((item) => item.id === current.apiKeyId);
          await recordPublicGenerationHistory({
            userId: `api-key:${current.apiKeyId}`,
            username: `api-${historyKey?.name || current.apiKeyId}`.slice(0, 80),
            prompt: current.prompt,
            modelId: current.modelId,
            modelName: current.modelName,
            dimensions: current.dimensions,
            imageSize: current.imageSize,
            imagePath: durableImageSource,
            creditsUsed: current.creditsUsed,
            referenceImages: current.referenceImages,
            createdAt: nowIso(),
            requestId: requestContext.successfulRequestId,
          }).catch((historyError) => {
            console.error('[public-generate] failed to record generation history:', historyError);
          });
        }
        await cleanupTemporaryReferenceImages(current?.temporaryReferenceImages || []);
        return;
      }

      if (current) await monitorPublicAsyncTask(current.id, current.apiKeyHash);
    } catch (error) {
      console.error(`[public-async] task ${task.id} failed:`, error);
      await failPublicAsyncTask(task, error).catch((failureError) => {
        console.error(`[public-async] task ${task.id} failure handling failed:`, failureError);
      });
    } finally {
      activePublicAsyncTasks.delete(task.id);
      setTimeout(() => void schedulePublicAsyncQueue(), 0);
    }
  }

  function schedulePublicAsyncQueue() {
    publicAsyncQueuePumpRequested = true;
    if (publicAsyncQueuePump) return publicAsyncQueuePump;
    publicAsyncQueuePump = (async () => {
      while (publicAsyncQueuePumpRequested) {
        publicAsyncQueuePumpRequested = false;
        const availableSlots = Math.max(0, PUBLIC_ASYNC_CONCURRENCY - activePublicAsyncTasks.size);
        if (availableSlots === 0) return;
        const tasks = await readPublicAsyncTasks();
        const ready = tasks
          .filter((task) => (task.status === 'queued' || task.status === 'running') && !activePublicAsyncTasks.has(task.id))
          .sort((left, right) => new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime())
          .slice(0, availableSlots);
        for (const task of ready) {
          activePublicAsyncTasks.add(task.id);
          void generationWorkQueue
            .enqueue(`public-async:${task.id}`, 'image', () => executePublicAsyncTask(task))
            .catch((error) => {
              activePublicAsyncTasks.delete(task.id);
              if (!(error instanceof QueueCapacityError)) {
                console.error(`[public-async] task ${task.id} could not enter generation queue:`, error);
              }
              setTimeout(() => void schedulePublicAsyncQueue(), 1_000);
            });
        }
      }
    })()
      .catch((error) => console.error('[public-async] queue pump failed:', error))
      .finally(() => {
        publicAsyncQueuePump = null;
      });
    return publicAsyncQueuePump;
  }

  const publicAsyncGenerateHandler = async (req: Request, res: Response) => {
    const apiKey = normalizeString(req.headers['x-api-key'] || req.headers.authorization?.replace(/^Bearer\s+/i, ''));
    const prompt = normalizeString(req.body?.prompt);
    const model = normalizeString(req.body?.model);
    const dimensions = normalizeString(req.body?.dimensions || req.body?.aspectRatio) || '1:1';
    const requestedImageSize = normalizeString(req.body?.imageSize) || inferImageSizeFromAspectRatio(dimensions);
    const requestedQuality = normalizeString(req.body?.quality).toLowerCase();
    const optimizeChineseText = Boolean(req.body?.optimizeChineseText);
    const deai = Boolean(req.body?.deai);
    const background = normalizeString(req.body?.background);
    const task = normalizeString(req.body?.task);
    const mask = normalizeString(req.body?.mask);
    const rawReferenceImages = Array.isArray(req.body?.reference_images)
      ? req.body.reference_images
      : Array.isArray(req.body?.images)
        ? req.body.images
        : [];
    const suppliedReferenceImages = rawReferenceImages
      .map((item: unknown) => {
        if (typeof item === 'string') return item;
        const record = asPlainObject(item);
        return normalizeString(record.data || record.url || record.file_uri || record.fileUri);
      })
      .filter(Boolean);

    if (!apiKey) {
      res.status(401).json({ error: 'X-API-Key is required' });
      return;
    }
    if (!prompt) {
      res.status(400).json({ error: 'Prompt is required' });
      return;
    }
    const dedicatedPolicy = dedicatedJunliBananaPolicy(
      hashPublicApiKey(apiKey),
      requestedImageSize,
      optimizeChineseText,
    );
    const modelId = dedicatedPolicy?.modelId || normalizePublicModelId(model);
    if (!modelId) {
      res.status(400).json({
        error: `Unsupported model: ${model || '(empty)'}`,
        supportedModels: ['gpt-image-2', 'nano-banana-pro', 'nano-banana-2.1', 'nano-banana-3', 'grok-image'],
      });
      return;
    }
    let reservedKey: (PublicApiKeyRecord & { accountDebit?: CreditDebit }) | null = null;
    let creditsUsed = 0;
    let temporaryReferenceImages: string[] = [];

    try {
      const queueSnapshot = await readPublicAsyncTasks();
      const unfinishedSnapshotCount = queueSnapshot.filter(
        (item) => item.status === 'queued' || item.status === 'running',
      ).length;
      if (unfinishedSnapshotCount >= PUBLIC_ASYNC_MAX_PENDING) {
        throw new Error(`Async generation queue is full (capacity ${PUBLIC_ASYNC_MAX_PENDING})`);
      }
      validateReferenceImageSources(suppliedReferenceImages, modelId);
      await validateReferenceImageUrlSizes(suppliedReferenceImages, modelId);
      if (mask && !/^https?:\/\//i.test(mask) && !/^data:image\//i.test(mask)) {
        throw new Error('蒙版图片必须是 HTTPS 链接或 Base64 图片');
      }
      if ((background || task || mask) && modelId !== 'Nano_Banana_3') {
        throw new Error('仅 Nano Banana 3 支持 background / task / mask 参数');
      }
      const remoteReferenceImages = suppliedReferenceImages.filter((item: string) => /^https:\/\//i.test(item));
      const dataReferenceImages = suppliedReferenceImages.filter((item: string) => item.startsWith('data:image/'));
      const unsupportedReferenceImages = suppliedReferenceImages.filter(
        (item: string) => !/^https:\/\//i.test(item) && !item.startsWith('data:image/'),
      );
      if (unsupportedReferenceImages.length > 0) {
        throw new Error('Reference images must be HTTPS URLs or base64 data URLs');
      }

      temporaryReferenceImages = await persistTemporaryReferenceImages(toReferenceUploadInputs(dataReferenceImages), modelId);
      const temporaryReferenceUrls = temporaryReferenceImages
        .map((item) => toPublicAssetUrl(req, item))
        .filter((item) => item.startsWith('https://'));
      if (dataReferenceImages.length > 0 && temporaryReferenceUrls.length !== dataReferenceImages.length) {
        throw new Error('Base64 reference images require persistent hosting and a public HTTPS APP_URL');
      }
      const referenceImages = Array.from(new Set([...remoteReferenceImages, ...temporaryReferenceUrls]));

      const ratio = normalizeRatio(dimensions, modelId);
      const modelName = modelNameFromId(modelId);
      const imageSize = dedicatedPolicy
        ? dedicatedPolicy.imageSize
        : await normalizeRoutedImageSize(requestedImageSize, modelId);
      const quality = isGptImage2Family(modelId) ? normalizeGptQuality(requestedQuality, imageSize) : '';
      const effectiveOptimizeChineseText = shouldEnhanceNanoBanana(modelId, imageSize, optimizeChineseText);
      creditsUsed = dedicatedPolicy
        ? dedicatedPolicy.credits
        : getModelCredits(modelId, imageSize, quality, prompt, background)
          + getNanoBananaEnhancementCredits(modelId, imageSize, effectiveOptimizeChineseText)
          + (deai && supportsDeai(modelId) ? getDeaiSurcharge(imageSize) : 0);
      reservedKey = await reservePublicApiKeyCredits(apiKey, creditsUsed, creditBucketForModel(modelId));

      const publicTask: PublicAsyncGenerationTask = {
        id: `pxgen_${Date.now()}_${randomHex(8)}`,
        apiKeyId: reservedKey.id,
        apiKeyHash: reservedKey.keyHash,
        status: 'queued',
        generationStatus: 'queued',
        progress: 0,
        retryAfterSeconds: 3,
        creditsUsed,
        refunded: false,
        accountDebit: reservedKey.accountDebit,
        prompt,
        modelId,
        modelName,
        dimensions: ratio,
        imageSize,
        quality,
        optimizeChineseText: effectiveOptimizeChineseText,
        deai: deai && supportsDeai(modelId),
        providerRouting: dedicatedPolicy?.providerRouting,
        background,
        task,
        mask,
        referenceImages: Array.from(new Set(referenceImages)),
        temporaryReferenceImages,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      await withPublicAsyncTaskMutationLock(async () => {
        const tasks = await readPublicAsyncTasks();
        const unfinishedCount = tasks.filter((item) => item.status === 'queued' || item.status === 'running').length;
        if (unfinishedCount >= PUBLIC_ASYNC_MAX_PENDING) {
          throw new Error(`Async generation queue is full (capacity ${PUBLIC_ASYNC_MAX_PENDING})`);
        }
        tasks.push(publicTask);
        await writePublicAsyncTasks(tasks);
      });
      void schedulePublicAsyncQueue();

      res.status(202).json({
        ...publicAsyncTaskPayload(req, publicTask),
        message: `Task accepted. Use GET /v1/async/images/generations/${publicTask.id} to query the result.`,
        queue: {
          maxPending: PUBLIC_ASYNC_MAX_PENDING,
          concurrency: PUBLIC_ASYNC_CONCURRENCY,
          resourcePaused: generationResourceMonitor.isPaused(),
        },
        usage: {
          creditsUsed,
          remainingCredits: Math.max(0, reservedKey.totalCredits - reservedKey.usedCredits),
        },
      });
    } catch (error) {
      await cleanupTemporaryReferenceImages(temporaryReferenceImages);
      if (reservedKey && creditsUsed > 0) {
        await refundPublicApiKeyCreditsWithRetry(reservedKey.id, creditsUsed, reservedKey.accountDebit).catch((refundError) => {
          console.error('[async-generate] failed to refund reserved API key credits:', refundError);
        });
      }
      console.error('[async-generate]', error);
      const rawMessage = error instanceof Error ? error.message : 'Async generation failed';
      const status = getPublicApiErrorStatus(rawMessage);
      res.status(status).json({ error: publicImageErrorMessage(rawMessage) });
    }
  };

  const publicAsyncStatusHandler = async (req: Request, res: Response) => {
    const apiKey = normalizeString(req.headers['x-api-key'] || req.headers.authorization?.replace(/^Bearer\s+/i, ''));
    const taskId = normalizeString(req.params.taskId || req.params.id);

    if (!apiKey) {
      res.status(401).json({ error: 'X-API-Key is required' });
      return;
    }
    if (!taskId) {
      res.status(400).json({ error: 'Task ID is required' });
      return;
    }

    try {
      const balance = await getPublicApiKeyBalance(apiKey);
      if (!balance) {
        res.status(401).json({ error: 'API Key is invalid or revoked' });
        return;
      }
      const task = await readPublicAsyncTask(taskId, hashPublicApiKey(apiKey));
      if (!task) {
        res.status(404).json({ error: 'Generation task not found' });
        return;
      }
      res.json(publicAsyncTaskPayload(req, task));
    } catch (error) {
      console.error('[async-status]', error);
      res.status(502).json({
        error: error instanceof Error ? sanitizeExternalErrorMessage(error.message, 'Query failed') : 'Query failed',
      });
    }
  };

  async function mapWithConcurrency<T, R>(
    items: T[],
    limit: number,
    mapper: (item: T, index: number) => Promise<R>,
  ) {
    const results = new Array<R>(items.length);
    let nextIndex = 0;
    const workerCount = Math.max(1, Math.min(limit, items.length));
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextIndex < items.length) {
          const index = nextIndex;
          nextIndex += 1;
          results[index] = await mapper(items[index], index);
        }
      }),
    );
    return results;
  }

  const publicAsyncBatchStatusHandler = async (req: Request, res: Response) => {
    const apiKey = normalizeString(req.headers['x-api-key'] || req.headers.authorization?.replace(/^Bearer\s+/i, ''));
    const ids = Array.isArray(req.body?.ids)
      ? Array.from(
          new Set<string>(
            req.body.ids
              .map((value: unknown) => normalizeString(value))
              .filter((value: string): value is string => Boolean(value)),
          ),
        ).slice(0, 100)
      : [];
    if (!apiKey) {
      res.status(401).json({ error: 'X-API-Key is required' });
      return;
    }
    if (ids.length === 0) {
      res.status(400).json({ error: 'ids must be a non-empty array' });
      return;
    }
    if (!(await getPublicApiKeyBalance(apiKey))) {
      res.status(401).json({ error: 'API Key is invalid or revoked' });
      return;
    }

    const apiKeyHash = hashPublicApiKey(apiKey);
    const data = await mapWithConcurrency(ids, 8, async (id) => {
      try {
        const task = await readPublicAsyncTask(id, apiKeyHash);
        return task
          ? { requestedId: id, ...publicAsyncTaskPayload(req, task) }
          : { requestedId: id, status: 'failed', error: 'Generation task not found', results: [], retryAfterSeconds: 0 };
      } catch (error) {
        return {
          requestedId: id,
          status: 'failed',
          error: error instanceof Error ? sanitizeExternalErrorMessage(error.message, 'Query failed') : 'Query failed',
          results: [],
          retryAfterSeconds: 0,
        };
      }
    });
    res.json({
      object: 'list',
      data,
      count: data.length,
      requestedCount: ids.length,
      retryAfterSeconds: data.reduce((max, item) => Math.max(max, Number(item.retryAfterSeconds || 0)), 0),
    });
  };

  app.post('/v1/async/images/generations', publicAsyncGenerateHandler);
  app.get('/v1/async/images/generations/:id', publicAsyncStatusHandler);
  app.post('/v1/async/images/generations/status', publicAsyncBatchStatusHandler);

  [
    '/api/v1/async/generate',
    '/openapi/v1/async/images/generations',
  ].forEach((path) => app.post(path, legacyPublicImageApiRemovedHandler));
  [
    '/api/v1/async/status/:taskId',
    '/openapi/v1/async/images/generations/:id',
  ].forEach((path) => app.get(path, legacyPublicImageApiRemovedHandler));
  app.post('/openapi/v1/async/images/generations/status', legacyPublicImageApiRemovedHandler);
  void schedulePublicAsyncQueue();

  type AuthenticatedGenerationJob = {
    id: string;
    userId: string;
    username: string;
    status: 'queued' | 'processing' | 'succeeded' | 'failed';
    progress: number;
    requestBody: unknown;
    authHeader: string;
    createdAt: string;
    updatedAt: string;
    startedAt?: string;
    completedAt?: string;
    image?: GeneratedImagePayload;
    error?: string;
    creditsCharged?: boolean;
    creditsUsed?: number;
    creditsRemaining?: number;
  };

  const generationJobs = new Map<string, AuthenticatedGenerationJob>();
  const generationJobTtlMs = 2 * 60 * 60 * 1000;
  const generationSubmissionRegistry = new IdempotencyRegistry(generationJobTtlMs);
  const internalApiOrigin = `http://127.0.0.1:${Number(process.env.PORT || DEFAULT_PORT)}`;

  // 数据库级幂等查询：按 request_id 查 generations 表，服务重启后仍能命中
  async function findGenerationByRequestId(requestId: string, userId: string) {
    if (!requestId) return null;
    if (USE_SUPABASE) {
      const db = await getSupabaseDb();
      return db.findGenerationByRequestId(requestId, userId);
    }
    return withReadDb((db) => {
      ensureSchema(db);
      return getOne<Record<string, unknown>>(
        db,
        'SELECT * FROM generations WHERE request_id = ? AND user_id = ? LIMIT 1',
        [requestId, userId],
      );
    });
  }

  function publicGenerationJob(job: AuthenticatedGenerationJob) {
    const elapsedMs = job.startedAt ? Math.max(0, Date.now() - new Date(job.startedAt).getTime()) : 0;
    const simulatedProgress =
      job.status === 'processing'
        ? Math.min(96, Math.round(14 + (1 - Math.exp(-elapsedMs / 85000)) * 82))
        : job.progress;

    return {
      id: job.id,
      status: job.status,
      progress: job.status === 'succeeded' ? 100 : job.status === 'failed' ? job.progress : Math.max(job.progress, simulatedProgress),
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
      image: job.image,
      error: job.error,
      creditsCharged: job.creditsCharged,
      creditsUsed: job.creditsUsed,
      creditsRemaining: job.creditsRemaining,
      queuePosition: job.status === 'queued' ? generationWorkQueue.position(job.id) : 0,
      resourcePaused: job.status === 'queued' && generationResourceMonitor.isPaused(),
    };
  }

  function cleanupGenerationJobs() {
    const cutoff = Date.now() - generationJobTtlMs;
    for (const [jobId, job] of generationJobs) {
      const updatedAt = new Date(job.updatedAt).getTime();
      if (!Number.isNaN(updatedAt) && updatedAt < cutoff) {
        generationJobs.delete(jobId);
      }
    }
  }

  // 由真正执行生成的后台 handler 写入终态（它负责扣款与落库），是权威结果。
  // 一旦进入 succeeded/failed 终态，就不再被内网 HTTP 响应中的错乱信号覆盖，
  // 从而避免「后台已成功并扣积分、前端却显示失败」的不一致。
  function setGenerationJobTerminal(
    jobId: string,
    patch: {
      status: 'succeeded' | 'failed';
      image?: GeneratedImagePayload;
      error?: string;
      creditsCharged?: boolean;
      creditsUsed?: number;
      creditsRemaining?: number;
    },
  ) {
    const current = generationJobs.get(jobId);
    if (!current) return;
    generationJobs.set(jobId, {
      ...current,
      ...patch,
      // Terminal jobs retain only their result for polling/idempotency, not large reference uploads.
      requestBody: null,
      authHeader: '',
      progress: patch.status === 'succeeded' ? 100 : Math.max(current.progress || 12, 12),
      completedAt: nowIso(),
      updatedAt: nowIso(),
    });
  }

  // ── 不确定异步任务的后台对账（late reconciliation） ──────────────────────────
  // 上游异步任务超时/轮询耗尽时不得立即判失败退款：任务可能仍在上游跑并计费。
  // 这里登记 taskId 等续查信息，由进程内 sweeper 复用既有 taskId 继续查询（绝不重新提交）。
  type PendingReconciliation = ReconciliationEntry & {
    resume: GenerationResume;
    userId: string;
    username: string;
    creditsUsed: number;
    reserved: { bucket: CreditBucket; amount: number };
    input: { prompt: string; modelId: string; ratio: string; imageSize: string; quality: string; images: string[] };
    modelName: string;
    ratio: string;
    imageSize: string;
    referenceImages: string[];
    createdAt: string;
    prompt: string;
    origin: string;
    submissionRequestId: string;
    apiRequestStartedAt: number;
  };

  // 复用既有 taskId 续查一次；绝不重新 submit（避免上游二次计费）。
  function resumeIndeterminateGeneration(entry: PendingReconciliation): Promise<string> {
    const { resume, input } = entry;
    if (resume.kind === 'flux-banana') {
      const baseUrl = FLUX_BANANA_API_BASE_URL;
      return generateFluxBanana(
        { prompt: input.prompt, ratio: input.ratio, imageSize: input.imageSize, images: input.images, model: resume.sourceModel },
        {
          baseUrl,
          apiKey: FLUX_BANANA_API_KEY,
          maxConcurrent: FLUX_BANANA_MAX_CONCURRENCY,
          timeoutMs: FLUX_BANANA_TIMEOUT_MS,
          resumeTask: {
            taskId: resume.taskId,
            pollUrl: resume.pollUrl
              || `${baseUrl.replace(/\/+$/, '').replace(/\/v1$/i, '')}/v1/images/tasks/${encodeURIComponent(resume.taskId)}`,
          },
        },
      ).then((result) => result.source);
    }
    if (resume.kind === 'visionary-lite') {
      const apiKey = VISIONARY_NANO_LITE_API_KEY || VISIONARY_BANANA_PRO_API_KEY || VISIONARY_FALLBACK_API_KEY;
      if (!apiKey) {
        throw Object.assign(new Error('Visionary lite api key is not configured'), { safeToFallback: true });
      }
      return generateVisionaryNanoLite(
        { prompt: input.prompt, ratio: input.ratio, images: input.images },
        { baseUrl: VISIONARY_API_BASE_URL, apiKey, resumeTask: { taskId: resume.taskId } },
      );
    }
    // schat：按渠道选择 baseUrl / apiKey / model（uselg / uselg-flare / uselg-sunburst 共用 STANDARD/HD key 与 b64 输出）。
    const isUselg = resume.channelId === 'uselg';
    const isUselgFlare = resume.channelId === 'uselg-flare';
    const isUselgSunburst = resume.channelId === 'uselg-sunburst';
    const isUselgChannel = isUselg || isUselgFlare || isUselgSunburst;
    const baseUrl = isUselgChannel ? USSELG_BASE_URL : SCHAT_BASE_URL;
    const apiKey = isUselgChannel
      ? selectUselgApiKey(input.imageSize)
      : SCHAT_API_KEY;
    const model = resume.sourceModel
      || (isUselgFlare
        ? USSELG_GPT_IMAGE_25_FLARE_MODEL
        : isUselgSunburst
          ? USSELG_GPT_IMAGE_25_SUNBURST_MODEL
          : isUselg
            ? USSELG_MODEL
            : SCHAT_GPT_IMAGE_2_MODEL);
    return generateSchatImage(
      { prompt: input.prompt, ratio: input.ratio, imageSize: input.imageSize, images: input.images },
      {
        baseUrl,
        apiKey,
        model,
        ...(isUselgChannel ? { responseFormat: 'b64_json' as const } : {}),
        timeoutMs: isUselgChannel ? USSELG_TIMEOUT_MS : SCHAT_TIMEOUT_MS,
        resumeTask: {
          taskId: resume.taskId,
          pollUrl: resume.pollUrl
            || `${baseUrl.replace(/\/+$/, '').replace(/\/v1$/i, '')}/v1/images/tasks/${encodeURIComponent(resume.taskId)}`,
        },
      },
    );
  }

  // 迟到成功：补写历史与统计（best-effort，失败不影响已落库的图）。
  async function recordReconciledGenerationHistory(entry: PendingReconciliation, imagePath: string) {
    const apiRequestMs = Math.max(0, Date.now() - entry.apiRequestStartedAt);
    if (USE_SUPABASE) {
      const db = await getSupabaseDb();
      await withRecordingRetry(() => db.insertGeneration({
        userId: entry.userId,
        username: entry.username,
        prompt: entry.input.prompt,
        modelId: entry.input.modelId,
        modelName: entry.modelName,
        dimensions: entry.ratio,
        imageSize: entry.imageSize,
        imagePath,
        creditsUsed: entry.creditsUsed,
        apiRequestMs,
        referenceImages: entry.referenceImages,
        createdAt: entry.createdAt,
        requestId: entry.submissionRequestId,
      }));
      return;
    }
    try {
      await withRecordingRetry(() => withWriteDb((db) => {
        ensureSchema(db);
        db.run(
          `INSERT INTO generations (
            user_id, username, prompt, model_id, model_name, dimensions,
            image_size, image_path, credits_used, api_request_ms, reference_images, created_at, request_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            entry.userId, entry.username, entry.input.prompt, entry.input.modelId, entry.modelName,
            entry.ratio, entry.imageSize, imagePath, entry.creditsUsed, apiRequestMs,
            serializeReferenceImages(entry.referenceImages), entry.createdAt, entry.submissionRequestId,
          ],
        );
      }));
    } catch (insertError) {
      const insertMessage = insertError instanceof Error ? insertError.message : String(insertError);
      if (!entry.submissionRequestId || !/UNIQUE constraint failed:.*request_id/i.test(insertMessage)) {
        throw insertError;
      }
      return; // 幂等键已写过历史，不重复累加统计
    }
  }

  // 终局失败：从未扣款，只需释放预留 + 标注诊断记录 + 置 job 失败。
  async function failPendingReconciliation(entry: PendingReconciliation, detail: string) {
    releaseCreditReservation(entry.userId, entry.reserved.bucket, entry.reserved.amount);
    const message = GENERATION_FAILURE_MESSAGES.indeterminate;
    try {
      await markGenerationRequestFailed(entry.requestId, message, {
        preserveCredits: false,
        detail: generationFailureDetail('indeterminate', detail),
      });
    } catch (markError) {
      console.warn('[generation-reconcile] failed to mark request as failed:', markError);
    }
    const current = generationJobs.get(entry.jobId);
    if (current && current.status !== 'succeeded' && current.status !== 'failed') {
      setGenerationJobTerminal(entry.jobId, { status: 'failed', error: message, creditsCharged: false, creditsUsed: 0 });
    }
  }

  const generationReconciler = createGenerationReconciler<PendingReconciliation>({
    resume: (entry) => resumeIndeterminateGeneration(entry),
    onSuccess: async (entry, imageSource) => {
      const current = generationJobs.get(entry.jobId);
      // 幂等：若 job 已终态（并发/重放），只释放预留，绝不重复扣款。
      if (!current || current.status === 'succeeded' || current.status === 'failed') {
        releaseCreditReservation(entry.userId, entry.reserved.bucket, entry.reserved.amount);
        return;
      }
      const imagePath = await persistGeneratedImage(imageSource);
      const charged = await debitUserCredits(entry.userId, entry.reserved.bucket, entry.reserved.amount);
      releaseCreditReservation(entry.userId, entry.reserved.bucket, entry.reserved.amount);
      creditAudit('debit', entry.userId, entry.username, entry.reserved.bucket, entry.reserved.amount,
        { modelId: entry.input.modelId, reconciled: true }, entry.submissionRequestId);
      try {
        await recordReconciledGenerationHistory(entry, imagePath);
      } catch (historyError) {
        console.error('[generation-reconcile] history recording failed after charge:', historyError);
      }
      try {
        await markGenerationRequestSucceeded(entry.requestId, { imagePath, creditsUsed: entry.creditsUsed });
      } catch (markError) {
        console.warn('[generation-reconcile] failed to mark request as succeeded:', markError);
      }
      const payload: GeneratedImagePayload = {
        prompt: entry.prompt,
        modelName: entry.modelName,
        dimensions: entry.ratio,
        imageSize: entry.imageSize,
        imagePath,
        referenceImages: entry.referenceImages,
        createdAt: entry.createdAt,
      };
      setGenerationJobTerminal(entry.jobId, {
        status: 'succeeded',
        image: publicImageForOrigin(entry.origin, payload),
        creditsCharged: true,
        creditsUsed: entry.creditsUsed,
        creditsRemaining: charged.remainingCredits,
      });
      console.log(`[generation-reconcile] late success jobId=${entry.jobId} taskId=${entry.resume.taskId}`);
    },
    onConfirmedFailure: (entry, reason) => failPendingReconciliation(entry, reason),
    onExpired: (entry) => failPendingReconciliation(entry, `reconciliation window exceeded for task ${entry.resume.taskId}`),
  });

  async function runGenerationJob(jobId: string) {
    const job = generationJobs.get(jobId);
    if (!job) return;

    const updateJob = (patch: Partial<AuthenticatedGenerationJob>) => {
      const current = generationJobs.get(jobId);
      if (!current) return null;
      const next = {
        ...current, ...patch, updatedAt: nowIso(),
        ...(patch.status === 'succeeded' || patch.status === 'failed'
          ? { requestBody: null, authHeader: '' } : {}),
      };
      generationJobs.set(jobId, next);
      return next;
    };

    updateJob({ status: 'processing', progress: 12, startedAt: nowIso() });

    try {
      const responsePromise = fetch(`${internalApiOrigin}/api/generate`, {
        method: 'POST',
        headers: {
          Authorization: job.authHeader,
          'Content-Type': 'application/json',
          'X-Forwarded-Host': CANONICAL_WEB_HOST,
          'X-Forwarded-Proto': 'https',
          'X-Pixory-Generation-Job': job.id,
        },
        body: JSON.stringify(job.requestBody),
        signal: AbortSignal.timeout(15 * 60_000),
      });
      // fetch has captured the serialized request; the job cache must not retain
      // the original base64 inputs for the two-hour result retention period.
      job.requestBody = null;
      job.authHeader = '';
      updateJob({ requestBody: null, authHeader: '' });
      const response = await responsePromise;

      const responseText = await response.text().catch(() => '');
      let payload: { image?: GeneratedImagePayload; error?: unknown; message?: unknown; detail?: unknown; failure_reason?: unknown; indeterminate?: boolean } | null = null;
      if (responseText) {
        try {
          payload = JSON.parse(responseText);
        } catch {
          payload = null;
        }
      }

      if (!response.ok) {
        throw new Error(getVisionaryErrorMessage(payload || responseText, `Generate failed (${response.status})`));
      }

      // 上游结果不确定：已登记后台对账，job 保持 processing，由对账 sweeper 收尾（成功/失败）。
      if (payload?.indeterminate) return;

      if (!payload?.image) {
        throw new Error('Generate failed: missing image result');
      }

      // 后台 handler 在成功时已写入终态；这里仅兜底，不覆盖权威结果。
      const current = generationJobs.get(jobId);
      if (!current || (current.status !== 'succeeded' && current.status !== 'failed')) {
        updateJob({ status: 'succeeded', progress: 100, image: payload.image, completedAt: nowIso() });
      }
    } catch (error) {
      // 权威结果是后台 handler 写入的终态（扣款+落库都在那里发生）；
      // 若内网响应丢失/超时而 handler 已成功，这里绝不把它改写成失败。
      const current = generationJobs.get(jobId);
      const alreadyTerminal = current?.status === 'succeeded' || current?.status === 'failed';
      if (!alreadyTerminal) {
        updateJob({
          status: 'failed',
          progress: Math.max(12, current?.progress || 12),
          error: publicImageErrorMessage(error instanceof Error ? error.message : 'Generate failed'),
          completedAt: nowIso(),
        });
      }
    }
  }

  app.post('/api/generate/jobs', requireAuth, async (req, res) => {
    const prompt = normalizeString(req.body?.prompt);
    if (!prompt) {
      res.status(400).json({ error: 'Prompt is required' });
      return;
    }
    const submissionId = normalizeString(req.body?.submissionId || req.headers['x-idempotency-key']);
    if (submissionId && !/^[a-zA-Z0-9:_-]{8,160}$/.test(submissionId)) {
      res.status(400).json({ error: 'Invalid submission ID' });
      return;
    }
    const submissionKey = submissionId ? `${req.authUser!.userId}:${submissionId}` : '';

    // 数据库级幂等：服务重启后仍能命中已完成的记录，避免重复扣费
    if (submissionKey) {
      const existing = await findGenerationByRequestId(submissionKey, req.authUser!.userId).catch(() => null);
      if (existing) {
        const existingImagePath = normalizeString(existing.image_path);
        if (existingImagePath) {
          res.json({
            job: {
              id: `cached_${existing.id}`,
              status: 'succeeded',
              progress: 100,
              image: {
                prompt: normalizeString(existing.prompt),
                modelName: normalizeString(existing.model_name),
                dimensions: normalizeString(existing.dimensions),
                imageSize: normalizeString(existing.image_size),
                imagePath: existingImagePath,
                referenceImages: parseReferenceImages(existing.reference_images),
                createdAt: normalizeString(existing.created_at),
              },
              createdAt: normalizeString(existing.created_at),
              updatedAt: normalizeString(existing.created_at),
            },
            reused: true,
          });
          return;
        }
        res.status(500).json({
          error: normalizeString(existing.result_message) || '生成失败',
          reused: true,
        });
        return;
      }
    }

    try {
      const modelId = normalizeModelId(normalizeString(req.body?.model));
      const imageSize = await normalizeRoutedImageSize(normalizeString(req.body?.imageSize), modelId);
      const quality = isGptImage2Family(modelId)
        ? normalizeGptQuality(normalizeString(req.body?.quality).toLowerCase(), imageSize)
        : '';
      const creditsUsed = getModelCredits(
        modelId,
        imageSize,
        quality,
        normalizeString(req.body?.prompt),
        normalizeString(req.body?.background),
      )
        + getNanoBananaEnhancementCredits(
          modelId,
          imageSize,
          resolveAiEnhancementBillingRequested(req.body || {}),
        );
      const bucket = creditBucketForModel(modelId);

      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        await db.ensureUserCredits(req.authUser!.userId, req.authUser!.username, 0);
      } else {
        await withWriteDb((db) => {
          ensureSchema(db);
          ensureUserCredits(db, req.authUser!.userId, req.authUser!.username, 0);
        });
      }

      const balance = await getUserCreditDetails(req.authUser!.userId);
      const availableCredits = availableCreditsForBucket(balance.creditBalances, bucket);
      if (availableCredits < creditsUsed) {
        res.status(402).json({
          error: `当前模型积分不足，需要 ${creditsUsed} 积分，可用 ${availableCredits} 积分`,
          requiredCredits: creditsUsed,
          availableCredits,
        });
        return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '检查积分失败';
      res.status(getPublicApiErrorStatus(message)).json({ error: publicImageErrorMessage(message) });
      return;
    }
    if (!generationWorkQueue.canAccept()) {
      res.status(429).json({ error: '当前任务较多，请稍后重试' });
      return;
    }

    cleanupGenerationJobs();
    const jobId = `gen_${Date.now()}_${randomHex(6)}`;
    if (submissionKey) {
      const reservation = generationSubmissionRegistry.reserve(submissionKey, jobId);
      if (reservation.reused) {
        const existingJob = generationJobs.get(reservation.jobId);
        if (existingJob) {
          res.json({ job: publicGenerationJob(existingJob), reused: true });
          return;
        }
        generationSubmissionRegistry.release(submissionKey, reservation.jobId);
      }
    }
    const authHeader = normalizeString(req.headers.authorization);
    const job: AuthenticatedGenerationJob = {
      id: jobId,
      userId: req.authUser!.userId,
      username: req.authUser!.username,
      status: 'queued',
      progress: 5,
      requestBody: {
        ...(typeof req.body === 'object' && req.body !== null ? req.body as Record<string, unknown> : {}),
        _requestId: submissionKey,
      },
      authHeader,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    generationJobs.set(jobId, job);
    void generationWorkQueue.enqueue(jobId, 'image', () => runGenerationJob(jobId)).catch((error) => {
      const current = generationJobs.get(jobId);
      if (!current) return;
      generationJobs.set(jobId, {
        ...current,
        status: 'failed',
        requestBody: null,
        authHeader: '',
        error: error instanceof QueueCapacityError ? '当前任务较多，请稍后重试' : '任务暂时无法开始，请稍后重试',
        completedAt: nowIso(),
        updatedAt: nowIso(),
      });
    });
    res.status(202).json({ job: publicGenerationJob(job) });
  });

  app.get('/api/generate/jobs/:id', requireAuth, (req, res) => {
    cleanupGenerationJobs();
    const job = generationJobs.get(normalizeString(req.params.id));
    if (!job || job.userId !== req.authUser!.userId) {
      res.status(404).json({ error: 'Generation job not found' });
      return;
    }

    res.json({ job: publicGenerationJob(job) });
  });

  app.post('/api/generate', requireAuth, async (req, res) => {
    const queuedJobId = normalizeString(req.headers['x-pixory-generation-job']);
    const queuedJob = generationJobs.get(queuedJobId);
    if (
      !queuedJob ||
      queuedJob.userId !== req.authUser!.userId ||
      queuedJob.status !== 'processing'
    ) {
      res.status(409).json({ error: '请通过任务队列提交生成请求' });
      return;
    }
    const prompt = normalizeString(req.body?.prompt);
    const model = normalizeString(req.body?.model);
    const dimensions = normalizeString(req.body?.dimensions) || '1:1';
    const requestedImageSize = normalizeString(req.body?.imageSize);
    const requestedQuality = normalizeString(req.body?.quality).toLowerCase();
    const optimizeChineseText = Boolean(req.body?.optimizeChineseText);
    const billAiEnhancement = resolveAiEnhancementBillingRequested(req.body || {});
    const deai = Boolean(req.body?.deai);
    const referenceImagesInput = Array.isArray(req.body?.reference_images)
      ? (req.body.reference_images as ReferenceUploadInput[])
      : [];
    // 内部字段：/api/generate/jobs 透传过来的幂等键，用于写 generations.request_id 和 creditAudit 关联
    const requestId = normalizeString((req.body as Record<string, unknown>)?._requestId || '');
    // Banana 3 扩展参数：background（TRANSPARENT/AUTO）、task（UPSCALE）、mask（蒙版图）。
    const background = normalizeString((req.body as Record<string, unknown>)?.background);
    const task = normalizeString((req.body as Record<string, unknown>)?.task);
    const mask = normalizeString((req.body as Record<string, unknown>)?.mask);

    if (!prompt) {
      res.status(400).json({ error: 'Prompt is required' });
      return;
    }

    let reservedGenerationCredit: { bucket: CreditBucket; amount: number } | null = null;
    let upstreamGenerationSucceeded = false;
    let generationCreditsCharged = false;
    // 记录「图是否已经落到持久层」。用来区分三类失败：
    //   未落盘 → 转存失败（用户没图、也确实没扣款）
    //   已落盘但未扣款 → 账务失败（图在，钱没扣）
    // 没有这个标记，catch 里只能给出笼统文案，事后无法定位。
    let generatedImagePersisted = false;
    let chargedCreditsRemaining: number | undefined;
    // 提升到外层 try 之外：上游一旦出图成功就会立刻写入 success 诊断记录（见 onAttempt），
    // 后续任何环节（转存/扣款/写历史）失败时，catch 里需要访问 successfulRequestId 同步修正该记录。
    let requestContext: { userId: string; username: string; creditsUsed: number; successfulRequestId?: string; indeterminateRequestId?: string; referenceImageTypes?: string[]; diagnosticWrite?: Promise<void>; generatedImageCount?: number } | null = null;
    // 「不确定」任务进入后台对账时，catch 里需要这些「请求已完成解析」的快照（图/钱/历史都要）。
    let reconciliationSnapshot: {
      input: { prompt: string; modelId: string; ratio: string; imageSize: string; quality: string; images: string[] };
      modelName: string;
      creditsUsed: number;
      creditBucket: CreditBucket;
      referenceImages: string[];
      createdAt: string;
      origin: string;
      submissionRequestId: string;
      apiRequestStartedAt: number;
    } | null = null;
    try {
      let modelId = normalizeModelId(model);
      validateReferenceImageSources(referenceImagesInput.map((item) => normalizeString(item.data)), modelId);
      await validateReferenceImageUrlSizes(referenceImagesInput.map((item) => normalizeString(item.data)), modelId);
      // 蒙版（mask）只支持 HTTPS 链接或 data:image Base64，且仅 Banana 3 使用。
      if (mask && !/^https?:\/\//i.test(mask) && !/^data:image\//i.test(mask)) {
        throw new Error('蒙版图片必须是 HTTPS 链接或 Base64 图片');
      }
      if ((background || task || mask) && modelId !== 'Nano_Banana_3') {
        throw new Error('仅 Nano Banana 3 支持 background / task / mask 参数');
      }
      let ratio = normalizeRatio(dimensions, modelId);
      let modelName = modelNameFromId(modelId);
      let imageSize = await normalizeRoutedImageSize(requestedImageSize, modelId);
      const quality = isGptImage2Family(modelId) ? normalizeGptQuality(requestedQuality, imageSize) : '';
      const effectiveOptimizeChineseText = shouldEnhanceNanoBanana(modelId, imageSize, optimizeChineseText);
      const effectiveBillAiEnhancement = shouldEnhanceNanoBanana(modelId, imageSize, billAiEnhancement);
      let creditsUsed = getModelCredits(modelId, imageSize, quality, prompt, background)
        + getNanoBananaEnhancementCredits(modelId, imageSize, effectiveBillAiEnhancement)
        + (deai && supportsDeai(modelId) ? getDeaiSurcharge(imageSize) : 0);
      const creditBucket = creditBucketForModel(modelId);

      // Credits check
      if (creditsUsed > 0) {
        if (USE_SUPABASE) {
          const db = await getSupabaseDb();
          await db.reclaimLowBalanceInviteCodes();
          await db.ensureUserCredits(req.authUser!.userId, req.authUser!.username, 0);
          const credits = await db.getUserCredits(req.authUser!.userId);
          if (credits.remainingCredits < creditsUsed) {
            throw new Error(`绉垎涓嶈冻锛屾湰娆￠渶瑕?${creditsUsed} 绉垎锛屽綋鍓嶅墿浣?${credits.remainingCredits} 绉垎`);
          }
        } else {
          await withWriteDb((db) => {
            ensureSchema(db);
            reclaimLowBalanceInviteCodes(db);
            ensureUserCredits(db, req.authUser!.userId, req.authUser!.username, 0);
            const credits = getUserCredits(db, req.authUser!.userId);
            if (credits.remainingCredits < creditsUsed) {
              throw new Error(`绉垎涓嶈冻锛屾湰娆￠渶瑕?${creditsUsed} 绉垎锛屽綋鍓嶅墿浣?${credits.remainingCredits} 绉垎`);
            }
          });
        }
      }

      // 生成前只校验并发预留，不实际扣款；成功后才扣（见下方「成功才扣款」）。
      const poolCredits = await getUserCreditDetails(req.authUser!.userId);
      const availableModelCredits = availableCreditsForBucket(poolCredits.creditBalances, creditBucket);
      if (!reserveCreditFor(req.authUser!.userId, creditBucket, creditsUsed, poolCredits.creditBalances)) {
        throw new Error(`当前可用于该模型的积分不足，需要 ${creditsUsed}，可用 ${Math.max(0, availableModelCredits - reservedCreditAmount(req.authUser!.userId, creditBucket))}`);
      }
      reservedGenerationCredit = { bucket: creditBucket, amount: creditsUsed };
      creditAudit('reserve', req.authUser!.userId, req.authUser!.username, creditBucket, creditsUsed, { modelId, imageSize }, requestId);

      const referenceImages = await persistReferenceImages(referenceImagesInput, modelId);
      const temporaryReferenceImages = referenceImages.length > 0 ? [] : await persistTemporaryReferenceImages(referenceImagesInput, modelId);
      const modelReferenceImages = [
        ...referenceImagesInput
          .map((item) => normalizeString(item.data))
          .filter((item) => item.startsWith('http://') || item.startsWith('https://')),
        ...referenceImages
          .map((item) => toPublicAssetUrl(req, item))
          .filter((item) => item.startsWith('http://') || item.startsWith('https://')),
        ...temporaryReferenceImages
          .map((item) => toPublicAssetUrl(req, item))
          .filter((item) => item.startsWith('http://') || item.startsWith('https://')),
      ];
      const uniqueModelReferenceImages = Array.from(new Set(modelReferenceImages));

      if (referenceImagesInput.length > 0 && uniqueModelReferenceImages.length === 0) {
        await cleanupTemporaryReferenceImages(temporaryReferenceImages);
        throw new Error('当前部署未提供可公网访问的参考图链接，请配置 APP_URL / CANONICAL_WEB_ORIGIN，或改用已公开的图片链接后再试。');
      }

      const createdAt = nowIso();
      let imagePath = '';
      let apiRequestMs = 0;
      requestContext = {
        userId: req.authUser!.userId,
        username: req.authUser!.username,
        creditsUsed,
        referenceImageTypes: extractReferenceImageTypes(referenceImagesInput),
      };
      // 固化快照：若上游返回「不确定」，catch 里要据此登记后台对账（含续查所需的输入与账务信息）。
      reconciliationSnapshot = {
        input: { prompt, modelId, ratio, imageSize, quality, images: uniqueModelReferenceImages },
        modelName,
        creditsUsed,
        creditBucket,
        referenceImages,
        createdAt,
        origin: getRequestPublicOrigin(req) || getConfiguredPublicOrigin(),
        submissionRequestId: requestId,
        apiRequestStartedAt: 0,
      };
      try {
        const apiRequestStartedAt = Date.now();
        reconciliationSnapshot.apiRequestStartedAt = apiRequestStartedAt;
        const generatedImageSource = await callImageGeneration({
          prompt,
          modelId,
          ratio,
          imageSize,
          quality,
          optimizeChineseText: effectiveOptimizeChineseText,
          deai: deai && supportsDeai(modelId),
          images: uniqueModelReferenceImages,
          inlineImages: referenceImagesInput
            .map((item) => normalizeString(item.data))
            .filter((item) => item.startsWith('data:image/') || /^https?:\/\//i.test(item)),
          background,
          task,
          mask,
          requestContext,
        });
        upstreamGenerationSucceeded = true;
        apiRequestMs = Math.max(0, Date.now() - apiRequestStartedAt);
        imagePath = await persistGeneratedImage(generatedImageSource);
        generatedImagePersisted = Boolean(imagePath);
        // Only settle the reservation after the image is durably stored in R2.
        // If storage fails, the reservation is released and the user is not charged.
        if (reservedGenerationCredit) {
          // 拆图层（background=AUTO）按上游实际返回张数结算；其余保持预扣金额。
          let settleAmount = reservedGenerationCredit.amount;
          if (background === 'AUTO') {
            const base = getModelCredits(modelId, imageSize, quality);
            const actualLayers = Math.max(1, requestContext?.generatedImageCount || banana3LayerCount(prompt));
            settleAmount = base * Math.min(actualLayers, 10);
          }
          // 实际张数超过预扣估计时，结算前重新校验余额，避免扣成负数。
          if (settleAmount > reservedGenerationCredit.amount) {
            const current = await getUserCreditDetails(req.authUser!.userId);
            const available = availableCreditsForBucket(current.creditBalances, reservedGenerationCredit.bucket);
            if (available < settleAmount) {
              releaseCreditReservation(req.authUser!.userId, reservedGenerationCredit.bucket, reservedGenerationCredit.amount);
              reservedGenerationCredit = null;
              throw new Error(`积分不足：拆图层实际生成 ${Math.round(settleAmount / getModelCredits(modelId, imageSize, quality))} 张，需要 ${settleAmount} 积分，可用 ${available} 积分`);
            }
          }
          const charged = await debitUserCredits(
            req.authUser!.userId,
            reservedGenerationCredit.bucket,
            settleAmount,
          );
          generationCreditsCharged = true;
          chargedCreditsRemaining = charged.remainingCredits;
          releaseCreditReservation(req.authUser!.userId, reservedGenerationCredit.bucket, reservedGenerationCredit.amount);
          reservedGenerationCredit = null;
        }
        const attachDiagnosticImage = async () => {
          try {
            await updateGenerationRequestImage(requestContext.successfulRequestId, imagePath);
          } catch (error) {
            // 诊断记录回写失败不应让已成功生成的图片变成失败任务。
            console.warn('[generate] failed to attach image to diagnostic request:', error);
          }
        };
        if (requestContext.diagnosticWrite) {
          // Do not make the client wait for the diagnostic database write; link
          // the durable image as soon as that write supplies its request id.
          void requestContext.diagnosticWrite.then(attachDiagnosticImage).catch((error) => {
            console.warn('[generate] deferred provider diagnostic failed:', error);
          });
        } else {
          await attachDiagnosticImage();
        }
      } finally {
        await cleanupTemporaryReferenceImages(temporaryReferenceImages);
      }

      // 成功才扣款：生成成功后才真正扣除。debitUserCredits 原子扣款（不足会先抛错、不动任何账），
      // 扣款成功后再释放预留；后续若只是记账失败，也不影响已经发生的扣款与返图（best-effort recording）。
      const payload: GeneratedImagePayload = {
        prompt,
        modelName,
        dimensions: ratio,
        imageSize,
        imagePath,
        referenceImages,
        createdAt,
      };
      // 同一幂等键的并发重复提交命中 UNIQUE 索引时，这里装入已存在的历史记录，
      // 后续退回本次重复扣款并直接交付该记录（用户只付一次、看到的是成功）。
      let adoptedExistingGeneration: Record<string, unknown> | null = null;

      try {
      // 璁板綍鐢熸垚鍘嗗彶
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        await withRecordingRetry(() => db.insertGeneration({
          userId: req.authUser!.userId,
          username: req.authUser!.username,
          prompt,
          modelId,
          modelName,
          dimensions: ratio,
          imageSize,
          imagePath,
          creditsUsed,
          apiRequestMs,
          referenceImages,
          createdAt,
          requestId,
        }));
      } else {
        let adopted: Record<string, unknown> | null = null;
        await withRecordingRetry(() => withWriteDb((db) => {
          ensureSchema(db);
          try {
            db.run(
              `
                INSERT INTO generations (
                  user_id,
                  username,
                  prompt,
                  model_id,
                  model_name,
                  dimensions,
                  image_size,
                  image_path,
                  credits_used,
                  api_request_ms,
                  reference_images,
                  created_at,
                  request_id
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              `,
              [
                req.authUser!.userId,
                req.authUser!.username,
                prompt,
                modelId,
                modelName,
                ratio,
                imageSize,
                imagePath,
                creditsUsed,
                apiRequestMs,
                serializeReferenceImages(referenceImages),
                createdAt,
                requestId,
              ],
            );
          } catch (insertError) {
            const insertMessage = insertError instanceof Error ? insertError.message : String(insertError);
            // 同一幂等键的并发重复提交：另一条请求已抢先写入历史。复用该记录继续交付，
            // 由下方统一退回本次重复扣款——用户拿到图、只付一次，而不是看到「历史记录写入失败」。
            if (!requestId || !/UNIQUE constraint failed:.*request_id/i.test(insertMessage)) {
              throw insertError;
            }
            adopted = getOne<Record<string, unknown>>(
              db,
              'SELECT * FROM generations WHERE request_id = ? AND user_id = ? LIMIT 1',
              [requestId, req.authUser!.userId],
            ) ?? null;
            if (!adopted) throw insertError;
          }
        }));
        adoptedExistingGeneration = adopted;
      }

      // 并发重复提交被幂等键拦截：本次扣款属于重复收费，退回并直接交付已存在的生成结果。
      if (adoptedExistingGeneration) {
        await refundUserCreditsWithRetry(req.authUser!.userId, { [creditBucket]: creditsUsed } as CreditDebit);
        creditAudit('refund', req.authUser!.userId, req.authUser!.username, creditBucket, creditsUsed,
          { modelId, imageSize, reason: 'duplicate-submission-adopted' }, requestId);
        payload.prompt = normalizeString(adoptedExistingGeneration.prompt) || payload.prompt;
        payload.modelName = normalizeString(adoptedExistingGeneration.model_name) || payload.modelName;
        payload.dimensions = normalizeString(adoptedExistingGeneration.dimensions) || payload.dimensions;
        payload.imageSize = normalizeString(adoptedExistingGeneration.image_size) || payload.imageSize;
        payload.imagePath = normalizeString(adoptedExistingGeneration.image_path) || payload.imagePath;
        payload.createdAt = normalizeString(adoptedExistingGeneration.created_at) || payload.createdAt;
        payload.referenceImages = parseReferenceImages(adoptedExistingGeneration.reference_images);
        console.warn('[generate] duplicate submission adopted existing history, duplicate charge refunded:', requestId);
      }

      // 邀请码余额是派生数据，写入失败不能把已成功的生成判成失败。
      if (creditsUsed > 0) {
        try {
          if (USE_SUPABASE) {
            const db = await getSupabaseDb();
            await db.syncInviteCodeBalanceForUser(req.authUser!.userId);
          } else {
            await withWriteDb((db) => {
              ensureSchema(db);
              syncInviteCodeBalanceForUser(db, req.authUser!.userId);
            });
          }
        } catch (syncError) {
          console.warn('[generate] failed to sync invite balance after success:', syncError);
        }
      }
      } catch (recordingError) {
        // The image is already persisted and the user has already been charged.
        // Keep the delivered result; history/stat writes are retried separately
        // and must never turn a paid image into a free upstream request.
        console.error('[generate] history recording failed after charge:', recordingError);
      }
      const publicImage = toPublicGeneratedImagePayload(req, payload);
      setGenerationJobTerminal(queuedJobId, {
        status: 'succeeded',
        image: publicImage,
        creditsCharged: generationCreditsCharged,
        creditsUsed: generationCreditsCharged ? (requestContext?.creditsUsed ?? 0) : 0,
        creditsRemaining: chargedCreditsRemaining,
      });
      res.json({ image: publicImage });
    } catch (error) {
      await requestContext?.diagnosticWrite?.catch((diagnosticError) => {
        console.warn('[generate] deferred provider diagnostic failed:', diagnosticError);
      });
      // 上游异步任务结果「不确定」（轮询窗口耗尽等）：绝不立即终局失败、绝不退款、绝不释放预留，
      // 否则上游迟到出图并计费时会造成成本泄漏。改为登记后台对账，复用既有 taskId 幂等续查。
      const indeterminateResume = resumeFromError(error);
      if (indeterminateResume && reconciliationSnapshot && queuedJobId) {
        const key = `${indeterminateResume.kind}:${indeterminateResume.channelId || ''}:${indeterminateResume.taskId}`;
        generationReconciler.register({
          key,
          jobId: queuedJobId,
          requestId: requestContext?.indeterminateRequestId,
          startedAtMs: Date.now(),
          resume: indeterminateResume,
          userId: req.authUser!.userId,
          username: req.authUser!.username,
          creditsUsed: reconciliationSnapshot.creditsUsed,
          // 保留原预留桶/额；catch 分支从不扣款，对账器在迟到成功时补扣、在终局失败时释放。
          reserved: reservedGenerationCredit
            ? { ...reservedGenerationCredit }
            : { bucket: reconciliationSnapshot.creditBucket, amount: reconciliationSnapshot.creditsUsed },
          input: reconciliationSnapshot.input,
          modelName: reconciliationSnapshot.modelName,
          ratio: reconciliationSnapshot.input.ratio,
          imageSize: reconciliationSnapshot.input.imageSize,
          referenceImages: reconciliationSnapshot.referenceImages,
          createdAt: reconciliationSnapshot.createdAt,
          prompt: reconciliationSnapshot.input.prompt,
          origin: reconciliationSnapshot.origin,
          submissionRequestId: reconciliationSnapshot.submissionRequestId,
          apiRequestStartedAt: reconciliationSnapshot.apiRequestStartedAt,
        });
        // 预留转交对账器，避免后续一起返回时的重复处理。
        reservedGenerationCredit = null;
        console.warn(`[generate] indeterminate upstream task; deferring to reconciliation jobId=${queuedJobId} taskId=${indeterminateResume.taskId}`);
        res.status(202).json({ status: 'processing', indeterminate: true, message: GENERATION_FAILURE_MESSAGES.indeterminate });
        return;
      }
      // 失败/中断：只释放预留，从未扣过款，因此无需退款，也不会误扣。
      if (reservedGenerationCredit) {
        creditAudit('release', req.authUser!.userId, req.authUser!.username,
          reservedGenerationCredit.bucket, reservedGenerationCredit.amount, { error: imageErrorText(error) || undefined }, requestId);
        releaseCreditReservation(req.authUser!.userId, reservedGenerationCredit.bucket, reservedGenerationCredit.amount);
        reservedGenerationCredit = null;
      }
      // 三类失败必须分开报：它们的「钱和图」状态完全不同，文案混用会让后台和用户都判断错。
      // 归因逻辑（含文案）在 generation-failure.ts 里，有单测覆盖。
      const failureStage = resolveGenerationFailureStage({
        upstreamSucceeded: upstreamGenerationSucceeded,
        imagePersisted: generatedImagePersisted,
        creditsCharged: generationCreditsCharged,
      });
      const rawMessage = error instanceof Error ? error.message : 'Generate failed';
      const status = getPublicApiErrorStatus(rawMessage);
      const upstreamFailureMessage = publicImageErrorMessage(rawMessage);
      // result_message（后台单元格）放人话结论；error_detail（后台 tooltip）放真实技术根因，
      // 例如 "stage=persist Download generated image failed (404)"。
      const failureMessage = generationFailureMessage(failureStage, upstreamFailureMessage);
      const failureDetail = generationFailureDetail(failureStage, imageErrorDetail(error));
      const orphanRequestId = requestContext?.successfulRequestId;
      // 结构化一行，便于日志检索：以后这条记录直接能归因到什么阶段、什么错误。
      // 模型/尺寸等配置由 generation_requests 那一行承载，这里用 requestId 关联即可。
      console.error(`[generate-failed] stage=${failureStage} requestId=${orphanRequestId || '-'} : ${failureDetail}`);
      console.error('[generate]', error);
      if (orphanRequestId) {
        try {
          await markGenerationRequestFailed(
            orphanRequestId,
            failureMessage,
            { preserveCredits: generationCreditsCharged, detail: failureDetail },
          );
        } catch (markError) {
          console.warn('[generate] failed to mark orphaned request as failed:', markError);
        }
      }
      const publicError = failureMessage;
      setGenerationJobTerminal(queuedJobId, {
        status: 'failed',
        error: publicError,
        creditsCharged: generationCreditsCharged,
        creditsUsed: generationCreditsCharged ? (requestContext?.creditsUsed ?? 0) : 0,
        creditsRemaining: chargedCreditsRemaining,
      });
      res.status(status).json({
        error: publicError,
        creditsCharged: generationCreditsCharged,
        creditsUsed: generationCreditsCharged ? (requestContext?.creditsUsed ?? 0) : 0,
        creditsRemaining: chargedCreditsRemaining,
      });
    }
  });

  // 鈹€鈹€鈹€ 鐢熸垚鍘嗗彶 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  // ============ 视频生成（全参MinimaxH3，Uselg/FluxPort） ============

  type AuthenticatedVideoJob = {
    id: string;
    userId: string;
    username: string;
    status: 'queued' | 'processing' | 'succeeded' | 'failed';
    progress: number;
    requestBody: unknown;
    authHeader: string;
    createdAt: string;
    updatedAt: string;
    startedAt?: string;
    completedAt?: string;
    video?: GeneratedVideoPayload;
    error?: string;
    creditsCharged?: boolean;
    creditsUsed?: number;
    creditsRemaining?: number;
  };

  const videoJobs = new Map<string, AuthenticatedVideoJob>();
  const videoJobTtlMs = 2 * 60 * 60 * 1000;
  const videoSubmissionRegistry = new IdempotencyRegistry(videoJobTtlMs);

  function videoModelName(modelId: VideoModelId, resolution: VideoResolution) {
    const spec = VIDEO_MODELS[modelId];
    return spec.label.includes(resolution) ? spec.label : `${spec.label} ${resolution}`;
  }

  function publicVideoJob(job: AuthenticatedVideoJob) {
    return {
      id: job.id,
      status: job.status,
      progress: job.status === 'succeeded' ? 100 : job.progress,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
      video: job.video,
      error: job.error,
      creditsCharged: job.creditsCharged,
      creditsUsed: job.creditsUsed,
      creditsRemaining: job.creditsRemaining,
      queuePosition: job.status === 'queued' ? videoWorkQueue.position(job.id) : 0,
    };
  }

  function cleanupVideoJobs() {
    const cutoff = Date.now() - videoJobTtlMs;
    for (const [jobId, job] of videoJobs) {
      const updatedAt = new Date(job.updatedAt).getTime();
      if (!Number.isNaN(updatedAt) && updatedAt < cutoff) videoJobs.delete(jobId);
    }
  }

  // 权威终态由内部 /api/video handler 写入（扣款+落库都在那里），不被内网响应错乱覆盖。
  function setVideoJobTerminal(
    jobId: string,
    patch: {
      status: 'succeeded' | 'failed';
      video?: GeneratedVideoPayload;
      error?: string;
      creditsCharged?: boolean;
      creditsUsed?: number;
      creditsRemaining?: number;
    },
  ) {
    const current = videoJobs.get(jobId);
    if (!current) return;
    videoJobs.set(jobId, {
      ...current,
      ...patch,
      requestBody: null,
      authHeader: '',
      progress: patch.status === 'succeeded' ? 100 : Math.max(current.progress || 12, 12),
      completedAt: nowIso(),
      updatedAt: nowIso(),
    });
  }

  async function runVideoGenerationJob(jobId: string) {
    const job = videoJobs.get(jobId);
    if (!job) return;

    const updateJob = (patch: Partial<AuthenticatedVideoJob>) => {
      const current = videoJobs.get(jobId);
      if (!current) return null;
      const next = {
        ...current, ...patch, updatedAt: nowIso(),
        ...(patch.status === 'succeeded' || patch.status === 'failed'
          ? { requestBody: null, authHeader: '' } : {}),
      };
      videoJobs.set(jobId, next);
      return next;
    };

    updateJob({ status: 'processing', progress: 12, startedAt: nowIso() });

    try {
      const responsePromise = fetch(`${internalApiOrigin}/api/video`, {
        method: 'POST',
        headers: {
          Authorization: job.authHeader,
          'Content-Type': 'application/json',
          'X-Forwarded-Host': CANONICAL_WEB_HOST,
          'X-Forwarded-Proto': 'https',
          'X-Pixory-Video-Job': job.id,
        },
        body: JSON.stringify(job.requestBody),
        // 内网超时必须 > 视频生成超时（35 分钟），否则上游还在跑时内网先掐断，无法进入续查。
        signal: AbortSignal.timeout(40 * 60_000),
      });
      job.requestBody = null;
      job.authHeader = '';
      updateJob({ requestBody: null, authHeader: '' });
      const response = await responsePromise;

      const responseText = await response.text().catch(() => '');
      let payload: { video?: GeneratedVideoPayload; error?: unknown; indeterminate?: boolean } | null = null;
      if (responseText) {
        try {
          payload = JSON.parse(responseText);
        } catch {
          payload = null;
        }
      }

      if (!response.ok) {
        throw new Error(payload?.error ? String(payload.error) : `Video generation failed (${response.status})`);
      }
      // 视频任务「不确定」：/api/video 已登记后台对账，这里保持 processing，
      // 终态（迟到成功/终局失败）由视频对账器写入，绝不能在此误判为失败。
      if (payload?.indeterminate) {
        return;
      }
      if (!payload?.video) {
        throw new Error('Video generation failed: missing video result');
      }

      const current = videoJobs.get(jobId);
      if (!current || (current.status !== 'succeeded' && current.status !== 'failed')) {
        updateJob({ status: 'succeeded', progress: 100, video: payload.video, completedAt: nowIso() });
      }
    } catch (error) {
      const current = videoJobs.get(jobId);
      const alreadyTerminal = current?.status === 'succeeded' || current?.status === 'failed';
      if (!alreadyTerminal) {
        updateJob({
          status: 'failed',
          progress: Math.max(12, current?.progress || 12),
          error: publicImageErrorMessage(error instanceof Error ? error.message : 'Video generation failed'),
          completedAt: nowIso(),
        });
      }
    }
  }

  // ── 视频「不确定」异步任务的后台对账 ───────────────────────────────────────
  // 视频整体超时（任务已提交但没等到成片）不得立即判失败退款：上游可能仍在生成并计费。
  // 复用 taskId 幂等续查，迟到成功补扣 + 补交付，终局失败才释放预留。
  // 单次续查探测窗口：只给「查询+下载成片」一个短窗口，避免慢视频长时间阻塞对账器 tick；
  // 仍不确定则抛 indeterminate 交给下个 tick 重试，直至超过对账总窗口（20 分钟）才终局失败。
  const VIDEO_RECONCILE_PROBE_TIMEOUT_MS = 5 * 60_000;
  type VideoPendingReconciliation = ReconciliationEntry & {
    resume: GenerationResume;
    userId: string;
    username: string;
    creditsUsed: number;
    reserved: { bucket: CreditBucket; amount: number };
    input: UselgVideoInput;
    historyModelId: string;
    modelName: string;
    referenceImages: string[];
    createdAt: string;
    apiRequestStartedAt: number;
    submissionRequestId: string;
  };

  async function resumeIndeterminateVideo(entry: VideoPendingReconciliation): Promise<string> {
    const { resume, input } = entry;
    const useJunliai = resume.channelId === 'junliai';
    const apiKey = useJunliai ? JUNLIAI_API_KEY : USELG_VIDEO_API_KEY;
    if (!apiKey) {
      throw Object.assign(new Error('Video channel api key is not configured'), { safeToFallback: true });
    }
    const baseUrl = useJunliai
      ? JUNLIAI_BASE_URL.replace(/\/+$/, '').replace(/\/v1$/i, '')
      : USELG_VIDEO_BASE_URL;
    const result = await generateUselgVideo(input, {
      baseUrl,
      apiKey,
      provider: useJunliai ? 'junliai' : 'uselg',
      timeoutMs: VIDEO_RECONCILE_PROBE_TIMEOUT_MS,
      maxConcurrent: USELG_VIDEO_MAX_CONCURRENCY,
      resumeTask: { taskId: resume.taskId },
    });
    // 续查拿到成片：立即落盘，返回 videoPath（落盘失败则抛错 → 保持 pending 等窗口到期）。
    return persistGeneratedVideo(result.buffer, result.contentType);
  }

  async function recordReconciledVideoHistory(entry: VideoPendingReconciliation, videoPath: string) {
    const apiRequestMs = Math.max(0, Date.now() - entry.apiRequestStartedAt);
    if (USE_SUPABASE) {
      const db = await getSupabaseDb();
      await withRecordingRetry(() => db.insertGeneration({
        userId: entry.userId,
        username: entry.username,
        prompt: entry.input.prompt,
        modelId: entry.historyModelId,
        modelName: entry.modelName,
        dimensions: 'video',
        imageSize: entry.input.resolution,
        imagePath: videoPath,
        creditsUsed: entry.creditsUsed,
        apiRequestMs,
        referenceImages: entry.referenceImages,
        createdAt: entry.createdAt,
        requestId: entry.submissionRequestId,
      }));
      return;
    }
    try {
      await withRecordingRetry(() => withWriteDb((db) => {
        ensureSchema(db);
        db.run(
          `INSERT INTO generations (
            user_id, username, prompt, model_id, model_name, dimensions,
            image_size, image_path, credits_used, api_request_ms, reference_images, created_at, request_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            entry.userId, entry.username, entry.input.prompt, entry.historyModelId, entry.modelName,
            'video', entry.input.resolution, videoPath, entry.creditsUsed, apiRequestMs,
            serializeReferenceImages(entry.referenceImages), entry.createdAt, entry.submissionRequestId,
          ],
        );
      }));
    } catch (insertError) {
      const insertMessage = insertError instanceof Error ? insertError.message : String(insertError);
      if (!entry.submissionRequestId || !/UNIQUE constraint failed:.*request_id/i.test(insertMessage)) {
        throw insertError;
      }
      return; // 幂等键已写过历史，不重复累加统计
    }
  }

  async function failPendingVideoReconciliation(entry: VideoPendingReconciliation, detail: string) {
    releaseCreditReservation(entry.userId, entry.reserved.bucket, entry.reserved.amount);
    const message = GENERATION_FAILURE_MESSAGES.indeterminate;
    try {
      await markGenerationRequestFailed(entry.requestId, message, {
        preserveCredits: false,
        detail: generationFailureDetail('indeterminate', detail),
      });
    } catch (markError) {
      console.warn('[video-reconcile] failed to mark request as failed:', markError);
    }
    const current = videoJobs.get(entry.jobId);
    if (current && current.status !== 'succeeded' && current.status !== 'failed') {
      setVideoJobTerminal(entry.jobId, { status: 'failed', error: message, creditsCharged: false, creditsUsed: 0 });
    }
  }

  const videoReconciler = createGenerationReconciler<VideoPendingReconciliation>({
    resume: (entry) => resumeIndeterminateVideo(entry),
    onSuccess: async (entry, videoPath) => {
      const current = videoJobs.get(entry.jobId);
      // 幂等：若 job 已终态（并发/重放），只释放预留，绝不重复扣款。
      if (!current || current.status === 'succeeded' || current.status === 'failed') {
        releaseCreditReservation(entry.userId, entry.reserved.bucket, entry.reserved.amount);
        return;
      }
      const charged = await debitUserCredits(entry.userId, entry.reserved.bucket, entry.reserved.amount);
      releaseCreditReservation(entry.userId, entry.reserved.bucket, entry.reserved.amount);
      creditAudit('debit', entry.userId, entry.username, entry.reserved.bucket, entry.reserved.amount,
        { modelId: entry.historyModelId, reconciled: true }, entry.submissionRequestId);
      try {
        await recordReconciledVideoHistory(entry, videoPath);
      } catch (historyError) {
        console.error('[video-reconcile] history recording failed after charge:', historyError);
      }
      try {
        await markGenerationRequestSucceeded(entry.requestId, { imagePath: videoPath, creditsUsed: entry.creditsUsed });
      } catch (markError) {
        console.warn('[video-reconcile] failed to mark request as succeeded:', markError);
      }
      const payload: GeneratedVideoPayload = {
        prompt: entry.input.prompt,
        modelName: entry.modelName,
        resolution: entry.input.resolution,
        seconds: entry.input.seconds,
        videoPath,
        referenceImages: entry.referenceImages,
        createdAt: entry.createdAt,
      };
      setVideoJobTerminal(entry.jobId, {
        status: 'succeeded',
        video: payload,
        creditsCharged: true,
        creditsUsed: entry.creditsUsed,
        creditsRemaining: charged.remainingCredits,
      });
      console.log(`[video-reconcile] late success jobId=${entry.jobId} taskId=${entry.resume.taskId}`);
    },
    onConfirmedFailure: (entry, reason) => failPendingVideoReconciliation(entry, reason),
    onExpired: (entry) => failPendingVideoReconciliation(entry, `reconciliation window exceeded for task ${entry.resume.taskId}`),
  });

  app.post('/api/video/jobs', requireAuth, async (req, res) => {
    const prompt = normalizeString(req.body?.prompt);
    if (!prompt) {
      res.status(400).json({ error: 'Prompt is required' });
      return;
    }
    const submissionId = normalizeString(req.body?.submissionId || req.headers['x-idempotency-key']);
    if (submissionId && !/^[a-zA-Z0-9:_-]{8,160}$/.test(submissionId)) {
      res.status(400).json({ error: 'Invalid submission ID' });
      return;
    }
    const submissionKey = submissionId ? `${req.authUser!.userId}:${submissionId}` : '';

    // 数据库级幂等：命中已完成的视频记录直接交付，避免重复扣费。
    if (submissionKey) {
      const existing = await findGenerationByRequestId(submissionKey, req.authUser!.userId).catch(() => null);
      if (existing) {
        const existingVideoPath = normalizeString(existing.image_path);
        if (existingVideoPath) {
          res.json({
            job: {
              id: `cached_${existing.id}`,
              status: 'succeeded',
              progress: 100,
              video: {
                prompt: normalizeString(existing.prompt),
                modelName: normalizeString(existing.model_name),
                resolution: normalizeString(existing.image_size),
                seconds: 0,
                videoPath: existingVideoPath,
                referenceImages: parseReferenceImages(existing.reference_images),
                createdAt: normalizeString(existing.created_at),
              },
              createdAt: normalizeString(existing.created_at),
              updatedAt: normalizeString(existing.created_at),
            },
            reused: true,
          });
          return;
        }
        res.status(500).json({ error: normalizeString(existing.result_message) || '视频生成失败', reused: true });
        return;
      }
    }

    try {
      const modelId = normalizeVideoModelId(normalizeString(req.body?.model_id));
      const resolution = normalizeVideoResolution(modelId, normalizeString(req.body?.resolution));
      const referenceImageCount = Array.isArray(req.body?.reference_images) ? req.body.reference_images.length : 0;
      const creditsUsed = getVideoCredits(modelId, resolution, normalizeVideoSeconds(req.body?.seconds, modelId), referenceImageCount);
      const bucket: CreditBucket = 'general';

      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        await db.ensureUserCredits(req.authUser!.userId, req.authUser!.username, 0);
      } else {
        await withWriteDb((db) => {
          ensureSchema(db);
          ensureUserCredits(db, req.authUser!.userId, req.authUser!.username, 0);
        });
      }

      const balance = await getUserCreditDetails(req.authUser!.userId);
      const availableCredits = availableCreditsForBucket(balance.creditBalances, bucket);
      if (availableCredits < creditsUsed) {
        res.status(402).json({
          error: `当前积分不足，需要 ${creditsUsed} 积分，可用 ${availableCredits} 积分`,
          requiredCredits: creditsUsed,
          availableCredits,
        });
        return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '检查积分失败';
      res.status(getPublicApiErrorStatus(message)).json({ error: publicImageErrorMessage(message) });
      return;
    }

    if (!videoWorkQueue.canAccept()) {
      res.status(429).json({ error: '当前视频任务较多，请稍后重试' });
      return;
    }

    cleanupVideoJobs();
    const jobId = `vid_${Date.now()}_${randomHex(6)}`;
    if (submissionKey) {
      const reservation = videoSubmissionRegistry.reserve(submissionKey, jobId);
      if (reservation.reused) {
        const existingJob = videoJobs.get(reservation.jobId);
        if (existingJob) {
          res.json({ job: publicVideoJob(existingJob), reused: true });
          return;
        }
        videoSubmissionRegistry.release(submissionKey, reservation.jobId);
      }
    }
    const authHeader = normalizeString(req.headers.authorization);
    const job: AuthenticatedVideoJob = {
      id: jobId,
      userId: req.authUser!.userId,
      username: req.authUser!.username,
      status: 'queued',
      progress: 5,
      requestBody: {
        ...(typeof req.body === 'object' && req.body !== null ? req.body as Record<string, unknown> : {}),
        _requestId: submissionKey,
      },
      authHeader,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    videoJobs.set(jobId, job);
    void videoWorkQueue.enqueue(jobId, 'video', () => runVideoGenerationJob(jobId)).catch((error) => {
      const current = videoJobs.get(jobId);
      if (!current) return;
      setVideoJobTerminal(jobId, {
        status: 'failed',
        error: publicImageErrorMessage(error instanceof Error ? error.message : 'Video generation failed'),
      });
    });

    res.status(202).json({ job: publicVideoJob(job) });
  });

  app.get('/api/video/jobs/:id', requireAuth, async (req, res) => {
    const job = videoJobs.get(normalizeString(req.params.id));
    if (!job || job.userId !== req.authUser!.userId) {
      res.status(404).json({ error: 'Video job not found' });
      return;
    }
    res.json({ job: publicVideoJob(job) });
  });

  app.post('/api/video', requireAuth, async (req, res) => {
    const queuedJobId = normalizeString(req.headers['x-pixory-video-job']);
    const queuedJob = videoJobs.get(queuedJobId);
    if (
      !queuedJob ||
      queuedJob.userId !== req.authUser!.userId ||
      queuedJob.status !== 'processing'
    ) {
      res.status(409).json({ error: '请通过任务队列提交视频生成请求' });
      return;
    }
    const prompt = normalizeString(req.body?.prompt);
    const modelId = normalizeVideoModelId(normalizeString(req.body?.model_id));
    const spec = VIDEO_MODELS[modelId];
    const resolution = normalizeVideoResolution(modelId, normalizeString(req.body?.resolution));
    const aspect = normalizeVideoAspect(modelId, normalizeString(req.body?.aspect));
    const seconds = normalizeVideoSeconds(req.body?.seconds, modelId);
    let referenceImagesInput = Array.isArray(req.body?.reference_images)
      ? (req.body.reference_images as ReferenceUploadInput[])
      : [];
    // 按模型+清晰度截断参考图，保证计费、落库与上游一致。
    referenceImagesInput = referenceImagesInput.slice(0, spec.maxReferenceImages(resolution));
    const referenceVideosInput = Array.isArray(req.body?.reference_videos)
      ? (req.body.reference_videos as ReferenceUploadInput[])
      : [];
    const referenceAudiosInput = Array.isArray(req.body?.reference_audios)
      ? (req.body.reference_audios as ReferenceUploadInput[])
      : [];
    if (referenceVideosInput.length > spec.maxReferenceVideos || referenceAudiosInput.length > spec.maxReferenceAudios) {
      res.status(400).json({ error: `参考视频、参考音频各最多 ${spec.maxReferenceVideos}/${spec.maxReferenceAudios} 段` });
      return;
    }
    const requestId = normalizeString((req.body as Record<string, unknown>)?._requestId || '');

    if (!prompt) {
      res.status(400).json({ error: 'Prompt is required' });
      return;
    }

    let reservedVideoCredit: { bucket: CreditBucket; amount: number } | null = null;
    let upstreamVideoSucceeded = false;
    let videoCreditsCharged = false;
    let videoPersisted = false;
    let chargedCreditsRemaining: number | undefined;
    let apiRequestStartedAt = 0;
    let requestContext: { userId: string; username: string; creditsUsed: number; successfulRequestId?: string; referenceImageTypes?: string[] } | null = null;
    // 续查对账（超时进入 indeterminate）需要复用这两者写历史，故提到 handler 顶层。
    let persistedReferenceImages: string[] = [];
    let createdAt = nowIso();

    try {
      const historyModelId = spec.historyModelId;
      const creditsUsed = getVideoCredits(modelId, resolution, seconds, referenceImagesInput.length);
      const creditBucket: CreditBucket = 'general';

      if (creditsUsed > 0) {
        if (USE_SUPABASE) {
          const db = await getSupabaseDb();
          await db.reclaimLowBalanceInviteCodes();
          await db.ensureUserCredits(req.authUser!.userId, req.authUser!.username, 0);
          const credits = await db.getUserCredits(req.authUser!.userId);
          if (credits.remainingCredits < creditsUsed) {
            throw new Error(`积分不足，本次需要 ${creditsUsed} 积分，当前剩余 ${credits.remainingCredits} 积分`);
          }
        } else {
          await withWriteDb((db) => {
            ensureSchema(db);
            reclaimLowBalanceInviteCodes(db);
            ensureUserCredits(db, req.authUser!.userId, req.authUser!.username, 0);
            const credits = getUserCredits(db, req.authUser!.userId);
            if (credits.remainingCredits < creditsUsed) {
              throw new Error(`积分不足，本次需要 ${creditsUsed} 积分，当前剩余 ${credits.remainingCredits} 积分`);
            }
          });
        }
      }

      // 生成前只预留，成功后落盘再扣款（与图片一致：成功才扣款）。
      const poolCredits = await getUserCreditDetails(req.authUser!.userId);
      const availableModelCredits = availableCreditsForBucket(poolCredits.creditBalances, creditBucket);
      if (!reserveCreditFor(req.authUser!.userId, creditBucket, creditsUsed, poolCredits.creditBalances)) {
        throw new Error(`当前可用于视频的积分不足，需要 ${creditsUsed}，可用 ${Math.max(0, availableModelCredits - reservedCreditAmount(req.authUser!.userId, creditBucket))}`);
      }
      reservedVideoCredit = { bucket: creditBucket, amount: creditsUsed };
      creditAudit('reserve', req.authUser!.userId, req.authUser!.username, creditBucket, creditsUsed, { modelId: historyModelId, resolution }, requestId);

      persistedReferenceImages = await persistReferenceImages(referenceImagesInput, historyModelId);
      const temporaryReferenceImages = persistedReferenceImages.length > 0 ? [] : await persistTemporaryReferenceImages(referenceImagesInput, historyModelId);
      const temporaryReferenceVideos = await persistTemporaryReferenceMedia(referenceVideosInput, 'video');
      const temporaryReferenceAudios = await persistTemporaryReferenceMedia(referenceAudiosInput, 'audio');
      const modelReferenceImages = [
        ...referenceImagesInput
          .map((item) => normalizeString(item.data))
          .filter((item) => item.startsWith('http://') || item.startsWith('https://')),
        ...persistedReferenceImages
          .map((item) => toPublicAssetUrl(req, item))
          .filter((item) => item.startsWith('http://') || item.startsWith('https://')),
        ...temporaryReferenceImages
          .map((item) => toPublicAssetUrl(req, item))
          .filter((item) => item.startsWith('http://') || item.startsWith('https://')),
      ];
      const uniqueModelReferenceImages = Array.from(new Set(modelReferenceImages));
      const uniqueModelReferenceVideos = Array.from(new Set([
        ...referenceVideosInput
          .map((item) => normalizeString(item.data))
          .filter((item) => item.startsWith('http://') || item.startsWith('https://')),
        ...temporaryReferenceVideos
          .map((item) => toPublicAssetUrl(req, item))
          .filter((item) => item.startsWith('http://') || item.startsWith('https://')),
      ]));
      const uniqueModelReferenceAudios = Array.from(new Set([
        ...referenceAudiosInput
          .map((item) => normalizeString(item.data))
          .filter((item) => item.startsWith('http://') || item.startsWith('https://')),
        ...temporaryReferenceAudios
          .map((item) => toPublicAssetUrl(req, item))
          .filter((item) => item.startsWith('http://') || item.startsWith('https://')),
      ]));

      createdAt = nowIso();
      let videoPath = '';
      let apiRequestMs = 0;
      requestContext = {
        userId: req.authUser!.userId,
        username: req.authUser!.username,
        creditsUsed,
        referenceImageTypes: extractReferenceImageTypes(referenceImagesInput),
      };

      try {
        apiRequestStartedAt = Date.now();
        const result = await callVideoGeneration({
          modelId,
          prompt,
          resolution,
          aspect,
          seconds,
          referenceImages: uniqueModelReferenceImages,
          referenceVideos: uniqueModelReferenceVideos,
          referenceAudios: uniqueModelReferenceAudios,
          requestContext,
        });
        upstreamVideoSucceeded = true;
        apiRequestMs = Math.max(0, Date.now() - apiRequestStartedAt);
        await recordVideoProviderMetric({ modelId, resolution, seconds, durationMs: apiRequestMs, success: true });
        // 上游已出片：先写成功诊断记录，后续落盘/扣款失败时按 requestId 回写失败。
        const diagnosticRequestId = await tryRecordGenerationRequest({
          modelId: historyModelId,
          provider: 'Uselg',
          configuration: `${resolution}/${seconds}s/video`,
          durationMs: apiRequestMs,
          success: true,
          sourceModel: historyModelId,
          prompt,
          requestContext,
        });
        requestContext.successfulRequestId = diagnosticRequestId || undefined;
        videoPath = await persistGeneratedVideo(result.buffer, result.contentType);
        videoPersisted = Boolean(videoPath);
        if (reservedVideoCredit) {
          const charged = await debitUserCredits(
            req.authUser!.userId,
            reservedVideoCredit.bucket,
            reservedVideoCredit.amount,
          );
          videoCreditsCharged = true;
          chargedCreditsRemaining = charged.remainingCredits;
          releaseCreditReservation(req.authUser!.userId, reservedVideoCredit.bucket, reservedVideoCredit.amount);
          reservedVideoCredit = null;
        }
        if (diagnosticRequestId) {
          try {
            await updateGenerationRequestImage(diagnosticRequestId, videoPath);
          } catch (error) {
            console.warn('[video] failed to attach video to diagnostic request:', error);
          }
        }
      } finally {
        await cleanupTemporaryReferenceImages(temporaryReferenceImages);
        await cleanupTemporaryReferenceImages(temporaryReferenceVideos);
        await cleanupTemporaryReferenceImages(temporaryReferenceAudios);
      }

      const payload: GeneratedVideoPayload = {
        prompt,
        modelName: videoModelName(modelId, resolution),
        resolution,
        seconds,
        videoPath,
        referenceImages: persistedReferenceImages,
        createdAt,
      };

      // 写历史：复用 generations 表，image_path 存视频 URL，model_id 用模型历史标识标识视频。
      try {
        if (USE_SUPABASE) {
          const db = await getSupabaseDb();
          await withRecordingRetry(() => db.insertGeneration({
            userId: req.authUser!.userId,
            username: req.authUser!.username,
            prompt,
            modelId: historyModelId,
            modelName: videoModelName(modelId, resolution),
            dimensions: 'video',
            imageSize: resolution,
            imagePath: videoPath,
            creditsUsed,
            apiRequestMs,
            referenceImages: persistedReferenceImages,
            createdAt,
            requestId,
          }));
        } else {
          await withRecordingRetry(() => withWriteDb((db) => {
            ensureSchema(db);
            db.run(
              `
                INSERT INTO generations (
                  user_id, username, prompt, model_id, model_name, dimensions, image_size,
                  image_path, credits_used, api_request_ms, reference_images, created_at, request_id
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              `,
              [
                req.authUser!.userId,
                req.authUser!.username,
                prompt,
                historyModelId,
                videoModelName(modelId, resolution),
                'video',
                resolution,
                videoPath,
                creditsUsed,
                apiRequestMs,
                serializeReferenceImages(persistedReferenceImages),
                createdAt,
                requestId,
              ],
            );
          }));
        }
      } catch (recordingError) {
        console.error('[video] history recording failed after charge:', recordingError);
      }

      if (creditsUsed > 0) {
        try {
          if (USE_SUPABASE) {
            const db = await getSupabaseDb();
            await db.syncInviteCodeBalanceForUser(req.authUser!.userId);
          } else {
            await withWriteDb((db) => {
              ensureSchema(db);
              syncInviteCodeBalanceForUser(db, req.authUser!.userId);
            });
          }
        } catch (syncError) {
          console.warn('[video] failed to sync invite balance after success:', syncError);
        }
      }

      setVideoJobTerminal(queuedJobId, {
        status: 'succeeded',
        video: payload,
        creditsCharged: videoCreditsCharged,
        creditsUsed: videoCreditsCharged ? (requestContext?.creditsUsed ?? 0) : 0,
        creditsRemaining: chargedCreditsRemaining,
      });
      res.json({ video: payload });
    } catch (error) {
      // 视频任务「不确定」（整体超时但任务已提交）：绝不立即判失败释放预留——
      // 上游可能仍在生成并计费。登记后台对账，复用 taskId 幂等续查，迟到成功补扣 + 补交付。
      const indeterminateResume = resumeFromError(error);
      if (indeterminateResume && indeterminateResume.kind === 'uselg-video' && queuedJobId) {
        const creditsUsed = requestContext?.creditsUsed
          ?? getVideoCredits(modelId, resolution, seconds, referenceImagesInput.length);
        const entryReserved: { bucket: CreditBucket; amount: number } = reservedVideoCredit
          ? { ...reservedVideoCredit }
          : { bucket: 'general', amount: creditsUsed };
        const reconRequestId = await tryRecordGenerationRequest({
          modelId: spec.historyModelId,
          provider: 'Uselg',
          configuration: `${resolution}/${seconds}s/video`,
          durationMs: apiRequestStartedAt > 0 ? Math.max(0, Date.now() - apiRequestStartedAt) : 0,
          success: false,
          errorMessage: generationFailureDetail('indeterminate', imageErrorDetail(error)),
          sourceModel: spec.historyModelId,
          prompt,
          requestContext: requestContext ?? {
            userId: req.authUser!.userId,
            username: req.authUser!.username,
            creditsUsed,
          },
        });
        videoReconciler.register({
          key: `${indeterminateResume.kind}:${indeterminateResume.channelId || ''}:${indeterminateResume.taskId}`,
          jobId: queuedJobId,
          requestId: reconRequestId || undefined,
          startedAtMs: Date.now(),
          resume: indeterminateResume,
          userId: req.authUser!.userId,
          username: req.authUser!.username,
          creditsUsed,
          reserved: entryReserved,
          input: {
            modelId,
            prompt,
            resolution,
            aspect,
            seconds,
            referenceImages: [],
            referenceVideos: [],
            referenceAudios: [],
          },
          historyModelId: spec.historyModelId,
          modelName: videoModelName(modelId, resolution),
          referenceImages: persistedReferenceImages,
          createdAt,
          apiRequestStartedAt,
          submissionRequestId: requestId,
        });
        reservedVideoCredit = null; // 预留转交对账器，避免后续重复释放
        console.warn(`[video] indeterminate upstream task; deferring to reconciliation jobId=${queuedJobId} taskId=${indeterminateResume.taskId}`);
        res.status(202).json({ status: 'processing', indeterminate: true, message: GENERATION_FAILURE_MESSAGES.indeterminate });
        return;
      }
      // 失败：只释放预留，从未扣过款，无需退款。
      if (!upstreamVideoSucceeded && apiRequestStartedAt > 0) {
        void recordVideoProviderMetric({
          modelId,
          resolution,
          seconds,
          durationMs: Math.max(0, Date.now() - apiRequestStartedAt),
          success: false,
        });
      }
      if (reservedVideoCredit) {
        creditAudit('release', req.authUser!.userId, req.authUser!.username,
          reservedVideoCredit.bucket, reservedVideoCredit.amount, { error: imageErrorText(error) || undefined }, requestId);
        releaseCreditReservation(req.authUser!.userId, reservedVideoCredit.bucket, reservedVideoCredit.amount);
        reservedVideoCredit = null;
      }
      const failureStage = resolveGenerationFailureStage({
        upstreamSucceeded: upstreamVideoSucceeded,
        imagePersisted: videoPersisted,
        creditsCharged: videoCreditsCharged,
      });
      const rawMessage = error instanceof Error ? error.message : 'Video generation failed';
      const status = getPublicApiErrorStatus(rawMessage);
      const upstreamFailureMessage = publicImageErrorMessage(rawMessage);
      const failureMessage = generationFailureMessage(failureStage, upstreamFailureMessage);
      const failureDetail = generationFailureDetail(failureStage, imageErrorDetail(error));
      const orphanRequestId = requestContext?.successfulRequestId;
      console.error(`[video-failed] stage=${failureStage} requestId=${orphanRequestId || '-'} : ${failureDetail}`);
      console.error('[video]', error);
      if (orphanRequestId) {
        try {
          await markGenerationRequestFailed(
            orphanRequestId,
            failureMessage,
            { preserveCredits: videoCreditsCharged, detail: failureDetail },
          );
        } catch (markError) {
          console.warn('[video] failed to mark orphaned request as failed:', markError);
        }
      } else if (requestContext) {
        // 上游直接失败（未产出视频，故此前没有成功诊断记录可回写）：
        // 补写一条失败记录，让后台「生成记录」也能复盘视频失败（与图片对齐）。
        try {
          await tryRecordGenerationRequest({
            modelId: spec.historyModelId,
            provider: 'Uselg',
            configuration: `${resolution}/${seconds}s/video`,
            durationMs: apiRequestStartedAt > 0 ? Math.max(0, Date.now() - apiRequestStartedAt) : 0,
            success: false,
            errorMessage: failureDetail,
            sourceModel: spec.historyModelId,
            prompt,
            requestContext,
          });
        } catch (recordError) {
          console.warn('[video] failed to persist failed diagnostic record:', recordError);
        }
      }
      setVideoJobTerminal(queuedJobId, {
        status: 'failed',
        error: failureMessage,
        creditsCharged: videoCreditsCharged,
        creditsUsed: videoCreditsCharged ? (requestContext?.creditsUsed ?? 0) : 0,
        creditsRemaining: chargedCreditsRemaining,
      });
      res.status(status).json({
        error: failureMessage,
        creditsCharged: videoCreditsCharged,
        creditsUsed: videoCreditsCharged ? (requestContext?.creditsUsed ?? 0) : 0,
        creditsRemaining: chargedCreditsRemaining,
      });
    }
  });

  app.get('/api/user/history', requireAuth, async (req, res) => {
    const userId = req.authUser!.userId;
    const apiKeyUserIds = await ownedApiKeyUserIds(userId);

    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        const generations = await db.getUserGenerations(userId, apiKeyUserIds);
        const history = generations.map((row) => toGeneration({
          id: row.id,
          user_id: row.user_id,
          username: row.username,
          prompt: row.prompt,
          model_id: row.model_id,
          model_name: row.model_name,
          dimensions: row.dimensions,
          image_size: row.image_size,
          image_path: row.image_path,
          credits_used: row.credits_used,
          api_request_ms: row.api_request_ms,
          reference_images: row.reference_images,
          created_at: row.created_at,
        }));
        res.json({ history: history.map((item) => toPublicGeneration(req, item)) });
        return;
      }

      const history = await withReadDb((db) => {
        ensureSchema(db);
        const ownedIds = [userId, ...apiKeyUserIds];
        return runQuery<Record<string, unknown>>(
          db,
          `
            SELECT id, user_id, username, prompt, model_id, model_name, dimensions, image_size, image_path, credits_used, api_request_ms, reference_images, created_at
            FROM generations
            WHERE user_id IN (${ownedIds.map(() => '?').join(',')})
            ORDER BY created_at DESC, id DESC
          `,
          ownedIds,
        ).map(toGeneration);
      });

      res.json({ history: history.map((item) => toPublicGeneration(req, item)) });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Fetch history failed' });
    }
  });

  // 鈹€鈹€鈹€ 绠＄悊鍛樻瑙?鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  const downloadTimingLog: Array<{
    at: string;
    userId: string;
    bytes: number;
    lookupMs: number;
    readMs: number;
    totalMs: number;
    ok: boolean;
  }> = [];
  const DOWNLOAD_LOG_LIMIT = 200;
  function recordDownloadTiming(entry: {
    userId: string;
    bytes: number;
    lookupMs: number;
    readMs: number;
    totalMs: number;
    ok: boolean;
  }) {
    downloadTimingLog.push({ at: new Date().toISOString(), ...entry });
    if (downloadTimingLog.length > DOWNLOAD_LOG_LIMIT) {
      downloadTimingLog.splice(0, downloadTimingLog.length - DOWNLOAD_LOG_LIMIT);
    }
  }

  // 单文件下载的 R2 远程转发兜底：响应头阶段超时 + 瞬时网络错误/5xx 有限重试，
  // 避免上游 R2 偶发抖动导致整次下载失败（此前这里是无超时的裸 fetch）。
  const SINGLE_DOWNLOAD_TIMEOUT_MS = 60_000;
  const SINGLE_DOWNLOAD_MAX_ATTEMPTS = 3;
  const SINGLE_DOWNLOAD_RETRY_DELAY_MS = 400;

  app.post('/api/user/assets/download', requireDownloadAuth, async (req, res) => {
    const requestedSource = normalizeString(req.body?.source) || normalizeString(req.query?.source);
    if (!requestedSource) {
      sendDownloadFailure(req, res, 400, '下载地址无效');
      return;
    }

    const startedAt = Date.now();
    const logTiming = (bytes: number, lookupMs: number, readMs: number, ok: boolean) => {
      recordDownloadTiming({
        userId: req.authUser?.userId ?? '',
        bytes,
        lookupMs,
        readMs,
        totalMs: Date.now() - startedAt,
        ok,
      });
    };

    try {
      const storedSource = await findOwnedAssetSource(req, requestedSource);
      if (!storedSource) {
        sendDownloadFailure(req, res, 404, '文件不存在或已过期');
        return;
      }
      const lookupMs = Date.now() - startedAt;
      const requestedName = normalizeString(req.body?.suggestedName) || normalizeString(req.query?.suggestedName);
      const downloadBaseName =
        requestedName.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^\.+|\.+$/g, '').slice(0, 120) || `pixory-${Date.now()}`;

      // data: 内联资源：量小，直接解码发送
      const inlineAsset = parseInlineDataAsset(storedSource);
      if (inlineAsset) {
        const extension = inlineAsset.contentType.startsWith('video/')
          ? inlineAsset.contentType === 'video/webm' ? 'webm' : 'mp4'
          : fileExtensionFromMimeType(inlineAsset.contentType);
        res.setHeader('Content-Type', inlineAsset.contentType);
        res.setHeader('Content-Length', String(inlineAsset.buffer.length));
        res.setHeader('Content-Disposition', `attachment; filename="${downloadBaseName}.${extension}"`);
        res.setHeader('Cache-Control', 'private, no-store');
        res.send(inlineAsset.buffer);
        logTiming(inlineAsset.buffer.length, lookupMs, Date.now() - startedAt - lookupMs, true);
        return;
      }

      // 本地文件：res.download 走 sendfile 流式发送，不读进内存
      const localPath = resolveLocalAssetPath(req, storedSource);
      if (localPath) {
        const stats = await fs.stat(localPath).catch(() => null);
        if (stats?.isFile()) {
          const readMs = Date.now() - startedAt - lookupMs;
          res.on('finish', () => logTiming(stats.size, lookupMs, readMs, true));
          res.on('close', () => {
            if (!res.writableFinished) logTiming(0, lookupMs, readMs, false);
          });
          res.download(localPath, `${downloadBaseName}${path.extname(localPath)}`, (error) => {
            if (!error) return;
            console.error('[asset-download] local send failed:', error);
            if (!res.headersSent) sendDownloadFailure(req, res, 502, '下载失败，请稍后重试');
          });
          return;
        }
      }

      // 远程对象（R2）：流式转发，上游边下边发，不再整图读进内存。
      // 连接/响应头阶段带超时，并对瞬时网络错误与 5xx/429 做有限重试。
      const remoteUrl = resolveRemoteAssetUrl(req, storedSource);
      if (!remoteUrl) {
        sendDownloadFailure(req, res, 404, '文件不存在或已过期');
        return;
      }
      let upstream: Awaited<ReturnType<typeof pooledFetch>> | null = null;
      let lastStatus = 0;
      let lastDownloadError: unknown = null;
      for (let attempt = 0; attempt < SINGLE_DOWNLOAD_MAX_ATTEMPTS; attempt += 1) {
        try {
          const candidate = await pooledFetch(remoteUrl, {}, {
            baseUrl: new URL(remoteUrl).origin,
            timeoutMs: SINGLE_DOWNLOAD_TIMEOUT_MS,
          });
          lastStatus = candidate.status;
          if (candidate.ok) {
            upstream = candidate;
            break;
          }
          // 4xx（除 429）说明对象缺失/无权限，重试无意义，直接终止。
          if (candidate.status < 500 && candidate.status !== 429) break;
        } catch (error) {
          lastDownloadError = error;
        }
        if (attempt < SINGLE_DOWNLOAD_MAX_ATTEMPTS - 1) {
          await new Promise((resolve) => setTimeout(resolve, SINGLE_DOWNLOAD_RETRY_DELAY_MS * (attempt + 1)));
        }
      }
      if (!upstream) {
        if (lastDownloadError) console.error('[asset-download] remote fetch failed:', lastDownloadError);
        const notFound = lastStatus > 0 && lastStatus < 500 && lastStatus !== 429;
        sendDownloadFailure(req, res, notFound ? 404 : 502, notFound ? '文件不存在或已过期' : '下载失败，请稍后重试');
        return;
      }
      const readMs = Date.now() - startedAt - lookupMs;
      const upstreamType = normalizeString(upstream.headers.get('content-type')).split(';')[0].toLowerCase();
      const contentType = /^(?:image|video)\//.test(upstreamType) ? upstreamType : mimeTypeFromImagePath(remoteUrl);
      if (!upstream.body || !/^(?:image|video)\//.test(contentType)) {
        sendDownloadFailure(req, res, 404, '文件不存在或已过期');
        return;
      }
      const bytes = Number(upstream.headers.get('content-length')) || 0;
      const extension = contentType.startsWith('video/')
        ? contentType === 'video/webm' ? 'webm' : 'mp4'
        : fileExtensionFromMimeType(contentType);
      res.setHeader('Content-Type', contentType);
      if (bytes > 0) res.setHeader('Content-Length', String(bytes));
      res.setHeader('Content-Disposition', `attachment; filename="${downloadBaseName}.${extension}"`);
      res.setHeader('Cache-Control', 'private, no-store');
      res.on('finish', () => logTiming(bytes, lookupMs, readMs, true));
      res.on('close', () => {
        if (!res.writableFinished) logTiming(bytes, lookupMs, readMs, false);
      });
      console.log(
        `[asset-download] stream userId=${req.authUser?.userId ?? ''} bytes=${bytes} lookup=${lookupMs}ms headers=${readMs}ms`,
      );
      Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream).pipe(res);
    } catch (error) {
      console.error('[asset-download]', error);
      logTiming(0, 0, 0, false);
      if (!res.headersSent) {
        sendDownloadFailure(req, res, 502, '下载失败，请稍后重试');
      } else {
        res.destroy();
      }
    }
  });

  const MAX_ZIP_SOURCES = 30;
  const MAX_ZIP_TOTAL_BYTES = 200 * 1024 * 1024;
  const MAX_ZIP_COMPRESSED_EDGE = 2048;
  const MAX_ZIP_SOURCE_TIMEOUT_MS = 60_000;
  const ZIP_SOURCE_CONCURRENCY = 4;
  // 只对确定能安全重编码的位图做压缩；gif 可能是动图，svg/avif/视频一律原样保留
  const ZIP_COMPRESSIBLE_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);

  // 把已通过归属校验的资源读成 Buffer：内联 data: → 本地 uploads/ → R2 远程
  async function readOwnedAssetForArchive(req: Request, storedSource: string) {
    const inlineAsset = parseInlineDataAsset(storedSource);
    if (inlineAsset) return inlineAsset;

    const localPath = resolveLocalAssetPath(req, storedSource);
    if (localPath) {
      const buffer = await fs.readFile(localPath).catch(() => null);
      if (buffer && buffer.length > 0) {
        return { buffer, contentType: mimeTypeFromImagePath(localPath) };
      }
    }

    const remoteUrl = resolveRemoteAssetUrl(req, storedSource);
    if (!remoteUrl) return null;
    try {
      const upstream = await pooledFetch(remoteUrl, {}, {
        baseUrl: new URL(remoteUrl).origin,
        maxConcurrent: ZIP_SOURCE_CONCURRENCY,
        timeoutMs: MAX_ZIP_SOURCE_TIMEOUT_MS,
      });
      if (!upstream.ok) return null;

      const upstreamType = normalizeString(upstream.headers.get('content-type')).split(';')[0].toLowerCase();
      const contentType = /^(?:image|video)\//.test(upstreamType) ? upstreamType : mimeTypeFromImagePath(remoteUrl);
      if (!/^(?:image|video)\//.test(contentType)) return null;

      const buffer = Buffer.from(await upstream.arrayBuffer());
      return buffer.length > 0 ? { buffer, contentType } : null;
    } catch (error) {
      console.warn('[asset-download-zip] remote read failed:', error);
      return null;
    }
  }

  // 压缩模式：长边压到 2048 以内后重编码；有透明通道走 png，其余走 jpeg
  async function compressImageForArchive(asset: { buffer: Buffer; contentType: string }) {
    if (!ZIP_COMPRESSIBLE_TYPES.has(asset.contentType)) return asset;

    try {
      const hasAlpha = (await sharp(asset.buffer, { failOn: 'none' }).metadata()).hasAlpha === true;
      const resized = sharp(asset.buffer, { failOn: 'none', limitInputPixels: 100_000_000 })
        .rotate()
        .resize({
          width: MAX_ZIP_COMPRESSED_EDGE,
          height: MAX_ZIP_COMPRESSED_EDGE,
          fit: 'inside',
          withoutEnlargement: true,
        });
      const buffer = hasAlpha
        ? await resized.png({ compressionLevel: 9, palette: true }).toBuffer()
        : await resized.jpeg({ quality: 72, mozjpeg: true }).toBuffer();
      return { buffer, contentType: hasAlpha ? 'image/png' : 'image/jpeg' };
    } catch (error) {
      // sharp 解不动的格式直接原样入包，不让一张图毁掉整包
      console.warn('[asset-download-zip] compress failed, keeping original:', error);
      return asset;
    }
  }

  app.post('/api/user/assets/download-zip', requireDownloadAuth, async (req, res) => {
    const sources: string[] = (Array.isArray(req.body?.sources) ? req.body.sources : [])
      .map((value: unknown) => normalizeString(value))
      .filter((value: string): value is string => Boolean(value));
    if (sources.length === 0) {
      sendDownloadFailure(req, res, 400, '没有可打包的图片');
      return;
    }
    if (sources.length > MAX_ZIP_SOURCES) {
      sendDownloadFailure(req, res, 413, `一次最多打包 ${MAX_ZIP_SOURCES} 张图片`);
      return;
    }

    const mode = normalizeString(req.body?.mode) === 'compressed' ? 'compressed' : 'original';
    const requestedNames: unknown[] = Array.isArray(req.body?.names) ? req.body.names : [];
    const startedAt = Date.now();
    let lookupMs = 0;
    let readMs = 0;
    let failedCount = 0;

    const logZipTiming = (bytes: number, ok: boolean, totalMs: number) => {
      recordDownloadTiming({
        userId: req.authUser?.userId ?? '',
        bytes,
        lookupMs,
        readMs,
        totalMs,
        ok,
      });
    };

    try {
      const collected = await mapWithConcurrency(sources, ZIP_SOURCE_CONCURRENCY, async (source, index) => {
        try {
          const lookupStartedAt = Date.now();
          const storedSource = await findOwnedAssetSource(req, source);
          lookupMs += Date.now() - lookupStartedAt;
          // 归属校验：只允许打包当前用户自己的资源，查不到一律跳过
          if (!storedSource) return null;

          const readStartedAt = Date.now();
          const asset = await readOwnedAssetForArchive(req, storedSource);
          readMs += Date.now() - readStartedAt;
          if (!asset) return null;

          const finalAsset = mode === 'compressed' ? await compressImageForArchive(asset) : asset;
          return { index, ...finalAsset };
        } catch (error) {
          console.warn('[asset-download-zip] source failed:', error);
          return null;
        }
      });

      const available = collected.filter((item): item is { index: number; buffer: Buffer; contentType: string } => Boolean(item));
      failedCount = sources.length - available.length;
      if (available.length === 0) {
        sendDownloadFailure(req, res, 404, '这些图片暂时都无法打包，请稍后重试');
        logZipTiming(0, false, Date.now() - startedAt);
        return;
      }

      const totalBytes = available.reduce((sum, item) => sum + item.buffer.length, 0);
      if (totalBytes > MAX_ZIP_TOTAL_BYTES) {
        sendDownloadFailure(req, res, 413, '图片总量过大，请分批打包');
        logZipTiming(0, false, Date.now() - startedAt);
        return;
      }

      const usedNames = new Set<string>();
      const entries = available.map((item) => {
        const prompt = normalizeString(requestedNames[item.index]);
        const baseName = sanitizeZipEntryName(
          `${String(item.index + 1).padStart(2, '0')}-${prompt || 'image'}`,
          `image-${item.index + 1}`,
        );
        const extension = fileExtensionFromMimeType(item.contentType);
        return {
          name: uniqueZipEntryName(`${baseName}.${extension}`, usedNames),
          data: item.buffer,
        };
      });

      const archive = buildZipArchive(entries);
      const requestedName = normalizeString(req.body?.suggestedName)
        .replace(/[^a-zA-Z0-9._-]+/g, '-')
        .replace(/^\.+|\.+$/g, '')
        .slice(0, 120) || `pixory-images-${Date.now()}`;

      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${requestedName}.zip"`);
      res.setHeader('Content-Length', String(archive.length));
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(archive);

      const totalMs = Date.now() - startedAt;
      logZipTiming(archive.length, true, totalMs);
      console.log(
        `[asset-download-zip] userId=${req.authUser?.userId ?? ''} mode=${mode} entries=${entries.length} skipped=${failedCount} bytes=${archive.length} total=${totalMs}ms`,
      );
    } catch (error) {
      console.error('[asset-download-zip]', error);
      logZipTiming(0, false, Date.now() - startedAt);
      if (!res.headersSent) {
        sendDownloadFailure(req, res, 502, '打包失败，请稍后重试');
      } else {
        res.destroy();
      }
    }
  });

  app.get('/api/admin/download-log', requireAuth, requireAdmin, (req, res) => {
    const count = parsePaginationValue(req.query.count, 50, 1, DOWNLOAD_LOG_LIMIT);
    res.json({
      total: downloadTimingLog.length,
      entries: downloadTimingLog.slice(-count).reverse(),
    });
  });

  app.get('/api/admin/overview', requireAuth, requireAdmin, async (req, res) => {
    const recordsPage = parsePaginationValue(req.query.recordsPage, 1, 1, 100000);
    const recordsPageSize = parsePaginationValue(req.query.recordsPageSize, 10, 1, 100);
    const inviteCodesPage = parsePaginationValue(req.query.inviteCodesPage, 1, 1, 100000);
    const inviteCodesPageSize = parsePaginationValue(req.query.inviteCodesPageSize, 10, 1, 100);

    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        await db.reclaimLowBalanceInviteCodes();

        const [generationSummaries, registeredUsers, creditRows, apiKeys] = await Promise.all([
          db.getGenerationSummaries(),
          db.getRegisteredUsers(),
          db.getAllCreditRows(),
          readPublicApiKeyRecords(),
        ]);
        const apiKeyById = new Map(apiKeys.map((item) => [item.id, item]));
        const creditsByUserId = new Map<string, CreditValues>(
          creditRows.map((row) => [
            row.user_id,
            { totalCredits: row.total_credits, usedCredits: row.used_credits },
          ]),
        );

        const summaryByUserId = new Map(
          generationSummaries.map((row) => [
            row.user_id,
            {
              userId: row.user_id,
              username: row.username,
              generations: row.generations,
              creditsUsed: row.credits_used,
              lastGeneratedAt: row.last_generated_at,
            },
          ]),
        );

        const userMap = new Map<
          string,
          {
            userId: string;
            username: string;
            generations: number;
            creditsUsed: number;
            totalCredits: number;
            usedCredits: number;
            remainingCredits: number;
            apiKeyId?: string;
            quotaSource?: 'key' | 'account';
            ownerUserId?: string;
            ownerUsername?: string;
            lastGeneratedAt: string;
          }
        >();

        for (const row of registeredUsers) {
          userMap.set(row.user_id, {
            userId: row.user_id,
            username: row.username,
            generations: 0,
            creditsUsed: 0,
            totalCredits: row.total_credits,
            usedCredits: row.used_credits,
            remainingCredits: Math.max(0, row.total_credits - row.used_credits),
            lastGeneratedAt: '',
          });
        }

        for (const row of creditRows) {
          if (!userMap.has(row.user_id)) {
            userMap.set(row.user_id, {
              userId: row.user_id,
              username: row.username,
              generations: 0,
              creditsUsed: 0,
              totalCredits: row.total_credits,
              usedCredits: row.used_credits,
              remainingCredits: Math.max(0, row.total_credits - row.used_credits),
              lastGeneratedAt: '',
            });
          }
        }

        for (const summary of summaryByUserId.values()) {
          const apiKeyId = summary.userId.startsWith('api-key:')
            ? summary.userId.slice('api-key:'.length)
            : '';
          const apiKey = apiKeyId ? apiKeyById.get(apiKeyId) : undefined;

          if (apiKey && apiKey.ownerUserId) {
            const owner = userMap.get(apiKey.ownerUserId);
            if (owner) {
              owner.generations += summary.generations;
              owner.creditsUsed += summary.creditsUsed;
              if (summary.lastGeneratedAt && (!owner.lastGeneratedAt || summary.lastGeneratedAt > owner.lastGeneratedAt)) {
                owner.lastGeneratedAt = summary.lastGeneratedAt;
              }
              continue;
            }
          }

          const current = userMap.get(summary.userId);
          const apiKeyCredits = apiKey
            ? resolveApiKeyDisplayCredits(
                apiKey,
                apiKey.ownerUserId ? creditsByUserId.get(apiKey.ownerUserId) : undefined,
              )
            : undefined;
          userMap.set(summary.userId, {
            userId: summary.userId,
            username: current?.username || summary.username,
            generations: summary.generations,
            creditsUsed: summary.creditsUsed,
            totalCredits: apiKeyCredits?.totalCredits ?? current?.totalCredits ?? 0,
            usedCredits: apiKeyCredits?.usedCredits ?? current?.usedCredits ?? 0,
            remainingCredits: apiKeyCredits?.remainingCredits ?? current?.remainingCredits ?? 0,
            apiKeyId: apiKey?.id,
            quotaSource: apiKeyCredits?.quotaSource,
            ownerUserId: apiKey?.ownerUserId,
            ownerUsername: apiKey?.ownerUsername,
            lastGeneratedAt: summary.lastGeneratedAt,
          });
        }

        const users = [...userMap.values()].sort(
          (left, right) => right.creditsUsed - left.creditsUsed || right.generations - left.generations,
        );

        const { records: genRecords, total: recordsTotal } = await db.getGenerationRequests(recordsPage, recordsPageSize);
        const records = genRecords.map((row) => toGeneration({
          id: row.id,
          user_id: row.user_id,
          username: row.username,
          prompt: row.prompt,
          model_id: row.model_id,
          model_name: row.model_name,
          dimensions: row.dimensions,
          image_size: row.image_size,
          image_path: row.image_path,
          credits_used: row.credits_used,
          api_request_ms: row.api_request_ms,
          reference_images: row.reference_images,
          created_at: row.created_at,
          result_status: row.result_status,
          result_message: row.result_message,
        }));

        const { codes: inviteCodeRows, total: inviteCodesTotal } = await db.listInviteCodes(inviteCodesPage, inviteCodesPageSize);
        const inviteCodes = inviteCodeRows.map((row) => toInviteCode({
          code: row.code,
          credits: row.credits,
          issued_credits: row.issued_credits,
          created_by: row.created_by,
          created_at: row.created_at,
          redeemed_by: row.redeemed_by,
          redeemed_at: row.redeemed_at,
          low_balance_since: row.low_balance_since,
        }));

        const adminCredits = await db.getAdminCreditSummary();

        res.json({
          users,
          records: records.map((item) => toPublicGeneration(req, item)),
          recordsPage: toPagination(recordsPage, recordsPageSize, recordsTotal),
          inviteCodes,
          inviteCodesPage: toPagination(inviteCodesPage, inviteCodesPageSize, inviteCodesTotal),
          adminCredits,
        });
        return;
      }

      // SQLite 妯″紡
      const payload = await withReadDb((db) => {
        ensureSchema(db);
        reclaimLowBalanceInviteCodes(db);
        const generationSummaries = runQuery<Record<string, unknown>>(
          db,
          `
            SELECT
              user_id,
              username,
              COUNT(*) AS generations,
              COALESCE(SUM(credits_used), 0) AS credits_used,
              MAX(created_at) AS last_generated_at
            FROM generations
            WHERE username != 'demo'
            GROUP BY user_id, username
            ORDER BY credits_used DESC, generations DESC
          `,
        );
        const registeredUsers = runQuery<Record<string, unknown>>(
          db,
          `
            SELECT
              COALESCE(m.supabase_user_id, CAST(u.id AS TEXT)) AS user_id,
              u.username AS username,
              COALESCE(c.total_credits, 0) AS total_credits,
              COALESCE(c.used_credits, 0) AS used_credits
            FROM users u
            LEFT JOIN user_migrations m ON m.legacy_user_id = u.id
            LEFT JOIN user_credits c ON c.user_id = COALESCE(m.supabase_user_id, CAST(u.id AS TEXT))
            WHERE u.username != 'demo'
            ORDER BY u.id DESC
          `,
        );
        const summaryByUserId = new Map(
          generationSummaries.map((row) => [
            String(row.user_id || ''),
            {
              userId: String(row.user_id || ''),
              username: String(row.username || ''),
              generations: Number(row.generations || 0),
              creditsUsed: Number(row.credits_used || 0),
              lastGeneratedAt: String(row.last_generated_at || ''),
            },
          ]),
        );

        const creditRows = runQuery<Record<string, unknown>>(
          db,
          "SELECT user_id, username, total_credits, used_credits FROM user_credits WHERE username != 'demo'",
        );
        const apiKeys = normalizeApiKeyRecords(
          parseJsonSetting(
            String(
              getOne<{ value: string }>(
                db,
                'SELECT value FROM app_settings WHERE key = ?',
                [PUBLIC_API_KEYS_SETTING_KEY],
              )?.value || '[]',
            ),
            [],
          ),
        );
        const apiKeyById = new Map(apiKeys.map((item) => [item.id, item]));
        const creditsByUserId = new Map<string, CreditValues>(
          creditRows.map((row) => [
            String(row.user_id || ''),
            {
              totalCredits: Number(row.total_credits || 0),
              usedCredits: Number(row.used_credits || 0),
            },
          ]),
        );
        const userMap = new Map<
          string,
          {
            userId: string;
            username: string;
            generations: number;
            creditsUsed: number;
            totalCredits: number;
            usedCredits: number;
            remainingCredits: number;
            apiKeyId?: string;
            quotaSource?: 'key' | 'account';
            ownerUserId?: string;
            ownerUsername?: string;
            lastGeneratedAt: string;
          }
        >();

        for (const row of registeredUsers) {
          const userId = String(row.user_id || '');
          const totalCredits = Number(row.total_credits || 0);
          const usedCredits = Number(row.used_credits || 0);
          userMap.set(userId, {
            userId,
            username: String(row.username || ''),
            generations: 0,
            creditsUsed: 0,
            totalCredits,
            usedCredits,
            remainingCredits: Math.max(0, totalCredits - usedCredits),
            lastGeneratedAt: '',
          });
        }

        for (const row of creditRows) {
          const userId = String(row.user_id || '');
          const totalCredits = Number(row.total_credits || 0);
          const usedCredits = Number(row.used_credits || 0);
          if (!userMap.has(userId)) {
            userMap.set(userId, {
              userId,
              username: String(row.username || ''),
              generations: 0,
              creditsUsed: 0,
              totalCredits,
              usedCredits,
              remainingCredits: Math.max(0, totalCredits - usedCredits),
              lastGeneratedAt: '',
            });
          }
        }

        for (const summary of summaryByUserId.values()) {
          const apiKeyId = summary.userId.startsWith('api-key:')
            ? summary.userId.slice('api-key:'.length)
            : '';
          const apiKey = apiKeyId ? apiKeyById.get(apiKeyId) : undefined;

          if (apiKey && apiKey.ownerUserId) {
            const owner = userMap.get(apiKey.ownerUserId);
            if (owner) {
              owner.generations += summary.generations;
              owner.creditsUsed += summary.creditsUsed;
              if (summary.lastGeneratedAt && (!owner.lastGeneratedAt || summary.lastGeneratedAt > owner.lastGeneratedAt)) {
                owner.lastGeneratedAt = summary.lastGeneratedAt;
              }
              continue;
            }
          }

          const current = userMap.get(summary.userId);
          const apiKeyCredits = apiKey
            ? resolveApiKeyDisplayCredits(
                apiKey,
                apiKey.ownerUserId ? creditsByUserId.get(apiKey.ownerUserId) : undefined,
              )
            : undefined;
          userMap.set(summary.userId, {
            userId: summary.userId,
            username: current?.username || summary.username,
            generations: summary.generations,
            creditsUsed: summary.creditsUsed,
            totalCredits: apiKeyCredits?.totalCredits ?? current?.totalCredits ?? 0,
            usedCredits: apiKeyCredits?.usedCredits ?? current?.usedCredits ?? 0,
            remainingCredits: apiKeyCredits?.remainingCredits ?? current?.remainingCredits ?? 0,
            apiKeyId: apiKey?.id,
            quotaSource: apiKeyCredits?.quotaSource,
            ownerUserId: apiKey?.ownerUserId,
            ownerUsername: apiKey?.ownerUsername,
            lastGeneratedAt: summary.lastGeneratedAt,
          });
        }

        const users = [...userMap.values()].sort(
          (left, right) => right.creditsUsed - left.creditsUsed || right.generations - left.generations,
        );

        const recordsTotal = Number(
          getOne<{ total: number }>(
            db,
            `
              SELECT COUNT(*) AS total
              FROM generation_requests
              WHERE username != 'demo'
            `,
          )?.total || 0,
        );
        const records = runQuery<Record<string, unknown>>(
          db,
          ADMIN_OVERVIEW_RECORDS_SQL,
          [recordsPageSize, (recordsPage - 1) * recordsPageSize],
        ).map(toGeneration);

        const inviteCodesTotal = Number(
          getOne<{ total: number }>(
            db,
            `
              SELECT COUNT(*) AS total
              FROM invite_codes
            `,
          )?.total || 0,
        );
        const inviteCodes = runQuery<Record<string, unknown>>(
          db,
          `
            SELECT code, credits, issued_credits, created_by, created_at, redeemed_by, redeemed_at, low_balance_since
            FROM invite_codes
            ORDER BY datetime(created_at) DESC
            LIMIT ? OFFSET ?
          `,
          [inviteCodesPageSize, (inviteCodesPage - 1) * inviteCodesPageSize],
        ).map(toInviteCode);

        return {
          users,
          records,
          recordsPage: toPagination(recordsPage, recordsPageSize, recordsTotal),
          inviteCodes,
          inviteCodesPage: toPagination(inviteCodesPage, inviteCodesPageSize, inviteCodesTotal),
          adminCredits: getAdminCreditSummary(db),
        };
      });

      res.json(payload);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Fetch admin overview failed' });
    }
  });

  // 鈹€鈹€鈹€ 鍒涘缓閭€璇风爜 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  app.get('/api/user/api-keys', requireAuth, async (req, res) => {
    try {
      const keys = (await readPublicApiKeyRecords())
        .filter((record) => record.billingMode === 'account' && record.ownerUserId === req.authUser!.userId)
        .map(userApiKeyRecord);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ keys });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Fetch API keys failed' });
    }
  });

  app.post('/api/user/api-keys', requireAuth, async (req, res) => {
    try {
      const payload = await withPublicApiKeyMutationLock(() =>
        createUserApiKeyUnlocked(
          normalizeString(req.body?.name),
          req.authUser!.userId,
          req.authUser!.username,
        ),
      );
      res.status(201).json({ apiKey: payload.plainKey, key: userApiKeyRecord(payload.record) });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Create API key failed' });
    }
  });

  for (const action of ['pause', 'resume', 'revoke'] as const) {
    app.post(`/api/user/api-keys/:id/${action}`, requireAuth, async (req, res) => {
      try {
        const record = await withPublicApiKeyMutationLock(() =>
          updateOwnedUserApiKeyUnlocked(normalizeString(req.params.id), req.authUser!.userId, action),
        );
        if (!record) {
          res.status(404).json({ error: 'API key not found' });
          return;
        }
        res.json({ key: userApiKeyRecord(record) });
      } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : 'Update API key failed' });
      }
    });
  }

  app.post('/api/user/api-keys/:id/rotate', requireAuth, async (req, res) => {
    try {
      const payload = await withPublicApiKeyMutationLock(async () => {
        const records = await readPublicApiKeyRecords();
        const oldRecord = records.find(
          (record) =>
            record.id === normalizeString(req.params.id) &&
            record.ownerUserId === req.authUser!.userId &&
            record.billingMode === 'account',
        );
        if (!oldRecord || oldRecord.revokedAt) return null;
        await updateOwnedUserApiKeyUnlocked(oldRecord.id, req.authUser!.userId, 'revoke');
        return createUserApiKeyUnlocked(
          oldRecord.name,
          req.authUser!.userId,
          req.authUser!.username,
          oldRecord.id,
        );
      });
      if (!payload) {
        res.status(404).json({ error: 'API key not found or already revoked' });
        return;
      }
      res.status(201).json({ apiKey: payload.plainKey, key: userApiKeyRecord(payload.record) });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Rotate API key failed' });
    }
  });

  app.get('/api/admin/api-keys', requireAuth, requireAdmin, async (req, res) => {
    try {
      const page = parsePaginationValue(req.query.page, 1, 1, 100000);
      const pageSize = parsePaginationValue(req.query.pageSize, 10, 1, 100);
      const search = normalizeString(req.query.search).toLowerCase();

      const keys = await readPublicApiKeyRecords();
      const filtered = keys.filter((item) => {
        if (!search) return true;
        return (
          item.name.toLowerCase().includes(search) ||
          item.id.toLowerCase().includes(search) ||
          item.keyPreview.toLowerCase().includes(search) ||
          (item.ownerUsername || '').toLowerCase().includes(search)
        );
      });
      const offset = (page - 1) * pageSize;
      const paged = filtered.slice(offset, offset + pageSize);

      res.json({
        keys: await publicApiKeyRecordsForAdmin(paged),
        total: filtered.length,
        page: toPagination(page, pageSize, filtered.length),
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Fetch API keys failed' });
    }
  });

  app.post('/api/public/api-key-balance', async (req, res) => {
    const apiKey = normalizeString(req.body?.apiKey);
    if (!apiKey || apiKey.length > 200) {
      res.status(400).json({ error: '请输入有效的 API Key' });
      return;
    }

    try {
      const balance = await getPublicApiKeyBalance(apiKey);
      if (!balance) {
        res.status(401).json({ error: 'API Key 无效或已停用' });
        return;
      }

      res.setHeader('Cache-Control', 'no-store');
      res.json({ balance });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : '查询 API Key 额度失败' });
    }
  });

  app.post('/api/admin/api-keys', requireAuth, requireAdmin, async (req, res) => {
    const name = normalizeString(req.body?.name) || 'API Key';
    const credits = Math.floor(Number(req.body?.credits));

    if (!Number.isFinite(credits) || credits <= 0) {
      res.status(400).json({ error: 'Credits must be a positive number' });
      return;
    }

    try {
      const payload = await createPublicApiKey(name, credits, req.authUser!.username);
      res.status(201).json({
        apiKey: payload.plainKey,
        key: publicApiKeyRecord(payload.record),
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Create API key failed' });
    }
  });

  app.post('/api/admin/api-keys/:id/revoke', requireAuth, requireAdmin, async (req, res) => {
    try {
      const key = await revokePublicApiKey(normalizeString(req.params.id));
      if (!key) {
        res.status(404).json({ error: 'API key not found' });
        return;
      }

      res.json({ key: (await publicApiKeyRecordsForAdmin([key]))[0] });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Revoke API key failed' });
    }
  });

  app.post('/api/admin/api-keys/:id/deduct', requireAuth, requireAdmin, async (req, res) => {
    const credits = Math.floor(Number(req.body?.credits));

    if (!Number.isFinite(credits) || credits <= 0) {
      res.status(400).json({ error: 'Credits must be a positive number' });
      return;
    }

    try {
      const payload = await deductPublicApiKeyCredits(normalizeString(req.params.id), credits);
      if (!payload) {
        res.status(404).json({ error: 'API key not found' });
        return;
      }

      res.json({
        key: publicApiKeyRecord(payload.record),
        deductedCredits: payload.deductedCredits,
      });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Deduct API key credits failed' });
    }
  });

  app.post('/api/admin/api-keys/:id/recharge', requireAuth, requireAdmin, async (req, res) => {
    const credits = Math.floor(Number(req.body?.credits));

    if (!Number.isFinite(credits) || credits <= 0) {
      res.status(400).json({ error: 'Credits must be a positive number' });
      return;
    }

    try {
      const payload = await rechargePublicApiKeyCredits(normalizeString(req.params.id), credits);
      if (!payload) {
        res.status(404).json({ error: 'API key not found' });
        return;
      }

      res.json({
        key: publicApiKeyRecord(payload.record),
        rechargedCredits: payload.rechargedCredits,
      });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Recharge API key credits failed' });
    }
  });

  app.delete('/api/admin/api-keys/:id', requireAuth, requireAdmin, async (req, res) => {
    try {
      const deleted = await deletePublicApiKey(normalizeString(req.params.id));
      if (!deleted) {
        res.status(404).json({ error: 'API key not found' });
        return;
      }

      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Delete API key failed' });
    }
  });

  app.get('/api/admin/model-credit-pricing', requireAuth, requireAdmin, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ modelCreditPricing: activeModelCreditPricing });
  });

  app.put('/api/admin/model-credit-pricing', requireAuth, requireAdmin, async (req, res) => {
    try {
      const next = normalizeModelCreditPricing({
        ...(req.body || {}),
        updatedAt: nowIso(),
      });
      await visionaryDocSyncStore.set(MODEL_CREDIT_PRICING_SETTING_KEY, JSON.stringify(next));
      activeModelCreditPricing = next;
      res.setHeader('Cache-Control', 'no-store');
      res.json({ modelCreditPricing: next });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : '模型积分配置保存失败' });
    }
  });

  app.put('/api/admin/provider-routing', requireAuth, requireAdmin, async (req, res) => {
    try {
      const patch: ProviderRoutingPatch = {};
      if (req.body?.image2Routes && typeof req.body.image2Routes === 'object') {
        patch.image2Routes = req.body.image2Routes;
      }
      if (req.body?.bananaRoutes && typeof req.body.bananaRoutes === 'object') {
        patch.bananaRoutes = req.body.bananaRoutes;
      }
      if (req.body?.grokImageRoutes && typeof req.body.grokImageRoutes === 'object') {
        patch.grokImageRoutes = req.body.grokImageRoutes;
      }
      if (req.body?.flareRoutes && typeof req.body.flareRoutes === 'object') {
        patch.flareRoutes = req.body.flareRoutes;
      }
      if (req.body?.sunburstRoutes && typeof req.body.sunburstRoutes === 'object') {
        patch.sunburstRoutes = req.body.sunburstRoutes;
      }
      if (req.body?.flare26Routes && typeof req.body.flare26Routes === 'object') {
        patch.flare26Routes = req.body.flare26Routes;
      }
      if (req.body?.sunburst26Routes && typeof req.body.sunburst26Routes === 'object') {
        patch.sunburst26Routes = req.body.sunburst26Routes;
      }
      if (Object.keys(patch).length === 0) {
        res.status(400).json({ error: '至少需要提交一组有效的渠道顺序或接口开关' });
        return;
      }

      const next = await providerRouting!.update(patch);
      await imageProviderRouter?.resetCircuit();
      imageChannelFailover.reset();
      res.json({ providerRouting: next });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : '更新上游接口开关失败' });
    }
  });

  app.get('/api/admin/automation/status', requireAuth, requireAdmin, (_req, res) => {
    const latest = [...adminAutomationOperations.values()].at(-1);
    let pendingFiles: string[] = [];
    try {
      pendingFiles = execFileSync('git', ['status', '--short'], { cwd: process.cwd(), encoding: 'utf8' })
        .split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean).slice(0, 200);
    } catch { /* status is best effort */ }
    res.json({ operation: latest || null, running: Boolean(activeAdminAutomationId), pendingFiles });
  });

  app.post('/api/admin/automation/commit', requireAuth, requireAdmin, (req, res) => {
    try {
      const message = normalizeString(req.body?.message).slice(0, 200);
      const isWin = process.platform === 'win32';
      const scriptName = isWin ? 'admin-commit.ps1' : 'admin-commit.sh';
      const args = isWin ? (message ? ['-Message', message] : []) : (message ? [message] : []);
      res.status(202).json({ operation: startAdminAutomation('commit', scriptName, args) });
    } catch (error) {
      res.status(409).json({ error: error instanceof Error ? error.message : '提交任务启动失败' });
    }
  });

  app.post('/api/admin/automation/deploy', requireAuth, requireAdmin, (req, res) => {
    try {
      const message = normalizeString(req.body?.message).slice(0, 200);
      const isWin = process.platform === 'win32';
      const scriptName = isWin ? 'deploy-production.ps1' : 'admin-deploy.sh';
      let args: string[];
      if (isWin) {
        args = ['-RunLocalChecks', '-Force'];
        if (message) args.push('-Message', message);
      } else {
        args = [];
        if (message) args.push(message);
      }
      res.status(202).json({ operation: startAdminAutomation('deploy', scriptName, args) });
    } catch (error) {
      res.status(409).json({ error: error instanceof Error ? error.message : '部署任务启动失败' });
    }
  });

  app.get('/api/admin/dashboard-summary', requireAuth, requireAdmin, async (_req, res) => {
    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        const [adminCredits, dashboardCounts] = await Promise.all([
          db.getAdminCreditSummary(),
          db.getAdminDashboardCounts(),
        ]);
        const todayKey = formatDateKeyInTimeZone(new Date());
        const todayRecords = dashboardCounts.recentRecords.filter(
          (item) => formatDateKeyInTimeZone(item.created_at) === todayKey,
        );

        res.json({
          stats: {
            todayRecordCount: todayRecords.length,
            todayCreditsUsed: todayRecords.reduce((sum, item) => sum + Number(item.credits_used || 0), 0),
            inviteUsageRate: dashboardCounts.inviteCodeCount > 0
              ? Math.round((dashboardCounts.usedInviteCodeCount / dashboardCounts.inviteCodeCount) * 100)
              : 0,
            lowCreditUserCount: dashboardCounts.lowCreditUserCount,
            userCount: dashboardCounts.userCount,
            inviteCodeCount: dashboardCounts.inviteCodeCount,
            recordCount: dashboardCounts.recordCount,
            usedInviteCodeCount: dashboardCounts.usedInviteCodeCount,
          },
          adminCredits,
          visionaryDocSync: getVisionaryDocSyncStatus(),
        });
        return;
      }

      const payload = await withReadDb((db) => {
        ensureSchema(db);
        const now = new Date();
        const todayStartIso = startOfDayIsoInTimeZone(now);
        const tomorrowStartIso = startOfDayIsoInTimeZone(new Date(now.getTime() + 24 * 60 * 60 * 1000));
        const todayStats = getOne<{ today_count: number; today_credits: number }>(
          db,
          `
            SELECT
              COUNT(*) AS today_count,
              COALESCE(SUM(credits_used), 0) AS today_credits
            FROM generations
            WHERE username != 'demo'
              AND created_at >= ?
              AND created_at < ?
          `,
          [todayStartIso, tomorrowStartIso],
        );
        const inviteCount = Number(getOne<{ total: number }>(db, 'SELECT COUNT(*) AS total FROM invite_codes')?.total || 0);
        const usedInviteCount = Number(
          getOne<{ total: number }>(db, "SELECT COUNT(*) AS total FROM invite_codes WHERE redeemed_by IS NOT NULL AND redeemed_by != ''")?.total || 0,
        );
        const userCount = Number(getOne<{ total: number }>(db, "SELECT COUNT(*) AS total FROM users WHERE username != 'demo'")?.total || 0);
        const recordCount = Number(getOne<{ total: number }>(db, "SELECT COUNT(*) AS total FROM generations WHERE username != 'demo'")?.total || 0);
        return {
          stats: {
            todayRecordCount: Number(todayStats?.today_count || 0),
            todayCreditsUsed: Number(todayStats?.today_credits || 0),
            inviteUsageRate: inviteCount > 0 ? Math.round((usedInviteCount / inviteCount) * 100) : 0,
            lowCreditUserCount: 0,
            userCount,
            inviteCodeCount: inviteCount,
            recordCount,
            usedInviteCodeCount: usedInviteCount,
          },
          adminCredits: getAdminCreditSummary(db),
          visionaryDocSync: getVisionaryDocSyncStatus(),
        };
      });

      res.json(payload);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Fetch admin dashboard summary failed' });
    }
  });

  app.get('/api/admin/provider-health', requireAuth, requireAdmin, async (_req, res) => {
    try {
      const [providerMetricRows, providerRiskRows] = await Promise.all([
        providerMetrics?.getToday() || Promise.resolve([]),
        providerRiskMonitor?.getToday() || Promise.resolve([]),
      ]);
      res.json({ providerMetrics: providerMetricRows, providerRisks: providerRiskRows });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Fetch provider health failed' });
    }
  });

  app.get('/api/admin/generation-ranking', requireAuth, requireAdmin, async (_req, res) => {
    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        const rankings = await db.getGenerationRankings();
        res.json({ today: rankings.today });
        return;
      }

      const rankings = await withReadDb((db) => {
        ensureSchema(db);
        const now = new Date();
        const todayStartIso = startOfDayIsoInTimeZone(now);
        const tomorrowStartIso = startOfDayIsoInTimeZone(new Date(now.getTime() + 24 * 60 * 60 * 1000));
        const todayRows = runQuery<Record<string, unknown>>(
          db,
          `
            SELECT user_id, username, credits_used, created_at
            FROM generations
            WHERE username != 'demo'
              AND created_at >= ?
              AND created_at < ?
          `,
          [todayStartIso, tomorrowStartIso],
        );
        const apiKeys = normalizeApiKeyRecords(
          parseJsonSetting(getSetting(db, PUBLIC_API_KEYS_SETTING_KEY, '[]'), []),
        );
        const ownerByApiKeyUserId = new Map<string, { userId: string; username: string }>();
        for (const key of apiKeys) {
          // 与 /api/admin/users 的合并口径保持一致：只要绑定了 owner 就归并，
          // 不能额外要求 billingMode === 'account'，否则带 owner 的 legacy key
          // 会在用户页算到 owner 头上、在排名里却拆成 api-xxx 单独一行。
          if (key.ownerUserId) {
            ownerByApiKeyUserId.set(`api-key:${key.id}`, {
              userId: key.ownerUserId,
              username: key.ownerUsername || key.name,
            });
          }
        }

        const todayMap = new Map<string, { userId: string; username: string; generationCount: number; creditsUsed: number }>();

        for (const row of todayRows) {
          const rawUserId = String(row.user_id || '');
          const rawUsername = String(row.username || '');
          const credits = Number(row.credits_used || 0);
          const owner = ownerByApiKeyUserId.get(rawUserId);
          const userId = owner ? owner.userId : rawUserId;
          const username = owner ? owner.username : rawUsername;
          const today = todayMap.get(userId) || { userId, username, generationCount: 0, creditsUsed: 0 };
          today.generationCount += 1;
          today.creditsUsed += credits;
          todayMap.set(userId, today);
        }

        return {
          today: [...todayMap.values()]
            .sort((a, b) => b.generationCount - a.generationCount || b.creditsUsed - a.creditsUsed)
            .slice(0, 10),
        };
      });

      res.json(rankings);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Fetch generation ranking failed' });
    }
  });

  app.post('/api/admin/image-cleanup', requireAuth, requireAdmin, async (req, res) => {
    try {
      const requestedRetentionDays = Number(req.body?.retentionDays ?? ORIGINAL_IMAGE_RETENTION_DAYS);
      const retentionDays = requestedRetentionDays === 0.5 || requestedRetentionDays === 2
        ? requestedRetentionDays
        : ORIGINAL_IMAGE_RETENTION_DAYS;
      const deletedGeneratedFiles = await purgeExpiredGeneratedFiles(retentionDays);
      const deletedReferenceFiles = await purgeExpiredReferenceFiles(1);
      const diskPressure = await enforceDiskPressure(`manual-${retentionDays}d`);
      const result = {
        cutoffIso: subtractDaysIso(retentionDays),
        deletedGenerations: 0,
        deletedImages: 0,
        deletedReferenceFiles,
        deletedGeneratedFiles,
        deletedThumbnailFiles: 0,
        ...diskPressure,
      };
      const imageStorage = await getImageStorageStats();
      res.json({
        cleanup: {
          retentionDays,
          ...result,
        },
        imageStorage,
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Image cleanup failed' });
    }
  });

  app.get('/api/admin/invite-codes', requireAuth, requireAdmin, async (req, res) => {
    const page = parsePaginationValue(req.query.page, 1, 1, 100000);
    const pageSize = parsePaginationValue(req.query.pageSize, 10, 1, 100);
    const status = normalizeString(req.query.status) || 'all';
    const sort = normalizeString(req.query.sort) || 'created-desc';
    const search = normalizeString(req.query.search);

    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        const [{ codes, total }, adminCredits] = await Promise.all([
          db.listInviteCodes(page, pageSize, { status, sort, search }),
          db.getAdminCreditSummary(),
        ]);
        const redeemedUserIds = [
          ...new Set(codes.map((item) => normalizeString(item.redeemed_by)).filter(Boolean)),
        ];
        const redeemedUsers = await db.getInviteCodeRedeemSummaries(redeemedUserIds);
        const usersById = new Map(
          redeemedUsers.map((item) => [
            item.user_id,
            {
              username: item.username,
              creditsUsed: Number(item.credits_used || 0),
            },
          ]),
        );
        const inviteCodes = codes.map((row) => {
          const redeemedBy = normalizeString(row.redeemed_by);
          const redeemedUser = redeemedBy ? usersById.get(redeemedBy) : null;
          return {
            ...toInviteCode({
              code: row.code,
              credits: row.credits,
              issued_credits: row.issued_credits,
              created_by: row.created_by,
              created_at: row.created_at,
              redeemed_by: row.redeemed_by,
              redeemed_at: row.redeemed_at,
              low_balance_since: row.low_balance_since,
            }),
            redeemedUsername: redeemedUser?.username || '',
            consumedAfterRedeem: redeemedUser?.creditsUsed || 0,
          };
        });

        res.json({
          inviteCodes,
          inviteCodesPage: toPagination(page, pageSize, total),
          adminCredits,
        });
        return;
      }

      const payload = await withReadDb((db) => {
        ensureSchema(db);
        const query = buildSqliteInviteCodeListQuery({ status, sort, search });
        const total = Number(getOne<{ total: number }>(
          db,
          `SELECT COUNT(*) AS total ${query.fromClause} ${query.whereClause}`,
          query.parameters,
        )?.total || 0);
        const inviteCodes = runQuery<Record<string, unknown>>(
          db,
          `
            SELECT
              i.code,
              i.credits,
              i.issued_credits,
              i.created_by,
              i.created_at,
              i.redeemed_by,
              i.redeemed_at,
              i.low_balance_since,
              COALESCE(NULLIF(credits.username, ''), NULLIF(migration.username, ''), '') AS redeemed_username
            ${query.fromClause}
            ${query.whereClause}
            ORDER BY ${query.orderBy}
            LIMIT ? OFFSET ?
          `,
          [...query.parameters, pageSize, (page - 1) * pageSize],
        ).map((row) => ({
          ...toInviteCode(row),
          redeemedUsername: String(row.redeemed_username || ''),
        }));
        return {
          inviteCodes,
          inviteCodesPage: toPagination(page, pageSize, total),
          adminCredits: getAdminCreditSummary(db),
        };
      });
      res.json(payload);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Fetch invite codes failed' });
    }
  });

  app.get('/api/admin/users', requireAuth, requireAdmin, async (req, res) => {
    const page = parsePaginationValue(req.query.page, 1, 1, 100000);
    const pageSize = parsePaginationValue(req.query.pageSize, 10, 1, 100);
    const search = normalizeString(req.query.search).toLowerCase();
    const sort = normalizeString(req.query.sort) || 'recent-desc';

    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        const [users, matchedInvites, trendRecords] = await Promise.all([
          getSupabaseAdminUsers(),
          search ? db.listInviteCodes(1, 200, { search }) : Promise.resolve({ codes: [], total: 0 }),
          db.getRecentGenerationUsageRows(24 * 7),
        ]);
        const matchedInviteUserIds = new Set(matchedInvites.codes.map((item) => normalizeString(item.redeemed_by)).filter(Boolean));
        const trendOwnerByUserId = new Map<string, string>();
        for (const key of await readPublicApiKeyRecords()) {
          if (key.billingMode === 'account' && key.ownerUserId) {
            trendOwnerByUserId.set(`api-key:${key.id}`, key.ownerUserId);
          }
        }
        const trendByUserId = new Map<string, number[]>();
        for (const record of trendRecords) {
          const bucketUserId = trendOwnerByUserId.get(record.user_id) || record.user_id;
          const buckets = trendByUserId.get(bucketUserId) || Array.from({ length: 7 }, () => 0);
          const diff = Math.floor((Date.now() - new Date(record.created_at).getTime()) / (24 * 60 * 60 * 1000));
          if (diff >= 0 && diff < 7) {
            buckets[6 - diff] += Number(record.credits_used || 0);
          }
          trendByUserId.set(bucketUserId, buckets);
        }

        const filteredUsers = users
          .filter((item) => {
            if (!search) return true;
            return (
              item.username.toLowerCase().includes(search) ||
              item.userId.toLowerCase().includes(search) ||
              (item.email || '').toLowerCase().includes(search) ||
              matchedInviteUserIds.has(item.userId)
            );
          })
          .sort((left, right) => {
            const leftTime = left.lastGeneratedAt ? new Date(left.lastGeneratedAt).getTime() : 0;
            const rightTime = right.lastGeneratedAt ? new Date(right.lastGeneratedAt).getTime() : 0;
            return sort === 'recent-asc' ? leftTime - rightTime : rightTime - leftTime;
          });
        const pagedUsers = await Promise.all(paginateArray(filteredUsers, page, pageSize).map(async (item) => ({
          ...item,
          creditBalances: (await getUserCreditDetails(item.userId)).creditBalances,
          usageTrend: trendByUserId.get(item.userId) || Array.from({ length: 7 }, () => 0),
        })));

        res.json({
          users: pagedUsers,
          usersPage: toPagination(page, pageSize, filteredUsers.length),
        });
        return;
      }

      const payload = await withReadDb((db) => {
        ensureSchema(db);
        const rows = runQuery<Record<string, unknown>>(db, ADMIN_USERS_SQL);
        const trendRows = runQuery<Record<string, unknown>>(db, ADMIN_USER_USAGE_TRENDS_SQL);
        const apiKeys = normalizeApiKeyRecords(
          parseJsonSetting(getSetting(db, PUBLIC_API_KEYS_SETTING_KEY, '[]'), []),
        );
        const result = buildSqliteAdminUsersPage({
          rows,
          trendRows,
          apiKeys,
          search,
          sort,
          page,
          pageSize,
        });
        return {
          users: result.users.map((item) => ({
            ...item,
            creditBalances: getUserCreditDetailsSqlite(db, item.userId).creditBalances,
          })),
          usersPage: toPagination(page, pageSize, result.total),
        };
      });
      res.json(payload);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Fetch users failed' });
    }
  });

  app.get('/api/admin/users/:userId/invite-redemptions', requireAuth, requireAdmin, async (req, res) => {
    const userId = normalizeString(req.params.userId);
    if (!userId) {
      res.status(400).json({ error: 'User ID is required' });
      return;
    }

    try {
      const rows = USE_SUPABASE
        ? await (await getSupabaseDb()).getInviteRedemptionsForUser(userId)
        : await withReadDb((db) => {
            ensureSchema(db);
            const redemptions = runQuery<Record<string, unknown>>(
              db,
              `SELECT code, credits, issued_credits, created_at, redeemed_at
               FROM invite_codes
               WHERE redeemed_by = ? AND redeemed_at IS NOT NULL
               ORDER BY datetime(redeemed_at) DESC, datetime(created_at) DESC`,
              [userId],
            );
            // 管理员手动调积分（充值/邀请码充值/扣除）的审计流水一并并入，
            // 让「积分记录」能完整回答积分从哪来（复盘用）。
            const auditEntries = runQuery<Record<string, unknown>>(
              db,
              `SELECT action, amount, detail, created_at
               FROM credit_audit_log
               WHERE target_user_id = ? AND action IN ('recharge', 'invite_recharge', 'deduct')
               ORDER BY datetime(created_at) DESC, id DESC`,
              [userId],
            );
            return (
              [
                ...redemptions.map((row) => ({ ...row, record_type: 'redeem' })),
                ...auditEntries.map((row) => ({ ...row, record_type: row.action })),
              ] as Array<Record<string, unknown>>
            ).sort((a, b) => {
              const at = String(a.redeemed_at || a.created_at || '');
              const bt = String(b.redeemed_at || b.created_at || '');
              return bt.localeCompare(at);
            });
          });

      res.setHeader('Cache-Control', 'no-store');
      res.json({
        redemptions: rows.map((row) => ({
          code: String(row.code || ''),
          credits: Math.max(0, Number(row.issued_credits || row.credits || row.amount || 0)),
          redeemedAt: String(row.redeemed_at || row.created_at || ''),
          createdAt: String(row.created_at || ''),
          type: String(row.record_type || 'redeem'),
          detail: String(row.detail || ''),
        })),
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Fetch invite redemptions failed' });
    }
  });

  app.post('/api/admin/users/:userId/recharge', requireAuth, requireAdmin, async (req, res) => {
    const userId = normalizeString(req.params.userId);
    const additions = normalizeCreditBalances({
      gpt: req.body?.gptCredits,
      banana: req.body?.bananaCredits,
      general: req.body?.generalCredits ?? req.body?.credits,
    });
    const requestedCredits = totalCreditBalance(additions);
    if (!userId) {
      res.status(400).json({ error: 'User ID is required' });
      return;
    }
    if (!Number.isFinite(requestedCredits) || requestedCredits <= 0) {
      res.status(400).json({ error: '充值积分必须是大于 0 的整数' });
      return;
    }

    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        const [adminCredits, creditRows] = await Promise.all([
          db.getAdminCreditSummary(),
          db.getAllCreditRows(),
        ]);

        const target = creditRows.find((item) => item.user_id === userId);
        if (!target) {
          res.status(404).json({ error: '用户积分账户不存在' });
          return;
        }
        const isAdminTarget = String(target.username || '').toLowerCase() === 'admin';
        if (!isAdminTarget && adminCredits.remainingCredits < requestedCredits) {
          res.status(400).json({ error: `admin 剩余积分不足，当前剩余 ${adminCredits.remainingCredits}` });
          return;
        }

        const credits = await rechargeUserCreditPools(userId, additions);
        await db.syncInviteCodeBalanceForUser(userId);
        if (!isAdminTarget) await db.adjustAdminTotalCredits(-requestedCredits);

        res.json({
          credits,
          adminCredits: await db.getAdminCreditSummary(),
          rechargedCredits: requestedCredits,
          rechargedByType: additions,
        });
        return;
      }

      const payload = await withWriteDb((db) => {
        ensureSchema(db);
        const target = getOne<Record<string, unknown>>(
          db,
          'SELECT username, total_credits, used_credits FROM user_credits WHERE user_id = ?',
          [userId],
        );
        if (!target) throw new Error('用户积分账户不存在');

        const adminCredits = getAdminCreditSummary(db);
        const isAdminTarget = String(target.username || '').toLowerCase() === 'admin';
        if (!isAdminTarget && adminCredits.remainingCredits < requestedCredits) {
          throw new Error(`admin 剩余积分不足，当前剩余 ${adminCredits.remainingCredits}`);
        }

        const currentCredits = getUserCreditDetailsSqlite(db, userId);
        const balances = {
          gpt: currentCredits.creditBalances.gpt + additions.gpt,
          banana: currentCredits.creditBalances.banana + additions.banana,
          general: currentCredits.creditBalances.general + additions.general,
        };
        setUserTotalCredits(db, userId, currentCredits.totalCredits + requestedCredits);
        setSetting(db, userCreditPoolsSettingKey(userId), JSON.stringify(balances));
        syncInviteCodeBalanceForUser(db, userId);
        if (!isAdminTarget) adjustAdminTotalCredits(db, -requestedCredits);
        persistCreditAuditSqlite(db, {
          action: 'recharge',
          ...adminOperatorIdentity(req),
          targetUserId: userId,
          targetUsername: String(target.username || ''),
          amount: requestedCredits,
          bucket: 'general',
          beforeTotal: currentCredits.remainingCredits,
          afterTotal: currentCredits.remainingCredits + requestedCredits,
          detail: JSON.stringify(additions),
        });
        return {
          credits: { ...getUserCredits(db, userId), remainingCredits: totalCreditBalance(balances), creditBalances: balances },
          adminCredits: getAdminCreditSummary(db),
          rechargedCredits: requestedCredits,
          rechargedByType: additions,
        };
      });
      res.json(payload);
    } catch (error) {
      const message = error instanceof Error ? error.message : '用户充值失败';
      res.status(message.includes('不存在') ? 404 : 400).json({ error: message });
    }
  });

  app.post('/api/admin/users/:userId/deduct', requireAuth, requireAdmin, async (req, res) => {
    const userId = normalizeString(req.params.userId);
    const requestedCredits = Math.floor(Number(req.body?.credits));
    if (!userId) {
      res.status(400).json({ error: 'User ID is required' });
      return;
    }
    if (!Number.isFinite(requestedCredits) || requestedCredits <= 0) {
      res.status(400).json({ error: '扣除积分必须是大于 0 的整数' });
      return;
    }

    try {
      await withUserCreditMutationLock(async () => {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        const creditRows = await db.getAllCreditRows();

        const target = creditRows.find((item) => item.user_id === userId);
        if (!target) {
          res.status(404).json({ error: '用户积分账户不存在' });
          return;
        }
        const remainingCredits = Math.max(0, Number(target.total_credits || 0) - Number(target.used_credits || 0));
        if (requestedCredits > remainingCredits) {
          res.status(400).json({ error: `扣除积分不能超过用户剩余积分 ${remainingCredits}` });
          return;
        }

        // 人工扣除按“已使用”计入，保留用户总积分，只减少剩余额度。
        await db.incrementUsedCredits(userId, requestedCredits);
        await db.syncInviteCodeBalanceForUser(userId);
        res.json({
          credits: await getUserCreditDetailsUnlocked(userId),
          adminCredits: await db.getAdminCreditSummary(),
          deductedCredits: requestedCredits,
        });
        return;
      }

      const payload = await withWriteDb((db) => {
        ensureSchema(db);
        const target = getOne<Record<string, unknown>>(
          db,
          'SELECT username, total_credits, used_credits FROM user_credits WHERE user_id = ?',
          [userId],
        );
        if (!target) throw new Error('用户积分账户不存在');

        const currentCredits = toCreditSummary(target);
        if (requestedCredits > currentCredits.remainingCredits) {
          throw new Error(`扣除积分不能超过用户剩余积分 ${currentCredits.remainingCredits}`);
        }
        // 人工扣除按“已使用”计入，保留用户总积分，只减少剩余额度。
        incrementUserUsedCredits(db, userId, requestedCredits);
        syncInviteCodeBalanceForUser(db, userId);
        persistCreditAuditSqlite(db, {
          action: 'deduct',
          ...adminOperatorIdentity(req),
          targetUserId: userId,
          targetUsername: String(target.username || ''),
          amount: requestedCredits,
          bucket: 'general',
          beforeTotal: currentCredits.remainingCredits,
          afterTotal: currentCredits.remainingCredits - requestedCredits,
          detail: '管理员手动扣除积分',
        });
        return {
          credits: getUserCreditDetailsSqlite(db, userId),
          adminCredits: getAdminCreditSummary(db),
          deductedCredits: requestedCredits,
        };
      });
      res.json(payload);
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : '用户积分扣除失败';
      res.status(message.includes('不存在') ? 404 : 400).json({ error: message });
    }
  });

  app.get('/api/admin/users/:userId/credit-audit', requireAuth, requireAdmin, async (req, res) => {
    const userId = normalizeString(req.params.userId);
    const page = parsePaginationValue(req.query.page, 1, 1, 100000);
    const pageSize = parsePaginationValue(req.query.pageSize, 20, 1, 100);
    const action = normalizeString(req.query.action) || '';

    if (!userId) {
      res.status(400).json({ error: 'User ID is required' });
      return;
    }

    try {
      if (USE_SUPABASE) {
        // credit_audit_log 目前仅在 SQLite 部署落库；Supabase 部署暂无该表。
        res.json({ entries: [], page: toPagination(page, pageSize, 0) });
        return;
      }

      const payload = await withReadDb((db) => {
        ensureSchema(db);
        const where = action ? 'WHERE target_user_id = ? AND action = ?' : 'WHERE target_user_id = ?';
        const params = action ? [userId, action] : [userId];
        const total = Number(getOne<{ total: number }>(
          db,
          `SELECT COUNT(*) AS total FROM credit_audit_log ${where}`,
          params,
        )?.total || 0);
        const entries = runQuery<Record<string, unknown>>(
          db,
          `
            SELECT
              id, action, operator_user_id, operator_username,
              target_user_id, target_username, amount, bucket,
              before_total, after_total, detail, created_at
            FROM credit_audit_log
            ${where}
            ORDER BY datetime(created_at) DESC, id DESC
            LIMIT ? OFFSET ?
          `,
          [...params, pageSize, (page - 1) * pageSize],
        );
        return { entries, page: toPagination(page, pageSize, total) };
      });
      res.json(payload);
    } catch (error) {
      const message = error instanceof Error ? error.message : '查询积分审计流水失败';
      res.status(500).json({ error: message });
    }
  });

  app.delete('/api/admin/users/:userId', requireAuth, requireAdmin, async (req, res) => {
    const userId = normalizeString(req.params.userId);
    if (!userId) {
      res.status(400).json({ error: 'User ID is required' });
      return;
    }

    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        const [creditRows, invites] = await Promise.all([
          db.getAllCreditRows(),
          db.getInviteCodesRedeemedByUser(userId),
        ]);

        const target = creditRows.find((item) => item.user_id === userId);
        if (!target) {
          res.status(404).json({ error: '用户不存在' });
          return;
        }
        const returnedCredits = Math.max(
          0,
          Number(target.total_credits || 0) - Number(target.used_credits || 0),
        );
        const deletedInviteCodes = invites.map((invite) => String(invite.code));

        await db.deleteUserAccountData(userId);
        if (String(target.username || '').toLowerCase() !== 'admin' && returnedCredits > 0) {
          await db.adjustAdminTotalCredits(returnedCredits);
        }
        res.json({
          ok: true,
          returnedCredits,
          deletedInviteCodes,
          adminCredits: await db.getAdminCreditSummary(),
        });
        return;
      }

      const payload = await withWriteDb((db) => {
        ensureSchema(db);
        const target = getOne<Record<string, unknown>>(
          db,
          'SELECT username, total_credits, used_credits FROM user_credits WHERE user_id = ?',
          [userId],
        );
        if (!target) throw new Error('用户不存在');

        const credits = toCreditSummary(target);
        const deletedInviteCodes = runQuery<Record<string, unknown>>(
          db,
          'SELECT code FROM invite_codes WHERE redeemed_by = ?',
          [userId],
        ).map((item) => String(item.code));

        db.run('DELETE FROM images WHERE user_id = ?', [userId]);
        db.run('DELETE FROM generations WHERE user_id = ?', [userId]);
        db.run('DELETE FROM invite_codes WHERE redeemed_by = ?', [userId]);
        db.run('DELETE FROM user_credits WHERE user_id = ?', [userId]);
        db.run('DELETE FROM users WHERE CAST(id AS TEXT) = ?', [userId]);
        db.run('DELETE FROM user_migrations WHERE supabase_user_id = ?', [userId]);
        if (String(target.username || '').toLowerCase() !== 'admin' && credits.remainingCredits > 0) {
          adjustAdminTotalCredits(db, credits.remainingCredits);
        }
        return {
          ok: true,
          returnedCredits: credits.remainingCredits,
          deletedInviteCodes,
          adminCredits: getAdminCreditSummary(db),
        };
      });
      res.json(payload);
    } catch (error) {
      const message = error instanceof Error ? error.message : '删除用户失败';
      res.status(message.includes('不存在') ? 404 : 400).json({ error: message });
    }
  });

  app.post('/api/admin/users/:userId/reset-password', requireAuth, requireAdmin, async (req, res) => {
    const userId = normalizeString(req.params.userId);
    if (!userId) {
      res.status(400).json({ error: 'User ID is required' });
      return;
    }

    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        const user = await db.findUserById(userId);
        if (!user || !user.username) {
          res.status(404).json({ error: '用户不存在' });
          return;
        }
        const newPassword = user.username;
        const passwordHash = await bcrypt.hash(newPassword, 10);
        await db.updateUserPassword(user.username, passwordHash);
        res.json({ ok: true, username: user.username });
        return;
      }

      // SQLite：先定位用户，再在事务外做 bcrypt 哈希（避免同步哈希阻塞事件循环），最后写回。
      const target = await withReadDb((db) => {
        ensureSchema(db);
        return getOne<Record<string, unknown>>(
          db,
          `SELECT u.id AS id, u.username AS username
             FROM users u
             LEFT JOIN user_migrations m ON m.legacy_user_id = u.id
            WHERE CAST(u.id AS TEXT) = ? OR m.supabase_user_id = ?
            LIMIT 1`,
          [userId, userId],
        );
      });
      if (!target || !String(target.username || '')) {
        res.status(404).json({ error: '用户不存在' });
        return;
      }
      const username = String(target.username);
      const passwordHash = await bcrypt.hash(username, 10);
      await withWriteDb((db) => {
        ensureSchema(db);
        db.run('UPDATE users SET password_hash = ? WHERE id = ?', [passwordHash, target.id]);
      });
      res.json({ ok: true, username });
    } catch (error) {
      const message = error instanceof Error ? error.message : '重置密码失败';
      res.status(message.includes('不存在') ? 404 : 400).json({ error: message });
    }
  });

  app.get('/api/admin/records', requireAuth, requireAdmin, async (req, res) => {
    const page = parsePaginationValue(req.query.page, 1, 1, 100000);
    const pageSize = parsePaginationValue(req.query.pageSize, 10, 1, 100);
    const options = {
      search: normalizeString(req.query.search),
      model: normalizeString(req.query.model),
      resolution: normalizeString(req.query.resolution),
      range: normalizeString(req.query.range),
      status: normalizeString(req.query.status),
    };

    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        const [pagePayload, statsPayload, optionsPayload] = await Promise.all([
          db.getGenerationRequests(page, pageSize, options),
          Promise.resolve({ rows: [], total: 0 }),
          db.getGenerationRequestFilterOptions(),
        ]);
        const toRecord = (row: (typeof pagePayload.records)[number]) => toGeneration({
          id: row.id,
          user_id: row.user_id,
          username: row.username,
          prompt: row.prompt,
          model_id: row.model_id,
          model_name: row.model_name,
          dimensions: row.dimensions,
          image_size: row.image_size,
          image_path: row.image_path,
          credits_used: row.credits_used,
          api_request_ms: row.api_request_ms,
          reference_images: row.reference_images,
          created_at: row.created_at,
          result_status: row.result_status,
          result_message: row.result_message,
          error_detail: row.error_detail,
          reference_image_types: row.reference_image_types,
        });
        const records = pagePayload.records.map(toRecord);
        const statRecords = statsPayload.rows.map((row) => ({
          createdAt: row.created_at,
          creditsUsed: Number(row.credits_used || 0),
          modelName: row.model_name,
        }));

        res.json({
          records: records.map((item) => toPublicGeneration(req, item)),
          recordsPage: toPagination(page, pageSize, pagePayload.total),
          stats: summarizeRecordStatRows(statRecords),
          modelOptions: optionsPayload.modelOptions,
          resolutionOptions: optionsPayload.resolutionOptions,
        });
        return;
      }

      const payload = await withReadDb((db) => {
        ensureSchema(db);
        const where = ["username != 'demo'"];
        const params: unknown[] = [];

        // 预读 API Key 记录，用于解析 API Key 请求的归属人
        const apiKeys = normalizeApiKeyRecords(
          parseJsonSetting(getSetting(db, PUBLIC_API_KEYS_SETTING_KEY, '[]'), []),
        );
        const apiKeyByUserId = new Map<string, { name: string; ownerUsername: string }>();
        for (const key of apiKeys) {
          const uid = `api-key:${key.id}`;
          const displayName = key.ownerUsername || key.name;
          if (displayName) {
            apiKeyByUserId.set(uid, { name: key.name, ownerUsername: key.ownerUsername || '' });
          }
        }

        // 搜索扩展：若匹配到某条 API Key 的归属人/名称，一并搜出该 key 的请求
        const extendedSearchIds: string[] = [];
        if (options.search) {
          const searchLower = options.search.toLowerCase();
          for (const key of apiKeys) {
            if (
              key.name.toLowerCase().includes(searchLower) ||
              (key.ownerUsername || '').toLowerCase().includes(searchLower) ||
              key.id.toLowerCase().includes(searchLower)
            ) {
              extendedSearchIds.push(`api-key:${key.id}`);
            }
          }
        }

        if (options.search) {
          const keyword = `%${options.search}%`;
          const baseMatch = '(username LIKE ? OR user_id LIKE ? OR prompt LIKE ?)';
          if (extendedSearchIds.length > 0) {
            where.push(`(${baseMatch} OR user_id IN (${extendedSearchIds.map(() => '?').join(',')}))`);
            params.push(keyword, keyword, keyword, ...extendedSearchIds);
          } else {
            where.push(baseMatch);
            params.push(keyword, keyword, keyword);
          }
        }
        if (options.model && options.model !== 'all') {
          // 下拉值是前端对外展示名（七种），经映射还原为 generation_requests.model_id 集合；
          // 未命中映射（如旧版保存的 model_id）则回退精确匹配。
          const modelFilter = resolveGenerationRecordModelFilter(options.model);
          if (modelFilter) {
            where.push(`model_id IN (${modelFilter.modelIds.map(() => '?').join(', ')})`);
            params.push(...modelFilter.modelIds);
          } else {
            where.push('model_id = ?');
            params.push(options.model);
          }
        }
        if (options.resolution && options.resolution !== 'all') {
          // 下拉只按档位分组（1K / 2K / 4K / 1080p …）：image_size 落库为 "1K / auto"、"1080p / 4s"，取第一段。
          const imageSize = options.resolution.split(' / ')[0].trim();
          if (imageSize) {
            where.push('(image_size = ? OR image_size LIKE ?)');
            params.push(imageSize, `${imageSize} / %`);
          }
        }
        if (options.range && options.range !== 'all') {
          const hours = options.range === '24h' ? 24 : options.range === '7d' ? 168 : options.range === '30d' ? 720 : 0;
          if (hours) { where.push('datetime(created_at) >= datetime(?)'); params.push(new Date(Date.now() - hours * 60 * 60 * 1000).toISOString()); }
        }
        // 请求结果筛选：failed 只看失败（排查报错），success 排除失败（兼容历史脏数据）
        if (options.status === 'failed') {
          where.push("result_status = 'failed'");
        } else if (options.status === 'success') {
          where.push("result_status != 'failed'");
        }
        const clause = `WHERE ${where.join(' AND ')}`;
        const total = Number(getOne<{ total: number }>(db, `SELECT COUNT(*) AS total FROM generation_requests ${clause}`, params)?.total || 0);
        const records = runQuery<Record<string, unknown>>(
          db,
          `SELECT * FROM generation_requests ${clause} ORDER BY datetime(created_at) DESC, id DESC LIMIT ? OFFSET ?`,
          [...params, pageSize, (page - 1) * pageSize],
        ).map(toGeneration).map((record) => {
          // API Key 请求：把不可读的 api-xxxx 展示名替换为归属人/Key 名称
          const resolved = apiKeyByUserId.get(record.userId);
          if (resolved) {
            return {
              ...record,
              username: resolved.ownerUsername
                ? `${resolved.ownerUsername}${resolved.name && resolved.name !== resolved.ownerUsername ? ` / ${resolved.name}` : ''}`
                : resolved.name || record.username,
            };
          }
          return record;
        });
        const optionsRows = runQuery<Record<string, unknown>>(db, "SELECT image_size FROM generation_requests WHERE username != 'demo'");
        return {
          records,
          total,
          // 下拉固定为前端对外展示的七种模型；渠道 · 源头模型在记录列里直接可见。
          modelOptions: GENERATION_RECORD_MODEL_FILTERS.map((item) => item.label),
          // 只按档位分组（image_size 落库为 "1K / auto"、"1080p / 4s"，去掉第二段细分），不带比例。
          resolutionOptions: [...new Set(optionsRows.map((row) => String(row.image_size || '').split(' / ')[0].trim()).filter(Boolean))].sort(),
        };
      });
      res.json({
        records: payload.records.map((item) => toPublicGeneration(req, item)),
        recordsPage: toPagination(page, pageSize, payload.total),
        stats: summarizeRecordStats([]),
        modelOptions: payload.modelOptions,
        resolutionOptions: payload.resolutionOptions,
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Fetch records failed' });
    }
  });

  app.post('/api/admin/invite-codes', requireAuth, requireAdmin, async (req, res) => {
    const requestedCredits = Number(req.body?.credits);

    if (!Number.isFinite(requestedCredits) || requestedCredits <= 0) {
      res.status(400).json({ error: 'Credits must be a positive number' });
      return;
    }

    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        await db.reclaimLowBalanceInviteCodes();

        const adminCredits = await db.getAdminCreditSummary();
        const credits = Math.floor(requestedCredits);

        if (credits > adminCredits.remainingCredits) {
          throw new Error(`Admin credits are not enough. Remaining: ${adminCredits.remainingCredits}`);
        }

        let code = generateInviteCode();
        while (await db.getInviteCode(code)) {
          code = generateInviteCode();
        }

        await db.createInviteCode(code, credits, req.authUser!.username);
        await db.adjustAdminTotalCredits(-credits);

        const invite = await db.getInviteCode(code);
        const newAdminCredits = await db.getAdminCreditSummary();

        res.status(201).json({
          inviteCode: invite ? toInviteCode({
              code: invite.code,
              credits: invite.credits,
              issued_credits: invite.issued_credits,
              created_by: invite.created_by,
              created_at: invite.created_at,
              redeemed_by: invite.redeemed_by,
              redeemed_at: invite.redeemed_at,
              low_balance_since: invite.low_balance_since,
            }) : null,
          adminCredits: newAdminCredits,
        });
        return;
      }

      // SQLite 妯″紡
      const payload = await withWriteDb((db) => {
        ensureSchema(db);
        reclaimLowBalanceInviteCodes(db);
        const adminCredits = getAdminCreditSummary(db);
        const credits = Math.floor(requestedCredits);

        if (credits > adminCredits.remainingCredits) {
          throw new Error(`Admin credits are not enough. Remaining: ${adminCredits.remainingCredits}`);
        }

        let code = generateInviteCode();
        while (getOne(db, 'SELECT code FROM invite_codes WHERE code = ?', [code])) {
          code = generateInviteCode();
        }

        db.run(
          'INSERT INTO invite_codes (code, credits, issued_credits, created_by, created_at, low_balance_since) VALUES (?, ?, ?, ?, ?, ?)',
          [
            code,
            credits,
            credits,
            req.authUser!.username,
            nowIso(),
            credits < INVITE_RECLAIM_THRESHOLD ? nowIso() : null,
          ],
        );
        adjustAdminTotalCredits(db, -credits);

        const invite = getOne<Record<string, unknown>>(db, 'SELECT * FROM invite_codes WHERE code = ?', [code]);
        return {
          inviteCode: invite ? toInviteCode(invite) : null,
          adminCredits: getAdminCreditSummary(db),
        };
      });

      res.status(201).json(payload);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Create invite code failed' });
    }
  });

  app.post('/api/admin/invite-codes/batch', requireAuth, requireAdmin, async (req, res) => {
    const requestedCredits = Number(req.body?.credits);
    const requestedCount = Number(req.body?.count);

    if (!Number.isFinite(requestedCredits) || requestedCredits <= 0) {
      res.status(400).json({ error: 'Credits must be a positive number' });
      return;
    }

    if (!Number.isFinite(requestedCount) || requestedCount <= 0 || requestedCount > 100) {
      res.status(400).json({ error: 'Count must be between 1 and 100' });
      return;
    }

    try {
      const credits = Math.floor(requestedCredits);
      const count = Math.floor(requestedCount);
      const totalCredits = credits * count;

      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        await db.reclaimLowBalanceInviteCodes();

        const adminCredits = await db.getAdminCreditSummary();
        if (totalCredits > adminCredits.remainingCredits) {
          throw new Error(`Admin credits are not enough. Remaining: ${adminCredits.remainingCredits}`);
        }

        const codes: string[] = [];
        while (codes.length < count) {
          const code = generateInviteCode();
          if (codes.includes(code) || await db.getInviteCode(code)) continue;
          codes.push(code);
        }

        const inviteRows = await db.createInviteCodes(codes, credits, req.authUser!.username);
        await db.adjustAdminTotalCredits(-totalCredits);

        res.status(201).json({
          inviteCodes: inviteRows.map((invite) => toInviteCode({
            code: invite.code,
            credits: invite.credits,
            issued_credits: invite.issued_credits,
            created_by: invite.created_by,
            created_at: invite.created_at,
            redeemed_by: invite.redeemed_by,
            redeemed_at: invite.redeemed_at,
            low_balance_since: invite.low_balance_since,
          })),
          adminCredits: await db.getAdminCreditSummary(),
        });
        return;
      }

      const payload = await withWriteDb((db) => {
        ensureSchema(db);
        reclaimLowBalanceInviteCodes(db);
        const adminCredits = getAdminCreditSummary(db);

        if (totalCredits > adminCredits.remainingCredits) {
          throw new Error(`Admin credits are not enough. Remaining: ${adminCredits.remainingCredits}`);
        }

        const inviteCodes = Array.from({ length: count }, () => {
          let code = generateInviteCode();
          while (getOne(db, 'SELECT code FROM invite_codes WHERE code = ?', [code])) {
            code = generateInviteCode();
          }

          db.run(
            'INSERT INTO invite_codes (code, credits, issued_credits, created_by, created_at, low_balance_since) VALUES (?, ?, ?, ?, ?, ?)',
            [
              code,
              credits,
              credits,
              req.authUser!.username,
              nowIso(),
              credits < INVITE_RECLAIM_THRESHOLD ? nowIso() : null,
            ],
          );

          const invite = getOne<Record<string, unknown>>(db, 'SELECT * FROM invite_codes WHERE code = ?', [code]);
          return invite ? toInviteCode(invite) : null;
        }).filter((item): item is ReturnType<typeof toInviteCode> => Boolean(item));

        adjustAdminTotalCredits(db, -totalCredits);

        return {
          inviteCodes,
          adminCredits: getAdminCreditSummary(db),
        };
      });

      res.status(201).json(payload);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Create invite codes failed' });
    }
  });

  app.delete('/api/admin/invite-codes/batch', requireAuth, requireAdmin, async (req, res) => {
    const codes: string[] = Array.from(new Set<string>(
      (Array.isArray(req.body?.codes) ? req.body.codes : [])
        .map((item) => normalizeString(item))
        .filter(Boolean),
    ));

    if (codes.length === 0) {
      res.status(400).json({ error: 'Invite codes are required' });
      return;
    }

    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        await db.reclaimLowBalanceInviteCodes();

        const invites = await db.getInviteCodesByCodes(codes);
        const inviteByCode = new Map(invites.map((invite) => [String(invite.code), invite]));
        const missingCode = codes.find((code) => !inviteByCode.has(code));
        if (missingCode) {
          res.status(404).json({ error: `Invite code not found: ${missingCode}` });
          return;
        }

        let creditsToReturnTotal = 0;
        for (const code of codes) {
          const invite = inviteByCode.get(code)!;
          let creditsToReturn = Math.max(0, Number(invite.credits || 0));
          const redeemedBy = normalizeString(invite.redeemed_by);

          if (redeemedBy) {
            const userCredits = await db.getUserCredits(redeemedBy);
            creditsToReturn = Math.min(creditsToReturn, userCredits.remainingCredits);
            if (creditsToReturn > 0) {
              await db.incrementUsedCredits(redeemedBy, creditsToReturn);
            }
          }

          creditsToReturnTotal += creditsToReturn;
        }

        await db.deleteInviteCodes(codes);
        if (creditsToReturnTotal > 0) {
          await db.adjustAdminTotalCredits(creditsToReturnTotal);
        }

        res.json({
          ok: true,
          deletedCodes: codes,
          adminCredits: await db.getAdminCreditSummary(),
        });
        return;
      }

      const payload = await withWriteDb((db) => {
        ensureSchema(db);
        reclaimLowBalanceInviteCodes(db);

        const invites = codes.map((code) => {
          const invite = getOne<Record<string, unknown>>(
            db,
            'SELECT code, credits, redeemed_by FROM invite_codes WHERE code = ?',
            [code],
          );
          if (!invite) {
            throw new Error(`Invite code not found: ${code}`);
          }
          return invite;
        });

        let creditsToReturnTotal = 0;
        for (const invite of invites) {
          let creditsToReturn = Math.max(0, Number(invite.credits || 0));
          const redeemedBy = normalizeString(invite.redeemed_by);

          if (redeemedBy) {
            const userCredits = getUserCredits(db, redeemedBy);
            creditsToReturn = Math.min(creditsToReturn, userCredits.remainingCredits);
            if (creditsToReturn > 0) {
              incrementUserUsedCredits(db, redeemedBy, creditsToReturn);
            }
          }

          creditsToReturnTotal += creditsToReturn;
        }

        for (const code of codes) {
          db.run('DELETE FROM invite_codes WHERE code = ?', [code]);
        }
        if (creditsToReturnTotal > 0) {
          adjustAdminTotalCredits(db, creditsToReturnTotal);
        }

        return {
          ok: true,
          deletedCodes: codes,
          adminCredits: getAdminCreditSummary(db),
        };
      });

      res.json(payload);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Delete invite codes failed';
      if (message.startsWith('Invite code not found')) {
        res.status(404).json({ error: message });
        return;
      }
      res.status(400).json({ error: message });
    }
  });

  app.delete('/api/admin/invite-codes/:code', requireAuth, requireAdmin, async (req, res) => {
    const code = normalizeString(req.params.code);

    if (!code) {
      res.status(400).json({ error: 'Invite code is required' });
      return;
    }

    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        await db.reclaimLowBalanceInviteCodes();

        const invite = await db.getInviteCode(code);
        if (!invite) {
          res.status(404).json({ error: 'Invite code not found' });
          return;
        }

        let creditsToReturn = Math.max(0, Number(invite.credits || 0));
        const redeemedBy = normalizeString(invite.redeemed_by);

        if (redeemedBy) {
          const userCredits = await db.getUserCredits(redeemedBy);
          creditsToReturn = Math.min(creditsToReturn, userCredits.remainingCredits);
          if (creditsToReturn > 0) {
            await db.incrementUsedCredits(redeemedBy, creditsToReturn);
          }
        }

        await db.deleteInviteCode(code);
        if (creditsToReturn > 0) {
          await db.adjustAdminTotalCredits(creditsToReturn);
        }

        res.json({
          ok: true,
          adminCredits: await db.getAdminCreditSummary(),
        });
        return;
      }

      const payload = await withWriteDb((db) => {
        ensureSchema(db);
        reclaimLowBalanceInviteCodes(db);

        const invite = getOne<Record<string, unknown>>(
          db,
          'SELECT code, credits, redeemed_by FROM invite_codes WHERE code = ?',
          [code],
        );

        if (!invite) {
          throw new Error('Invite code not found');
        }

        let creditsToReturn = Math.max(0, Number(invite.credits || 0));
        const redeemedBy = normalizeString(invite.redeemed_by);

        if (redeemedBy) {
          const userCredits = getUserCredits(db, redeemedBy);
          creditsToReturn = Math.min(creditsToReturn, userCredits.remainingCredits);
          if (creditsToReturn > 0) {
            incrementUserUsedCredits(db, redeemedBy, creditsToReturn);
          }
        }

        db.run('DELETE FROM invite_codes WHERE code = ?', [code]);
        if (creditsToReturn > 0) {
          adjustAdminTotalCredits(db, creditsToReturn);
        }

        return {
          ok: true,
          adminCredits: getAdminCreditSummary(db),
        };
      });

      res.json(payload);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Delete invite code failed';
      if (message === 'Invite code not found') {
        res.status(404).json({ error: message });
        return;
      }
      res.status(400).json({ error: message });
    }
  });

  app.post('/api/admin/invite-codes/:code/recharge', requireAuth, requireAdmin, async (req, res) => {
    const code = normalizeString(req.params.code);
    const requestedCredits = Math.floor(Number(req.body?.credits));

    if (!code) {
      res.status(400).json({ error: 'Invite code is required' });
      return;
    }

    if (!Number.isFinite(requestedCredits) || requestedCredits <= 0) {
      res.status(400).json({ error: 'Credits must be a positive number' });
      return;
    }

    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        await db.reclaimLowBalanceInviteCodes();

        const adminCredits = await db.getAdminCreditSummary();
        if (requestedCredits > adminCredits.remainingCredits) {
          throw new Error(`Admin credits are not enough. Remaining: ${adminCredits.remainingCredits}`);
        }

        const invite = await db.getInviteCode(code);
        if (!invite) {
          res.status(404).json({ error: 'Invite code not found' });
          return;
        }

        const nextCredits = Math.max(0, Number(invite.credits || 0)) + requestedCredits;
        const nextIssuedCredits = Math.max(0, Number(invite.issued_credits || invite.credits || 0)) + requestedCredits;
        const redeemedBy = normalizeString(invite.redeemed_by);

        await db.rechargeInviteCode(
          code,
          nextCredits,
          nextIssuedCredits,
          lowBalanceSinceForCredits(nextCredits, invite.low_balance_since),
        );

        if (redeemedBy) {
          const userCredits = await db.getUserCredits(redeemedBy);
          await db.setUserTotalCredits(redeemedBy, userCredits.totalCredits + requestedCredits);
          await db.syncInviteCodeBalanceForUser(redeemedBy);
        }

        await db.adjustAdminTotalCredits(-requestedCredits);
        res.json({
          ok: true,
          adminCredits: await db.getAdminCreditSummary(),
        });
        return;
      }

      const payload = await withWriteDb((db) => {
        ensureSchema(db);
        reclaimLowBalanceInviteCodes(db);

        const adminCredits = getAdminCreditSummary(db);
        if (requestedCredits > adminCredits.remainingCredits) {
          throw new Error(`Admin credits are not enough. Remaining: ${adminCredits.remainingCredits}`);
        }

        const invite = getOne<Record<string, unknown>>(
          db,
          'SELECT code, credits, issued_credits, redeemed_by, low_balance_since FROM invite_codes WHERE code = ?',
          [code],
        );

        if (!invite) {
          throw new Error('Invite code not found');
        }

        const nextCredits = Math.max(0, Number(invite.credits || 0)) + requestedCredits;
        const nextIssuedCredits = Math.max(0, Number(invite.issued_credits || invite.credits || 0)) + requestedCredits;
        const redeemedBy = normalizeString(invite.redeemed_by);

        db.run(
          'UPDATE invite_codes SET credits = ?, issued_credits = ?, low_balance_since = ? WHERE code = ?',
          [nextCredits, nextIssuedCredits, lowBalanceSinceForCredits(nextCredits, invite.low_balance_since), code],
        );

        if (redeemedBy) {
          const userCredits = getUserCredits(db, redeemedBy);
          const targetUsername = String(
            getOne<{ username: unknown }>(
              db,
              'SELECT username FROM user_credits WHERE user_id = ?',
              [redeemedBy],
            )?.username || '',
          );
          setUserTotalCredits(db, redeemedBy, userCredits.totalCredits + requestedCredits);
          syncInviteCodeBalanceForUser(db, redeemedBy);
          persistCreditAuditSqlite(db, {
            action: 'invite_recharge',
            ...adminOperatorIdentity(req),
            targetUserId: redeemedBy,
            targetUsername,
            amount: requestedCredits,
            bucket: 'general',
            beforeTotal: userCredits.remainingCredits,
            afterTotal: userCredits.remainingCredits + requestedCredits,
            detail: `邀请码充值：${code}`,
          });
        }

        adjustAdminTotalCredits(db, -requestedCredits);

        return {
          ok: true,
          adminCredits: getAdminCreditSummary(db),
        };
      });

      res.json(payload);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Recharge invite code failed';
      if (message === 'Invite code not found') {
        res.status(404).json({ error: message });
        return;
      }
      res.status(400).json({ error: message });
    }
  });

  app.post('/api/admin/invite-codes/:code/reclaim', requireAuth, requireAdmin, async (req, res) => {
    const code = normalizeString(req.params.code);
    const requestedCredits = Math.floor(Number(req.body?.credits));

    if (!code) {
      res.status(400).json({ error: 'Invite code is required' });
      return;
    }

    if (!Number.isFinite(requestedCredits) || requestedCredits <= 0) {
      res.status(400).json({ error: 'Credits must be a positive number' });
      return;
    }

    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        await db.reclaimLowBalanceInviteCodes();

        const invite = await db.getInviteCode(code);
        if (!invite) {
          res.status(404).json({ error: 'Invite code not found' });
          return;
        }

        const currentCredits = Math.max(0, Number(invite.credits || 0));
        const redeemedBy = normalizeString(invite.redeemed_by);
        let reclaimableCredits = Math.min(requestedCredits, currentCredits);

        if (reclaimableCredits <= 0) {
          res.status(400).json({ error: 'No remaining credits can be reclaimed' });
          return;
        }

        if (redeemedBy) {
          const userCredits = await db.getUserCredits(redeemedBy);
          reclaimableCredits = Math.min(reclaimableCredits, userCredits.remainingCredits);
          if (reclaimableCredits <= 0) {
            res.status(400).json({ error: 'No remaining credits can be reclaimed' });
            return;
          }

          await db.incrementUsedCredits(redeemedBy, reclaimableCredits);
          await db.syncInviteCodeBalanceForUser(redeemedBy);
        } else {
          const nextCredits = currentCredits - reclaimableCredits;
          const nextLowBalanceSince =
            nextCredits > 0 && nextCredits < INVITE_RECLAIM_THRESHOLD
              ? invite.low_balance_since || nowIso()
              : null;
          await db.updateInviteCodeCredits(code, nextCredits, nextLowBalanceSince);
        }

        await db.adjustAdminTotalCredits(reclaimableCredits);
        res.json({
          ok: true,
          adminCredits: await db.getAdminCreditSummary(),
        });
        return;
      }

      const payload = await withWriteDb((db) => {
        ensureSchema(db);
        reclaimLowBalanceInviteCodes(db);

        const invite = getOne<Record<string, unknown>>(
          db,
          'SELECT code, credits, redeemed_by, low_balance_since FROM invite_codes WHERE code = ?',
          [code],
        );

        if (!invite) {
          throw new Error('Invite code not found');
        }

        const currentCredits = Math.max(0, Number(invite.credits || 0));
        const redeemedBy = normalizeString(invite.redeemed_by);
        let reclaimableCredits = Math.min(requestedCredits, currentCredits);

        if (reclaimableCredits <= 0) {
          throw new Error('No remaining credits can be reclaimed');
        }

        if (redeemedBy) {
          const userCredits = getUserCredits(db, redeemedBy);
          reclaimableCredits = Math.min(reclaimableCredits, userCredits.remainingCredits);
          if (reclaimableCredits <= 0) {
            throw new Error('No remaining credits can be reclaimed');
          }

          incrementUserUsedCredits(db, redeemedBy, reclaimableCredits);
          syncInviteCodeBalanceForUser(db, redeemedBy);
        } else {
          const nextCredits = currentCredits - reclaimableCredits;
          const nextLowBalanceSince =
            nextCredits > 0 && nextCredits < INVITE_RECLAIM_THRESHOLD
              ? normalizeString(invite.low_balance_since) || nowIso()
              : null;
          db.run(
            'UPDATE invite_codes SET credits = ?, low_balance_since = ? WHERE code = ?',
            [nextCredits, nextLowBalanceSince, code],
          );
        }

        adjustAdminTotalCredits(db, reclaimableCredits);

        return {
          ok: true,
          adminCredits: getAdminCreditSummary(db),
        };
      });

      res.json(payload);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Reclaim invite credits failed';
      if (message === 'Invite code not found') {
        res.status(404).json({ error: message });
        return;
      }
      res.status(400).json({ error: message });
    }
  });

  // 鈹€鈹€鈹€ 鐢ㄦ埛鍥剧墖鍒楄〃 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  app.get('/api/user/images', requireAuth, async (req, res) => {
    const category = normalizeString(req.query.category);
    const userId = req.authUser!.userId;

    if (category && !validateCategory(category)) {
      res.status(400).json({ error: 'Invalid category' });
      return;
    }

    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        const images = await db.getUserImages(userId, category || undefined);
        res.json({
          images: images.map((row) =>
            toPublicSavedImage(
              req,
              toSavedImage({
                id: row.id,
                prompt: row.prompt,
                model_name: row.model_name,
                dimensions: row.dimensions,
                image_path: row.image_path,
                category: row.category,
                reference_images: row.reference_images,
                created_at: row.created_at,
              }),
            ),
          ),
        });
        return;
      }

      const images = await withReadDb((db) => {
        ensureSchema(db);
        const rows = category
          ? runQuery<Record<string, unknown>>(
              db,
              `
                SELECT id, prompt, model_name, dimensions, image_path, category, reference_images, created_at
                FROM images
                WHERE user_id = ? AND category = ?
                ORDER BY created_at DESC, id DESC
              `,
              [userId, category],
            )
          : runQuery<Record<string, unknown>>(
              db,
              `
                SELECT id, prompt, model_name, dimensions, image_path, category, reference_images, created_at
                FROM images
                WHERE user_id = ?
                ORDER BY created_at DESC, id DESC
              `,
              [userId],
            );

        return rows.map(toSavedImage);
      });

      res.json({ images: images.map((item) => toPublicSavedImage(req, item)) });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Fetch images failed' });
    }
  });

  // 鈹€鈹€鈹€ 淇濆瓨/绉诲姩鍥剧墖 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  app.post('/api/user/images/move', requireAuth, async (req, res) => {
    const category = normalizeString(req.body?.category);
    const imageId = req.body?.imageId;
    const image = req.body?.image as GeneratedImagePayload | undefined;
    const userId = req.authUser!.userId;

    if (!validateCategory(category)) {
      res.status(400).json({ error: 'Invalid category' });
      return;
    }

    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();

        if (typeof imageId === 'number') {
          // Vercel 鐜涓?imageId 鏄?UUID 瀛楃涓诧紝浣嗗墠绔彲鑳戒紶 number
          // 灏濊瘯閫氳繃瀛楃涓?ID 鏌ユ壘
          const existing = await db.getImageById(String(imageId), userId);
          if (!existing) {
            res.json({ image: null });
            return;
          }

          await db.updateImageCategory(String(imageId), userId, category);
          res.json({
            image: toPublicSavedImage(
              req,
              toSavedImage({
                id: existing.id,
                prompt: existing.prompt,
                model_name: existing.model_name,
                dimensions: existing.dimensions,
                image_path: existing.image_path,
                category,
                reference_images: existing.reference_images,
                created_at: existing.created_at,
              }),
            ),
          });
          return;
        }

        const prompt = normalizeString(image?.prompt);
        const modelName = normalizeString(image?.modelName);
        const dimensions = normalizeString(image?.dimensions) || '1:1';
        const imagePath = normalizeString(image?.imagePath);
        const referenceImages = Array.isArray(image?.referenceImages)
          ? image.referenceImages.filter((item): item is string => typeof item === 'string')
          : [];
        const createdAt = normalizeString(image?.createdAt) || nowIso();

        if (!prompt || !modelName || !imagePath) {
          throw new Error('Image payload is incomplete');
        }

        const savedImage = await db.insertImage({
          userId,
          prompt,
          modelName,
          dimensions,
          imagePath,
          category,
          referenceImages,
          createdAt,
        });

        res.json({
          image: toPublicSavedImage(
            req,
            toSavedImage({
              id: savedImage.id,
              prompt: savedImage.prompt,
              model_name: savedImage.model_name,
              dimensions: savedImage.dimensions,
              image_path: savedImage.image_path,
              category: savedImage.category,
              reference_images: savedImage.reference_images,
              created_at: savedImage.created_at,
            }),
          ),
        });
        return;
      }

      // SQLite 妯″紡
      const savedImage = await withWriteDb((db) => {
        ensureSchema(db);

        if (typeof imageId === 'number') {
          const existing = getOne<Record<string, unknown>>(
            db,
            `
              SELECT id, prompt, model_name, dimensions, image_path, category, reference_images, created_at
              FROM images
              WHERE id = ? AND user_id = ?
            `,
            [imageId, userId],
          );

          if (!existing) {
            return null;
          }

          db.run('UPDATE images SET category = ? WHERE id = ? AND user_id = ?', [category, imageId, userId]);
          return {
            ...existing,
            category,
          };
        }

        const prompt = normalizeString(image?.prompt);
        const modelName = normalizeString(image?.modelName);
        const dimensions = normalizeString(image?.dimensions) || '1:1';
        const imagePath = normalizeString(image?.imagePath);
        const referenceImages = Array.isArray(image?.referenceImages)
          ? image.referenceImages.filter((item): item is string => typeof item === 'string')
          : [];
        const createdAt = normalizeString(image?.createdAt) || nowIso();

        if (!prompt || !modelName || !imagePath) {
          throw new Error('Image payload is incomplete');
        }

        db.run(
          `
            INSERT INTO images (
              user_id,
              prompt,
              model_name,
              dimensions,
              image_path,
              category,
              reference_images,
              created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `,
          [userId, prompt, modelName, dimensions, imagePath, category, serializeReferenceImages(referenceImages), createdAt],
        );

        return getOne<Record<string, unknown>>(
          db,
          `
            SELECT id, prompt, model_name, dimensions, image_path, category, reference_images, created_at
            FROM images
            WHERE id = ?
          `,
          [lastInsertId(db)],
        );
      });

      res.json({ image: savedImage ? toPublicSavedImage(req, toSavedImage(savedImage)) : null });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Save image failed' });
    }
  });

  // 鈹€鈹€鈹€ 鍒犻櫎鍥剧墖 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  app.delete('/api/user/images/:id', requireAuth, async (req, res) => {
    const id = req.params.id;
    const userId = req.authUser!.userId;

    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        await db.deleteImage(id, userId);
        res.json({ ok: true });
        return;
      }

      const numericId = Number(id);
      if (!Number.isFinite(numericId)) {
        res.status(400).json({ error: 'Invalid image id' });
        return;
      }

      await withWriteDb((db) => {
        ensureSchema(db);
        db.run('DELETE FROM images WHERE id = ? AND user_id = ?', [numericId, userId]);
      });

      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Delete failed' });
    }
  });

  // Canvas CRUD

  function parseCanvasData(raw: string): unknown {
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }

  function toCanvasDto(row: Record<string, unknown>) {
    return {
      id: String(row.id ?? ''),
      name: typeof row.name === 'string' && row.name ? row.name : 'Untitled Canvas',
      data: parseCanvasData(typeof row.data === 'string' ? row.data : '{}'),
      createdAt: typeof row.created_at === 'string' ? row.created_at : '',
      updatedAt: typeof row.updated_at === 'string' ? row.updated_at : '',
    };
  }

  app.get('/api/canvases', requireAuth, async (req, res) => {
    const userId = req.authUser!.userId;
    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        const canvases = await db.getCanvases(userId);
        res.json({ canvases: canvases.map(toCanvasDto) });
        return;
      }

      const canvases = await withReadDb((db) => {
        ensureSchema(db);
        return runQuery<Record<string, unknown>>(
          db,
          `
            SELECT id, name, data, created_at, updated_at
            FROM canvases
            WHERE user_id = ?
            ORDER BY datetime(updated_at) DESC, id DESC
          `,
          [userId],
        );
      });

      res.json({ canvases: canvases.map(toCanvasDto) });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Fetch canvases failed' });
    }
  });

  app.post('/api/canvases', requireAuth, async (req, res) => {
    const name = normalizeString(req.body?.name) || 'Untitled Canvas';
    const userId = req.authUser!.userId;
    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        const canvas = await db.insertCanvas({ userId, name, data: '{}' });
        res.json({ canvas: toCanvasDto(canvas) });
        return;
      }

      const canvas = await withWriteDb((db) => {
        ensureSchema(db);
        db.run(
          `
            INSERT INTO canvases (user_id, name, data, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?)
          `,
          [userId, name, '{}', nowIso(), nowIso()],
        );

        return getOne<Record<string, unknown>>(
          db,
          `
            SELECT id, name, data, created_at, updated_at
            FROM canvases
            WHERE id = ?
          `,
          [lastInsertId(db)],
        );
      });

      res.json({ canvas: canvas ? toCanvasDto(canvas) : null });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Create canvas failed' });
    }
  });

  app.get('/api/canvases/:id', requireAuth, async (req, res) => {
    const id = req.params.id;
    const userId = req.authUser!.userId;
    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        const canvas = await db.getCanvasById(id, userId);
        if (!canvas) {
          res.status(404).json({ error: 'Canvas not found' });
          return;
        }
        res.json({ canvas: toCanvasDto(canvas) });
        return;
      }

      const canvas = await withReadDb((db) => {
        ensureSchema(db);
        return getOne<Record<string, unknown>>(
          db,
          `
            SELECT id, name, data, created_at, updated_at
            FROM canvases
            WHERE id = ? AND user_id = ?
          `,
          [id, userId],
        );
      });

      if (!canvas) {
        res.status(404).json({ error: 'Canvas not found' });
        return;
      }
      res.json({ canvas: toCanvasDto(canvas) });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Fetch canvas failed' });
    }
  });

  app.put('/api/canvases/:id', requireAuth, async (req, res) => {
    const id = req.params.id;
    const userId = req.authUser!.userId;
    const updatedName = req.body?.name === undefined ? undefined : normalizeString(req.body.name);
    const updatedData = req.body?.data === undefined ? undefined : JSON.stringify(req.body.data ?? {});

    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        const patch: { name?: string; data?: string } = {};
        if (updatedName !== undefined) patch.name = updatedName;
        if (updatedData !== undefined) patch.data = updatedData;
        const ok = await db.updateCanvas(id, userId, patch);
        if (!ok) {
          res.status(404).json({ error: 'Canvas not found' });
          return;
        }
        const canvas = await db.getCanvasById(id, userId);
        res.json({ canvas: canvas ? toCanvasDto(canvas) : null });
        return;
      }

      const canvas = await withWriteDb((db) => {
        ensureSchema(db);
        const existing = getOne<Record<string, unknown>>(
          db,
          'SELECT id FROM canvases WHERE id = ? AND user_id = ?',
          [id, userId],
        );
        if (!existing) return null;

        if (updatedName !== undefined || updatedData !== undefined) {
          const fields: string[] = [];
          const values: unknown[] = [];
          if (updatedName !== undefined) {
            fields.push('name = ?');
            values.push(updatedName);
          }
          if (updatedData !== undefined) {
            fields.push('data = ?');
            values.push(updatedData);
          }
          fields.push('updated_at = ?');
          values.push(nowIso());
          values.push(id, userId);
          db.run(`UPDATE canvases SET ${fields.join(', ')} WHERE id = ? AND user_id = ?`, values);
        }

        return getOne<Record<string, unknown>>(
          db,
          'SELECT id, name, data, created_at, updated_at FROM canvases WHERE id = ? AND user_id = ?',
          [id, userId],
        );
      });

      if (!canvas) {
        res.status(404).json({ error: 'Canvas not found' });
        return;
      }
      res.json({ canvas: toCanvasDto(canvas) });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Update canvas failed' });
    }
  });

  app.delete('/api/canvases/:id', requireAuth, async (req, res) => {
    const id = req.params.id;
    const userId = req.authUser!.userId;
    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        await db.deleteCanvas(id, userId);
        res.json({ ok: true });
        return;
      }

      await withWriteDb((db) => {
        ensureSchema(db);
        db.run('DELETE FROM canvases WHERE id = ? AND user_id = ?', [id, userId]);
      });

      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Delete canvas failed' });
    }
  });

  // ─── 提示词模版（我的模版） ───────────────────────────────────────

  app.get('/api/prompt-templates', requireAuth, async (req, res) => {
    const userId = req.authUser!.userId;
    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        const templates = await db.getPromptTemplates(userId);
        res.json({
          templates: templates.map((row) => ({
            id: String(row.id),
            name: row.name,
            prompt: row.prompt,
            createdAt: row.created_at,
          })),
        });
        return;
      }

      const templates = await withReadDb((db) => {
        ensureSchema(db);
        return runQuery<Record<string, unknown>>(
          db,
          `
            SELECT id, name, prompt, created_at
            FROM prompt_templates
            WHERE user_id = ?
            ORDER BY id DESC
          `,
          [userId],
        );
      });

      res.json({
        templates: templates.map((row) => ({
          id: String(row.id ?? ''),
          name: String(row.name ?? ''),
          prompt: String(row.prompt ?? ''),
          createdAt: String(row.created_at ?? ''),
        })),
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Fetch prompt templates failed' });
    }
  });

  app.post('/api/prompt-templates', requireAuth, async (req, res) => {
    const userId = req.authUser!.userId;
    const name = normalizeString(req.body?.name).slice(0, 60);
    const prompt = normalizeString(req.body?.prompt).slice(0, 8000);

    if (!name) {
      res.status(400).json({ error: '模版名称不能为空' });
      return;
    }
    if (!prompt) {
      res.status(400).json({ error: '提示词不能为空' });
      return;
    }

    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        const template = await db.insertPromptTemplate({ userId, name, prompt });
        res.json({
          template: {
            id: String(template.id),
            name: template.name,
            prompt: template.prompt,
            createdAt: template.created_at,
          },
        });
        return;
      }

      const template = await withWriteDb((db) => {
        ensureSchema(db);
        db.run(
          `
            INSERT INTO prompt_templates (user_id, name, prompt, created_at)
            VALUES (?, ?, ?, ?)
          `,
          [userId, name, prompt, nowIso()],
        );

        return getOne<Record<string, unknown>>(
          db,
          `
            SELECT id, name, prompt, created_at
            FROM prompt_templates
            WHERE id = ?
          `,
          [lastInsertId(db)],
        );
      });

      res.json({
        template: template
          ? {
              id: String(template.id ?? ''),
              name: String(template.name ?? ''),
              prompt: String(template.prompt ?? ''),
              createdAt: String(template.created_at ?? ''),
            }
          : null,
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Create prompt template failed' });
    }
  });

  app.delete('/api/prompt-templates/:id', requireAuth, async (req, res) => {
    const id = req.params.id;
    const userId = req.authUser!.userId;
    try {
      if (USE_SUPABASE) {
        const db = await getSupabaseDb();
        await db.deletePromptTemplate(id, userId);
        res.json({ ok: true });
        return;
      }

      await withWriteDb((db) => {
        ensureSchema(db);
        db.run('DELETE FROM prompt_templates WHERE id = ? AND user_id = ?', [id, userId]);
      });

      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Delete prompt template failed' });
    }
  });

  // 鈹€鈹€鈹€ 闈欐€佹枃浠舵湇鍔★紙浠呮湰鍦扮幆澧冿級 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  if (hasDistBuild) {
    // 闈欐€佽祫婧愭枃浠讹紙assets锛変紭鍏堝鐞?
    app.use(
      '/assets',
      express.static(path.join(DIST_DIR, 'assets'), {
        immutable: true,
        maxAge: '1y',
        setHeaders: (res) => {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        },
      }),
    );
    // 鍏朵粬闈欐€佹枃浠?
    app.use(
      express.static(DIST_DIR, {
        index: false,
        maxAge: 0,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
            return;
          }

          res.setHeader('Cache-Control', 'public, max-age=300');
        },
      }),
    );
    // 鍓嶇璺敱 fallback锛堟帓闄?API 鍜?uploads锛?
    app.all(/^\/(?:api|v1|openapi)(?:\/|$)/, (_req, res) => {
      res.status(404).json({ error: 'API endpoint not found' });
    });
    app.get(/^(?!\/(?:api|v1|openapi|uploads)(?:\/|$)).*/, (_req, res) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
      res.sendFile(path.join(DIST_DIR, 'index.html'));
    });
  }

  // 鈹€鈹€鈹€ 閿欒澶勭悊 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const rawStatus = Number(
      (error as { status?: unknown; statusCode?: unknown } | null)?.status ||
      (error as { statusCode?: unknown } | null)?.statusCode,
    );
    const status = Number.isFinite(rawStatus) && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
    const fallback = status === 400 ? '请求 JSON 格式不正确' : 'Unexpected server error';
    const message = error instanceof Error ? sanitizeExternalErrorMessage(error.message, fallback) : fallback;
    res.status(status).json({ error: message });
  });

  // 鈹€鈹€鈹€ 鍚姩鐩戝惉 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

  const host = process.env.HOST || DEFAULT_HOST;
  const port = Number(process.env.PORT || DEFAULT_PORT);

  // Vercel Serverless 鐜涓嬩笉鍚姩鐩戝惉锛屽鍑?app
  if (IS_VERCEL) {
    return app;
  }

  const httpServer = app.listen(port, host, () => {
    console.log(`Visionary server listening on http://${host}:${port}`);
    console.log(`[image-storage] provider=${R2_STORAGE ? `r2 bucket=${R2_STORAGE.config.bucketName}` : 'local-filesystem'}`);
    if (typeof process.send === 'function') {
      process.send('ready');
    }
    // Maintenance must not delay the listener: a slow database or filesystem
    // cleanup should never make the reverse proxy see the app as unavailable.
    void runImageRetentionCleanup('startup').catch((error) => {
      console.error('[image-cleanup:startup] failed', error);
    });
    if (!IS_VERCEL) {
      setInterval(() => {
        void runImageRetentionCleanup('interval');
      }, IMAGE_CLEANUP_INTERVAL_MS);
      // 后台对账：单进程（PM2 scale=1）内定时幂等续查「不确定」的异步任务，
      // 避免上游迟到出图并计费、而本地已退款造成的成本泄漏。
      setInterval(() => {
        void generationReconciler.tick();
        void videoReconciler.tick();
      }, GENERATION_RECONCILIATION_INTERVAL_MS);
    }
    if (!R2_STORAGE) setTimeout(() => void backfillGeneratedThumbnails(), 10_000);
  });
  const shutdown = async () => {
    // 退出前：等串行队列排空后关闭常驻数据库连接（better-sqlite3 写即落盘，无需手动 flush）。
    try {
      await writeQueue.catch(() => undefined);
      if (residentDb) {
        residentDb.close();
        residentDb = null;
      }
    } catch (error) {
      console.error('[sqlite-exit-flush]', error);
    }
    const forceExit = setTimeout(() => process.exit(1), 30_000);
    forceExit.unref();
    httpServer.close(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return app;
}

const serverPromise = start();

// 鏈湴寮€鍙戞椂鐩存帴鍚姩
if (!IS_VERCEL) {
  serverPromise.catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

// Vercel Serverless 瀵煎嚭
export default serverPromise;
