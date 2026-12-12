import {
  DEFAULT_GPT_IMAGE_PRICING,
  normalizeGptImagePricing,
  type GptImagePricing,
} from './model-pricing.js';

export type NanoBananaCreditPricing = {
  oneK: number;
  twoK: number;
  fourK: number;
  enhancement: number;
};

export type GptImage2AdobeCreditPricing = {
  oneK: number;
};

/** Banana 2.1：按尺寸分档计价（1K 26 / 2K 28 / 4K 28），不支持 AI 增强加价。 */
export type NanoBanana21CreditPricing = {
  oneK: number;
  twoK: number;
  fourK: number;
};

/** Banana 3：与 2.1 同结构，按尺寸分档计价（1K/2K/4K/8K），不支持 AI 增强加价。 */
export type NanoBanana3CreditPricing = {
  oneK: number;
  twoK: number;
  fourK: number;
  eightK: number;
};

/** Grok Image：只有 1K / 2K 两档。 */
export type GrokImageCreditPricing = {
  oneK: number;
  twoK: number;
};

/** 视频模型标识（内部规范化 ID）。 */
export type VideoModelId = 'minimax-h3' | 'grok-imagine-video-1.5' | 'minimax-h3-768p' | 'minimax-h3-optimized' | 'muse-video';

/** 视频清晰度档：minimax 用 720p/1080p，grok 用 480p/720p。 */
export type VideoResolution = '768p' | '2K' | '480p' | '720p' | '1080p';

/** 视频画面比例：minimax 3 种，grok 5 种，muse 6 种（含 21:9）。 */
export type VideoAspect = '16:9' | '9:16' | '1:1' | '4:3' | '3:4' | '21:9';

export type VideoModelSpec = {
  id: VideoModelId;
  /** 界面展示名。 */
  label: string;
  /** 写入 generations.model_id 的历史标识。 */
  historyModelId: string;
  /** 该模型支持的清晰度档。 */
  resolutions: VideoResolution[];
  /** 该模型支持的画面比例。 */
  aspects: VideoAspect[];
  /** 参考图上限（按清晰度）。 */
  maxReferenceImages: (resolution: VideoResolution) => number;
  /** 参考视频上限。 */
  maxReferenceVideos: number;
  /** 参考音频上限。 */
  maxReferenceAudios: number;
  /** 该模型支持的最短时长（整数秒）。 */
  minSeconds: number;
  /** 该模型支持的最长时长（整数秒）。 */
  maxSeconds: number;
  /** 下发到上游的模型名（按清晰度）。 */
  upstreamModelFor: (resolution: VideoResolution) => string;
};

