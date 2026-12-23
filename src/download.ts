import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { MESSAGES } from './constants'
import {
  ensureDir,
  removePath,
  fileSize,
  formatBytes,
  formatDuration,
  getErrorMessage,
  sanitizeFilename,
  truncate,
  formatFailedPages,
  sleepAbortable,
  mapLimit,
  sortedUnique,
  Semaphore,
} from './utils'
import { TaskCancelledError } from './stores'
import { getScrambleNum, processImage } from './image'
import { createPdf, createZip } from './archive'
import { logger } from './logger'
import type { JmApiClient } from './api'
import type { Album, Config, DownloadOutcome, DownloadPlan, PageEntry, SeriesItem } from './types'
import type { DownloadTask } from './stores'
const STALE_WORK_DIR_MS = 24 * 60 * 60 * 1000

/**
 * Native decode/encode tasks overlap well up to four images; beyond that the
 * shared libuv pool and per-image RGBA surfaces give diminishing returns.
 * Respect both the configured download concurrency and the available CPUs.
 */
function processingConcurrency(downloadConcurrency, cpuCount = os.availableParallelism?.() || os.cpus().length || 1) {
  const cpuLimit = Number.isFinite(cpuCount) && cpuCount > 0 ? Math.floor(cpuCount) : 1
  return Math.max(1, Math.min(4, Math.floor(Number(downloadConcurrency) || 1), cpuLimit))
}

function uniqueSortedChapters(album: Album): SeriesItem[] {
  const source = Array.isArray(album.series) && album.series.length
    ? album.series
    : [{ id: album.id, name: album.name || '', sort: 1 }]
  const sorted = [...source]
    .map((item, index) => ({
      id: String(item.id ?? ''),
      name: String(item.name ?? ''),
      sort: Number(item.sort ?? index + 1) || index + 1,
    }))
    .filter((item) => item.id)
    .sort((a, b) => a.sort - b.sort || Number(a.id) - Number(b.id))
  const seen = new Set()
  const result = []
  for (const chapter of sorted) {
    const key = String(chapter.sort || chapter.id)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(chapter)
  }
  return result
}

class DownloadManager {
  ctx: any
  config: Config
  api: JmApiClient
  baseDir: string
  root: string
  processingGate: Semaphore

  constructor(ctx: any, config: Config, api: JmApiClient) {
    this.ctx = ctx
    this.config = config
    this.api = api
    this.baseDir = ctx.baseDir || ctx.app?.baseDir || process.cwd()
    this.root = path.resolve(this.baseDir, config.downloadPath)
    // 网络请求按 downloadConcurrency 并行；原生解码/编码最多 4 张重叠，兼顾吞吐与内存。
    this.processingGate = new Semaphore(processingConcurrency(config.downloadConcurrency))
  }

  async initialize(): Promise<void> {
    await ensureDir(this.root)
    await this.cleanupWorkDirs()
  }

