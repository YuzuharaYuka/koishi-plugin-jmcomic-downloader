import { Schema } from 'koishi'
import {
  DEFAULT_OUTPUT,
  DEFAULT_SEARCH_LIMIT,
  DEFAULT_MENU_COLUMNS,
  DEFAULT_MENU_ROWS,
  DEFAULT_PROMPT_TIMEOUT,
  DEFAULT_CONCURRENCY,
  DEFAULT_TIMEOUT_SECONDS,
  DEFAULT_DOWNLOAD_RETRIES,
  DEFAULT_RETRY_DELAY_SECONDS,
  DEFAULT_REQUEST_INTERVAL_MS,
  DEFAULT_MAX_PAGES,
  DEFAULT_DOWNLOAD_COOLDOWN_SECONDS,
  DEFAULT_JPEG_QUALITY,
  DEFAULT_MAX_EDGE,
  DEFAULT_IMAGE_SEND_DELAY,
  DEFAULT_FILE_SEND_METHOD,
  DEFAULT_DOWNLOAD_PATH,
  DEFAULT_CACHE_MINUTES,
  DEFAULT_SHOW_TAGS,
  DEFAULT_SHOW_LINK,
  DEFAULT_USE_FORWARD,
  DEFAULT_PREPEND_ID,
} from './constants'
import { clamp, toInt, normalizeOrder, normalizeTime } from './utils'
import type { Config as JmConfig } from './types'
const DEFAULTS: JmConfig = {
  defaultOutput: DEFAULT_OUTPUT,
  searchMode: 'menu',
  enableLinkRecognition: false,
  defaultPassword: '',
  searchOrder: 'mv',
  searchTime: 'a',
  menuMode: { columns: DEFAULT_MENU_COLUMNS, maxRows: DEFAULT_MENU_ROWS },
  textMode: {
    searchResultLimit: DEFAULT_SEARCH_LIMIT,
    showTags: DEFAULT_SHOW_TAGS,
    showLink: DEFAULT_SHOW_LINK,
  },
  promptTimeout: DEFAULT_PROMPT_TIMEOUT,
  downloadConcurrency: DEFAULT_CONCURRENCY,
  downloadTimeout: DEFAULT_TIMEOUT_SECONDS,
  downloadRetries: DEFAULT_DOWNLOAD_RETRIES,
  retryDelay: DEFAULT_RETRY_DELAY_SECONDS,
  maxPages: DEFAULT_MAX_PAGES,
  downloadCooldown: DEFAULT_DOWNLOAD_COOLDOWN_SECONDS,
  requestInterval: DEFAULT_REQUEST_INTERVAL_MS,
  imageCompression: {
    quality: DEFAULT_JPEG_QUALITY,
    maxEdge: DEFAULT_MAX_EDGE,
  },
  antiGzip: { enabled: true },
  imageSendDelay: DEFAULT_IMAGE_SEND_DELAY,
  useForwardForDownload: DEFAULT_USE_FORWARD,
  downloadPath: DEFAULT_DOWNLOAD_PATH,
  fileSendMethod: DEFAULT_FILE_SEND_METHOD,
  prependIdToFile: DEFAULT_PREPEND_ID,
  outputPassword: true,
  cacheMaxAge: DEFAULT_CACHE_MINUTES,
  apiServers: [],
  imageHost: '',
  logLevel: 'info',
}

const LOG_LEVELS: JmConfig['logLevel'][] = ['silent', 'error', 'warn', 'info', 'debug']

function resolveLogLevel(input: any): JmConfig['logLevel'] {
  const level = input.logLevel
  // Keep existing debug booleans working after the switch to log levels.
  if (input.debug === true && (!LOG_LEVELS.includes(level) || level === DEFAULTS.logLevel)) return 'debug'
  return LOG_LEVELS.includes(level) ? level : DEFAULTS.logLevel
}