export const VIDEO_MODELS: Record<VideoModelId, VideoModelSpec> = {
  'minimax-h3': {
    id: 'minimax-h3',
    label: 'MiniMax H3',
    historyModelId: 'minimax-h3',
    resolutions: ['720p', '1080p'],
    aspects: ['16:9', '9:16'],
    maxReferenceImages: () => 9,
    maxReferenceVideos: 0,
    maxReferenceAudios: 0,
    minSeconds: 3,
    maxSeconds: 15,
    // 2026-10-28 起按 uselg 新文档（group 105 / offer media_9efd2d1e）对接：
    // 平台模型名 minimax-h3，按秒计费 720p $0.075/s、1080p $0.138/s；
    // 仅文生/图生视频，不支持参考视频与参考音频；比例仅 16:9 / 9:16。
    // 旧上游 `全参MinimaxH3` 与 `minimax_h3-768p` 均已不可用。
    upstreamModelFor: () => 'minimax-h3',
  },
  'grok-imagine-video-1.5': {
    id: 'grok-imagine-video-1.5',
    label: 'grok-imagine-video-1.5',
    historyModelId: 'grok-imagine-video-1.5',
    resolutions: ['480p', '720p'],
    aspects: ['16:9', '9:16', '1:1', '4:3', '3:4'],
    maxReferenceImages: (resolution) => (resolution === '720p' ? 7 : 1),
    maxReferenceVideos: 0,
    maxReferenceAudios: 0,
    minSeconds: 3,
    maxSeconds: 15,
    upstreamModelFor: (resolution) =>
      resolution === '720p' ? 'grok-imagine-video-1.5（按次）' : 'grok-imagine-video-1.5-lite',
  },
  'minimax-h3-768p': {
    id: 'minimax-h3-768p',
    label: 'MiniMax H3 768p',
    historyModelId: 'minimax_h3-768p',
    resolutions: ['768p'],
    aspects: ['16:9', '9:16', '1:1'],
    maxReferenceImages: () => 9,
    maxReferenceVideos: 3,
    maxReferenceAudios: 0,
    minSeconds: 3,
    maxSeconds: 15,
    // 旧 768p 特供上游（minimax_h3-768p）已于 2026-10-28 下线，模型转入前端隐藏，
    // 规格与计费保留用于历史记录兼容。
    upstreamModelFor: () => 'minimax_h3-768p',
  },
  'minimax-h3-optimized': {
    id: 'minimax-h3-optimized',
    label: 'MiniMax H3 优化版',
    historyModelId: 'minimax-h3-optimized',
    // 上游自部署优化版（君临 img.junliai.org 通道）：仅 768p（720p 按兼容规则也归到 768p）、
    // 参考图最多 9、参考视频/音频各 3。君临文档明确「H3 优化版支持 4–15 整数秒」，
    // 3 秒及以下会被上游以 400 invalid request body 拒绝。
    resolutions: ['768p'],
    aspects: ['16:9', '9:16', '1:1', '4:3', '3:4'],
    maxReferenceImages: () => 9,
    maxReferenceVideos: 3,
    maxReferenceAudios: 3,
    minSeconds: 4,
    maxSeconds: 15,
    upstreamModelFor: () => 'minimax-h3-optimized',
  },
  'muse-video': {
    id: 'muse-video',
    label: 'Muse Video',
    historyModelId: 'muse-video',
    // 君临（img.junliai.org）通用 /v1/videos 通道：480p/720p/1080p，比例 6 种，
    // 参考图/视频/音频各最多 10，时长 5–15 整数秒；统一一口价 180 积分。
    resolutions: ['480p', '720p', '1080p'],
    aspects: ['1:1', '16:9', '9:16', '4:3', '21:9', '3:4'],
    maxReferenceImages: () => 10,
    maxReferenceVideos: 10,
    maxReferenceAudios: 10,
    minSeconds: 5,
    maxSeconds: 15,
    upstreamModelFor: () => 'muse-video',
  },
};

export const VIDEO_MODEL_IDS = Object.keys(VIDEO_MODELS) as VideoModelId[];
export const VIDEO_DEFAULT_MODEL_ID: VideoModelId = 'minimax-h3';

/**
 * 暂时在前端隐藏的模型（模型有问题先下架展示）。
 * 只从创建页选择列表里隐藏，配置与生成链路代码全部保留，恢复时清空数组即可。
 * minimax-h3-768p：上游已下线（2026-10-28），由改造后的 minimax-h3（720p/1080p）替代。
 * minimax-h3：前端隐藏，改由默认展示的 minimax-h3-optimized（优化版）承接。
 */
export const HIDDEN_VIDEO_MODEL_IDS: VideoModelId[] = ['minimax-h3-768p', 'minimax-h3', 'grok-imagine-video-1.5'];

/** 图像模型：前端选择器隐藏（下架但保留配置与生成链路）。 */
export const HIDDEN_IMAGE_MODEL_IDS: string[] = ['Grok_Image'];

/** 把前端/历史传入的模型名归一化为内部 VideoModelId，非法值回退 minimax-h3。 */
export function normalizeVideoModelId(value: unknown): VideoModelId {
  if (value === 'minimax-h3' || value === 'minimax_h3' || value === '全参MinimaxH3') return 'minimax-h3';
  if (value === 'grok-imagine-video-1.5') return 'grok-imagine-video-1.5';
  if (value === 'minimax-h3-768p' || value === 'minimax_h3-768p' || value === 'minimax_h3_768p') return 'minimax-h3-768p';
  if (value === 'minimax-h3-optimized' || value === 'minimax_h3-optimized' || value === 'minimax_h3_optimized') return 'minimax-h3-optimized';
  if (value === 'muse-video' || value === 'muse_video' || value === 'Muse Video') return 'muse-video';
  return VIDEO_DEFAULT_MODEL_ID;
}

/** 取模型支持的时长范围（整数秒）——各上游要求不同，如优化版仅支持 4–15 秒。 */
export function getVideoSecondsRange(modelId: VideoModelId | string): { min: number; max: number } {
  const spec = VIDEO_MODELS[normalizeVideoModelId(modelId)];
  return { min: spec.minSeconds, max: spec.maxSeconds };
}

