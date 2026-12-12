import { MAX_REFERENCE_IMAGES } from '../src/lib/reference-image-limits.js';
import { pooledFetch, isConnectionTerminatedError, downloadReferenceImage } from './pooled-fetch.js';
import { indeterminateTaskError } from './generation-reconciliation.js';

export type FluxBananaInput = {
  prompt: string;
  ratio: string;
  imageSize: string;
  images: string[];
  /** Original data URLs, avoiding a temporary-file HTTP round trip. */
  inlineImages?: string[];
  /** 固定使用指定上游模型；缺省时按 imageSize 自动选择（4K=Pro，其余=Flash）。 */
  model?: string;
  /** 覆盖默认的 responseModalities（默认 ['IMAGE']；banana-3 官方要求 ['TEXT','IMAGE']）。 */
  responseModalities?: string[];
  /** 参考图 part 的 imageMetadata.referenceType（banana-3 原图传 BASE_IMAGE，蒙版传 MASK）。 */
  referenceType?: string;
  /** banana-3 背景模式：TRANSPARENT=透明/抠图，AUTO=拆成图层。写入 imageConfig.background。 */
  background?: string;
  /** banana-3 任务类型：UPSCALE=4K→8K 放大（只传原图、不写文字、不设 aspectRatio）。 */
  task?: string;
  /** 蒙版图片（黑白 PNG，与原图尺寸一致）；作为独立 part，referenceType 固定 MASK。 */
  mask?: string;
};

type FluxBananaOptions = {
  baseUrl: string;
  apiKey: string;
  maxConcurrent?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  sleepImpl?: (milliseconds: number) => Promise<void>;
  /**
   * 幂等续查：提供已提交任务的 taskId / pollUrl 后，跳过「提交」直接轮询，
   * 绝不重复提交上游任务（否则上游会二次计费）。
   */
  resumeTask?: { taskId: string; pollUrl: string };
};

type GeminiPart = {
  text?: string;
  inlineData?: { mimeType?: string; data?: string };
  inline_data?: { mime_type?: string; data?: string };
  // 部分网关把生成结果放在 fileData.fileUri（下载 URL）而非 inlineData base64。
  fileData?: { fileUri?: string; mimeType?: string; mime_type?: string };
  file_data?: { file_uri?: string; mimeType?: string; mime_type?: string };
  imageMetadata?: { referenceType?: string };
};

type GeminiPayload = {
  candidates?: Array<{ content?: { parts?: GeminiPart[] } }>;
  data?: unknown;
  assets?: Array<{
    b64_json?: string;
    data?: string;
    mime_type?: string;
    mimeType?: string;
    url?: string;
    download_url?: string;
    signed_url?: string;
  }>;
  error?: { message?: string } | string;
  message?: string;
  status?: string;
  task_id?: string;
  id?: string;
  request_id?: string;
  poll_after_ms?: number;
  poll_url?: string;
  status_url?: string;
  result_url?: string;
};

export const FLUX_BANANA_FLASH_MODEL = 'gemini-3.1-flash-image-preview';
export const FLUX_BANANA_PRO_MODEL = 'gemini-3-pro-image-preview';

function providerError(message: string, safeToFallback: boolean, status?: number) {
  const error = new Error(message) as Error & {
    safeToFallback: boolean;
    status?: number;
    sourceModel?: string;
  };
  error.safeToFallback = safeToFallback;
  if (status) error.status = status;
  return error;
}

// 「不确定、可续查」的错误：任务已提交、只差轮询，附带 taskId/pollUrl 供后台幂等续查。
function uncertainFluxError(message: string, taskId: string, pollUrl: string, model: string) {
  return indeterminateTaskError(message, {
    kind: 'flux-banana',
    taskId,
    pollUrl: pollUrl || undefined,
    sourceModel: model,
  });
}

const SUCCESS_TASK_STATUSES = new Set([
  'success', 'succeeded', 'successful', 'completed', 'complete', 'done', 'finished',
]);
const FAILED_TASK_STATUSES = new Set([
  'failed', 'failure', 'fail', 'canceled', 'cancelled', 'error', 'timed_out', 'timeout', 'expired',
]);
const MAX_TASK_POLLS = 600;
const MAX_CONSECUTIVE_TASK_FAILURES = 5;
const MAX_CONSECUTIVE_POLL_ERRORS = 5;

