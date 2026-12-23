import { createDecipheriv } from 'crypto'
import type { Context } from 'koishi'
import {
  USER_AGENT,
  WEB_HOST,
  APP_VERSION,
  APP_TOKEN_SECRET,
  APP_CONTENT_SECRET,
  APP_DATA_SECRET,
  DOMAIN_SERVER_SECRET,
  DOMAIN_SERVER_URLS,
  DEFAULT_API_SERVERS,
  DEFAULT_IMAGE_HOSTS,
  SERVER_BOOTSTRAP_TTL_MS,
  SERVER_FAILURE_TTL_MS,
  REQUEST_TIMEOUT_MS,
  REQUEST_MAX_SERVERS,
  MAX_IMAGE_BYTES,
  SCRAMBLE_DEFAULT,
} from './constants'
import {
  getErrorMessage,
  abortError,
  sleepAbortable,
  hashText,
  singleLine,
  normalizeHost,
  normalizeImageBase,
  normalizeOrder,
  normalizeTime,
  apiOrder,
} from './utils'
import { logger } from './logger'
import type { Album, Chapter, Config, SearchResult } from './types'
const MAX_SCRAMBLE_CACHE = 500
class JmNotFoundError extends Error {
  constructor(message: string = '作品不存在或已被删除') {
    super(message)
    this.name = 'JmNotFoundError'
  }
}

function stripBom(text) {
  return String(text ?? '').replace(/^[\s\uFEFF]+/, '')
}

function decryptAesEcbBase64(cipherText, keyString) {
  const decipher = createDecipheriv('aes-256-ecb', Buffer.from(keyString, 'utf8'), null)
  decipher.setAutoPadding(true)
  return Buffer.concat([
    decipher.update(String(cipherText).trim(), 'base64'),
    decipher.final(),
  ]).toString('utf8')
}

function decryptApiText(text, timestamp) {
  const payload = JSON.parse(stripBom(text))
  if (payload && payload.code !== undefined && Number(payload.code) !== 200) {
    throw new Error(payload.msg || payload.message || payload.error || `JM API 返回错误码 ${payload.code}`)
  }
  let data = payload ? payload.data : payload
  if (typeof data === 'string') {
    const key = hashText(`${timestamp}${APP_DATA_SECRET}`, 'md5')
    data = JSON.parse(stripBom(decryptAesEcbBase64(data, key)))
  }
  if (data === undefined) data = payload
  return data
}

function parseServerList(text) {
  const cleaned = stripBom(text).trim()
  if (!cleaned) return []
  const key = hashText(DOMAIN_SERVER_SECRET, 'md5')
  const json = stripBom(decryptAesEcbBase64(cleaned, key))
  const parsed = JSON.parse(json)
  return normalizeServerList(Array.isArray(parsed.Server) ? parsed.Server : [])
}

function normalizeServerList(values) {
  const result = []
  const seen = new Set()
  for (const value of Array.isArray(values) ? values : []) {
    const host = normalizeHost(value)
    if (!host || !host.includes('.') || seen.has(host)) continue
    seen.add(host)
    result.push(host)
  }
  return result
}

function normalizeImageHosts(values) {
  const result = []
  const seen = new Set()
  for (const value of Array.isArray(values) ? values : []) {
    const base = normalizeImageBase(value)
    if (!base || seen.has(base)) continue
    seen.add(base)
    result.push(base)
  }
  return result
}

function buildAuthHeaders(timestamp, secret = APP_TOKEN_SECRET) {
  return {
    'user-agent': USER_AGENT,
    'accept': 'application/json, text/plain, */*',
    'token': hashText(`${timestamp}${secret}`, 'md5'),
    'tokenparam': `${timestamp},${APP_VERSION}`,
  }
}

function asTextList(value) {
  if (Array.isArray(value)) return value.map((item) => singleLine(item)).filter(Boolean)
  if (value === null || value === undefined || value === '') return []
  return [singleLine(value)].filter(Boolean)
}

function safeSegmentId(value) {
  const id = String(value ?? '').trim()
  if (!id || id === '.' || id === '..' || /[\\/]/.test(id)) return ''
  return id
}