/**
 * 后台「请求记录」模型筛选：前端对外展示的 8 种模型（生图 6 + 生视频 2）。
 * 下拉固定展示这些名字；筛选时按 model_id 集合匹配（IN 查询）。
 * 注意视频历史记录落库的 model_id 是 historyModelId（如「全参MinimaxH3」），与展示名不同，这里统一映射。
 * 已下架模型（如 gemini-veo31、firefly-video）的旧记录不归入这八种，仅在「全部模型」下可见。
 */
export const GENERATION_RECORD_MODEL_FILTERS: Array<{ label: string; modelIds: string[] }> = [
  { label: 'GPT-image-2', modelIds: ['gpt-image-2'] },
  { label: 'GPT-image-2.5 Flare', modelIds: ['GPT-image-2.5-Flare'] },
  { label: 'GPT-image-2.5 Sunburst', modelIds: ['GPT-image-2.5-Sunburst'] },
  { label: 'GPT-image-2.6 Flare', modelIds: ['GPT-image-2.6-Flare'] },
  { label: 'GPT-image-2.6 Sunburst', modelIds: ['GPT-image-2.6-Sunburst'] },
  { label: 'Nano Banana Pro', modelIds: ['Nano_Banana_Pro'] },
  { label: 'Nano Banana 2.1', modelIds: ['Nano_Banana_2_1'] },
  { label: 'Nano Banana 3', modelIds: ['Nano_Banana_3'] },
  { label: 'Grok Image', modelIds: ['Grok_Image', 'grok-image', 'grok_image'] },
  { label: 'MiniMax H3', modelIds: ['全参MinimaxH3', 'minimax_h3', 'minimax-h3'] },
  { label: 'MiniMax H3 768p', modelIds: ['minimax_h3-768p', 'minimax-h3-768p'] },
  { label: 'MiniMax H3 优化版', modelIds: ['minimax-h3-optimized', 'minimax_h3-optimized'] },
  { label: 'grok-imagine-video-1.5', modelIds: ['grok-imagine-video-1.5'] },
  { label: 'Muse Video', modelIds: ['muse-video', 'muse_video'] },
];

/** 按下拉值（展示名）解析对应的 model_id 集合；未命中返回 null 交由调用方兜底。 */
export function resolveGenerationRecordModelFilter(value: string): { label: string; modelIds: string[] } | null {
  const normalized = String(value || '').trim();
  if (!normalized) return null;
  return GENERATION_RECORD_MODEL_FILTERS.find((item) => item.label === normalized) || null;
}

/** MiniMax H3（720p/1080p）按秒两档定价：总价 = 秒数 × 对应档每秒单价。 */
export type MinimaxVideoCreditPricing = {
  p720PerSecond: number;
  p1080PerSecond: number;
};

/** grok-imagine-video-1.5 两档定价。 */
export type GrokVideoCreditPricing = {
  p480Base: number;
  p720Base: number;
  excessPerSecond: number;
};

/** minimax_h3-768p：纯按秒计费（总价 = 秒数 × 每秒单价）。 */
export type MinimaxH3_768pVideoCreditPricing = {
  perSecond: number;
};

/** minimax-h3-optimized（MiniMax H3 优化版）：纯按秒计费（总价 = 秒数 × 每秒单价）。 */
export type MinimaxH3OptimizedVideoCreditPricing = {
  perSecond: number;
};

/** muse-video：统一一口价，不随清晰度/时长变化。 */
export type MuseVideoCreditPricing = {
  credits: number;
};

export type VideoCreditPricing = {
  minimax: MinimaxVideoCreditPricing;
  grok: GrokVideoCreditPricing;
  minimaxH3_768p: MinimaxH3_768pVideoCreditPricing;
  minimaxOptimized: MinimaxH3OptimizedVideoCreditPricing;
  muse: MuseVideoCreditPricing;
};

export type ModelCreditPricing = {
  gptImage2: GptImagePricing;
  gptImage25Flare: GptImagePricing;
  gptImage25Sunburst: GptImagePricing;
  gptImage26Flare: GptImagePricing;
  gptImage26Sunburst: GptImagePricing;
  gptImage2Adobe: GptImage2AdobeCreditPricing;
  nanoBanana: NanoBananaCreditPricing;
  nanoBanana21: NanoBanana21CreditPricing;
  nanoBanana3: NanoBanana3CreditPricing;
  grokImage: GrokImageCreditPricing;
  video: VideoCreditPricing;
  updatedAt: string;
};