const MODERATION_PATTERN = /upstream\s+error|content|safety|moderat|prohibit|block|policy|审核|敏感|违禁|违规|色情|暴力/i;

function isSuccessTask(status: string) {
  return SUCCESS_TASK_STATUSES.has(status);
}

function isFailedTask(status: string) {
  return FAILED_TASK_STATUSES.has(status);
}

function payloadError(payload: GeminiPayload) {
  if (typeof payload.error === 'string') return payload.error;
  return payload.error?.message || payload.message || '';
}

function normalizeImageSize(value: string) {
  return ['1K', '2K', '4K', '8K'].includes(value) ? value : '1K';
}

export function selectFluxBananaModel(imageSize: string) {
  const normalized = normalizeImageSize(imageSize);
  if (normalized === '4K') return FLUX_BANANA_PRO_MODEL;
  return FLUX_BANANA_FLASH_MODEL;
}

/**
 * 同一把平台 Key 在两种协议下都可用：/v1/* 用 Bearer，/v1beta/* 用 x-goog-api-key。
 * 提交走 Gemini 原生仅用 x-goog-api-key；轮询与资产下载同时带两种头，兼容网关任意一种鉴权校验。
 */
function authHeaders(apiKey: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    'x-goog-api-key': apiKey,
  };
}

async function referencePart(source: string, signal: AbortSignal, referenceType?: string): Promise<GeminiPart> {
  const imageMetadata = referenceType ? { imageMetadata: { referenceType } } : {};
  if (source.startsWith('data:')) {
    const match = source.match(/^data:([^;,]+)?(;base64)?,(.*)$/s);
    if (!match) throw providerError('Invalid reference image data URL', true);
    const mimeType = match[1] || 'image/png';
    const data = match[2]
      ? match[3].replace(/\s+/g, '')
      : Buffer.from(decodeURIComponent(match[3])).toString('base64');
    return { inlineData: { mimeType, data }, ...imageMetadata };
  }

  const { mimeType, bytes } = await downloadReferenceImage(source, { signal });
  return {
    inlineData: {
      mimeType,
      data: bytes.toString('base64'),
    },
    ...imageMetadata,
  };
}

/** 从网关响应中提取全部图片源（candidates.parts / assets / OpenAI 兼容 data 数组）。 */
function generatedImageSources(payload: GeminiPayload): string[] {
  const sources: string[] = [];
  const push = (value: string) => {
    if (value) sources.push(value);
  };
  for (const candidate of payload.candidates || []) {
    for (const part of candidate.content?.parts || []) {
      const inlineData = part.inlineData;
      if (inlineData?.data) {
        push(`data:${inlineData.mimeType || 'image/png'};base64,${inlineData.data.replace(/\s+/g, '')}`);
      }
      const snakeCase = part.inline_data;
      if (snakeCase?.data) {
        push(`data:${snakeCase.mime_type || 'image/png'};base64,${snakeCase.data.replace(/\s+/g, '')}`);
      }
      const fileUri = part.fileData?.fileUri || part.file_data?.file_uri;
      if (fileUri) push(fileUri);
    }
  }
  for (const asset of payload.assets || []) {
    const base64 = asset.b64_json || asset.data;
    if (base64) {
      push(`data:${asset.mime_type || asset.mimeType || 'image/png'};base64,${base64.replace(/\s+/g, '')}`);
    }
    // 网关文档要求优先使用 signed_url（6 小时有效、无需 Authorization）。
    if (asset.signed_url) push(asset.signed_url);
    if (asset.download_url || asset.url) push(asset.download_url || asset.url || '');
  }
  // OpenAI 兼容同步响应：data: [{ b64_json | url }]
  if (Array.isArray(payload.data)) {
    for (const item of payload.data) {
      if (!item || typeof item !== 'object') continue;
      const record = item as { b64_json?: string; url?: string };
      if (typeof record.b64_json === 'string' && record.b64_json) {
        push(`data:image/png;base64,${record.b64_json.replace(/\s+/g, '')}`);
      }
      if (typeof record.url === 'string' && record.url) push(record.url);
    }
  }
  return sources;
}

function generatedImage(payload: GeminiPayload) {
  return generatedImageSources(payload)[0] || '';
}