const Config = Schema.intersect([
  Schema.object({
    defaultOutput: Schema.union([
      Schema.const('pdf').description('PDF'),
      Schema.const('zip').description('ZIP'),
      Schema.const('img').description('逐张图片'),
    ])
      .role('radio')
      .description('下载时默认使用的输出格式，可用 `-p` / `-z` / `-i` 临时覆盖')
      .default(DEFAULTS.defaultOutput),
    searchMode: Schema.union([
      Schema.const('menu').description('图片菜单'),
      Schema.const('text').description('文字列表'),
    ])
      .role('radio')
      .description('搜索结果与详情的默认展示方式，搜索时可用 `--menu` / `--text` 临时覆盖')
      .default(DEFAULTS.searchMode),
    enableLinkRecognition: Schema.boolean()
      .description('消息含 JM 链接时自动下载')
      .default(DEFAULTS.enableLinkRecognition),
  }).description('基础'),

  Schema.object({
    searchOrder: Schema.union([
      Schema.const('mv').description('观看量'),
      Schema.const('mr').description('最新发布'),
      Schema.const('tf').description('点赞量'),
      Schema.const('mp').description('图片数'),
    ])
      .role('radio')
      .description('默认排序方式，可用 `-s` 临时覆盖')
      .default(DEFAULTS.searchOrder),
    searchTime: Schema.union([
      Schema.const('a').description('全部'),
      Schema.const('t').description('今日'),
      Schema.const('w').description('本周'),
      Schema.const('m').description('本月'),
    ])
      .role('radio')
      .description('默认时间范围，可用 `-t` 临时覆盖；非“全部”时只支持按观看量排序')
      .default(DEFAULTS.searchTime),
    menuMode: Schema.object({
      columns: Schema.number()
        .min(1).max(5).step(1)
        .role('slider')
        .description('每行显示的卡片数')
        .default(DEFAULTS.menuMode.columns),
      maxRows: Schema.number()
        .min(1).max(5).step(1)
        .role('slider')
        .description('最多显示的行数')
        .default(DEFAULTS.menuMode.maxRows),
    }).description('图片菜单'),
    textMode: Schema.object({
      searchResultLimit: Schema.number()
        .min(1).max(25).step(1)
        .description('每页条数')
        .default(DEFAULTS.textMode.searchResultLimit),
      showTags: Schema.boolean().description('显示标签').default(DEFAULTS.textMode.showTags),
      showLink: Schema.boolean().description('显示链接').default(DEFAULTS.textMode.showLink),
    }).description('文字列表'),
    promptTimeout: Schema.number()
      .min(10).max(300).step(1)
      .description('等待用户回复的秒数')
      .default(DEFAULTS.promptTimeout),
  }).description('搜索与交互'),

  Schema.object({
    defaultPassword: Schema.string()
      .role('secret')
      .description('PDF / ZIP 默认密码，留空表示不加密；`-k` 可临时覆盖')
      .default(DEFAULTS.defaultPassword),
    downloadConcurrency: Schema.number()
      .min(1).max(20).step(1)
      .role('slider')
      .description('图片下载并发数（1–20）')
      .default(DEFAULTS.downloadConcurrency),
    maxPages: Schema.number()
      .min(0).max(5000).step(1)
      .description('单次最大页数，`0` 表示不限制')
      .default(DEFAULTS.maxPages),
    downloadCooldown: Schema.number()
      .min(0).max(3600).step(5)
      .description('同一作品重复下载的冷却时间（秒），`0` 关闭')
      .default(DEFAULTS.downloadCooldown),
  }).description('下载'),

  Schema.object({
    downloadTimeout: Schema.number()
      .min(10).max(600).step(1)
      .description('单页图片请求超时（秒）')
      .default(DEFAULTS.downloadTimeout),
    downloadRetries: Schema.number()
      .min(0).max(5).step(1)
      .role('slider')
      .description('单页失败后的重试次数')
      .default(DEFAULTS.downloadRetries),
    retryDelay: Schema.number()
      .min(0).max(60).step(1)
      .description('重试基础间隔（秒），逐次翻倍')
      .default(DEFAULTS.retryDelay),
    requestInterval: Schema.number()
      .min(0).max(3000).step(50)
      .description('API 请求间隔（毫秒）')
      .default(DEFAULTS.requestInterval),
  }).description('网络与重试'),

  Schema.object({
    imageCompression: Schema.object({
      quality: Schema.number()
        .min(60).max(100).step(1)
        .role('slider')
        .description('JPEG 质量')
        .default(DEFAULTS.imageCompression.quality),
      maxEdge: Schema.number()
        .min(0).max(8000).step(100)
        .role('slider')
        .description('长边上限（像素），`0` 表示不缩放')
        .default(DEFAULTS.imageCompression.maxEdge),
    }),
    antiGzip: Schema.object({
      enabled: Schema.boolean()
        .description('为图片菜单、详情和逐张图片叠加随机水印')
        .default(DEFAULTS.antiGzip.enabled),
    }),
  }).description('图片处理'),

  Schema.object({
    fileSendMethod: Schema.union([
      Schema.const('file').description('本地路径（path）'),
      Schema.const('buffer').description('文件内容（buffer）'),
    ])
      .role('radio')
      .description('PDF / ZIP 的发送方式；协议端读不到本地路径时选 `buffer`')
      .default(DEFAULTS.fileSendMethod),
    prependIdToFile: Schema.boolean()
      .description('PDF / ZIP 文件名前加 JM 编号')
      .default(DEFAULTS.prependIdToFile),
    outputPassword: Schema.boolean()
      .description('任务完成后在消息中输出 PDF / ZIP 的密码')
      .default(DEFAULTS.outputPassword),
    imageSendDelay: Schema.number()
      .min(0).max(10).step(1)
      .description('逐张图片发送间隔（秒）')
      .default(DEFAULTS.imageSendDelay),
    useForwardForDownload: Schema.boolean()
      .description('QQ / OneBot 使用合并转发发送逐张图片')
      .default(DEFAULTS.useForwardForDownload),
  }).description('发送'),

  Schema.object({
    downloadPath: Schema.string()
      .description('下载目录；相对路径基于 Koishi 运行目录')
      .default(DEFAULTS.downloadPath),
    cacheMaxAge: Schema.number()
      .min(0).max(1440).step(1)
      .description('接口缓存（分钟），`0` 表示关闭')
      .default(DEFAULTS.cacheMaxAge),
  }).description('存储'),

  Schema.object({
    apiServers: Schema.array(Schema.string())
      .description('手动 API 域名，留空自动获取')
      .default([]),
    imageHost: Schema.string()
      .description('手动图片 CDN，留空自动选择')
      .default(DEFAULTS.imageHost),
    logLevel: Schema.union([
      Schema.const('error').description('仅错误'),
      Schema.const('warn').description('警告和错误'),
      Schema.const('info').description('关键日志、警告和错误'),
      Schema.const('debug').description('全部日志（调试）'),
      Schema.const('silent').description('关闭日志'),
    ])
      .role('radio')
      .description('日志输出范围')
      .default(DEFAULTS.logLevel),
  }).description('高级').collapse(),
])

