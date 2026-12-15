import type { GptImagePricing } from './model-pricing';
import type { ModelCreditPricing } from './model-credit-config';

export type ImageCategory = 'favorite' | 'backup' | 'discarded';

export interface UserInfo {
  id: string;
  username: string;
  isAdmin?: boolean;
  canRedeemInvite?: boolean;
  creditsRemaining?: number;
  creditBalances?: CreditBalances;
}

export interface CreditBalances {
  gpt: number;
  banana: number;
  general: number;
}

export type NotificationKind = 'normal' | 'update' | 'maintenance' | 'urgent';
export type NotificationStatus = 'draft' | 'published' | 'archived';

export interface SiteNotification {
  id: string;
  title: string;
  content: string;
  kind: NotificationKind;
  status: NotificationStatus;
  popupOnFirstView: boolean;
  publishedAt?: string;
  expiresAt?: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  read?: boolean;
  popupShown?: boolean;
}

export interface NotificationPayload {
  notifications: SiteNotification[];
  unreadCount: number;
  popup: SiteNotification | null;
}

export interface ModelInfo {
  id: string;
  name: string;
  description: string;
  creditsCost?: number;
}

export interface GeneratedImagePayload {
  prompt: string;
  modelName: string;
  dimensions: string;
  imageSize?: string;
  imagePath: string;
  thumbnailPath?: string;
  referenceImages: string[];
  createdAt: string;
}

export interface GeneratedVideoPayload {
  prompt: string;
  modelName: string;
  resolution: string;
  seconds: number;
  videoPath: string;
  referenceImages: string[];
  createdAt: string;
}

export type GenerationJobStatus = 'queued' | 'processing' | 'succeeded' | 'failed';

export interface GenerationJobInfo {
  id: string;
  status: GenerationJobStatus;
  progress: number;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
  image?: GeneratedImagePayload;
  error?: string;
  creditsCharged?: boolean;
  creditsUsed?: number;
  creditsRemaining?: number;
  queuePosition?: number;
  resourcePaused?: boolean;
}

export interface VideoGenerationJobInfo {
  id: string;
  status: GenerationJobStatus;
  progress: number;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
  video?: GeneratedVideoPayload;
  error?: string;
  creditsCharged?: boolean;
  creditsUsed?: number;
  creditsRemaining?: number;
  queuePosition?: number;
}

export interface SavedImage {
  id: number;
  prompt: string;
  modelName: string;
  dimensions: string;
  imageSize?: string;
  imageUrl: string;
  thumbnailUrl?: string;
  category: ImageCategory;
  referenceImages: string[];
  createdAt: string;
}

export interface GenerationRecord {
  id: number;
  userId: string;
  username: string;
  prompt: string;
  modelId: string;
  modelName: string;
  dimensions: string;
  imageSize?: string;
  imageUrl: string;
  thumbnailUrl?: string;
  creditsUsed: number;
  apiRequestMs?: number;
  referenceImages: string[];
  inviteCode?: string;
  resultStatus?: 'success' | 'failed';
  resultMessage?: string;
  errorDetail?: string;
  referenceImageTypes?: string[];
  createdAt: string;
}

export interface AdminUserSummary {
  userId: string;
  username: string;
  email?: string;
  inviteCode?: string;
  generations: number;
  creditsUsed: number;
  totalCredits: number;
  usedCredits: number;
  remainingCredits: number;
  creditBalances?: CreditBalances;
  apiKeyId?: string;
  keyName?: string;
  quotaSource?: 'key' | 'account';
  ownerUserId?: string;
  ownerUsername?: string;
  lastGeneratedAt: string;
  usageTrend?: number[];
}

export type CreditRecordType = 'redeem' | 'recharge' | 'invite_recharge' | 'deduct';

export interface InviteRedemptionRecord {
  code: string;
  credits: number;
  redeemedAt: string;
  createdAt: string;
  /** redeem=邀请码兑换；recharge=管理员充值；invite_recharge=邀请码充值；deduct=管理员扣除 */
  type?: CreditRecordType;
  detail?: string;
}

export interface CreditSummary {
  totalCredits: number;
  usedCredits: number;
  remainingCredits: number;
  creditBalances?: CreditBalances;
}

export interface PromoCouponInfo {
  couponId: string;
  discountPercent: number;
  issuedAt: string;
  expiresAt: string;
  nextEligibleAt: string;
  purchaseUrl: string;
  redemptionCode: string;
  active: boolean;
  shouldPopup: boolean;
}

export interface InviteCodeInfo {
  code: string;
  credits: number;
  apiCredits?: Array<{
    poolId: string;
    name: string;
    totalCredits: number;
    remainingCredits: number;
  }>;
  createdBy: string;
  createdAt: string;
  redeemedBy: string;
  redeemedAt: string;
  redeemedUsername?: string;
  consumedAfterRedeem?: number;
}