function isValidAlbumId(value) {
  return /^\d+$/.test(String(value ?? '').trim())
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isValidListData(data) {
  if (Array.isArray(data)) return true
  if (!isRecord(data)) return false
  if (Array.isArray(data.content) || Array.isArray(data.list)) return true
  return data.redirect_aid !== undefined && data.redirect_aid !== null && String(data.redirect_aid).trim() !== ''
}

function isValidAlbumData(data) {
  return isRecord(data) && isValidAlbumId(data.id) && data.name !== null && data.name !== undefined
}

function isValidChapterData(data) {
  return isRecord(data) && safeSegmentId(data.id) !== '' && Array.isArray(data.images)
}

function isValidSettingData(data) {
  return isRecord(data) && Object.keys(data).length > 0
}

function normalizeSeries(series) {
  if (!Array.isArray(series)) return []
  return series
    .map((item, index) => {
      const id = safeSegmentId(item?.id ?? item?.photo_id ?? '')
      return {
        id,
        name: singleLine(item?.name ?? ''),
        sort: Number(item?.sort ?? item?.index ?? index + 1) || index + 1,
      }
    })
    .filter((item) => item.id)
}

function normalizeSearchItem(raw) {
  const rawCategory = raw?.category
  const category = typeof rawCategory === 'string'
    ? rawCategory
    : rawCategory?.title ?? rawCategory?.name ?? ''
  return {
    id: String(raw?.id ?? ''),
    title: singleLine(raw?.name ?? ''),
    authors: asTextList(raw?.author ?? raw?.authors),
    category: singleLine(category),
    tags: asTextList(raw?.tags),
    cover: String(raw?.image ?? ''),
    updatedAt: Number(raw?.update_at) || 0,
  }
}

function normalizeAlbum(raw) {
  const id = isValidAlbumId(raw?.id) ? String(raw.id).trim() : ''
  const seriesId = safeSegmentId(raw?.series_id ?? '')
  return {
    id,
    name: singleLine(raw?.name || `JM${id}`),
    authors: asTextList(raw?.author ?? raw?.authors),
    tags: asTextList(raw?.tags),
    works: asTextList(raw?.works),
    actors: asTextList(raw?.actors),
    description: String(raw?.description ?? '').trim(),
    totalPhotos: Number(raw?.total_photos) || 0,
    views: Number(raw?.total_views) || 0,
    likes: Number(raw?.likes) || 0,
    commentCount: Number(raw?.comment_total) || 0,
    series: normalizeSeries(raw?.series),
    seriesId,
    addedAt: raw?.addtime ?? '',
  }
}

function normalizeChapter(raw) {
  return {
    id: safeSegmentId(raw?.id ?? ''),
    name: singleLine(raw?.name ?? ''),
    images: Array.isArray(raw?.images) ? raw.images.map((item) => String(item || '')).filter(Boolean) : [],
    series: normalizeSeries(raw?.series),
    seriesId: safeSegmentId(raw?.series_id ?? ''),
    tags: String(raw?.tags ?? ''),
  }
}

function normalizeList(data) {
  let rawItems = []
  let total = null
  if (Array.isArray(data)) {
    rawItems = data
  } else if (data && typeof data === 'object') {
    rawItems = Array.isArray(data.content) ? data.content : Array.isArray(data.list) ? data.list : []
    if (data.total !== undefined && data.total !== null && String(data.total).trim() !== '' && Number.isFinite(Number(data.total))) {
      total = Number(data.total)
    }
  }
  return {
    items: rawItems.map(normalizeSearchItem).filter((item) => item.id),
    total,
    redirectId: data && !Array.isArray(data) && data.redirect_aid ? String(data.redirect_aid) : null,
  }
}

class IntervalLimiter {
  intervalMs: number
  chain: Promise<unknown>
  last: number

  constructor(intervalMs: number) {
    this.intervalMs = Math.max(0, Number(intervalMs) || 0)
    this.chain = Promise.resolve()
    this.last = 0
  }

  wait(signal?: AbortSignal): Promise<void> {
    const run = async () => {
      const wait = this.last + this.intervalMs - Date.now()
      if (wait > 0) await sleepAbortable(wait, signal)
      this.last = Date.now()
    }
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => undefined)
    return next
  }
}

const IMAGE_PREALLOCATE_LIMIT = 4 * 1024 * 1024

