import * as fs from 'fs'
import * as path from 'path'
import * as crypto from 'crypto'
import { MAX_RANGE_INDEX, ORDER_ALIASES, TIME_ALIASES } from './constants'

function getErrorMessage(error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error) ?? String(error)
  } catch {
    return String(error)
  }
}

function decodeEntities(text) {
  return String(text ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16)
      try { return String.fromCodePoint(code) } catch { return _ }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10)
      try { return String.fromCodePoint(code) } catch { return _ }
    })
    .replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/gi, (_, name) => {
      switch (name.toLowerCase()) {
        case 'amp': return '&'
        case 'lt': return '<'
        case 'gt': return '>'
        case 'quot': return '"'
        case 'apos':
        case '#39': return "'"
        case 'nbsp': return ' '
        default: return _
      }
    })
}

function singleLine(text) {
  return decodeEntities(text).replace(/\s+/g, ' ').trim()
}

function truncate(text, max) {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value
}

function sanitizeFilename(name, fallback = 'gallery') {
  const cleaned = singleLine(name)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .trim()
  let result = cleaned || fallback
  // Windows 保留设备名（忽略大小写与扩展名）不能直接作为文件名
  const baseName = result.split('.')[0].trim()
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(baseName)) {
    result = `_${result}`
  }
  return result.length > 120 ? result.slice(0, 120) : result
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function toInt(value, fallback) {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) ? Math.round(parsed) : fallback
}

function formatBytes(bytes) {
  if (bytes === null || bytes === undefined || !Number.isFinite(Number(bytes))) return '未知'
  if (Number(bytes) <= 0) return '0 B'
  const units = ['B', 'KiB', 'MiB', 'GiB']
  let size = Number(bytes)
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit++
  }
  const digits = unit === 0 ? 0 : size >= 100 ? 0 : 1
  return `${size.toFixed(digits)} ${units[unit]}`
}

function formatCount(value) {
  const count = Number(value)
  if (!Number.isFinite(count) || count < 0) return '0'
  if (count >= 1e8) return `${(count / 1e8).toFixed(1).replace(/\.0$/, '')}亿`
  if (count >= 1e4) return `${(count / 1e4).toFixed(1).replace(/\.0$/, '')}万`
  return String(Math.round(count))
}