export interface PaginationInfo {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface AdminDashboardStats {
  todayRecordCount: number;
  todayCreditsUsed: number;
  inviteUsageRate: number;
  lowCreditUserCount: number;
  userCount: number;
  inviteCodeCount: number;
  recordCount: number;
  usedInviteCodeCount: number;
}

export interface AdminGenerationRankingEntry {
  userId: string;
  username: string;
  generationCount: number;
  creditsUsed: number;
}

export interface AdminGenerationRanking {
  today: AdminGenerationRankingEntry[];
}

export interface ProviderMetricRow {
  modelId: string;
  provider: string;
  configuration: string;
  callCount: number;
  successCount: number;
  failureCount: number;
  averageResponseMs: number;
  totalResponseMs: number;
}

export interface ProviderRiskRecord {
  traceId: string;
  modelId: string;
  configuration: string;
  createdAt: string;
  updatedAt: string;
  junliaiStatus: 'not_called' | 'success' | 'explicit_failure' | 'uncertain';
  junliaiDurationMs: number;
  visionaryStatus: 'not_called' | 'success' | 'failure';
  visionaryDurationMs: number;
  riskLevel: 'normal' | 'review' | 'suspected_duplicate';
  riskReason: string;
}

export type ProviderResolution = '1K' | '2K' | '4K';
export type Image2ProviderId = 'junliai-economy' | 'junliai-cf' | 'junliai-gpt-image-25' | 'junliai-firefly' | 'schat-gpt-image-2' | 'visionary' | 'uselg';
export type BananaProviderId = 'flux' | 'flux-flash' | 'visionary' | 'junliai' | 'junliai-nano-banana-2' | 'schat-nano-banana-2';
export type GrokImageProviderId = 'junliai-grok';
export type GptImage25ProviderId = 'junliai-economy' | 'junliai-cf' | 'junliai-gpt-image-25' | 'junliai-firefly' | 'uselg-flare' | 'uselg-sunburst';
export type GptImage26ProviderId = 'junliai-economy' | 'junliai-cf' | 'junliai-firefly';

export interface ProviderChannel<T extends string = string> {
  id: T;
  enabled: boolean;
}

export interface ProviderRoutingConfig {
  image2Routes: Record<ProviderResolution, Array<ProviderChannel<Image2ProviderId>>>;
  bananaRoutes: Record<ProviderResolution, Array<ProviderChannel<BananaProviderId>>>;
  grokImageRoutes: Record<ProviderResolution, Array<ProviderChannel<GrokImageProviderId>>>;
  flareRoutes: Record<ProviderResolution, Array<ProviderChannel<GptImage25ProviderId>>>;
  sunburstRoutes: Record<ProviderResolution, Array<ProviderChannel<GptImage25ProviderId>>>;
  flare26Routes: Record<ProviderResolution, Array<ProviderChannel<GptImage26ProviderId>>>;
  sunburst26Routes: Record<ProviderResolution, Array<ProviderChannel<GptImage26ProviderId>>>;
}

export interface AdminRecordsStats {
  todayCreditsUsed: number;
  todayRecordCount: number;
  totalCreditsUsed: number;
  mostUsedModel: string;
  mostActiveHour: string;
}

export interface PublicApiKeyInfo {
  id: string;
  name: string;
  keyPreview: string;
  plainKey: string;
  copyable: boolean;
  totalCredits: number;
  usedCredits: number;
  remainingCredits: number;
  createdAt: string;
  createdBy: string;
  revokedAt: string;
  billingMode: 'legacy' | 'account';
  quotaSource: 'key' | 'account';
  ownerUserId: string;
  ownerUsername: string;
}

export interface UserApiKeyInfo {
  id: string;
  name: string;
  keyPreview: string;
  createdAt: string;
  pausedAt: string;
  revokedAt: string;
  lastUsedAt: string;
  status: 'active' | 'paused' | 'revoked';
}

export interface ReferenceUploadInput {
  name: string;
  mimeType: string;
  data: string;
}

const TOKEN_KEY = 'visionary_local_token';
const USER_KEY = 'visionary_local_user';
const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/+$/, '');