function resolveProviderUrl(baseUrl: string, value: string) {
  const base = new URL(`${baseUrl.replace(/\/+$/, '')}/`);
  const resolved = new URL(value, base);
  if (resolved.origin !== base.origin) {
    throw providerError('Flux image provider returned an untrusted task URL', false);
  }
  return resolved.toString();
}

async function parsePayload(response: Response) {
  const raw = await response.text();
  let payload: GeminiPayload = {};
  try {
    payload = raw ? JSON.parse(raw) as GeminiPayload : {};
  } catch {
    // A short response excerpt is included in the error below.
  }
  return { payload, raw };
}

async function fetchTaskPayload(
  url: string,
  options: FluxBananaOptions,
  signal: AbortSignal,
) {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl || ((u: string, init?: RequestInit) =>
    pooledFetch(u, init || {}, {
      baseUrl,
      maxConcurrent: options.maxConcurrent,
      timeoutMs: options.timeoutMs,
    }));
  const response = await fetchImpl(url, {
    headers: authHeaders(options.apiKey),
    signal,
  });
  const parsed = await parsePayload(response);
  if (!response.ok) {
    throw providerError(
      payloadError(parsed.payload) || `Flux task status returned HTTP ${response.status}: ${parsed.raw.slice(0, 240)}`,
      false,
      response.status,
    );
  }
  return parsed.payload;
}

async function materializeImage(
  source: string,
  options: FluxBananaOptions,
  signal: AbortSignal,
) {
  if (source.startsWith('data:image/')) return source;
  const base = new URL(`${options.baseUrl.replace(/\/+$/, '')}/`);
  const url = new URL(source, base);
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw providerError('Flux image provider returned an invalid asset URL', false);
  }
  // signed_url 等跨源地址不带凭据；同源受保护资产同时携带 Bearer 与 x-goog-api-key。
  const headers = url.origin === base.origin ? authHeaders(options.apiKey) : undefined;
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl || ((u: string, init?: RequestInit) =>
    pooledFetch(u, init || {}, {
      baseUrl,
      maxConcurrent: options.maxConcurrent,
      timeoutMs: options.timeoutMs,
    }));
  const response = await fetchImpl(url.toString(), {
    headers,
    signal,
  });
  if (!response.ok) {
    throw providerError(`Flux image download returned HTTP ${response.status}`, false, response.status);
  }
  const mimeType = (response.headers.get('content-type') || 'image/png').split(';')[0];
  if (!mimeType.startsWith('image/')) {
    throw providerError(`Flux image download returned ${mimeType || 'an invalid content type'}`, false);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) throw providerError('Flux image download returned an empty file', false);
  return `data:${mimeType};base64,${bytes.toString('base64')}`;
}

function taskStatus(payload: GeminiPayload) {
  return String(payload.status || '').trim().toLowerCase();
}

function taskUrl(payload: GeminiPayload) {
  return payload.status_url || payload.poll_url || payload.result_url || '';
}

/**
 * 解析异步任务的轮询地址：
 * 1. 优先使用网关显式返回的 status_url / poll_url / result_url；
 * 2. 否则用 task_id / id / request_id 自行拼接图片任务查询端点。
 */
function taskQueryUrl(payload: GeminiPayload, baseUrl: string) {
  const explicit = taskUrl(payload);
  if (explicit) return resolveProviderUrl(baseUrl, explicit);
  const taskId = payload.task_id || payload.id || payload.request_id || '';
  if (taskId) return resolveProviderUrl(baseUrl, `/v1/images/tasks/${taskId}`);
  return '';
}

/**
 * 香蕉（Gemini 图片模型）统一走 Gemini 原生 `generateContent` 接口（非流式），
 * 与 uselg 文档契约一致：请求头 x-goog-api-key，结果从响应 inlineData 读取；
 * 若网关返回 202 异步任务，则按 task_id / status_url 轮询查询，不重复提交同一张图。
 */