function normalizeConfig(rawConfig: any = {}): JmConfig {
  const input = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  const menu = input.menuMode && typeof input.menuMode === 'object' ? input.menuMode : {}
  const text = input.textMode && typeof input.textMode === 'object' ? input.textMode : {}
  const compression = input.imageCompression && typeof input.imageCompression === 'object'
    ? input.imageCompression
    : {}
  const antiGzip = input.antiGzip && typeof input.antiGzip === 'object' ? input.antiGzip : {}

  const config = {
    defaultOutput: ['pdf', 'zip', 'img'].includes(input.defaultOutput) ? input.defaultOutput : DEFAULTS.defaultOutput,
    searchMode: input.searchMode === 'text' ? 'text' : DEFAULTS.searchMode,
    enableLinkRecognition: !!input.enableLinkRecognition,
    defaultPassword: typeof input.defaultPassword === 'string' ? input.defaultPassword.trim() : '',
    searchOrder: normalizeOrder(input.searchOrder, DEFAULTS.searchOrder) || DEFAULTS.searchOrder,
    searchTime: normalizeTime(input.searchTime, DEFAULTS.searchTime) || DEFAULTS.searchTime,
    menuMode: {
      columns: clamp(toInt(menu.columns, DEFAULTS.menuMode.columns), 1, 5),
      maxRows: clamp(toInt(menu.maxRows, DEFAULTS.menuMode.maxRows), 1, 5),
    },
    textMode: {
      searchResultLimit: clamp(
        toInt(text.searchResultLimit ?? input.searchResultLimit, DEFAULTS.textMode.searchResultLimit),
        1,
        25,
      ),
      showTags: (text.showTags ?? input.showTags) !== false,
      showLink: (text.showLink ?? input.showLink) !== false,
    },
    promptTimeout: clamp(toInt(input.promptTimeout, DEFAULTS.promptTimeout), 10, 300),
    downloadConcurrency: clamp(toInt(input.downloadConcurrency, DEFAULTS.downloadConcurrency), 1, 20),
    downloadTimeout: clamp(toInt(input.downloadTimeout, DEFAULTS.downloadTimeout), 10, 600),
    downloadRetries: clamp(toInt(input.downloadRetries, DEFAULTS.downloadRetries), 0, 5),
    retryDelay: clamp(toInt(input.retryDelay, DEFAULTS.retryDelay), 0, 60),
    maxPages: clamp(toInt(input.maxPages, DEFAULTS.maxPages), 0, 5000),
    downloadCooldown: clamp(toInt(input.downloadCooldown, DEFAULTS.downloadCooldown), 0, 3600),
    requestInterval: clamp(toInt(input.requestInterval, DEFAULTS.requestInterval), 0, 3000),
    imageCompression: {
      quality: clamp(toInt(compression.quality, DEFAULTS.imageCompression.quality), 60, 100),
      maxEdge: clamp(toInt(compression.maxEdge, DEFAULTS.imageCompression.maxEdge), 0, 8000),
    },
    antiGzip: { enabled: antiGzip.enabled !== false },
    imageSendDelay: clamp(toInt(input.imageSendDelay, DEFAULTS.imageSendDelay), 0, 10),
    useForwardForDownload: input.useForwardForDownload === undefined
      ? DEFAULTS.useForwardForDownload
      : !!input.useForwardForDownload,
    downloadPath: typeof input.downloadPath === 'string' && input.downloadPath.trim()
      ? input.downloadPath.trim()
      : DEFAULTS.downloadPath,
    fileSendMethod: input.fileSendMethod === 'buffer' ? 'buffer' : DEFAULTS.fileSendMethod,
    prependIdToFile: input.prependIdToFile !== false,
    outputPassword: input.outputPassword !== false,
    cacheMaxAge: clamp(toInt(input.cacheMaxAge, DEFAULTS.cacheMaxAge), 0, 1440),
    apiServers: Array.isArray(input.apiServers)
      ? input.apiServers.map((item) => String(item || '').trim()).filter(Boolean)
      : [],
    imageHost: typeof input.imageHost === 'string' ? input.imageHost.trim() : '',
    logLevel: resolveLogLevel(input),
  }
  if (config.searchTime !== 'a') config.searchOrder = 'mv'
  return config as Config
}

export interface Config extends JmConfig {}
export { Config, normalizeConfig, DEFAULTS }