export const DEFAULT_MODEL_CREDIT_PRICING: ModelCreditPricing = {
  gptImage2: { ...DEFAULT_GPT_IMAGE_PRICING },
  gptImage25Flare: { ...DEFAULT_GPT_IMAGE_PRICING },
  gptImage25Sunburst: {
    standard: 20,
    twoK: 34,
    twoKHigh: 48,
    fourK: 40,
    fourKHigh: 48,
  },
  // GPT-image-2.6 与 2.5 同结构定价：Flare 沿用 GPT 默认档，Sunburst 沿用 2.5 Sunburst 档。
  gptImage26Flare: { ...DEFAULT_GPT_IMAGE_PRICING },
  gptImage26Sunburst: {
    // 1K 站点售价按 2026-11-07 定价：上游 junli 1 积分/张，站点收 24 积分。
    standard: 24,
    twoK: 34,
    twoKHigh: 48,
    fourK: 40,
    fourKHigh: 48,
  },
  gptImage2Adobe: {
    oneK: 26,
  },
  nanoBanana: {
    oneK: 24,
    twoK: 24,
    fourK: 24,
    enhancement: 8,
  },
  nanoBanana21: {
    oneK: 26,
    twoK: 28,
    fourK: 28,
  },
  nanoBanana3: {
    oneK: 30,
    twoK: 34,
    fourK: 34,
    eightK: 42,
  },
  grokImage: {
    oneK: 20,
    twoK: 22,
  },
  video: {
    minimax: { p720PerSecond: 30, p1080PerSecond: 60 },
    grok: { p480Base: 180, p720Base: 320, excessPerSecond: 10 },
    minimaxH3_768p: { perSecond: 48 },
    minimaxOptimized: { perSecond: 48 },
    muse: { credits: 180 },
  },
  updatedAt: '',
};

function positiveCredit(value: unknown, fallback: number) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 100_000 ? parsed : fallback;
}