function formatDuration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  if (minutes < 60) return rest ? `${minutes} 分 ${rest} 秒` : `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  const minute = minutes % 60
  return minute ? `${hours} 小时 ${minute} 分钟` : `${hours} 小时`
}

async function ensureDir(dir) {
  await fs.promises.mkdir(dir, { recursive: true })
}

async function removePath(target) {
  if (!target) return
  try {
    await fs.promises.rm(target, { recursive: true, force: true })
  } catch {
    // Cleanup is best effort.
  }
}

async function fileSize(file) {
  try {
    return (await fs.promises.stat(file)).size
  } catch {
    return 0
  }
}

function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason
  const error = new Error('任务已取消')
  error.name = 'AbortError'
  return error
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (!(ms > 0)) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(abortError(signal))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError(signal))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function hashText(text: any, algorithm = 'md5'): string {
  return crypto.createHash(algorithm).update(String(text)).digest('hex')
}

function sortedUnique(indexes: any[] = []): number[] {
  return [...new Set<number>((indexes || []).map((value) => Number(value)).filter((value) => Number.isInteger(value)))]
    .sort((a, b) => a - b)
}

/**
 * Parse a comma/space separated 1-based range such as 1-20,25.
 * The upper bound is checked when total is known.
 */
function parseRange(input: any, total: number, label: string, unit: string): { indexes?: number[]; error?: string } {
  if (input === undefined || input === null || String(input).trim() === '') return {}
  const indexes = new Set<number>()
  for (const part of String(input).split(/[,，\s]+/)) {
    if (!part) continue
    const match = /^(\d+)(?:-(\d+))?$/.exec(part)
    if (!match) return { error: `无法解析${label}范围：${part}` }
    const start = Number.parseInt(match[1], 10)
    const end = match[2] ? Number.parseInt(match[2], 10) : start
    if (!start || start > end) return { error: `无法解析${label}范围：${part}` }
    if (total && end > total) return { error: `${label}超出范围：${part}（共 ${total} ${unit}）` }
    if (end > MAX_RANGE_INDEX) return { error: `${label}范围过大，最大支持第 ${MAX_RANGE_INDEX} ${unit}。` }
    for (let index = start; index <= end; index++) indexes.add(index)
  }
  const sorted = [...indexes].sort((a, b) => a - b)
  return sorted.length ? { indexes: sorted } : {}
}

function parseIndexRange(input: any, total = 0): { indexes?: number[]; error?: string } {
  return parseRange(input, total, '页码', '页')
}

function parseChapterRange(input: any, total = 0): { indexes?: number[]; error?: string } {
  return parseRange(input, total, '章节', '章')
}

function formatFailedPages(indexes: any[]): string {
  const values = sortedUnique(indexes)
  if (!values.length) return '无'
  const parts = []
  let start = values[0]
  let prev = values[0]
  for (let i = 1; i <= values.length; i++) {
    if (i < values.length && values[i] === prev + 1) {
      prev = values[i]
      continue
    }
    parts.push(start === prev ? String(start) : `${start}-${prev}`)
    if (i < values.length) {
      start = values[i]
      prev = values[i]
    }
  }
  return parts.join(', ')
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T, index: number) => any): Promise<any[]> {
  const results: any[] = new Array(items.length)
  let cursor = 0
  const size = Math.max(1, Math.min(limit, items.length))
  const workers = Array.from({ length: size }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

interface SemaphoreWaiter {
  resolve: () => void
  reject: (error: any) => void
  signal?: AbortSignal
  onAbort?: () => void
}

class Semaphore {
  max: number
  active: number
  waiters: SemaphoreWaiter[]

  constructor(max: number) {
    this.max = Math.max(1, max)
    this.active = 0
    this.waiters = []
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw abortError(signal)
    if (this.active < this.max) {
      this.active++
      return
    }
    await new Promise<void>((resolve, reject) => {
      const waiter: SemaphoreWaiter = { resolve, reject, signal }
      if (signal) {
        const onAbort = () => {
          const index = this.waiters.indexOf(waiter)
          if (index >= 0) this.waiters.splice(index, 1)
          reject(abortError(signal))
        }
        waiter.onAbort = onAbort
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.waiters.push(waiter)
    })
  }

  release(): void {
    const next = this.waiters.shift()
    if (next) {
      if (next.signal && next.onAbort) next.signal.removeEventListener('abort', next.onAbort)
      next.resolve()
      return
    }
    this.active = Math.max(0, this.active - 1)
  }

  async run<T>(fn: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
    await this.acquire(signal)
    try {
      return await fn()
    } finally {
      this.release()
    }
  }
}

function normalizeOrder(input, fallback = 'mv') {
  if (!input) return fallback
  const key = String(input).trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(ORDER_ALIASES, key) ? ORDER_ALIASES[key] : null
}

function normalizeTime(input, fallback = 'a') {
  if (!input) return fallback
  const key = String(input).trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(TIME_ALIASES, key) ? TIME_ALIASES[key] : null
}

function apiOrder(order, time) {
  if (time && time !== 'a') return `mv_${time}`
  return order || 'mv'
}

function parseAlbumInput(input) {
  const value = String(input ?? '').trim()
  if (!value) return null
  const short = /^(?:jm)?(\d+)$/i.exec(value)
  if (short) return { id: short[1], kind: 'album' }
  try {
    const url = new URL(value)
    if (!/^https?:$/i.test(url.protocol)) return null
    const match = /\/(album|photo|chapter)\/(\d+)/i.exec(url.pathname)
    if (!match) return null
    return { id: match[2], kind: match[1].toLowerCase() }
  } catch {
    return null
  }
}

function stripExtension(filename) {
  return path.basename(String(filename || '')).replace(/\.[^.]+$/, '')
}

function normalizeHost(value) {
  const text = String(value || '').trim()
  if (!text) return ''
  try {
    const url = new URL(text.includes('://') ? text : `https://${text}`)
    if (!/^https?:$/i.test(url.protocol)) return ''
    return url.hostname.toLowerCase()
  } catch {
    return ''
  }
}

function normalizeImageBase(value) {
  const text = String(value || '').trim()
  if (!text) return ''
  try {
    const url = new URL(text.includes('://') ? text : `https://${text}`)
    if (!/^https?:$/i.test(url.protocol)) return ''
    return `${url.protocol}//${url.host}`.replace(/\/$/, '')
  } catch {
    return ''
  }
}

export {
  getErrorMessage,
  decodeEntities,
  singleLine,
  truncate,
  sanitizeFilename,
  clamp,
  toInt,
  formatBytes,
  formatCount,
  formatDuration,
  ensureDir,
  removePath,
  fileSize,
  abortError,
  sleepAbortable,
  hashText,
  sortedUnique,
  parseIndexRange,
  parseChapterRange,
  formatFailedPages,
  mapLimit,
  Semaphore,
  normalizeOrder,
  normalizeTime,
  apiOrder,
  parseAlbumInput,
  stripExtension,
  normalizeHost,
  normalizeImageBase,
}