function toApiUrl(path: string) {
  if (!API_BASE_URL) return path;
  if (/^https?:\/\//i.test(path)) return path;
  return `${API_BASE_URL}${path.startsWith('/') ? path : `/${path}`}`;
}

export function resolveAssetUrl(path: string) {
  if (!path) return path;
  if (/^(https?:)?\/\//i.test(path) || path.startsWith('data:')) return path;
  if (!API_BASE_URL) return path;
  return `${API_BASE_URL}${path.startsWith('/') ? path : `/${path}`}`;
}

function normalizeGeneratedImage(image: GeneratedImagePayload): GeneratedImagePayload {
  return {
    ...image,
    imagePath: resolveAssetUrl(image.imagePath),
    thumbnailPath: image.thumbnailPath ? resolveAssetUrl(image.thumbnailPath) : undefined,
    referenceImages: image.referenceImages.map(resolveAssetUrl),
  };
}

function normalizeSavedImage(image: SavedImage): SavedImage {
  return {
    ...image,
    imageUrl: resolveAssetUrl(image.imageUrl),
    thumbnailUrl: image.thumbnailUrl ? resolveAssetUrl(image.thumbnailUrl) : undefined,
    referenceImages: image.referenceImages.map(resolveAssetUrl),
  };
}

function normalizeGenerationRecord(record: GenerationRecord): GenerationRecord {
  return {
    ...record,
    imageUrl: resolveAssetUrl(record.imageUrl),
    thumbnailUrl: record.thumbnailUrl ? resolveAssetUrl(record.thumbnailUrl) : undefined,
    referenceImages: record.referenceImages.map(resolveAssetUrl),
  };
}

function getToken() {
  return localStorage.getItem(TOKEN_KEY);
}

function fileExtensionForDownload(source: string, mimeType: string) {
  const mimeExtensions: Record<string, string> = {
    'image/gif': 'gif',
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/svg+xml': 'svg',
    'image/webp': 'webp',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
  };
  const normalizedMimeType = mimeType.split(';')[0].trim().toLowerCase();
  if (mimeExtensions[normalizedMimeType]) return mimeExtensions[normalizedMimeType];

  try {
    const pathname = new URL(source, window.location.href).pathname;
    const extension = pathname.match(/\.([a-zA-Z0-9]{2,5})$/)?.[1]?.toLowerCase();
    if (extension) return extension === 'jpeg' ? 'jpg' : extension;
  } catch {
    // Use PNG when the source does not expose a usable file extension.
  }
  return 'png';
}

function dataURLToBlob(dataURL: string): Blob {
  const commaIndex = dataURL.indexOf(',');
  if (commaIndex < 0) throw new Error('Invalid data URL');
  const header = dataURL.slice(0, commaIndex);
  const mimeMatch = header.match(/:(.+?)(;|$)/);
  const mimeType = mimeMatch ? mimeMatch[1] : 'image/png';
  const base64 = dataURL.slice(commaIndex + 1);
  const binary = atob(base64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = DOWNLOAD_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
}

const DOWNLOAD_TIMEOUT_MS = 60_000;

async function downloadViaServer(source: string): Promise<Blob> {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  const token = getToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const response = await fetchWithTimeout(toApiUrl('/api/user/assets/download'), {
    method: 'POST',
    headers,
    body: JSON.stringify({ source }),
  });

  if (!response.ok) {
    const responseText = await response.text().catch(() => '');
    console.error('[downloadAsset] 服务端下载失败 status:', response.status, 'response:', responseText);
    throw new Error(getApiErrorMessage(parseJsonPayload(responseText), responseText) || '下载失败');
  }

  return response.blob();
}

async function fetchDirectBlob(source: string): Promise<Blob> {
  // force-cache：图片展示时已按 immutable 缓存进浏览器，命中则近乎即时
  const response = await fetchWithTimeout(source, { cache: 'force-cache' });
  if (!response.ok) {
    throw new Error(`直接下载失败 (${response.status})`);
  }
  return response.blob();
}

// 直连拉取，失败时回退服务器中转（用于需要拿到 Blob 的场景，或未登录时的兜底下载）
async function fetchDirectBlobWithFallback(source: string): Promise<Blob> {
  try {
    return await fetchDirectBlob(source);
  } catch (directError) {
    if (directError instanceof Error && directError.name === 'AbortError') {
      throw new Error('下载超时，图片较大或网络较慢，请重试');
    }
    console.warn('[downloadAsset] 直连下载失败，尝试服务器中转:', directError);
    try {
      return await downloadViaServer(source);
    } catch (serverError) {
      console.error('[downloadAsset] 服务器中转也失败:', serverError);
      throw new Error('下载失败：图片资源无法访问，请稍后重试');
    }
  }
}

function triggerBlobDownload(source: string, blob: Blob, suggestedName: string, extensionOverride?: string): void {
  const extension = extensionOverride || fileExtensionForDownload(source, blob.type);
  const baseName = suggestedName.replace(/\.[a-zA-Z0-9]{2,5}$/, '').replace(/[^a-zA-Z0-9_-]+/g, '-');
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = `${baseName || 'pixory-image'}.${extension}`;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  // 延迟移除，避免浏览器在下载触发前就清理了元素
  window.setTimeout(() => {
    link.remove();
    URL.revokeObjectURL(objectUrl);
  }, 100);
}

// 下载错误回调注册（供 UI 层接收「浏览器原生下载」的失败信息）
const downloadErrorHandlers = new Set<(message: string) => void>();
let downloadMessageListenerAttached = false;

function ensureDownloadMessageListener() {
  if (downloadMessageListenerAttached || typeof window === 'undefined') return;
  downloadMessageListenerAttached = true;
  window.addEventListener('message', (event) => {
    const data = event.data as { type?: string; message?: string } | null;
    if (data && typeof data === 'object' && data.type === 'pixory-download-error' && typeof data.message === 'string') {
      downloadErrorHandlers.forEach((handler) => handler(data.message as string));
    }
  });
}

export function onDownloadError(handler: (message: string) => void): () => void {
  ensureDownloadMessageListener();
  downloadErrorHandlers.add(handler);
  return () => {
    downloadErrorHandlers.delete(handler);
  };
}

// 浏览器原生下载：<form> 提交（token 放 body，不暴露到地址栏 / 访问日志），
// 服务端以 Content-Disposition: attachment 流式返回，浏览器自带进度条、按块写盘。
function nativeFormDownload(source: string, suggestedName: string): void {
  const token = getToken();
  if (!token) throw new Error('登录已失效，请重新登录后再下载');

  const baseName = suggestedName.replace(/\.[a-zA-Z0-9]{2,5}$/, '').replace(/[^a-zA-Z0-9_-]+/g, '-') || 'pixory-image';

  const form = document.createElement('form');
  form.method = 'POST';
  form.action = toApiUrl('/api/user/assets/download');
  form.style.display = 'none';

  const appendField = (name: string, value: string) => {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    input.value = value;
    form.appendChild(input);
  };
  appendField('token', token);
  appendField('source', source);
  appendField('suggestedName', baseName);
  appendField('viaForm', '1');

  const iframe = document.createElement('iframe');
  iframe.name = `pixory-download-${Date.now()}`;
  iframe.style.display = 'none';
  document.body.appendChild(iframe);
  form.target = iframe.name;

  document.body.appendChild(form);
  form.submit();

  window.setTimeout(() => {
    form.remove();
    iframe.remove();
  }, 60_000);
}

// 原生下载没有「完成」回调，留一个短暂窗口让按钮的 loading 圆环可见，
// 之后由浏览器下载进度条接管反馈。
function downloadHandoffDelay(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, 1200));
}

export async function downloadAsset(
  source: string,
  suggestedName = 'pixory-image',
  options: { save?: boolean } = {},
): Promise<Blob> {
  if (!source) throw new Error('下载地址无效');

  const { save = true } = options;

  // data URL 已是本地字节，直接同步转 Blob，避免 fetch 的异步导致浏览器拦截下载
  if (source.startsWith('data:')) {
    const blob = dataURLToBlob(source);
    if (!save) return blob;
    triggerBlobDownload(source, blob, suggestedName);
    return blob;
  }

  // 需要拿到 Blob 的场景（如编辑/去背景）：保持 fetch 拉取，不触发浏览器保存
  if (!save) {
    return fetchDirectBlobWithFallback(source);
  }

  // 保存到本地：登录用户走浏览器原生流式下载（进度条 + 流式写盘，大图体感更快）；
  // 未登录用户无 token，回退到直连拉取后保存
  if (getToken()) {
    ensureDownloadMessageListener();
    nativeFormDownload(source, suggestedName);
    await downloadHandoffDelay();
    return new Blob();
  }

  const blob = await fetchDirectBlobWithFallback(source);
  triggerBlobDownload(source, blob, suggestedName);
  return blob;
}

// 打包 N 张图比单图慢得多，不能沿用单图的 60s 超时
const ARCHIVE_TIMEOUT_MS = 180_000;

// 由服务端把多张图片合成一个 zip 再落盘，避免逐张触发 N 次浏览器下载
export async function downloadArchiveAsZip(
  sources: string[],
  names: string[],
  mode: 'original' | 'compressed',
  suggestedName: string,
): Promise<Blob> {
  if (sources.length === 0) throw new Error('没有可打包的图片');

  const headers = new Headers({ 'Content-Type': 'application/json' });
  const token = getToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);

  const response = await fetchWithTimeout(
    toApiUrl('/api/user/assets/download-zip'),
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ sources, names, mode, suggestedName }),
    },
    ARCHIVE_TIMEOUT_MS,
  );

  if (!response.ok) {
    const responseText = await response.text().catch(() => '');
    console.error('[downloadArchiveAsZip] 打包失败 status:', response.status, 'response:', responseText);
    throw new Error(getApiErrorMessage(parseJsonPayload(responseText), responseText) || '打包下载失败');
  }

  const blob = await response.blob();
  triggerBlobDownload('', blob, suggestedName, 'zip');
  return blob;
}