export function normalizeModelCreditPricing(value: unknown): ModelCreditPricing {
  const source = value && typeof value === 'object' ? value as Partial<ModelCreditPricing> : {};
  const banana: Partial<NanoBananaCreditPricing> = source.nanoBanana && typeof source.nanoBanana === 'object'
    ? source.nanoBanana
    : {};
  const gptImage2Adobe: Partial<GptImage2AdobeCreditPricing> = source.gptImage2Adobe && typeof source.gptImage2Adobe === 'object'
    ? source.gptImage2Adobe
    : {};
  // GPT-image-2.6 是后加的定价组：线上存量计价记录里没有这两个键，
  // 若直接丢给 normalizeGptImagePricing(undefined) 会回退成「GPT 默认档」（1K 20 / 2K 28 / 4K 34），
  // 而不是 2.6 自己的档位。这里用 2.6 默认值打底、再用存量记录覆盖，保证默认价能生效。
  const gptImage26Flare: Partial<GptImagePricing> =
    source.gptImage26Flare && typeof source.gptImage26Flare === 'object'
      ? source.gptImage26Flare as Partial<GptImagePricing>
      : {};
  const gptImage26Sunburst: Partial<GptImagePricing> =
    source.gptImage26Sunburst && typeof source.gptImage26Sunburst === 'object'
      ? source.gptImage26Sunburst as Partial<GptImagePricing>
      : {};
  const nanoBanana21: Partial<NanoBanana21CreditPricing> =
    source.nanoBanana21 && typeof source.nanoBanana21 === 'object'
      ? source.nanoBanana21 as Partial<NanoBanana21CreditPricing>
      : {};
  const nanoBanana3: Partial<NanoBanana3CreditPricing> =
    source.nanoBanana3 && typeof source.nanoBanana3 === 'object'
      ? source.nanoBanana3 as Partial<NanoBanana3CreditPricing>
      : {};
  const grokImage: Partial<GrokImageCreditPricing> =
    source.grokImage && typeof source.grokImage === 'object'
      ? source.grokImage as Partial<GrokImageCreditPricing>
      : {};
  // 视频定价为嵌套结构（{ minimax, grok, minimaxH3_768p }）。
  // 旧 minimax 扁平结构（{ p768Base, twoKBase, excessPerSecond }）对应的全参模型已下线，
  // 存量旧结构直接回退新默认值。
  const videoRaw = (source.video && typeof source.video === 'object' ? source.video : {}) as Partial<VideoCreditPricing>;
  const minimaxVideo: Partial<MinimaxVideoCreditPricing> = videoRaw.minimax || {};
  const grokVideo: Partial<GrokVideoCreditPricing> = videoRaw.grok || {};
  const minimaxH3_768pVideo: Partial<MinimaxH3_768pVideoCreditPricing> = videoRaw.minimaxH3_768p || {};
  const minimaxOptimizedVideo: Partial<MinimaxH3OptimizedVideoCreditPricing> = videoRaw.minimaxOptimized || {};
  const museVideo: Partial<MuseVideoCreditPricing> = videoRaw.muse || {};

  return {
    gptImage2: normalizeGptImagePricing(source.gptImage2),
    gptImage25Flare: normalizeGptImagePricing(source.gptImage25Flare),
    gptImage25Sunburst: normalizeGptImagePricing(source.gptImage25Sunburst),
    gptImage26Flare: normalizeGptImagePricing({ ...DEFAULT_MODEL_CREDIT_PRICING.gptImage26Flare, ...gptImage26Flare }),
    gptImage26Sunburst: normalizeGptImagePricing({ ...DEFAULT_MODEL_CREDIT_PRICING.gptImage26Sunburst, ...gptImage26Sunburst }),
    gptImage2Adobe: {
      oneK: positiveCredit(gptImage2Adobe.oneK, DEFAULT_MODEL_CREDIT_PRICING.gptImage2Adobe.oneK),
    },
    nanoBanana: {
      oneK: positiveCredit(banana.oneK, DEFAULT_MODEL_CREDIT_PRICING.nanoBanana.oneK),
      twoK: positiveCredit(banana.twoK, DEFAULT_MODEL_CREDIT_PRICING.nanoBanana.twoK),
      fourK: positiveCredit(banana.fourK, DEFAULT_MODEL_CREDIT_PRICING.nanoBanana.fourK),
      enhancement: positiveCredit(banana.enhancement, DEFAULT_MODEL_CREDIT_PRICING.nanoBanana.enhancement),
    },
    nanoBanana21: {
      oneK: positiveCredit(nanoBanana21.oneK, DEFAULT_MODEL_CREDIT_PRICING.nanoBanana21.oneK),
      twoK: positiveCredit(nanoBanana21.twoK, DEFAULT_MODEL_CREDIT_PRICING.nanoBanana21.twoK),
      fourK: positiveCredit(nanoBanana21.fourK, DEFAULT_MODEL_CREDIT_PRICING.nanoBanana21.fourK),
    },
    nanoBanana3: {
      oneK: positiveCredit(nanoBanana3.oneK, DEFAULT_MODEL_CREDIT_PRICING.nanoBanana3.oneK),
      twoK: positiveCredit(nanoBanana3.twoK, DEFAULT_MODEL_CREDIT_PRICING.nanoBanana3.twoK),
      fourK: positiveCredit(nanoBanana3.fourK, DEFAULT_MODEL_CREDIT_PRICING.nanoBanana3.fourK),
      eightK: positiveCredit(nanoBanana3.eightK, DEFAULT_MODEL_CREDIT_PRICING.nanoBanana3.eightK),
    },
    grokImage: {
      oneK: positiveCredit(grokImage.oneK, DEFAULT_MODEL_CREDIT_PRICING.grokImage.oneK),
      twoK: positiveCredit(grokImage.twoK, DEFAULT_MODEL_CREDIT_PRICING.grokImage.twoK),
    },
    video: {
      minimax: {
        p720PerSecond: positiveCredit(minimaxVideo.p720PerSecond, DEFAULT_MODEL_CREDIT_PRICING.video.minimax.p720PerSecond),
        p1080PerSecond: positiveCredit(minimaxVideo.p1080PerSecond, DEFAULT_MODEL_CREDIT_PRICING.video.minimax.p1080PerSecond),
      },
      grok: {
        p480Base: positiveCredit(grokVideo.p480Base, DEFAULT_MODEL_CREDIT_PRICING.video.grok.p480Base),
        p720Base: positiveCredit(grokVideo.p720Base, DEFAULT_MODEL_CREDIT_PRICING.video.grok.p720Base),
        excessPerSecond: positiveCredit(grokVideo.excessPerSecond, DEFAULT_MODEL_CREDIT_PRICING.video.grok.excessPerSecond),
      },
      minimaxH3_768p: {
        perSecond: positiveCredit(minimaxH3_768pVideo.perSecond, DEFAULT_MODEL_CREDIT_PRICING.video.minimaxH3_768p.perSecond),
      },
      minimaxOptimized: {
        perSecond: positiveCredit(minimaxOptimizedVideo.perSecond, DEFAULT_MODEL_CREDIT_PRICING.video.minimaxOptimized.perSecond),
      },
      muse: {
        credits: positiveCredit(museVideo.credits, DEFAULT_MODEL_CREDIT_PRICING.video.muse.credits),
      },
    },
    updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : '',
  };
}