async function submitViaGeminiNative(
  input: FluxBananaInput,
  options: FluxBananaOptions,
  model: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
  rootUrl: string,
) {
  // 4K→8K 放大（task=UPSCALE）：官方要求只传原图、不写文字；普通生图/编辑才带文字 part。
  const isUpscale = input.task === 'UPSCALE';
  const parts: GeminiPart[] = [];
  if (!isUpscale) parts.push({ text: input.prompt });
  const imageSources = (input.inlineImages?.length === input.images.length ? input.inlineImages : input.images)
    .slice(0, MAX_REFERENCE_IMAGES);
  // 原图统一标记为 BASE_IMAGE（有蒙版时也保持原图是 BASE_IMAGE，蒙版单独 MASK）。
  const baseReferenceType = input.referenceType || (input.mask ? 'BASE_IMAGE' : undefined);
  parts.push(...await Promise.all(
    imageSources.map((source) => referencePart(source, signal, baseReferenceType)),
  ));
  // 蒙版编辑：黑白 PNG 蒙版作为独立 part，referenceType 固定为 MASK。
  if (input.mask) {
    parts.push(await referencePart(input.mask, signal, 'MASK'));
  }

  const imageConfig: Record<string, unknown> = {
    imageSize: normalizeImageSize(input.imageSize),
  };
  // 放大任务不设 aspectRatio；其余按 ratio 归一化（默认 1:1）。
  if (!isUpscale) {
    imageConfig.aspectRatio = input.ratio === 'auto' ? '1:1' : input.ratio || '1:1';
  }
  if (input.background) imageConfig.background = input.background;
  if (input.task) imageConfig.task = input.task;

  const response = await fetchImpl(
    `${rootUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: 'POST',
      headers: {
        'x-goog-api-key': options.apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: {
          // 默认只取图；banana-3 官方要求 TEXT+IMAGE，由调用方通过 responseModalities 覆盖。
          // 4K→8K 放大官方要求 IMAGE only（不写文字）。
          responseModalities: isUpscale ? ['IMAGE'] : (input.responseModalities || ['IMAGE']),
          imageConfig,
        },
      }),
      signal,
    },
  );
  if (!response.ok) {
    const { payload, raw } = await parsePayload(response);
    const upstreamMessage = payloadError(payload)
      || `Flux image provider returned HTTP ${response.status}: ${raw.slice(0, 240)}`;
    // gemini 400 多为提示词/参考图内容审核或参数被拒；这类错误换渠道重试无意义，
    // 标记为不 fallback，并交由 classifyPublicImageError 归入 sensitive_prompt 统一提示。
    const isModeration = response.status === 400 && MODERATION_PATTERN.test(upstreamMessage);
    throw providerError(
      isModeration ? `Content moderation rejected: ${upstreamMessage}` : upstreamMessage,
      !isModeration,
      response.status,
    );
  }
  return response;
}

export async function generateFluxBanana(input: FluxBananaInput, options: FluxBananaOptions) {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const rootUrl = baseUrl.replace(/\/v1$/i, '');
  const fetchImpl = options.fetchImpl || ((url: string, init?: RequestInit) =>
    pooledFetch(url, init || {}, {
      baseUrl,
      maxConcurrent: options.maxConcurrent,
      timeoutMs: options.timeoutMs,
    }));
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 15 * 60_000);
  const model = input.model || selectFluxBananaModel(input.imageSize);
  let requestSent = false;
  let taskId = '';
  let pollUrl = '';

  try {
    let payload: GeminiPayload = {};
    let source = '';
    if (options.resumeTask) {
      // 幂等续查：任务已提交，绝不重复提交，直接用既有 taskId/pollUrl 轮询。
      requestSent = true;
      taskId = options.resumeTask.taskId;
      pollUrl = options.resumeTask.pollUrl;
    } else {
      const response = await submitViaGeminiNative(input, options, model, controller.signal, fetchImpl, rootUrl);
      requestSent = true;

      const { payload: initialPayload, raw } = await parsePayload(response);
      payload = initialPayload;
      taskId = String(payload.task_id || payload.id || payload.request_id || '').trim();
      const initialSources = generatedImageSources(payload);
      source = initialSources[0] || '';
      if (source) {
        return {
          source: await materializeImage(source, options, controller.signal),
          imageCount: initialSources.length,
          model,
        };
      }

      // 网关返回 202 异步任务：保存 task_id / status_url 后按地址轮询，不重复提交。
      const initialStatus = taskStatus(payload);
      pollUrl = taskQueryUrl(payload, baseUrl);
      if (!pollUrl && !initialStatus) {
        throw providerError(`Flux image provider returned no image: ${raw.slice(0, 240)}`, false);
      }
    }

    let consecutiveFailures = 0;
    let consecutivePollErrors = 0;
    let polls = 0;
    while (pollUrl && polls < MAX_TASK_POLLS) {
      const status = taskStatus(payload);
      if (isSuccessTask(status)) break;
      if (isFailedTask(status)) {
        consecutiveFailures += 1;
        if (consecutiveFailures >= MAX_CONSECUTIVE_TASK_FAILURES) break;
      } else {
        consecutiveFailures = 0;
      }
      // Poll quickly once when the gateway omits a retry hint, then honor the
      // provider's explicit cadence on subsequent responses.
      const delay = Math.min(10_000, Math.max(250, Number(payload.poll_after_ms) || (polls === 0 ? 500 : 2_000)));
      await (options.sleepImpl || ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))))(delay);
      let fetchedPayload: GeminiPayload = {};
      try {
        const pollResponse = await fetchImpl(pollUrl, {
          headers: authHeaders(options.apiKey),
          signal: controller.signal,
        });
        const parsed = await parsePayload(pollResponse);
        if (!pollResponse.ok) {
          consecutivePollErrors += 1;
          if (consecutivePollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
            throw providerError(
              payloadError(parsed.payload) || `Flux task status returned HTTP ${pollResponse.status}: ${parsed.raw.slice(0, 240)}`,
              false,
              pollResponse.status,
            );
          }
          polls += 1;
          continue;
        }
        consecutivePollErrors = 0;
        fetchedPayload = parsed.payload;
      } catch (error) {
        if (controller.signal.aborted) throw error;
        if (error && typeof error === 'object' && 'safeToFallback' in error) throw error;
        // 连接被对端断开（UND_ERR_SOCKET/terminated/fetch failed）时快速失败，
        // 让调用方立即 fallback 到其他渠道，而不是在这里空轮询耗尽 15 分钟。
        if (isConnectionTerminatedError(error)) {
          throw providerError(
            `Flux connection terminated: ${(error as Error).message || 'socket closed'}`,
            true,
          );
        }
        consecutivePollErrors += 1;
        if (consecutivePollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) throw error;
        polls += 1;
        continue;
      }
      payload = fetchedPayload;
      const pollSources = generatedImageSources(payload);
      source = pollSources[0] || '';
      if (source) {
        return {
          source: await materializeImage(source, options, controller.signal),
          imageCount: pollSources.length,
          model,
        };
      }
      const nextUrl = taskUrl(payload);
      if (nextUrl) pollUrl = resolveProviderUrl(baseUrl, nextUrl);
      polls += 1;
    }

    const finalStatus = taskStatus(payload);
    if (isSuccessTask(finalStatus)) {
      const resultUrl = payload.result_url;
      if (resultUrl) {
        const resultPayload = await fetchTaskPayload(resolveProviderUrl(baseUrl, resultUrl), options, controller.signal);
        const resultSources = generatedImageSources(resultPayload);
        source = resultSources[0] || '';
        if (source) {
          return {
            source: await materializeImage(source, options, controller.signal),
            imageCount: resultSources.length,
            model,
          };
        }
      }
      throw providerError('Flux image task completed without a downloadable image', false);
    }
    if (isFailedTask(finalStatus)) {
      throw providerError(payloadError(payload) || `Flux image task ${finalStatus}`, true);
    }
    throw uncertainFluxError(
      payloadError(payload) || `Flux image task result is uncertain (${finalStatus || 'unknown'})`,
      taskId,
      pollUrl,
      model,
    );
  } catch (error) {
    if (error && typeof error === 'object') {
      const tagged = error as { safeToFallback?: boolean; sourceModel?: string; indeterminate?: boolean };
      // 整体超时（abort）但任务已提交：放弃当前渠道，交由外层切换下一个备用渠道，
      // 不再进入「不确定对账续查」（站长要求超过 300 秒即切换）。
      if (!tagged.indeterminate && controller.signal.aborted && requestSent && taskId) {
        throw providerError(
          'Flux image task timed out',
          true,
        );
      }
      if (!('safeToFallback' in tagged)) tagged.safeToFallback = !requestSent || controller.signal.aborted;
      tagged.sourceModel = model;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