function setSession(token: string, user: UserInfo) {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}

export function getStoredUser() {
  const raw = localStorage.getItem(USER_KEY);
  if (!raw) return null;

  try {
    return JSON.parse(raw) as UserInfo;
  } catch {
    return null;
  }
}

export function clearSession() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
}

export interface ChatConversation {
  id: string;
  title: string;
  model: string;
  messages: ChatMessage[];
  createdAt: string;
  updatedAt: string;
}

export interface ChatModel {
  id: string;
  name: string;
  description: string;
}

export interface ChatMemoryItem {
  id: string;
  content: string;
  createdAt: string;
}

export interface ChatMemory {
  enabled: boolean;
  items: ChatMemoryItem[];
}

function parseJsonPayload<T>(text: string): T | { error?: unknown; message?: unknown; detail?: unknown; failure_reason?: unknown } | null {
  if (!text) return null;
  try {
    return JSON.parse(text) as T | { error?: unknown; message?: unknown; detail?: unknown; failure_reason?: unknown };
  } catch {
    return null;
  }
}

function stringifyApiError(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (!value || typeof value !== 'object') return '';

  const record = value as Record<string, unknown>;
  return (
    stringifyApiError(record.message) ||
    stringifyApiError(record.error) ||
    stringifyApiError(record.detail) ||
    stringifyApiError(record.failure_reason)
  );
}

function stripHtml(value: string) {
  return value
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeHttpErrorText(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return '';

  const titleMatch = trimmed.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const headingMatch = trimmed.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const normalized = stripHtml(titleMatch?.[1] || headingMatch?.[1] || trimmed);
  const lower = normalized.toLowerCase();

  if (lower.includes('504 gateway time-out') || lower.includes('504 gateway timeout')) {
    return '服务响应超时，请稍后重试。';
  }
  if (lower.includes('502 bad gateway')) {
    return '服务网关异常，请稍后重试。';
  }
  if (lower.includes('503 service unavailable')) {
    return '服务正在维护中，请稍后重试。';
  }
  if (/<\/?[a-z][\s\S]*>/i.test(trimmed)) {
    return normalized || '服务接口返回异常，请稍后重试。';
  }

  return normalized;
}

function getApiErrorMessage(payload: unknown, responseText: string) {
  const fromPayload = stringifyApiError(payload);
  if (fromPayload) return normalizeHttpErrorText(fromPayload);

  const trimmedText = normalizeHttpErrorText(responseText);
  if (trimmedText) return trimmedText;

  return '服务接口返回异常';
}

function getApiErrorCode(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '';
  const code = (payload as Record<string, unknown>).code;
  return typeof code === 'string' ? code : '';
}

// 网关 HTML 错误页（部署/维护窗口由反向代理返回 502/503/504 的 HTML 页面）会被上层静默重试一次，
  // 不再当作业务/图像服务错误向用户展示，从而避免「其实后台没报错、用户却看到图像服务不可用」的误报。
  const GATEWAY_RETRY_MARKER = '__gateway_retry_marker__';

  function looksLikeGatewayErrorPage(responseText: string): boolean {
    if (!/<\/?html/i.test(responseText)) return false;
    const lower = (responseText || '').toLowerCase();
    return /\b(502|503|504)\b|bad gateway|gateway time-?out|service unavailable/.test(lower);
  }

  // 浏览器 fetch 的瞬时网络失败（连不上/中途断连）统一抛 TypeError: Failed to fetch 等；
  // 这些属于瞬时抖动，重试一次大概率自愈，不该直接甩英文报错给客户。
  const NETWORK_RETRY_MARKER = '__network_retry_marker__';

  function isTransientNetworkError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const message = error instanceof Error ? error.message : String(error);
    const lower = message.toLowerCase();
    return lower.includes('failed to fetch')
      || lower.includes('networkerror')
      || lower.includes('load failed')
      || lower.includes('network error')
      || lower.includes('network request failed')
      || lower.includes('fetch failed');
  }

  async function requestOnce<T>(input: string, init: RequestInit = {}, auth = false, timeoutMs = 30_000): Promise<T> {
    const headers = new Headers(init.headers || {});
    headers.set('Content-Type', 'application/json');

    if (auth) {
      const token = getToken();
      if (token) {
        headers.set('Authorization', `Bearer ${token}`);
      }
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const externalSignal = init.signal;
    const abortFromCaller = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', abortFromCaller, { once: true });
    }

    let response: Response;
    let responseText: string;
    try {
      response = await fetch(toApiUrl(input), {
        ...init,
        headers,
        signal: controller.signal,
      });
      responseText = await response.text();
    } catch (error) {
      if (controller.signal.aborted && !externalSignal?.aborted) {
        throw new Error('请求超时，请稍后重试');
      }
      if (isTransientNetworkError(error)) {
        throw new Error(NETWORK_RETRY_MARKER);
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      externalSignal?.removeEventListener('abort', abortFromCaller);
    }

    const payload = parseJsonPayload<T>(responseText);

    if (!response.ok) {
      if (looksLikeGatewayErrorPage(responseText)) {
        throw new Error(GATEWAY_RETRY_MARKER);
      }
      const errorCode = getApiErrorCode(payload);
      if (auth && response.status === 401 && ['AUTH_TOKEN_INVALID', 'AUTH_SESSION_REPLACED'].includes(errorCode)) {
        clearSession();
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('pixory:session-expired'));
        }
      }
      throw new Error(getApiErrorMessage(payload, responseText));
    }

    return payload as T;
  }

  const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  // 网关 503/502/504 及浏览器瞬时网络失败（Failed to fetch）属于瞬态，静默重试一次后自愈；
  // 仍失败才抛错误，其中网络失败会转成客户看得懂的中文提示。
  async function request<T>(input: string, init: RequestInit = {}, auth = false, timeoutMs = 30_000): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await requestOnce(input, init, auth, timeoutMs);
      } catch (error) {
        const marker = error instanceof Error
          && (error.message === GATEWAY_RETRY_MARKER || error.message === NETWORK_RETRY_MARKER)
          ? error.message
          : '';
        if (attempt === 0 && marker) {
          await delay(1500);
          continue;
        }
        if (marker === NETWORK_RETRY_MARKER) {
          throw new Error('网络连接中断，请稍后重试');
        }
        throw error;
      }
    }
  }