export function getConfiguredImageCredits(
  pricing: ModelCreditPricing,
  modelId: string,
  imageSize: string,
  quality = '',
) {
  if (modelId === 'gpt-image-2' || modelId === 'GPT-image-2.5-Flare' || modelId === 'GPT-image-2.5-Sunburst'
    || modelId === 'GPT-image-2.6-Flare' || modelId === 'GPT-image-2.6-Sunburst') {
    const gptPricing = modelId === 'GPT-image-2.5-Flare'
      ? pricing.gptImage25Flare
      : modelId === 'GPT-image-2.5-Sunburst'
        ? pricing.gptImage25Sunburst
        : modelId === 'GPT-image-2.6-Flare'
          ? pricing.gptImage26Flare
          : modelId === 'GPT-image-2.6-Sunburst'
            ? pricing.gptImage26Sunburst
            : pricing.gptImage2;
    const normalizedQuality = String(quality).toLowerCase();
    if (imageSize === '2K') return normalizedQuality === 'high' ? gptPricing.twoKHigh : gptPricing.twoK;
    if (imageSize === '4K') return normalizedQuality === 'high' ? gptPricing.fourKHigh : gptPricing.fourK;
    return gptPricing.standard;
  }
  if (modelId === 'gpt-image-2-adobe') {
    return pricing.gptImage2Adobe.oneK;
  }
  if (modelId === 'Nano_Banana_Pro') {
    if (imageSize === '1K') return pricing.nanoBanana.oneK;
    if (imageSize === '4K') return pricing.nanoBanana.fourK;
    return pricing.nanoBanana.twoK;
  }
  // Banana 2.1 按尺寸分档：1K 26 / 2K 28 / 4K 28，且不叠加 AI 增强加价。
  if (modelId === 'Nano_Banana_2_1') {
    if (imageSize === '2K') return pricing.nanoBanana21.twoK;
    if (imageSize === '4K') return pricing.nanoBanana21.fourK;
    return pricing.nanoBanana21.oneK;
  }
  // Banana 3 与 2.1 同结构，按尺寸分档计价（1K/2K/4K/8K），不支持 AI 增强加价。
  if (modelId === 'Nano_Banana_3') {
    if (imageSize === '2K') return pricing.nanoBanana3.twoK;
    if (imageSize === '4K') return pricing.nanoBanana3.fourK;
    if (imageSize === '8K') return pricing.nanoBanana3.eightK;
    return pricing.nanoBanana3.oneK;
  }
  // Grok Image 只有 1K / 2K 两档，其余尺寸按 2K 计价。
  if (modelId === 'Grok_Image') {
    return imageSize === '1K' ? pricing.grokImage.oneK : pricing.grokImage.twoK;
  }
  return 1;
}

/**
 * Banana 3「拆图层」（background=AUTO）按张计费：从 prompt 中解析拆分层数。
 * 支持「拆成3张」「拆成5个图层」「3层」「5张」等写法；解析不到时按 1 张计（避免误扣）。
 * 结果夹在 1~10 之间，防止 prompt 中无关数字导致异常扣费。
 */
export function banana3LayerCount(prompt: string): number {
  const match = String(prompt || '').match(/拆成\s*(\d+)|(\d+)\s*(?:张|层|个图层)/);
  const raw = match ? (match[1] || match[2]) : '';
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 10 ? parsed : 1;
}

