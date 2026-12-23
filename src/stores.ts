import { FAILED_RECORD_TTL_MS } from './constants'
import { sortedUnique } from './utils'
import type { Album, DownloadOptions, DownloadPlan, FailedRecord, ListingEntry, OutputFormat, SearchItem } from './types'
const CANCELLED = '已取消'
const MAX_FAILED_RECORDS = 500

class TaskCancelledError extends Error {
  constructor() {
    super('任务已取消')
    this.name = 'TaskCancelledError'
  }
}

class DownloadTask {
  key: string
  albumId: string
  outputType: OutputFormat
  dir: string
  startedAt: number
  controller: AbortController
  cancelled: boolean
  downloaded: number
  total?: number
  album: Album | null
  plan: DownloadPlan | null
  options: DownloadOptions | null

  constructor(key: string, albumId: string, outputType: OutputFormat, dir: string) {
    this.key = key
    this.albumId = String(albumId)
    this.outputType = outputType
    this.dir = dir
    this.startedAt = Date.now()
    this.controller = new AbortController()
    this.cancelled = false
    this.downloaded = 0
    this.album = null
    this.plan = null
    this.options = null
  }

  get signal() {
    return this.controller.signal
  }

  cancel() {
    if (this.cancelled) return
    this.cancelled = true
    this.controller.abort(new TaskCancelledError())
  }

  throwIfCancelled() {
    if (this.cancelled || this.controller.signal.aborted) throw new TaskCancelledError()
  }
}

function taskKey(scope: string, albumId: string) {
  return `${scope}#${albumId}`
}

class TaskStore {
  tasks: Map<string, DownloadTask>
  failed: Map<string, FailedRecord>
  cooldowns: Map<string, number>
  retrying: Set<string>

  constructor() {
    this.tasks = new Map()
    this.failed = new Map()
    this.cooldowns = new Map()
    this.retrying = new Set()
  }

  start(scope: string, albumId: string, outputType: OutputFormat, dir: string): DownloadTask {
    const key = taskKey(scope, albumId)
    this.tasks.get(key)?.cancel()
    const task = new DownloadTask(key, albumId, outputType, dir)
    this.tasks.set(key, task)
    return task
  }

  get(scope: string, albumId: string): DownloadTask | undefined {
    return this.tasks.get(taskKey(scope, albumId))
  }

  cancelScope(scope: string): DownloadTask[] {
    const prefix = `${scope}#`
    const cancelled = []
    for (const [key, task] of this.tasks) {
      if (!key.startsWith(prefix)) continue
      task.cancel()
      cancelled.push(task)
    }
    return cancelled
  }

  finish(key: string, task: DownloadTask): void {
    if (this.tasks.get(key) === task) this.tasks.delete(key)
  }

  /** 防止同一作品同时发起多个 jm.retry，或覆盖仍在进行的原任务。 */
  tryStartRetry(scope: string, albumId: string): boolean {
    const key = taskKey(scope, albumId)
    if (this.retrying.has(key)) return false
    if (this.tasks.get(key)) return false
    this.retrying.add(key)
    return true
  }

  finishRetry(scope: string, albumId: string): void {
    this.retrying.delete(taskKey(scope, albumId))
  }

  isRetrying(scope: string, albumId: string): boolean {
    return this.retrying.has(taskKey(scope, albumId))
  }

  startCooldown(scope: string, albumId: string, ttlMs: number): void {
    const key = taskKey(scope, albumId)
    if (ttlMs > 0) {
      this.cooldowns.set(key, Date.now() + ttlMs)
      this.pruneCooldowns()
    } else {
      this.cooldowns.delete(key)
    }
  }

  getCooldown(scope: string, albumId: string): number {
    const key = taskKey(scope, albumId)
    const until = this.cooldowns.get(key)
    if (!until) return 0
    const remaining = until - Date.now()
    if (remaining > 0) return remaining
    this.cooldowns.delete(key)
    return 0
  }

  pruneCooldowns(): void {
    const now = Date.now()
    for (const [key, until] of this.cooldowns) {
      if (until <= now) this.cooldowns.delete(key)
    }
  }

  pruneFailed(): void {
    const now = Date.now()
    for (const [key, record] of this.failed) {
      if (now - record.at > FAILED_RECORD_TTL_MS) this.failed.delete(key)
    }
  }

  setFailed(scope: string, albumId: string, indexes: number[], meta: { chapterIndexes?: number[] | null } = {}): void {
    this.pruneFailed()
    const key = taskKey(scope, albumId)
    if (!indexes || !indexes.length) {
      this.failed.delete(key)
      return
    }
    // 重新插入以保持 Map 顺序反映最近写入，便于容量淘汰最旧记录。
    this.failed.delete(key)
    this.failed.set(key, {
      albumId: String(albumId),
      indexes: sortedUnique(indexes),
      chapterIndexes: Array.isArray(meta.chapterIndexes) && meta.chapterIndexes.length
        ? [...meta.chapterIndexes]
        : null,
      at: Date.now(),
    })
    while (this.failed.size > MAX_FAILED_RECORDS) {
      const oldest = this.failed.keys().next().value
      if (oldest === undefined) break
      this.failed.delete(oldest)
    }
  }

  /** Read without consuming. Without albumId, returns the newest record in this scope. */
  takeFailed(scope: string, albumId?: string): FailedRecord | undefined {
    const prefix = `${scope}#`
    if (albumId !== undefined) {
      const key = taskKey(scope, albumId)
      const record = this.failed.get(key)
      if (!record) return undefined
      if (Date.now() - record.at > FAILED_RECORD_TTL_MS) {
        this.failed.delete(key)
        return undefined
      }
      return record
    }

    let latest: FailedRecord | undefined
    for (const [key, record] of this.failed) {
      if (!key.startsWith(prefix)) continue
      if (Date.now() - record.at > FAILED_RECORD_TTL_MS) {
        this.failed.delete(key)
        continue
      }
      if (!latest || record.at >= latest.at) latest = record
    }
    return latest
  }

  clearFailed(scope: string, albumId?: string): void {
    if (albumId !== undefined) {
      this.failed.delete(taskKey(scope, albumId))
      return
    }
    const prefix = `${scope}#`
    for (const key of [...this.failed.keys()]) {
      if (key.startsWith(prefix)) this.failed.delete(key)
    }
  }

  clear() {
    for (const task of this.tasks.values()) task.cancel()
    this.tasks.clear()
    this.failed.clear()
    this.cooldowns.clear()
    this.retrying.clear()
  }
}

class ListingStore {
  ttlMs: number
  entries: Map<string, ListingEntry>

  constructor(ttlMs = 10 * 60 * 1000) {
    this.ttlMs = ttlMs
    this.entries = new Map()
  }

  save(key: string, items: SearchItem[], page: number): void {
    this.entries.set(key, { items: [...items], page, updatedAt: Date.now() })
    this.prune()
  }

  get(key: string): ListingEntry | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (Date.now() - entry.updatedAt > this.ttlMs) {
      this.entries.delete(key)
      return undefined
    }
    return entry
  }

  pick(key: string, index: number): SearchItem | undefined {
    const entry = this.get(key)
    if (!entry) return undefined
    return entry.items[index - 1]
  }

  prune() {
    const now = Date.now()
    for (const [key, entry] of this.entries) {
      if (now - entry.updatedAt > this.ttlMs) this.entries.delete(key)
    }
  }

  clear() {
    this.entries.clear()
  }
}

export {
  CANCELLED,
  TaskCancelledError,
  DownloadTask,
  TaskStore,
  ListingStore,
}