export async function fetchHealth() {
  return request<{ ok: boolean; userStorage: string }>('/api/health');
}

export async function fetchNotifications() {
  return request<NotificationPayload>('/api/notifications', {}, true);
}

export async function markNotificationRead(id: string) {
  return request<{ ok: boolean }>(`/api/notifications/${encodeURIComponent(id)}/read`, { method: 'POST', body: '{}' }, true);
}

export async function markNotificationPopupShown(id: string) {
  return request<{ ok: boolean }>(`/api/notifications/${encodeURIComponent(id)}/popup-shown`, { method: 'POST', body: '{}' }, true);
}

export async function markAllNotificationsRead() {
  return request<{ ok: boolean }>('/api/notifications/read-all', { method: 'POST', body: '{}' }, true);
}

export async function fetchAdminNotifications() {
  return request<{ notifications: SiteNotification[] }>('/api/admin/notifications', {}, true);
}

export async function createAdminNotification(input: {
  content: string;
}) {
  return request<{ notification: SiteNotification }>('/api/admin/notifications', {
    method: 'POST',
    body: JSON.stringify(input),
  }, true);
}

export async function updateAdminNotification(id: string, input: {
  content: string;
}) {
  return request<{ notification: SiteNotification }>(`/api/admin/notifications/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(input),
  }, true);
}

export async function publishAdminNotification(id: string) {
  return request<{ notification: SiteNotification }>(`/api/admin/notifications/${encodeURIComponent(id)}/publish`, { method: 'POST', body: '{}' }, true);
}

export async function archiveAdminNotification(id: string) {
  return request<{ notification: SiteNotification }>(`/api/admin/notifications/${encodeURIComponent(id)}/archive`, { method: 'POST', body: '{}' }, true);
}

export async function deleteAdminNotification(id: string) {
  return request<{ ok: boolean }>(`/api/admin/notifications/${encodeURIComponent(id)}`, { method: 'DELETE' }, true);
}

export async function fetchChatConversations() {
  return request<{ conversations: ChatConversation[]; models: ChatModel[] }>('/api/chat/conversations', {}, true);
}

export async function createChatConversation() {
  return request<{ conversation: ChatConversation }>('/api/chat/conversations', { method: 'POST', body: '{}' }, true);
}

export async function deleteChatConversation(id: string) {
  return request<{ ok: boolean }>(`/api/chat/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }, true);
}

export async function sendChatMessage(id: string, payload: { content: string; model: string }) {
  return request<{ conversation: ChatConversation; creditsUsed: number; creditsRemaining: number }>(
    `/api/chat/conversations/${encodeURIComponent(id)}/messages`,
    { method: 'POST', body: JSON.stringify(payload) },
    true,
    120_000,
  );
}

export async function fetchChatMemory() {
  return request<{ memory: ChatMemory }>('/api/chat/memory', {}, true);
}

export async function setChatMemoryEnabled(enabled: boolean) {
  return request<{ memory: ChatMemory }>('/api/chat/memory', { method: 'PUT', body: JSON.stringify({ enabled }) }, true);
}

export async function addChatMemory(content: string) {
  return request<{ memory: ChatMemory }>('/api/chat/memory/items', { method: 'POST', body: JSON.stringify({ content }) }, true);
}

export async function deleteChatMemory(id: string) {
  return request<{ memory: ChatMemory }>(`/api/chat/memory/items/${encodeURIComponent(id)}`, { method: 'DELETE' }, true);
}

export async function claimInvitePopup() {
  return request<{ shouldShow: boolean }>('/api/ui/invite-popup/claim', { method: 'POST' });
}

export async function fetchMe() {
  const result = await request<{ user: UserInfo }>('/api/auth/me', {}, true);
  setSession(getToken() || '', result.user);
  return result.user;
}

export interface TeamMemberInfo {
  userId: string;
  username: string;
  email: string;
  addedAt: string;
  generalCredits: number;
}

export interface TeamOverview {
  owner: {
    userId: string;
    username: string;
    generalCredits: number;
    creditBalances: CreditBalances;
  };
  members: TeamMemberInfo[];
  transferredCredits?: number;
}

export async function fetchTeamOverview() {
  return request<TeamOverview>('/api/team', {}, true);
}

export async function addTeamMember(identifier: string) {
  return request<TeamOverview>('/api/team/members', {
    method: 'POST',
    body: JSON.stringify({ identifier }),
  }, true);
}

export async function removeTeamMember(memberUserId: string) {
  return request<TeamOverview>(`/api/team/members/${encodeURIComponent(memberUserId)}`, {
    method: 'DELETE',
  }, true);
}

export async function transferTeamCredits(memberUserId: string, credits: number) {
  return request<TeamOverview>('/api/team/transfer', {
    method: 'POST',
    body: JSON.stringify({ memberUserId, credits }),
  }, true);
}

export async function fetchPromoCoupon() {
  return request<{ coupon: PromoCouponInfo }>('/api/user/promo-coupon', {}, true);
}

export async function acknowledgePromoCoupon() {
  return request<{ coupon: PromoCouponInfo }>(
    '/api/user/promo-coupon/ack',
    {
      method: 'POST',
    },
    true,
  );
}

export async function claimPromoCoupon() {
  return request<{ coupon: PromoCouponInfo }>(
    '/api/user/promo-coupon/claim',
    {
      method: 'POST',
    },
    true,
  );
}

export async function register(payload: { username: string; password: string; email?: string }) {
  const result = await request<{ token: string; user: UserInfo }>(
    '/api/auth/register',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    false,
  );

  setSession(result.token, result.user);
  return result.user;
}

export async function login(payload: { username: string; password: string }) {
  const result = await request<{ token: string; user: UserInfo }>(
    '/api/auth/login',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    false,
  );

  setSession(result.token, result.user);
  return result.user;
}