function shouldPreallocateImage(contentLength: number, maxBytes = MAX_IMAGE_BYTES): boolean {
  return contentLength > 0 && contentLength <= maxBytes && contentLength <= IMAGE_PREALLOCATE_LIMIT
}

async function readLimitedImage(raw, maxBytes = MAX_IMAGE_BYTES) {
  const contentType = raw.headers?.get?.('content-type') ?? ''
  if (contentType && !/^(image\/|application\/octet-stream)/i.test(contentType)) {
    await raw.body?.cancel?.().catch(() => undefined)
    throw new Error(`返回内容不是图片：${contentType}`)
  }
  const contentLength = Math.max(0, Math.floor(Number(raw.headers?.get?.('content-length') ?? '') || 0))
  if (contentLength > maxBytes) {
    await raw.body?.cancel?.().catch(() => undefined)
    throw new Error('图片体积超过上限')
  }
  if (!raw.body) return { buffer: Buffer.alloc(0), contentType }
  const reader = raw.body.getReader()
  // 不可信的大 Content-Length 不预分配，实际读取时按块收集并在超限时中止。
  let preallocated = shouldPreallocateImage(contentLength, maxBytes) ? Buffer.allocUnsafe(contentLength) : null
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value?.byteLength) continue
      const nextTotal = total + value.byteLength
      if (nextTotal > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error('图片体积超过上限')
      }
      if (preallocated) {
        if (nextTotal <= preallocated.length) {
          preallocated.set(value, total)
        } else {
          chunks.push(preallocated.subarray(0, total), value)
          preallocated = null
        }
      } else {
        chunks.push(value)
      }
      total = nextTotal
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  }
  if (!total) throw new Error('下载到的图片为空')
  const buffer = preallocated
    ? (total === preallocated.length ? preallocated : preallocated.subarray(0, total))
    : Buffer.concat(chunks, total)
  return { buffer, contentType }
}

class JmApiClient {
  ctx: Context
  config: Config
  servers: string[]
  bootstrapAt: number
  bootstrapPromise: Promise<string[]> | null
  serverFailures: Map<string, number>
  cache: Map<string, { value: any; at: number }>
  setting: any
  settingPromise: Promise<any> | null
  scrambleCache: Map<string, number>
  mainWebHost: string
  limiter: IntervalLimiter

  constructor(ctx: Context, config: Config) {
    this.ctx = ctx
    this.config = config
    this.servers = []
    this.bootstrapAt = 0
    this.bootstrapPromise = null
    this.serverFailures = new Map()
    this.cache = new Map()
    this.setting = null
    this.settingPromise = null
    this.scrambleCache = new Map()
    this.mainWebHost = WEB_HOST
    this.limiter = new IntervalLimiter(config.requestInterval)
  }

  orderedServers(): string[] {
    const now = Date.now()
    const healthy = []
    const failed = []
    for (const server of this.servers) {
      const at = this.serverFailures.get(server)
      if (at && now - at < SERVER_FAILURE_TTL_MS) failed.push([at, server])
      else healthy.push(server)
    }
    failed.sort((a, b) => a[0] - b[0])
    return [...healthy, ...failed.map((item) => item[1])]
  }

  markFailure(server: string): void {
    this.serverFailures.set(server, Date.now())
  }

  clearFailure(server: string): void {
    this.serverFailures.delete(server)
  }

  moveServerFront(server: string): void {
    const index = this.servers.indexOf(server)
    if (index > 0) {
      this.servers.splice(index, 1)
      this.servers.unshift(server)
    }
  }

  cacheGet(key: string): any {
    if (!(this.config.cacheMaxAge > 0)) return undefined
    const item = this.cache.get(key)
    if (!item) return undefined
    if (Date.now() - item.at > this.config.cacheMaxAge * 60_000) {
      this.cache.delete(key)
      return undefined
    }
    return item.value
  }

  cacheSet(key: string, value: unknown): void {
    if (!(this.config.cacheMaxAge > 0)) return
    this.cache.delete(key)
    this.cache.set(key, { value, at: Date.now() })
    while (this.cache.size > 200) this.cache.delete(this.cache.keys().next().value)
  }