  async cleanupWorkDirs(): Promise<void> {
    let entries
    try {
      entries = await fs.promises.readdir(this.root, { withFileTypes: true })
    } catch {
      return
    }
    let removed = 0
    const now = Date.now()
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^\.jmcomic-\d+-/.test(entry.name)) continue
      const target = path.join(this.root, entry.name)
      try {
        const stat = await fs.promises.stat(target)
        if (now - stat.mtimeMs < STALE_WORK_DIR_MS) continue
        await fs.promises.rm(target, { recursive: true, force: true })
        removed++
      } catch {
        // Ignore a single failed cleanup and continue.
      }
    }
    if (removed) logger.info(`清理过期任务目录：${removed} 个`)
  }

  outputBaseName(album: Album): string {
    const title = sanitizeFilename(album.name || `gallery-${album.id}`, `gallery-${album.id}`)
    const base = this.config.prependIdToFile ? `${album.id} ${title}` : title
    return truncate(sanitizeFilename(base, `gallery-${album.id}`), 120)
  }

  async createTaskDir(album: Album): Promise<string> {
    await ensureDir(this.root)
    if (!/^\d+$/.test(String(album.id ?? ''))) {
      throw new Error(`无效的作品编号：${album.id}`)
    }
    const slug = truncate(sanitizeFilename(album.name || 'gallery', 'gallery'), 32)
    const prefix = path.join(this.root, `.jmcomic-${album.id}-${slug}-`)
    // 防止通过 ../ 等伪造作品编号把任务目录逃逸出下载根目录。
    if (path.dirname(path.resolve(prefix)) !== path.resolve(this.root)) {
      throw new Error(`无效的作品编号：${album.id}`)
    }
    return fs.promises.mkdtemp(prefix)
  }

  async resolveAlbum(parsed: { id: string; kind: string }, options: any = {}): Promise<Album> {
    const signal = options.signal
    if (!parsed) throw new Error(MESSAGES.invalidAlbumInput)
    let album: Album | undefined
    try {
      album = await this.api.getAlbum(parsed.id, { signal })
    } catch (albumError) {
      if (parsed.kind === 'album') throw albumError
    }
    if (album) {
      const parentId = album.seriesId
      if (parentId && parentId !== '0' && parentId !== album.id) {
        return await this.api.getAlbum(parentId, { signal })
      }
      return album
    }
    const chapter = await this.api.getChapter(parsed.id, { signal })
    if (!chapter.seriesId) throw new Error(`章节 ${parsed.id} 没有关联的作品。`)
    return this.api.getAlbum(chapter.seriesId, { signal })
  }

  async plan(album: Album, options: any = {}): Promise<DownloadPlan> {
    const signal = options.signal
    const allChapters = uniqueSortedChapters(album)
    let selectedChapters = allChapters
    if (Array.isArray(options.chapterIndexes) && options.chapterIndexes.length) {
      const invalid = options.chapterIndexes.filter(
        (index: number) => !Number.isInteger(index) || index < 1 || index > allChapters.length,
      )
      if (invalid.length) {
        throw new Error(`章节范围超出：${formatFailedPages(invalid)}（共 ${allChapters.length} 章）。`)
      }
      const indexes = new Set(options.chapterIndexes)
      selectedChapters = allChapters.filter((_, index) => indexes.has(index + 1))
    }
    if (!selectedChapters.length) throw new Error(MESSAGES.noPages)

    const chapterDetails = await mapLimit(selectedChapters, 3, async (entry) => {
      const chapter = await this.api.getChapter(entry.id, { signal, allowEmpty: true })
      return {
        id: chapter.id,
        name: chapter.name || entry.name || `第 ${entry.sort} 章`,
        images: chapter.images,
        index: allChapters.indexOf(entry) + 1,
        sort: entry.sort,
      }
    })

    const chapters = []
    const pages = []
    for (const chapter of chapterDetails) {
      if (!chapter.images.length) {
        logger.debug(`章节 ${chapter.id} 没有图片，已跳过`)
        continue
      }
      chapters.push({
        id: chapter.id,
        name: chapter.name,
        index: chapter.index,
        sort: chapter.sort,
        imageCount: chapter.images.length,
      })
      for (let i = 0; i < chapter.images.length; i++) {
        pages.push({
          index: pages.length + 1,
          chapterId: chapter.id,
          chapterName: chapter.name,
          chapterIndex: chapter.index,
          imageIndex: i + 1,
          filename: chapter.images[i],
        })
      }
    }
    if (!pages.length) throw new Error(MESSAGES.noPages)
    // 不同章节可能使用不同的 scramble_id，需要逐章获取并保留映射。
    const resolvedScrambles = await mapLimit(chapters, 3, async (chapter) => ({
      chapterId: chapter.id,
      scrambleId: await this.api.getScrambleId(chapter.id, album.id, { signal }),
    }))
    const scrambleIds: Record<string, number> = {}
    for (const item of resolvedScrambles) scrambleIds[item.chapterId] = item.scrambleId
    const scrambleId = scrambleIds[chapters[0].id]
    return {
      album,
      chapters,
      pages,
      total: pages.length,
      scrambleId,
      scrambleIds,
    }
  }

  async loadPage(page: PageEntry, scrambleNum: number, hosts: string[], task: DownloadTask): Promise<any> {
    const attempts = Math.max(0, this.config.downloadRetries) + 1
    let lastError
    for (let attempt = 0; attempt < attempts; attempt++) {
      task.throwIfCancelled()
      const host = hosts[(Math.max(0, page.index - 1) + attempt) % hosts.length]
      try {
        const raw = await this.api.fetchImage(host, page.chapterId, page.filename, {
          signal: task.signal,
          timeoutMs: this.config.downloadTimeout * 1000,
        })
        task.throwIfCancelled()
        const processed = await this.processingGate.run(async () => {
          task.throwIfCancelled()
          return processImage(raw.buffer, {
            scrambleNum,
            outputType: task.outputType,
            quality: this.config.imageCompression.quality,
            maxEdge: this.config.imageCompression.maxEdge,
            antiGzip: Boolean(task.outputType === 'img' && this.config.antiGzip?.enabled),
          })
        }, task.signal)
        task.throwIfCancelled()
        return processed
      } catch (error) {
        if (task.cancelled || error instanceof TaskCancelledError) throw error
        lastError = error
        let hostName = host || '无主机'
        try { hostName = new URL(host).hostname } catch {}
        logger.debug(`第 ${page.index} 页第 ${attempt + 1}/${attempts} 次尝试失败（${hostName}）：${getErrorMessage(error)}`)
        if (attempt < attempts - 1) {
          const delay = Math.min(this.config.retryDelay * 1000 * Math.pow(2, attempt), 15_000)
          await sleepAbortable(delay, task.signal)
        }
      }
    }
    throw lastError || new Error('图片下载失败')
  }

  async download(task: DownloadTask, callbacks: any = {}): Promise<DownloadOutcome> {
    const startedAt = Date.now()
    const { album, plan, options, signal } = task
    if (!plan || !plan.pages?.length) throw new Error(MESSAGES.noPages)
    const wanted = Array.isArray(options.indexes) && options.indexes.length ? new Set(options.indexes) : null
    const selected = wanted ? plan.pages.filter((page) => wanted.has(page.index)) : [...plan.pages]
    if (!selected.length) throw new Error(MESSAGES.noPages)

    const total = selected.length
    task.total = total
    const pagesDir = path.join(task.dir, 'pages')
    await ensureDir(pagesDir)
    let keepPagesDir = false
    try {
      const hosts = await this.api.getImageHosts({ signal })
      if (!hosts.length) throw new Error('没有可用的图片 CDN 地址')

      const queue = [...selected]
      let queueIndex = 0
      const files = []
      const failed = []
      let done = 0
      let doneBytes = 0
      let lastLog = Date.now()
      let fatalError

      const report = () => {
        callbacks.onProgress?.(done, total, failed.length)
        const now = Date.now()
        if (now - lastLog >= 10_000) {
          lastLog = now
          logger.debug(`下载进度：JM${album.id} ${done}/${total} 页${failed.length ? ` · 失败 ${failed.length} 页` : ''} · ${formatBytes(doneBytes)}`)
        }
      }

      const worker = async () => {
        while (queueIndex < queue.length) {
          task.throwIfCancelled()
          const page = queue[queueIndex++]
          if (!page) return
          try {
            const scrambleNum = getScrambleNum(plan.scrambleIds?.[page.chapterId] ?? plan.scrambleId, page.chapterId, page.filename)
            let processed: any = await this.loadPage(page, scrambleNum, hosts, task)
            task.throwIfCancelled()
            const filename = `${String(page.index).padStart(4, '0')}.${processed.extension}`
            const dest = path.join(pagesDir, filename)
            const size = processed.buffer.length
            await fs.promises.writeFile(dest, processed.buffer)
            files.push({
              index: page.index,
              path: dest,
              extension: processed.extension,
              width: processed.width,
              height: processed.height,
              size,
            })
            processed.buffer = null
            processed = null
            done++
            doneBytes += size
            task.downloaded = done
            report()
          } catch (error) {
            if (task.cancelled || error instanceof TaskCancelledError) throw error
            failed.push(page.index)
            logger.debug(`第 ${page.index} 页下载失败（${page.chapterId}#${page.imageIndex}）：${getErrorMessage(error)}`)
            report()
          }
        }
      }

      const concurrency = Math.max(1, Math.min(this.config.downloadConcurrency, total))
      await Promise.all(
        Array.from({ length: concurrency }, () =>
          worker().catch((error) => {
            if (!fatalError) fatalError = error
            if (!task.controller.signal.aborted) task.controller.abort(error)
          }),
        ),
      )
      queue.length = 0
      if (task.cancelled) task.throwIfCancelled()
      if (fatalError) throw fatalError
      task.throwIfCancelled()

      const failedIndexes = sortedUnique(failed)
      if (!files.length) {
        logger.warn(`下载失败：JM${album.id} · ${total} 页全部失败（${formatFailedPages(failedIndexes)}）`)
        return {
          type: options.format,
          filename: this.outputBaseName(album),
          failedIndexes,
          total,
          successCount: 0,
          elapsedMs: Date.now() - startedAt,
        }
      }
      files.sort((a, b) => a.index - b.index)
      const logCompletion = (size: number, elapsedMs: number) => {
        const details = [`${files.length}/${total} 页`]
        if (failedIndexes.length) details.push(`失败 ${failedIndexes.length} 页（${formatFailedPages(failedIndexes)}）`)
        details.push(formatDuration(elapsedMs), formatBytes(size))
        if (failedIndexes.length) {
          logger.warn(`下载部分完成：JM${album.id} · ${details.join(' · ')}`)
        } else {
          logger.info(`下载完成：JM${album.id} · ${details.join(' · ')}`)
        }
      }

      if (options.format === 'img') {
        keepPagesDir = true
        const elapsedMs = Date.now() - startedAt
        logCompletion(doneBytes, elapsedMs)
        return {
          type: 'img',
          filename: this.outputBaseName(album),
          images: files,
          failedIndexes,
          total,
          successCount: files.length,
          elapsedMs,
          partialDir: pagesDir,
        }
      }

      const ext = options.format === 'pdf' ? 'pdf' : 'zip'
      const outPath = path.join(task.dir, `${this.outputBaseName(album)}.${ext}`)
      if (options.format === 'pdf') {
        await createPdf(files, outPath, {
          password: options.password,
          signal,
          onProgress: (count, countTotal) => callbacks.onPackageProgress?.(count, countTotal),
        })
      } else {
        await createZip(files, outPath, {
          password: options.password,
          signal,
          onProgress: (count, countTotal) => callbacks.onPackageProgress?.(count, countTotal),
        })
      }
      task.throwIfCancelled()
      const elapsedMs = Date.now() - startedAt
      const outputSize = await fileSize(outPath)
      logCompletion(outputSize, elapsedMs)
      return {
        type: ext,
        path: outPath,
        filename: `${this.outputBaseName(album)}.${ext}`,
        isTemporary: true,
        failedIndexes,
        total,
        successCount: files.length,
        elapsedMs,
        size: outputSize,
      }
    } finally {
      if (!keepPagesDir) await removePath(pagesDir)
    }
  }
}

export { DownloadManager, uniqueSortedChapters, processingConcurrency }