export async function loginWithInvite(payload: { code: string }) {
  const result = await request<{ token: string; user: UserInfo }>(
    '/api/auth/invite',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    false,
  );

  setSession(result.token, result.user);
  return result.user;
}

export async function redeemInviteCode(payload: { code: string }) {
  return request<{ redeemedCredits: number; user: UserInfo }>(
    '/api/user/redeem-invite',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    true,
  );
}

export async function fetchModels() {
  return request<{
    models: ModelInfo[];
    gptImagePricing: GptImagePricing;
    modelCreditPricing: ModelCreditPricing;
    providerRouting: ProviderRoutingConfig;
  }>('/api/models', {}, true);
}

// 公开定价接口：不需要登录，供 API 文档页对访客展示与后台一致的价格。
export async function fetchPublicModelCreditPricing() {
  return request<{ modelCreditPricing: ModelCreditPricing }>('/api/public/pricing', {}, false);
}

export async function generateImage(payload: {
  prompt: string;
  model: string;
  dimensions: string;
  imageSize?: string;
  quality?: string;
  optimizeChineseText?: boolean;
  billAiEnhancement?: boolean;
  background?: string;
  task?: string;
  mask?: string;
  reference_images: ReferenceUploadInput[];
}) {
  const result = await request<{ image: GeneratedImagePayload }>(
    '/api/generate',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    true,
  );
  return { image: normalizeGeneratedImage(result.image) };
}

export async function startGenerateImageJob(payload: {
  submissionId?: string;
  prompt: string;
  model: string;
  dimensions: string;
  imageSize?: string;
  quality?: string;
  optimizeChineseText?: boolean;
  billAiEnhancement?: boolean;
  deai?: boolean;
  background?: string;
  task?: string;
  mask?: string;
  reference_images: ReferenceUploadInput[];
}) {
  const result = await request<{ job: GenerationJobInfo }>(
    '/api/generate/jobs',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    true,
    10 * 60_000,
  );
  return {
    job: {
      ...result.job,
      image: result.job.image ? normalizeGeneratedImage(result.job.image) : undefined,
    },
  };
}

export async function fetchGenerateImageJob(jobId: string) {
  const result = await request<{ job: GenerationJobInfo }>(`/api/generate/jobs/${encodeURIComponent(jobId)}`, {}, true);
  return {
    job: {
      ...result.job,
      image: result.job.image ? normalizeGeneratedImage(result.job.image) : undefined,
    },
  };
}

function normalizeGeneratedVideo(video: GeneratedVideoPayload): GeneratedVideoPayload {
  return {
    ...video,
    videoPath: resolveAssetUrl(video.videoPath),
    referenceImages: video.referenceImages.map(resolveAssetUrl),
  };
}

export async function startGenerateVideoJob(payload: {
  submissionId?: string;
  model_id?: string;
  prompt: string;
  resolution: string;
  aspect?: string;
  seconds?: number;
  reference_images: ReferenceUploadInput[];
  reference_videos?: ReferenceUploadInput[];
  reference_audios?: ReferenceUploadInput[];
}) {
  const result = await request<{ job: VideoGenerationJobInfo }>(
    '/api/video/jobs',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    true,
    10 * 60_000,
  );
  return {
    job: {
      ...result.job,
      video: result.job.video ? normalizeGeneratedVideo(result.job.video) : undefined,
    },
  };
}

export async function fetchGenerateVideoJob(jobId: string) {
  const result = await request<{ job: VideoGenerationJobInfo }>(`/api/video/jobs/${encodeURIComponent(jobId)}`, {}, true);
  return {
    job: {
      ...result.job,
      video: result.job.video ? normalizeGeneratedVideo(result.job.video) : undefined,
    },
  };
}

export async function fetchUserImages(category?: ImageCategory) {
  const query = category ? `?category=${category}` : '';
  const result = await request<{ images: SavedImage[] }>(`/api/user/images${query}`, {}, true);
  return { images: result.images.map(normalizeSavedImage) };
}

export async function fetchUserHistory() {
  const result = await request<{ history: GenerationRecord[] }>('/api/user/history', {}, true);
  return { history: result.history.map(normalizeGenerationRecord) };
}

export interface CanvasInfo {
  id: string;
  name: string;
  data: unknown;
  createdAt: string;
  updatedAt: string;
}

export async function fetchCanvases() {
  return request<{ canvases: CanvasInfo[] }>('/api/canvases', {}, true);
}

export async function createCanvas(name: string) {
  return request<{ canvas: CanvasInfo | null }>('/api/canvases', { method: 'POST', body: JSON.stringify({ name }) }, true);
}

export async function fetchCanvas(id: string) {
  return request<{ canvas: CanvasInfo }>(`/api/canvases/${encodeURIComponent(id)}`, {}, true);
}