  async bootstrap(force = false): Promise<string[]> {
    if (!force && this.servers.length && Date.now() - this.bootstrapAt < SERVER_BOOTSTRAP_TTL_MS) return this.servers
    if (this.bootstrapPromise) return this.bootstrapPromise
    this.bootstrapPromise = (async () => {
      let discovered = []
      for (const url of DOMAIN_SERVER_URLS) {
        try {
          const response = await this.ctx.http(url, {
            method: 'GET',
            responseType: 'text',
            timeout: REQUEST_TIMEOUT_MS,
            headers: { 'user-agent': USER_AGENT },
          })
          discovered = parseServerList(response && response.data)
          if (discovered.length) break
        } catch (error) {
          logger.debug(`域名线路请求失败（${url}）：${getErrorMessage(error)}`)
        }
      }
      const previous = this.servers.length ? this.servers : []
      const manual = normalizeServerList(this.config.apiServers)
      const list = normalizeServerList([
        ...manual,
        ...discovered,
        ...previous,
        ...DEFAULT_API_SERVERS,
      ])
      if (!list.length) throw new Error('没有可用的 JMComic API 线路')
      this.servers = list
      this.bootstrapAt = Date.now()
      if (discovered.length) logger.debug(`已发现 ${discovered.length} 条 API 线路`)
      return list
    })()
    try {
      return await this.bootstrapPromise
    } finally {
      this.bootstrapPromise = null
    }
  }

  async requestText(path: string, options: any = {}): Promise<{ text: string; ts: number; server: string }> {
    const timeout = options.timeoutMs ?? REQUEST_TIMEOUT_MS
    const secret = options.secret || APP_TOKEN_SECRET
    let retried = false
    let lastError
    for (;;) {
      await this.bootstrap()
      const candidates = this.orderedServers().slice(0, REQUEST_MAX_SERVERS)
      for (const server of candidates) {
        if (options.signal?.aborted) throw abortError(options.signal)
        try {
          await this.limiter.wait(options.signal)
          const ts = Math.floor(Date.now() / 1000)
          const response = await this.ctx.http(`https://${server}${path}`, {
            method: 'GET',
            responseType: 'text',
            timeout,
            signal: options.signal,
            headers: buildAuthHeaders(ts, secret),
          })
          const text = typeof response?.data === 'string' ? response.data : String(response?.data ?? '')
          if (!text.trim()) throw new Error('API 返回了空响应')
          let effective = server
          try {
            const host = normalizeHost(new URL(response?.url).hostname)
            if (host && this.servers.includes(host)) effective = host
          } catch {}
          this.clearFailure(effective)
          this.moveServerFront(effective)
          return { text, ts, server: effective }
        } catch (error) {
          if (options.signal?.aborted) throw abortError(options.signal)
          lastError = error
          this.markFailure(server)
          logger.debug(`API 请求失败（${server}${path.split('?')[0]}）：${getErrorMessage(error)}`)
        }
      }
      if (!retried) {
        retried = true
        try { await this.bootstrap(true) } catch {}
        continue
      }
      break
    }
    throw new Error(`API 请求失败：${getErrorMessage(lastError)}`)
  }

  async requestApi(path: string, options: any = {}): Promise<{ data: any; server: string | null }> {
    if (!options.noCache) {
      const cached = this.cacheGet(path)
      if (cached !== undefined) {
        if (!options.validate || options.validate(cached)) return { data: cached, server: null }
        this.cache.delete(path)
      }
    }
    let lastError
    for (let attempt = 0; attempt < 2; attempt++) {
      const { text, ts, server } = await this.requestText(path, options)
      let data
      try {
        data = decryptApiText(text, ts)
      } catch (error) {
        this.markFailure(server)
        logger.debug(`API 响应解析失败（${server}）：${getErrorMessage(error)}`)
        lastError = error
        if (attempt === 0) continue
        throw error
      }
      // 校验必须在写入缓存之前完成；畸形响应标记线路失败并换线重试。
      if (options.validate && !options.validate(data)) {
        const error = new Error(`JM API 返回的数据无效：${path.split('?')[0]}`)
        this.markFailure(server)
        logger.debug(`API 响应校验失败（${server}）：${getErrorMessage(error)}`)
        lastError = error
        if (attempt === 0) continue
        throw error
      }
      if (!options.noCache) this.cacheSet(path, data)
      return { data, server }
    }
    throw new Error(`JM API 返回的数据无法解析：${getErrorMessage(lastError)}`)
  }

