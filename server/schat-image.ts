import { MAX_REFERENCE_IMAGES } from '../src/lib/reference-image-limits.js';
import type { ImageGenerationInput } from './image-provider-router.js';
import { indeterminateTaskError } from './generation-reconciliation.js';

type SchatImageOptions = {
  baseUrl: string;
  apiKey: string;
  model: string;
  responseFormat?: 'url' | 'b64_json';
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (milliseconds: number) => Promise<void>;
  /**
   * 幂等续查：提供已提交任务的 taskId / pollUrl 后，跳过「提交」直接轮询，
   * 绝不重复提交上游任务（否则上游会二次计费）。
   */
  resumeTask?: { taskId: string; pollUrl: string };
};

type SchatImagePayload = {
  data?: unknown;
  error?: { message?: string } | string;
  message?: string;
  detail?: string;
  status?: string;
  task_id?: string;
  id?: string;
  batch_id?: string;
  client_request_id?: string;
  request_id?: string;
  status_url?: string;
  poll_url?: string;
  result_url?: string;
  poll_after_ms?: number;
  execution_mode?: string;
  assets?: unknown;
  output?: unknown;
};

const ONE_K_SIZES: Record<string, string> = {
  '1:1': '1024x1024',
  '3:2': '1200x800',
  '16:9': '1280x720',
  '4:3': '1024x768',
  '9:16': '720x1280',
  '3:4': '768x1024',
  '2:3': '800x1200',
  '21:9': '1680x720',
};

const SCHAT_IMAGE_SIZES: Record<string, Record<string, string>> = {
  STANDARD: ONE_K_SIZES,
  '1K': ONE_K_SIZES,
  '2K': {
    '1:1': '2048x2048',
    '3:2': '2400x1600',
    '16:9': '2048x1152',
    '4:3': '2048x1536',
    '9:16': '1152x2048',
    '3:4': '1536x2048',
    '2:3': '1600x2400',
    '21:9': '2520x1080',
  },
  '4K': {
    '1:1': '4096x4096',
    '3:2': '3600x2400',
    '16:9': '4096x2304',
    '4:3': '4096x3072',
    '9:16': '2304x4096',
    '3:4': '3072x4096',
    '2:3': '2400x3600',
    '21:9': '5040x2160',
  },
};

export function schatImageSize(imageSize: string, ratio: string) {
  const sizeKey = SCHAT_IMAGE_SIZES[imageSize] ? imageSize : '1K';
  return SCHAT_IMAGE_SIZES[sizeKey][ratio] || SCHAT_IMAGE_SIZES[sizeKey]['1:1'];
}

function errorMessage(payload: SchatImagePayload, raw: string) {
  if (typeof payload.error === 'string') return payload.error;
  return payload.error?.message || payload.message || payload.detail || raw.slice(0, 300);
}

function taggedError(message: string, safeToFallback: boolean, status?: number) {
  const error = new Error(message) as Error & { safeToFallback: boolean; status?: number };
  error.safeToFallback = safeToFallback;
  if (status !== undefined) error.status = status;
  return error;
}