export async function updateCanvas(id: string, patch: { name?: string; data?: unknown }) {
  return request<{ canvas: CanvasInfo | null }>(`/api/canvases/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(patch) }, true);
}

export async function deleteCanvas(id: string) {
  return request<{ ok: boolean }>(`/api/canvases/${encodeURIComponent(id)}`, { method: 'DELETE' }, true);
}

export interface PromptTemplateInfo {
  id: string;
  name: string;
  prompt: string;
  createdAt: string;
}

export async function fetchPromptTemplates() {
  return request<{ templates: PromptTemplateInfo[] }>('/api/prompt-templates', {}, true);
}

export async function createPromptTemplate(input: { name: string; prompt: string }) {
  return request<{ template: PromptTemplateInfo | null }>('/api/prompt-templates', { method: 'POST', body: JSON.stringify(input) }, true);
}

export async function deletePromptTemplate(id: string) {
  return request<{ ok: boolean }>(`/api/prompt-templates/${encodeURIComponent(id)}`, { method: 'DELETE' }, true);
}

export async function fetchAdminOverview(params: {
  recordsPage?: number;
  recordsPageSize?: number;
  inviteCodesPage?: number;
  inviteCodesPageSize?: number;
} = {}) {
  const query = new URLSearchParams();
  if (params.recordsPage) query.set('recordsPage', String(params.recordsPage));
  if (params.recordsPageSize) query.set('recordsPageSize', String(params.recordsPageSize));
  if (params.inviteCodesPage) query.set('inviteCodesPage', String(params.inviteCodesPage));
  if (params.inviteCodesPageSize) query.set('inviteCodesPageSize', String(params.inviteCodesPageSize));
  const suffix = query.toString() ? `?${query.toString()}` : '';

  const result = await request<{
    users: AdminUserSummary[];
    records: GenerationRecord[];
    recordsPage: PaginationInfo;
    inviteCodes: InviteCodeInfo[];
    inviteCodesPage: PaginationInfo;
    adminCredits: CreditSummary;
  }>(`/api/admin/overview${suffix}`, {}, true);
  return {
    ...result,
    records: result.records.map(normalizeGenerationRecord),
  };
}

function appendOptionalParam(query: URLSearchParams, key: string, value: unknown) {
  if (value === undefined || value === null || value === '') return;
  query.set(key, String(value));
}

export async function fetchAdminDashboardSummary() {
  return request<{
    stats: AdminDashboardStats;
    adminCredits: CreditSummary;
  }>('/api/admin/dashboard-summary', {}, true);
}

export async function fetchAdminProviderHealth() {
  return request<{
    providerMetrics: ProviderMetricRow[];
    providerRisks: ProviderRiskRecord[];
  }>('/api/admin/provider-health', {}, true);
}

export async function fetchAdminGenerationRanking() {
  return request<AdminGenerationRanking>('/api/admin/generation-ranking', {}, true);
}

export async function updateAdminProviderRouting(patch: Partial<ProviderRoutingConfig>) {
  return request<{ providerRouting: ProviderRoutingConfig }>(
    '/api/admin/provider-routing',
    {
      method: 'PUT',
      body: JSON.stringify(patch),
    },
    true,
  );
}

export async function fetchAdminModelCreditPricing() {
  return request<{ modelCreditPricing: ModelCreditPricing }>('/api/admin/model-credit-pricing', {}, true);
}

export async function updateAdminModelCreditPricing(pricing: ModelCreditPricing) {
  return request<{ modelCreditPricing: ModelCreditPricing }>(
    '/api/admin/model-credit-pricing',
    {
      method: 'PUT',
      body: JSON.stringify(pricing),
    },
    true,
  );
}

export interface AdminAutomationOperation {
  id: string;
  kind: 'commit' | 'deploy';
  status: 'running' | 'succeeded' | 'failed';
  output: string;
  startedAt: string;
  finishedAt?: string;
  error?: string;
}

export async function fetchAdminAutomationStatus() {
  return request<{ operation: AdminAutomationOperation | null; running: boolean; pendingFiles: string[] }>(
    '/api/admin/automation/status', {}, true,
  );
}

export async function startAdminCommit(message?: string) {
  return request<{ operation: AdminAutomationOperation }>(
    '/api/admin/automation/commit',
    { method: 'POST', body: JSON.stringify({ message }) },
    true,
  );
}

export async function startAdminDeploy(message?: string) {
  return request<{ operation: AdminAutomationOperation }>(
    '/api/admin/automation/deploy',
    { method: 'POST', body: JSON.stringify({ message }) },
    true,
  );
}

export async function fetchAdminInviteCodes(params: {
  page?: number;
  pageSize?: number;
  status?: string;
  sort?: string;
  search?: string;
} = {}) {
  const query = new URLSearchParams();
  appendOptionalParam(query, 'page', params.page);
  appendOptionalParam(query, 'pageSize', params.pageSize);
  appendOptionalParam(query, 'status', params.status);
  appendOptionalParam(query, 'sort', params.sort);
  appendOptionalParam(query, 'search', params.search);
  const suffix = query.toString() ? `?${query.toString()}` : '';

  return request<{
    inviteCodes: InviteCodeInfo[];
    inviteCodesPage: PaginationInfo;
    adminCredits: CreditSummary;
  }>(`/api/admin/invite-codes${suffix}`, {}, true);
}

export async function fetchAdminUsers(params: {
  page?: number;
  pageSize?: number;
  search?: string;
  sort?: string;
} = {}) {
  const query = new URLSearchParams();
  appendOptionalParam(query, 'page', params.page);
  appendOptionalParam(query, 'pageSize', params.pageSize);
  appendOptionalParam(query, 'search', params.search);
  appendOptionalParam(query, 'sort', params.sort);
  const suffix = query.toString() ? `?${query.toString()}` : '';

  return request<{
    users: AdminUserSummary[];
    usersPage: PaginationInfo;
  }>(`/api/admin/users${suffix}`, {}, true);
}

export async function fetchAdminUserInviteRedemptions(userId: string) {
  return request<{ redemptions: InviteRedemptionRecord[] }>(
    `/api/admin/users/${encodeURIComponent(userId)}/invite-redemptions`,
    {},
    true,
  );
}

export async function rechargeAdminUserCredits(userId: string, credits: CreditBalances) {
  return request<{
    credits: CreditSummary;
    adminCredits: CreditSummary;
    rechargedCredits: number;
    rechargedByType: CreditBalances;
  }>(
    `/api/admin/users/${encodeURIComponent(userId)}/recharge`,
    {
      method: 'POST',
      body: JSON.stringify({
        gptCredits: credits.gpt,
        bananaCredits: credits.banana,
        generalCredits: credits.general,
      }),
    },
    true,
  );
}

export async function deductAdminUserCredits(userId: string, credits: number) {
  return request<{
    credits: CreditSummary;
    adminCredits: CreditSummary;
    deductedCredits: number;
  }>(
    `/api/admin/users/${encodeURIComponent(userId)}/deduct`,
    {
      method: 'POST',
      body: JSON.stringify({ credits }),
    },
    true,
  );
}

export async function deleteAdminUser(userId: string) {
  return request<{
    ok: true;
    returnedCredits: number;
    deletedInviteCodes: string[];
    adminCredits: CreditSummary;
  }>(
    `/api/admin/users/${encodeURIComponent(userId)}`,
    { method: 'DELETE' },
    true,
  );
}

export async function resetAdminUserPassword(userId: string) {
  return request<{ ok: true; username: string }>(
    `/api/admin/users/${encodeURIComponent(userId)}/reset-password`,
    { method: 'POST' },
    true,
  );
}

export async function fetchAdminRecords(params: {
  page?: number;
  pageSize?: number;
  search?: string;
  model?: string;
  resolution?: string;
  range?: string;
  status?: string;
} = {}) {
  const query = new URLSearchParams();
  appendOptionalParam(query, 'page', params.page);
  appendOptionalParam(query, 'pageSize', params.pageSize);
  appendOptionalParam(query, 'search', params.search);
  appendOptionalParam(query, 'model', params.model);
  appendOptionalParam(query, 'resolution', params.resolution);
  appendOptionalParam(query, 'range', params.range);
  appendOptionalParam(query, 'status', params.status);
  const suffix = query.toString() ? `?${query.toString()}` : '';

  const result = await request<{
    records: GenerationRecord[];
    recordsPage: PaginationInfo;
    stats: AdminRecordsStats;
    modelOptions: string[];
    resolutionOptions: string[];
  }>(`/api/admin/records${suffix}`, {}, true);

  return {
    ...result,
    records: result.records.map(normalizeGenerationRecord),
  };
}

export async function fetchPublicApiKeys(
  params: { page?: number; pageSize?: number; search?: string } = {},
) {
  const query = new URLSearchParams();
  appendOptionalParam(query, 'page', params.page);
  appendOptionalParam(query, 'pageSize', params.pageSize);
  appendOptionalParam(query, 'search', params.search);
  const suffix = query.toString() ? `?${query.toString()}` : '';

  return request<{
    keys: PublicApiKeyInfo[];
    total: number;
    page: PaginationInfo;
  }>(`/api/admin/api-keys${suffix}`, {}, true);
}

export async function fetchUserApiKeys() {
  return request<{ keys: UserApiKeyInfo[] }>('/api/user/api-keys', {}, true);
}

export async function createUserApiKey(name: string) {
  return request<{ apiKey: string; key: UserApiKeyInfo }>(
    '/api/user/api-keys',
    { method: 'POST', body: JSON.stringify({ name }) },
    true,
  );
}

export async function updateUserApiKey(id: string, action: 'pause' | 'resume' | 'revoke') {
  return request<{ key: UserApiKeyInfo }>(
    `/api/user/api-keys/${encodeURIComponent(id)}/${action}`,
    { method: 'POST' },
    true,
  );
}

export async function rotateUserApiKey(id: string) {
  return request<{ apiKey: string; key: UserApiKeyInfo }>(
    `/api/user/api-keys/${encodeURIComponent(id)}/rotate`,
    { method: 'POST' },
    true,
  );
}

export async function fetchPublicApiKeyBalance(apiKey: string) {
  return request<{ balance: CreditSummary }>(
    '/api/public/api-key-balance',
    {
      method: 'POST',
      body: JSON.stringify({ apiKey }),
    },
  );
}

export async function createPublicApiKey(payload: { name: string; credits: number }) {
  return request<{ apiKey: string; key: PublicApiKeyInfo }>(
    '/api/admin/api-keys',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    true,
  );
}

export async function revokePublicApiKey(id: string) {
  return request<{ key: PublicApiKeyInfo }>(
    `/api/admin/api-keys/${encodeURIComponent(id)}/revoke`,
    {
      method: 'POST',
    },
    true,
  );
}

export async function deductPublicApiKeyCredits(id: string, credits: number) {
  return request<{ key: PublicApiKeyInfo; deductedCredits: number }>(
    `/api/admin/api-keys/${encodeURIComponent(id)}/deduct`,
    {
      method: 'POST',
      body: JSON.stringify({ credits }),
    },
    true,
  );
}

export async function rechargePublicApiKeyCredits(id: string, credits: number) {
  return request<{ key: PublicApiKeyInfo; rechargedCredits: number }>(
    `/api/admin/api-keys/${encodeURIComponent(id)}/recharge`,
    {
      method: 'POST',
      body: JSON.stringify({ credits }),
    },
    true,
  );
}

export async function deletePublicApiKey(id: string) {
  return request<{ ok: boolean }>(
    `/api/admin/api-keys/${encodeURIComponent(id)}`,
    {
      method: 'DELETE',
    },
    true,
  );
}

export async function createInviteCode(payload: { credits: number }) {
  return request<{ inviteCode: InviteCodeInfo; adminCredits: CreditSummary }>(
    '/api/admin/invite-codes',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    true,
  );
}

export async function createInviteCodesBatch(payload: { credits: number; count: number }) {
  return request<{ inviteCodes: InviteCodeInfo[]; adminCredits: CreditSummary }>(
    '/api/admin/invite-codes/batch',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    true,
  );
}

export async function deleteInviteCode(code: string) {
  return request<{ ok: boolean; adminCredits: CreditSummary }>(
    `/api/admin/invite-codes/${encodeURIComponent(code)}`,
    {
      method: 'DELETE',
    },
    true,
  );
}

export async function deleteInviteCodesBatch(codes: string[]) {
  return request<{ ok: boolean; deletedCodes: string[]; adminCredits: CreditSummary }>(
    '/api/admin/invite-codes/batch',
    {
      method: 'DELETE',
      body: JSON.stringify({ codes }),
    },
    true,
  );
}

export async function reclaimInviteCodeCredits(code: string, credits: number) {
  return request<{ ok: boolean; adminCredits: CreditSummary }>(
    `/api/admin/invite-codes/${encodeURIComponent(code)}/reclaim`,
    {
      method: 'POST',
      body: JSON.stringify({ credits }),
    },
    true,
  );
}

export async function rechargeInviteCodeCredits(code: string, credits: number) {
  return request<{ ok: boolean; adminCredits: CreditSummary }>(
    `/api/admin/invite-codes/${encodeURIComponent(code)}/recharge`,
    {
      method: 'POST',
      body: JSON.stringify({ credits }),
    },
    true,
  );
}

export async function moveImage(payload: {
  imageId?: number;
  image?: GeneratedImagePayload;
  category: ImageCategory;
}) {
  const result = await request<{ image: SavedImage | null }>(
    '/api/user/images/move',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    true,
  );
  return { image: result.image ? normalizeSavedImage(result.image) : null };
}

export async function deleteImage(imageId: number) {
  return request<{ ok: boolean }>(
    `/api/user/images/${imageId}`,
    {
      method: 'DELETE',
    },
    true,
  );
}