  async search(keyword: string, options: any = {}): Promise<SearchResult> {
    const page = Math.max(1, Number(options.page) || 1)
    const order = normalizeOrder(options.order, 'mv') || 'mv'
    const time = normalizeTime(options.time, 'a') || 'a'
    const params = new URLSearchParams({
      search_query: String(keyword ?? ''),
      page: String(page),
      o: apiOrder(order, time),
      t: time,
      c: '0',
      main_tag: '0',
    })
    const { data } = await this.requestApi(`/search?${params}`, { signal: options.signal, validate: isValidListData })
    return normalizeList(data)
  }

  async browse(options: any = {}): Promise<SearchResult> {
    const page = Math.max(1, Number(options.page) || 1)
    const order = normalizeOrder(options.order, 'mv') || 'mv'
    const time = normalizeTime(options.time, 'a') || 'a'
    const params = new URLSearchParams({
      page: String(page),
      order: '',
      c: '0',
      o: apiOrder(order, time),
    })
    const { data } = await this.requestApi(`/categories/filter?${params}`, { signal: options.signal, validate: isValidListData })
    return normalizeList(data)
  }

  async latest(page = 1, options: any = {}): Promise<SearchResult> {
    const { data } = await this.requestApi(`/latest?page=${Math.max(1, Number(page) || 1)}`, { signal: options.signal, validate: isValidListData })
    return normalizeList(data)
  }

  async getAlbum(albumId: string | number, options: any = {}): Promise<Album> {
    const id = String(albumId ?? '').trim()
    if (!isValidAlbumId(id)) throw new JmNotFoundError(`作品编号无效：${id || '(空)'}`)
    const { data } = await this.requestApi(`/album?id=${encodeURIComponent(id)}`, {
      signal: options.signal,
      validate: isValidAlbumData,
    })
    if (!isValidAlbumData(data)) {
      throw new JmNotFoundError(`作品 ${id} 不存在或已被删除`)
    }
    return normalizeAlbum(data)
  }

  async getChapter(chapterId: string | number, options: any = {}): Promise<Chapter> {
    const id = safeSegmentId(chapterId)
    if (!id) throw new JmNotFoundError(`章节编号无效：${String(chapterId ?? '')}`)
    const { data } = await this.requestApi(`/chapter?id=${encodeURIComponent(id)}`, {
      signal: options.signal,
      validate: isValidChapterData,
    })
    if (!isValidChapterData(data)) {
      throw new JmNotFoundError(`章节 ${id} 不存在`)
    }
    const chapter = normalizeChapter(data)
    if (!chapter.images.length && !options.allowEmpty) {
      throw new JmNotFoundError(`章节 ${id} 没有可用图片`)
    }
    return chapter
  }

  async getSetting(options: any = {}): Promise<any> {
    if (this.setting) return this.setting
    if (!this.settingPromise) {
      this.settingPromise = (async () => {
        const { data } = await this.requestApi('/setting', { signal: options.signal, validate: isValidSettingData })
        if (!isValidSettingData(data)) throw new Error('JMComic 配置数据无效')
        this.setting = data
        const host = normalizeHost(data.main_web_host)
        if (host) this.mainWebHost = host
        return data
      })().finally(() => { this.settingPromise = null })
    }
    return this.settingPromise
  }

  async getImageHosts(options: any = {}): Promise<string[]> {
    let setting = null
    try {
      setting = await this.getSetting(options)
    } catch (error) {
      logger.debug(`读取 /setting 失败：${getErrorMessage(error)}`)
    }
    return normalizeImageHosts([
      this.config.imageHost,
      setting?.img_host,
      ...DEFAULT_IMAGE_HOSTS,
    ])
  }