// 「不确定、可续查」的错误：任务已提交、只差轮询，附带 taskId/pollUrl 供后台幂等续查。
function uncertainTaskError(message: string, taskId: string, pollUrl: string, model: string) {
  return indeterminateTaskError(message, {
    kind: 'schat',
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

function toDataUrl(value: string, mimeType?: string) {
  return `data:${mimeType || 'image/png'};base64,${value.replace(/\s+/g, '')}`;
}

function resolveImageUrl(value: string, baseUrl: string) {
  const source = value.trim();
  if (!source || !baseUrl || /^(?:data:|https?:\/\/)/i.test(source)) return source;
  try {
    return new URL(source, `${baseUrl.replace(/\/+$/, '')}/`).toString();
  } catch {
    return source;
  }
}

function imageSourceFromList(list: unknown, baseUrl = ''): string {
  if (!Array.isArray(list)) return '';
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    // Prefer the documented public asset URL regardless of its position in
    // the assets array, before considering legacy/protected representations.
    if (typeof record.signed_url === 'string' && record.signed_url) return record.signed_url;
    if (typeof record.signedUrl === 'string' && record.signedUrl) return record.signedUrl;
  }
  for (const item of list) {
    if (typeof item === 'string') return item;
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    if (typeof record.b64_json === 'string' && record.b64_json) return toDataUrl(record.b64_json);
    if (typeof record.data === 'string' && record.data) {
      const mimeType = typeof record.mime_type === 'string'
        ? record.mime_type
        : typeof record.mimeType === 'string' ? record.mimeType : undefined;
      return toDataUrl(record.data, mimeType);
    }
    if (typeof record.download_url === 'string' && record.download_url) return resolveImageUrl(record.download_url, baseUrl);
    if (typeof record.url === 'string' && record.url) return resolveImageUrl(record.url, baseUrl);
  }
  return '';
}

function extractGeneratedImage(payload: SchatImagePayload, baseUrl = ''): string {
  // For async FluxPort responses, assets[].signed_url is the documented
  // downloadable result. It must win over data[].url, which may require the
  // task's Authorization header and can fail during durable transfer.
  const signedAssetSource = imageSourceFromList(payload.assets, baseUrl);
  if (signedAssetSource) {
    const isSigned = Array.isArray(payload.assets) && payload.assets.some((item) => {
      if (!item || typeof item !== 'object') return false;
      const record = item as Record<string, unknown>;
      return Boolean(record.signed_url || record.signedUrl);
    });
    if (isSigned) return signedAssetSource;
  }
  if (Array.isArray(payload.data)) {
    const source = imageSourceFromList(payload.data, baseUrl);
    if (source) return source;
  } else if (payload.data && typeof payload.data === 'object') {
    const record = payload.data as Record<string, unknown>;
    const nested = imageSourceFromList(record.data, baseUrl);
    if (nested) return nested;
    const nestedAssets = imageSourceFromList(record.assets, baseUrl);
    if (nestedAssets) return nestedAssets;
  }
  if (signedAssetSource) return signedAssetSource;
  if (Array.isArray(payload.output)) return imageSourceFromList(payload.output, baseUrl);
  if (payload.output && typeof payload.output === 'object') {
    const record = payload.output as Record<string, unknown>;
    return imageSourceFromList(record.data, baseUrl) || imageSourceFromList(record.assets, baseUrl);
  }
  return '';
}

function taskStatus(payload: SchatImagePayload) {
  if (typeof payload.status === 'string' && payload.status.trim()) return payload.status.trim().toLowerCase();
  if (payload.data && typeof payload.data === 'object') {
    const nested = (payload.data as Record<string, unknown>).status;
    if (typeof nested === 'string' && nested.trim()) return nested.trim().toLowerCase();
  }
  return '';
}

function taskUrlFrom(payload: SchatImagePayload) {
  return (payload.status_url || payload.poll_url || payload.result_url || '').trim();
}

function isSuccessTask(status: string) {
  return SUCCESS_TASK_STATUSES.has(status);
}

function isFailedTask(status: string) {
  return FAILED_TASK_STATUSES.has(status);
}

function taskIdFrom(payload: SchatImagePayload) {
  for (const key of ['task_id', 'id', 'batch_id', 'client_request_id', 'request_id'] as const) {
    const value = payload[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  if (payload.data && typeof payload.data === 'object') {
    const record = payload.data as Record<string, unknown>;
    for (const key of ['task_id', 'id', 'request_id']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return '';
}

function isAsyncTaskResponse(payload: SchatImagePayload) {
  if (payload.execution_mode === 'async') return true;
  if (taskUrlFrom(payload)) return true;
  if (typeof payload.task_id === 'string' && payload.task_id.trim()) return true;
  if (typeof payload.status === 'string' && payload.status.trim()) return true;
  if (Array.isArray(payload.assets)) return true;
  if (Array.isArray(payload.data)) return false;
  if (payload.data && typeof payload.data === 'object') {
    const record = payload.data as Record<string, unknown>;
    if (typeof record.task_id === 'string' && record.task_id.trim()) return true;
    if (typeof record.status === 'string' && record.status.trim()) return true;
  }
  return false;
}

function resolvePollUrl(baseUrl: string, payload: SchatImagePayload, taskId: string) {
  const given = taskUrlFrom(payload);
  if (given) {
    if (/^https?:\/\//i.test(given)) return given;
    try {
      const resolved = new URL(given, `${baseUrl}/`).toString();
      if (/^https?:\/\//i.test(resolved)) return resolved;
    } catch {
      // An unresolvable task URL falls through to the task-id convention below.
    }
  }
  if (taskId) return `${baseUrl}/v1/images/tasks/${encodeURIComponent(taskId)}`;
  return '';
}

function dataUrlBlob(value: string) {
  const match = value.match(/^data:([^;,]+)?(;base64)?,(.*)$/s);
  if (!match) return null;
  const bytes = match[2]
    ? Buffer.from(match[3].replace(/\s+/g, ''), 'base64')
    : Buffer.from(decodeURIComponent(match[3]));
  return new Blob([bytes], { type: match[1] || 'image/png' });
}

async function referenceBlob(value: string, signal: AbortSignal, fetchImpl: typeof fetch) {
  const inline = dataUrlBlob(value);
  if (inline) return inline;
  const response = await fetchImpl(value, { signal });
  if (!response.ok) throw taggedError(`Reference image returned HTTP ${response.status}`, true, response.status);
  return response.blob();
}

export async function generateSchatImage(
  input: Pick<ImageGenerationInput, 'prompt' | 'ratio' | 'imageSize' | 'images'>,
  options: SchatImageOptions,
) {
  if (!options.baseUrl.trim() || !options.apiKey.trim() || !options.model.trim()) {
    throw taggedError('Schat image channel is not configured', true);
  }

  const fetchImpl = options.fetchImpl || fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Math.max(1, options.timeoutMs ?? 900_000));
  let requestSent = false;
  const sleepImpl = options.sleepImpl || ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  try {
    const baseUrl = options.baseUrl.replace(/\/+$/, '').replace(/\/v1$/i, '');
    const headers: Record<string, string> = {
      Authorization: `Bearer ${options.apiKey.trim().replace(/^Bearer\s+/i, '')}`,
    };
    const size = schatImageSize(input.imageSize, input.ratio);
    const responseFormat = options.responseFormat;
    let endpoint = '/v1/images/generations';
    const buildBody = async (requestedResponseFormat = responseFormat): Promise<BodyInit> => {
      let nextBody: BodyInit;

      if (input.images.length > 0) {
        endpoint = '/v1/images/edits';
        const form = new FormData();
        form.set('model', options.model.trim());
        form.set('prompt', input.prompt);
        form.set('size', size);
        if (requestedResponseFormat) form.set('response_format', requestedResponseFormat);
        const blobs = await Promise.all(
          input.images.slice(0, MAX_REFERENCE_IMAGES).map((image) => referenceBlob(image, controller.signal, fetchImpl)),
        );
        const field = blobs.length > 1 ? 'image[]' : 'image';
        blobs.forEach((blob, index) => form.append(field, blob, `reference-${index + 1}.png`));
        nextBody = form;
      } else {
        headers['Content-Type'] = 'application/json';
        nextBody = JSON.stringify({
          model: options.model.trim(),
          prompt: input.prompt,
          size,
          ...(requestedResponseFormat ? { response_format: requestedResponseFormat } : {}),
        });
      }
      return nextBody;
    };

    const isResponseFormatRejection = (status: number, raw: string) =>
      status === 400
      && Boolean(responseFormat)
      && /response[_ -]?format/i.test(raw);

    let taskId = '';
    let pollUrl = '';
    let current: SchatImagePayload = {};

    if (options.resumeTask) {
      // 幂等续查：任务已提交，绝不重复提交（否则上游二次计费），直接用既有 taskId/pollUrl 轮询。
      requestSent = true;
      taskId = options.resumeTask.taskId;
      pollUrl = options.resumeTask.pollUrl;
    } else {
      requestSent = true;
      let body = await buildBody(responseFormat);
      let response = await fetchImpl(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
      });
      let raw = await response.text();
      // Uselg/OpenAI-compatible gateways may expose only URL output on some
      // routes. Prefer inline base64 when configured, but retain compatibility
      // by retrying once without response_format after an explicit 400.
      if (!response.ok && isResponseFormatRejection(response.status, raw)) {
        body = await buildBody('url');
        response = await fetchImpl(`${baseUrl}${endpoint}`, {
          method: 'POST',
          headers,
          body,
          signal: controller.signal,
        });
        raw = await response.text();
      }
      let payload: SchatImagePayload = {};
      try {
        payload = raw ? JSON.parse(raw) as SchatImagePayload : {};
      } catch {
        // A malformed completed response is an explicit upstream failure.
      }
      if (!response.ok) {
        throw taggedError(
          errorMessage(payload, raw) || `Schat image provider returned HTTP ${response.status}`,
          true,
          response.status,
        );
      }
      const immediate = extractGeneratedImage(payload, baseUrl);
      if (immediate) return immediate;

      if (!isAsyncTaskResponse(payload)) {
        throw taggedError(`Schat image provider returned no image: ${raw.slice(0, 300)}`, true, response.status);
      }

      taskId = taskIdFrom(payload);
      pollUrl = resolvePollUrl(baseUrl, payload, taskId);
      if (!pollUrl) {
        throw taggedError(`Schat image provider returned no task reference: ${raw.slice(0, 300)}`, false, response.status);
      }

      current = payload;
    }

    let polls = 0;
    let consecutiveFailures = 0;
    let consecutivePollErrors = 0;
    while (pollUrl && polls < MAX_TASK_POLLS) {
      const status = taskStatus(current);
      if (isSuccessTask(status)) break;
      if (isFailedTask(status)) {
        consecutiveFailures += 1;
        if (consecutiveFailures >= MAX_CONSECUTIVE_TASK_FAILURES) break;
      } else {
        consecutiveFailures = 0;
      }
      const delay = Math.min(10_000, Math.max(250, Number(current.poll_after_ms) || 2_000));
      await sleepImpl(delay);
      let fetchedPayload: SchatImagePayload = {};
      try {
        const pollResponse = await fetchImpl(pollUrl, { headers, signal: controller.signal });
        const pollRaw = await pollResponse.text();
        try {
          fetchedPayload = pollRaw ? JSON.parse(pollRaw) as SchatImagePayload : {};
        } catch {
          // A malformed task status response is treated as a transient poll error.
        }
        if (!pollResponse.ok) {
          consecutivePollErrors += 1;
          if (consecutivePollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
            throw uncertainTaskError(
              errorMessage(fetchedPayload, pollRaw) || `Schat image task status returned HTTP ${pollResponse.status}`,
              taskId,
              pollUrl,
              options.model.trim(),
            );
          }
          polls += 1;
          continue;
        }
        consecutivePollErrors = 0;
      } catch (error) {
        if (controller.signal.aborted) {
          // 超时（timeoutMs 触发）：放弃当前渠道，交由外层切换下一个备用渠道，
          // 不再进入「不确定对账续查」（站长要求超过 300 秒即切换）。
          throw taggedError(`Schat image task ${taskId} timed out`, true);
        }
        if (error && typeof error === 'object' && 'safeToFallback' in error) throw error;
        consecutivePollErrors += 1;
        if (consecutivePollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
          throw uncertainTaskError(
            error instanceof Error ? error.message : String(error),
            taskId,
            pollUrl,
            options.model.trim(),
          );
        }
        polls += 1;
        continue;
      }
      current = fetchedPayload;
      const pollImage = extractGeneratedImage(current, baseUrl);
      if (pollImage) return pollImage;
      const nextUrl = taskUrlFrom(current);
      if (nextUrl) pollUrl = resolvePollUrl(baseUrl, current, taskId);
      polls += 1;
    }

    const finalStatus = taskStatus(current);
    const finalImage = extractGeneratedImage(current, baseUrl);
    if (finalImage) return finalImage;
    if (isFailedTask(finalStatus)) {
      throw taggedError(errorMessage(current, '') || `Schat image task ${finalStatus}`, true);
    }
    if (isSuccessTask(finalStatus)) {
      const resultUrl = (current.result_url || '').trim();
      if (resultUrl) {
        try {
          const resolvedResultUrl = /^https?:\/\//i.test(resultUrl)
            ? resultUrl
            : new URL(resultUrl, `${baseUrl}/`).toString();
          const resultResponse = await fetchImpl(resolvedResultUrl, { headers, signal: controller.signal });
          if (resultResponse.ok) {
            const resultRaw = await resultResponse.text();
            let resultPayload: SchatImagePayload = {};
            try {
              resultPayload = resultRaw ? JSON.parse(resultRaw) as SchatImagePayload : {};
            } catch {
              // A malformed result response falls through to the error below.
            }
            const resultImage = extractGeneratedImage(resultPayload, baseUrl);
            if (resultImage) return resultImage;
          }
        } catch {
          // A result fetch failure is surfaced as the completed-without-image error below.
        }
      }
      throw taggedError('Schat image task completed without an image', false);
    }
    throw uncertainTaskError(`Schat image task result is uncertain (${finalStatus || 'unknown'})`, taskId, pollUrl, options.model.trim());
  } catch (error) {
    if (error && typeof error === 'object' && !('safeToFallback' in error)) {
      // 提交阶段超时（signal.aborted）同样视为可切换，交由外层切换备用渠道。
      (error as { safeToFallback: boolean }).safeToFallback = !requestSent || controller.signal.aborted;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