/**
 * 是否支持「去AI特征」：GPT 系（image2 / image2.5 / image2.6）的 junliai 渠道。
 * gpt-image-2-adobe（Adobe Firefly）走独立渠道，不支持。
 */
export function supportsDeai(modelId: string): boolean {
  return modelId === 'gpt-image-2'
    || modelId === 'GPT-image-2.5-Flare'
    || modelId === 'GPT-image-2.5-Sunburst'
    || modelId === 'GPT-image-2.6-Flare'
    || modelId === 'GPT-image-2.6-Sunburst';
}

/**
 * 「去AI特征」加价：GPT 系（image2 / image2.5 / image2.6）的 junliai 渠道，
 * 按清晰度 1K / 2K / 4K 分别叠加 4 / 6 / 8 积分。gpt-image-2 的 STANDARD 视作 1K。
 */
export function getDeaiSurcharge(imageSize: string): number {
  if (imageSize === '1K' || imageSize === 'STANDARD') return 4;
  if (imageSize === '2K') return 6;
  if (imageSize === '4K') return 8;
  return 0;
}

/** 视频固定价目基准：10 秒以内按底价计，超过 10 秒每秒追加。 */
export const VIDEO_BASE_SECONDS = 10;

/** 视频总积分 = 底价（按模型/清晰度） + max(0, 时长 - 10) × 每秒加价。 */
export function getConfiguredVideoCredits(
  pricing: ModelCreditPricing,
  modelId: VideoModelId | string,
  resolution: VideoResolution | string,
  seconds: number,
) {
  const normalizedModel = normalizeVideoModelId(modelId);
  const safeSeconds = Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 0;
  // muse-video：统一一口价，不随清晰度/时长变化。
  if (normalizedModel === 'muse-video') {
    return pricing.video.muse.credits;
  }
  // minimax_h3-768p：纯按秒计费，总价 = 秒数 × 每秒单价。
  if (normalizedModel === 'minimax-h3-768p') {
    return safeSeconds * pricing.video.minimaxH3_768p.perSecond;
  }
  // MiniMax H3 优化版（768p）：纯按秒计费，总价 = 秒数 × 每秒单价。
  if (normalizedModel === 'minimax-h3-optimized') {
    return safeSeconds * pricing.video.minimaxOptimized.perSecond;
  }
  const excess = Math.max(0, safeSeconds - VIDEO_BASE_SECONDS);
  if (normalizedModel === 'grok-imagine-video-1.5') {
    const base = resolution === '720p' ? pricing.video.grok.p720Base : pricing.video.grok.p480Base;
    return base + excess * pricing.video.grok.excessPerSecond;
  }
  // MiniMax H3（720p/1080p）：按秒计费，总价 = 秒数 × 对应档每秒单价。
  if (normalizedModel === 'minimax-h3') {
    const perSecond = resolution === '1080p'
      ? pricing.video.minimax.p1080PerSecond
      : pricing.video.minimax.p720PerSecond;
    return safeSeconds * perSecond;
  }
  return 0;
}

/** 视频参考图阶梯加价：前 5 张免费。 */
export const VIDEO_REFERENCE_IMAGE_FREE_COUNT = 5;
/** 视频参考图阶梯加价单价：第 6 张起每张 +30 积分（与时长、分辨率无关）。 */
export const VIDEO_EXTRA_REFERENCE_IMAGE_CREDITS = 30;

/**
 * 视频参考图加价积分 = max(0, 张数 - 5) × 30。
 * 只与参考图张数有关，不随视频时长和分辨率变化。
 * 调用方负责把张数按上游上限（9）截断后再传入。
 */
export function getVideoReferenceImageSurcharge(referenceImageCount: number) {
  const count = Number.isSafeInteger(referenceImageCount) && referenceImageCount > 0 ? referenceImageCount : 0;
  return Math.max(0, count - VIDEO_REFERENCE_IMAGE_FREE_COUNT) * VIDEO_EXTRA_REFERENCE_IMAGE_CREDITS;
}

/** 优化版按秒计价、muse-video 统一一口价，均已含参考图成本，不再叠加参考图阶梯加价。 */
export function supportsVideoReferenceImageSurcharge(modelId: unknown) {
  const normalized = normalizeVideoModelId(modelId);
  return normalized !== 'minimax-h3-optimized' && normalized !== 'muse-video';
}