  async getScrambleId(chapterId: string | number, albumId?: string | number, options: any = {}): Promise<number> {
    // 只按章节缓存：同一作品的不同章节可能拥有不同的 scramble_id。
    void albumId
    const key = `ch:${chapterId}`
    if (this.scrambleCache.has(key)) return this.scrambleCache.get(key)
    const ts = Math.floor(Date.now() / 1000)
    const params = new URLSearchParams({
      id: String(chapterId),
      mode: 'vertical',
      page: '0',
      app_img_shunt: '1',
      express: 'off',
      v: String(ts),
    })
    const { text } = await this.requestText(`/chapter_view_template?${params}`, {
      secret: APP_CONTENT_SECRET,
      signal: options.signal,
    })
    const match = /var\s+scramble_id\s*=\s*(\d+)\s*;/.exec(text)
    if (!match) {
      logger.warn(`章节 ${chapterId} 未返回 scramble_id，按默认值 ${SCRAMBLE_DEFAULT} 继续`)
      return SCRAMBLE_DEFAULT
    }
    const value = Number.parseInt(match[1], 10)
    this.scrambleCache.delete(key)
    this.scrambleCache.set(key, value)
    while (this.scrambleCache.size > MAX_SCRAMBLE_CACHE) {
      const oldest = this.scrambleCache.keys().next().value
      if (oldest === undefined) break
      this.scrambleCache.delete(oldest)
    }
    return value
  }

  getAlbumUrl(albumId: string | number): string {
    return `https://${this.mainWebHost}/album/${albumId}/`
  }

  imageUrl(base: string, chapterId: string | number, filename: string): string {
    const host = normalizeImageBase(base)
    if (!host) throw new Error('图片 CDN 地址无效')
    const safe = String(filename).split('/').map((part) => encodeURIComponent(part)).join('/')
    return `${host}/media/photos/${encodeURIComponent(String(chapterId))}/${safe}`
  }

  imageHeaders(): Record<string, string> {
    return {
      'user-agent': USER_AGENT,
      'accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
      'referer': `https://${this.mainWebHost}/`,
      'x-requested-with': 'com.JMComic3.app',
    }
  }

  async requestImageData(url: string, options: any = {}): Promise<{ buffer: Buffer; contentType: string }> {
    const response = await this.ctx.http(url, {
      method: 'GET',
      timeout: options.timeoutMs ?? REQUEST_TIMEOUT_MS,
      signal: options.signal,
      responseType: async (raw) => readLimitedImage(raw, MAX_IMAGE_BYTES),
      headers: this.imageHeaders(),
    })
    return response.data
  }

  async fetchImage(base: string, chapterId: string | number, filename: string, options: any = {}): Promise<{ buffer: Buffer; contentType: string }> {
    return this.requestImageData(this.imageUrl(base, chapterId, filename), options)
  }

  async fetchCover(albumId: string | number, options: any = {}): Promise<Buffer> {
    const hosts = await this.getImageHosts(options)
    let lastError
    for (const base of hosts.slice(0, options.maxHosts ?? 4)) {
      if (options.signal?.aborted) throw abortError(options.signal)
      const url = `${base}/media/albums/${encodeURIComponent(String(albumId))}_3x4.jpg`
      try {
        const data = await this.requestImageData(url, { ...options, timeoutMs: options.timeoutMs ?? 10_000 })
        if (data?.buffer?.length) return data.buffer
        throw new Error('空封面')
      } catch (error) {
        if (options.signal?.aborted) throw abortError(options.signal)
        lastError = error
        let host = base
        try { host = new URL(base).hostname } catch {}
        logger.debug(`封面获取失败（JM${albumId} @ ${host}）：${getErrorMessage(error)}`)
      }
    }
    throw lastError || new Error('没有可用的图片 CDN 地址')
  }

  async warmup(): Promise<void> {
    await this.bootstrap()
    await this.getSetting()
  }

  dispose(): void {
    this.cache.clear()
    this.scrambleCache.clear()
    this.serverFailures.clear()
    this.servers = []
    this.bootstrapAt = 0
    this.setting = null
    this.settingPromise = null
  }
}

export {
  JmApiClient,
  JmNotFoundError,
  IntervalLimiter,
  stripBom,
  decryptAesEcbBase64,
  decryptApiText,
  parseServerList,
  normalizeServerList,
  normalizeImageHosts,
  buildAuthHeaders,
  asTextList,
  normalizeSeries,
  normalizeSearchItem,
  normalizeAlbum,
  normalizeChapter,
  normalizeList,
  readLimitedImage,
  shouldPreallocateImage,
  IMAGE_PREALLOCATE_LIMIT,
}
