/**
 * JMComic 风格图片菜单。
 *
 * 视觉参考 jmcomic 官网：暖色底面、橙色强调、封面卡片网格。
 * 与 ehentai-downloader / nhentai-downloader 一样，Canvas 采用运行时
 * require，缺少原生依赖时由调用方回退到文字列表。
 */
import { h } from 'koishi'
import { createRequire } from 'node:module'
import { getErrorMessage, formatCount, clamp, mapLimit, singleLine } from './utils'
import { logger } from './logger'
import type { Album, Config, SearchItem } from './types'
import { drawRandomWatermark, stampJpegDelivery } from './image'
const localRequire = createRequire(__filename)
let canvasModule: typeof import('@napi-rs/canvas') | null | undefined

function loadCanvas() {
  if (canvasModule !== undefined) return canvasModule || undefined
  try {
    canvasModule = localRequire('@napi-rs/canvas')
  } catch {
    canvasModule = null
  }
  return canvasModule || undefined
}

function canvasAvailable() {
  return Boolean(loadCanvas())
}

function requireCanvas() {
  const canvas = loadCanvas()
  if (!canvas) throw new Error('缺少 @napi-rs/canvas，请重新安装依赖后重启')
  return canvas
}

const MENU_WIDTH = 1200
const PAD = 28
const GAP = 18
const HEADER_LINE_Y = 92
const SEARCH_INFO_HEIGHT = 100
const DETAIL_COVER_WIDTH = 320
const DETAIL_COVER_HEIGHT = 427
const DETAIL_FOOTER_HEIGHT = 62
const MENU_JPEG_QUALITY = 90
const MENU_SUPERSAMPLE = 2.5
const FONT = '"Microsoft YaHei", "Noto Sans SC", "Noto Sans CJK SC", Arial, sans-serif'

const STYLE = {
  bg: '#f4f1e9',
  card: '#ffffff',
  border: '#e2dbcf',
  text: '#24201b',
  muted: '#746b60',
  faint: '#9a9287',
  accent: '#ff8a00',
  accentText: '#a95a00',
  accentSoft: '#fff1d9',
  line: '#d9d1c4',
  placeholder: '#ebe5da',
  chipText: '#985700',
  chipBorder: '#f0cf99',
  dark: '#2a2520',
}

/**
 * Canvas 先按逻辑尺寸的 2.5 倍超采样，再把逻辑坐标缩放回目标尺寸。
 * 这样文字和线条按更高像素密度栅格化，菜单缩小后仍然清晰。
 */
function createMenuSurface(height: number) {
  const canvas = requireCanvas().createCanvas(
    Math.round(MENU_WIDTH * MENU_SUPERSAMPLE),
    Math.round(height * MENU_SUPERSAMPLE),
  )
  const ctx = canvas.getContext('2d')
  ctx.scale(MENU_SUPERSAMPLE, MENU_SUPERSAMPLE)
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.fillStyle = STYLE.bg
  ctx.fillRect(0, 0, MENU_WIDTH, height)
  return { canvas, ctx }
}

function releaseMenuSurface(canvas: any): void {
  try {
    canvas.width = 1
    canvas.height = 1
  } catch {}
}

async function encodeMenuJpeg(canvas: any, stamp = false): Promise<Buffer> {
  try {
    const buffer = Buffer.from(await canvas.encode('jpeg', MENU_JPEG_QUALITY))
    return stamp ? stampJpegDelivery({ buffer }).buffer : buffer
  } finally {
    releaseMenuSurface(canvas)
  }
}

function drawRoundedRect(ctx, x, y, width, height, radius) {
  const r = Math.min(radius, width / 2, height / 2)
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.lineTo(x + width - r, y)
  ctx.arcTo(x + width, y, x + width, y + r, r)
  ctx.lineTo(x + width, y + height - r)
  ctx.arcTo(x + width, y + height, x + width - r, y + height, r)
  ctx.lineTo(x + r, y + height)
  ctx.arcTo(x, y + height, x, y + height - r, r)
  ctx.lineTo(x, y + r)
  ctx.arcTo(x, y, x + r, y, r)
  ctx.closePath()
}

function ellipsize(ctx, text, maxWidth) {
  const source = String(text ?? '')
  if (ctx.measureText(source).width <= maxWidth) return source
  const chars = Array.from(source)
  let low = 0
  let high = chars.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (ctx.measureText(chars.slice(0, mid).join('') + '…').width <= maxWidth) low = mid
    else high = mid - 1
  }
  return low > 0 ? chars.slice(0, low).join('').trimEnd() + '…' : ''
}

function wrapLines(ctx, text, maxWidth, maxLines) {
  const source = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!source) return []
  const tokens = source.match(/(\s+|[\x21-\x7e]+|[^])/g) || [source]
  const lines = []
  let current = ''
  for (const token of tokens) {
    const candidate = current + token
    if (ctx.measureText(candidate).width > maxWidth && current) {
      lines.push(current.trimEnd())
      current = /^\s+$/.test(token) ? '' : token
    } else {
      current = candidate
    }
  }
  if (current) lines.push(current.trimEnd())
  if (lines.length === 0) lines.push(ellipsize(ctx, source, maxWidth))
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines)
    kept[maxLines - 1] = ellipsize(ctx, kept[maxLines - 1] + '…', maxWidth)
    return kept
  }
  return lines
}

function formatNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number.toLocaleString('en-US') : '?'
}

function drawImageCover(ctx, image, x, y, width, height) {
  const imageRatio = image.width / image.height
  const boxRatio = width / height
  if (imageRatio > boxRatio) {
    const sw = image.height * boxRatio
    ctx.drawImage(image, (image.width - sw) / 2, 0, sw, image.height, x, y, width, height)
  } else {
    const sh = image.width / boxRatio
    ctx.drawImage(image, 0, (image.height - sh) / 2, image.width, sh, x, y, width, height)
  }
}

function paintHeader(ctx, title, subtitle, stats) {
  // 橙色品牌块与标题
  const bx = PAD
  const by = 20
  drawRoundedRect(ctx, bx, by, 40, 40, 8)
  ctx.fillStyle = STYLE.accent
  ctx.fill()
  ctx.fillStyle = '#ffffff'
  ctx.font = `bold 18px ${FONT}`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText('JM', bx + 20, by + 21)

  ctx.textAlign = 'left'
  ctx.textBaseline = 'top'
  ctx.fillStyle = STYLE.text
  ctx.font = `bold 30px ${FONT}`
  ctx.fillText(title, bx + 52, 21)

  const statsLines = stats.filter(Boolean).slice(0, 2)
  if (statsLines.length) {
    ctx.textAlign = 'right'
    ctx.font = `bold 18px ${FONT}`
    ctx.fillStyle = STYLE.text
    ctx.fillText(statsLines[0], MENU_WIDTH - PAD, 24)
    if (statsLines[1]) {
      ctx.font = `15px ${FONT}`
      ctx.fillStyle = STYLE.muted
      ctx.fillText(statsLines[1], MENU_WIDTH - PAD, 51)
    }
  }

  if (subtitle) {
    const statsWidth = statsLines.length
      ? Math.max(
        ctx.measureText(statsLines[0]).width,
        statsLines[1] ? ctx.measureText(statsLines[1]).width : 0,
      )
      : 0
    const maxSubtitleWidth = Math.max(120, MENU_WIDTH - PAD * 2 - 52 - statsWidth - 24)
    ctx.textAlign = 'left'
    ctx.font = `16px ${FONT}`
    ctx.fillStyle = STYLE.muted
    ctx.fillText(ellipsize(ctx, subtitle, maxSubtitleWidth), bx + 52, 59)
  }

  ctx.strokeStyle = STYLE.line
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(PAD, HEADER_LINE_Y)
  ctx.lineTo(MENU_WIDTH - PAD, HEADER_LINE_Y)
  ctx.stroke()
}

function paintFooter(ctx, text, top, height) {
  ctx.strokeStyle = STYLE.line
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(PAD, top)
  ctx.lineTo(MENU_WIDTH - PAD, top)
  ctx.stroke()
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.font = `bold 18px ${FONT}`
  ctx.fillStyle = STYLE.text
  ctx.fillText(text, MENU_WIDTH / 2, top + height / 2 + 1)
}

class MenuRenderer {
  config: Config

  constructor(config: Config) {
    this.config = config
  }

  get columns() {
    return clamp(Number(this.config.menuMode?.columns) || 3, 1, 5)
  }

  get maxRows() {
    return clamp(Number(this.config.menuMode?.maxRows) || 3, 1, 5)
  }

  async loadImage(buffer) {
    if (!buffer || !buffer.length) return null
    const { loadImage } = requireCanvas()
    let timer
    try {
      return await Promise.race([
        loadImage(buffer),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('封面加载超时')), 5000)
        }),
      ])
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  async renderSearchMenu(items: SearchItem[], covers: Buffer[], options: any = {}): Promise<Buffer> {
    const columns = this.columns
    const maxRows = this.maxRows
    const maxItems = columns * maxRows
    const visible = items.slice(0, maxItems)
    const visibleCovers = covers.slice(0, maxItems)
    const count = visible.length
    const rows = Math.max(1, Math.ceil(count / columns))
    const cardWidth = Math.floor((MENU_WIDTH - PAD * 2 - GAP * (columns - 1)) / columns)
    const coverHeight = Math.round(cardWidth * 4 / 3)
    const cardHeight = coverHeight + SEARCH_INFO_HEIGHT
    const gridTop = HEADER_LINE_Y + 20
    const gridBottom = gridTop + rows * cardHeight + (rows - 1) * GAP
    const footerTop = gridBottom + 18
    const footerHeight = 56
    const canvasHeight = footerTop + footerHeight
    const { canvas, ctx } = createMenuSurface(canvasHeight)

    const startIndex = options.startIndex ?? 0
    const page = options.page ?? 1
    const totalPages = options.totalPages ?? null
    const stats = [
      totalPages ? `第 ${page} / ${totalPages} 页` : `第 ${page} 页`,
      options.total != null
        ? `共 ${formatNumber(options.total)} 条 · 显示 ${startIndex + 1}–${startIndex + count}`
        : `显示 ${startIndex + 1}–${startIndex + count}`,
    ]
    paintHeader(ctx, options.title || '搜索结果', options.subtitle || '', stats)

    const totalWidth = columns * cardWidth + (columns - 1) * GAP
    const startX = Math.round((MENU_WIDTH - totalWidth) / 2)
    const images = await Promise.all(visibleCovers.map((buffer) => this.loadImage(buffer)))

    if (!count) {
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.font = `22px ${FONT}`
      ctx.fillStyle = STYLE.muted
      ctx.fillText('没有结果', MENU_WIDTH / 2, gridTop + 120)
    }

    for (let i = 0; i < count; i++) {
      const x = startX + (i % columns) * (cardWidth + GAP)
      const y = gridTop + Math.floor(i / columns) * (cardHeight + GAP)
      this.paintSearchCard(ctx, visible[i], images[i], i + 1, x, y, cardWidth, coverHeight)
    }

    const actions = ['回复序号下载']
    if (options.hasNext) actions.push('F 下一页')
    if (options.hasPrev) actions.push('B 上一页')
    actions.push('N 退出')
    paintFooter(ctx, actions.join('  ·  '), footerTop, footerHeight)
    const antiGzip = this.config.antiGzip?.enabled !== false
    if (antiGzip) drawRandomWatermark(ctx, MENU_WIDTH, canvasHeight)
    images.length = 0
    return encodeMenuJpeg(canvas, antiGzip)
  }

  paintSearchCard(ctx, item, image, index, x, y, width, coverHeight) {
    const height = coverHeight + SEARCH_INFO_HEIGHT
    ctx.save()
    drawRoundedRect(ctx, x, y, width, height, 8)
    ctx.clip()
    ctx.fillStyle = STYLE.card
    ctx.fillRect(x, y, width, height)
    if (image) {
      drawImageCover(ctx, image, x, y, width, coverHeight)
    } else {
      ctx.fillStyle = STYLE.placeholder
      ctx.fillRect(x, y, width, coverHeight)
      ctx.fillStyle = STYLE.faint
      ctx.font = `17px ${FONT}`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText('无封面', x + width / 2, y + coverHeight / 2)
    }
    ctx.restore()

    ctx.strokeStyle = STYLE.border
    ctx.lineWidth = 1
    drawRoundedRect(ctx, x + 0.5, y + 0.5, width - 1, height - 1, 8)
    ctx.stroke()

    // 封面左上角序号
    const badgeSize = 34
    ctx.fillStyle = STYLE.accent
    drawRoundedRect(ctx, x + 10, y + 10, badgeSize, badgeSize, 6)
    ctx.fill()
    ctx.fillStyle = '#ffffff'
    ctx.font = `bold 19px ${FONT}`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(String(index), x + 10 + badgeSize / 2, y + 10 + badgeSize / 2 + 1)

    // 分类标签（对应官网卡片右上角的分类小标签）
    if (item.category) {
      ctx.font = `13px ${FONT}`
      const padded = 8
      const widthLimit = Math.max(40, width - 24 - badgeSize - 12)
      const label = ellipsize(ctx, item.category, widthLimit - padded * 2)
      const labelWidth = Math.ceil(ctx.measureText(label).width) + padded * 2
      const px = x + width - 10 - labelWidth
      ctx.fillStyle = 'rgba(32, 27, 22, 0.78)'
      drawRoundedRect(ctx, px, y + 12, labelWidth, 25, 5)
      ctx.fill()
      ctx.fillStyle = '#ffffff'
      ctx.textAlign = 'left'
      ctx.textBaseline = 'middle'
      ctx.fillText(label, px + padded, y + 25)
    }

    const textX = x + 12
    const textWidth = width - 24
    ctx.textAlign = 'left'
    ctx.textBaseline = 'top'
    ctx.fillStyle = STYLE.text
    ctx.font = `bold 18px ${FONT}`
    const lines = wrapLines(ctx, item.title || `JM${item.id}`, textWidth, 2)
    lines.forEach((line, indexLine) => {
      ctx.fillText(line, textX, y + coverHeight + 12 + indexLine * 24)
    })

    const metaY = y + coverHeight + 68
    ctx.font = `14px ${FONT}`
    const idText = `JM${item.id}`
    const idWidth = ctx.measureText(idText).width
    ctx.textAlign = 'right'
    ctx.fillStyle = STYLE.faint
    ctx.fillText(idText, x + width - 12, metaY)
    if (item.authors?.length) {
      ctx.textAlign = 'left'
      ctx.fillStyle = STYLE.accentText
      const available = textWidth - idWidth - 10
      ctx.fillText(ellipsize(ctx, `作者：${item.authors.join(' / ')}`, available), textX, metaY)
    }
  }

  async renderDetailMenu(album: Album, coverBuffer: Buffer, options: any = {}): Promise<Buffer> {
    let cover = await this.loadImage(coverBuffer)
    const measureCanvas = requireCanvas().createCanvas(MENU_WIDTH, 10)
    const measureCtx = measureCanvas.getContext('2d')
    let scratchHeight: number
    try {
      scratchHeight = this.paintDetailContent(measureCtx, album, cover)
    } finally {
      releaseMenuSurface(measureCanvas)
    }
    const canvasHeight = Math.ceil(Math.max(scratchHeight, HEADER_LINE_Y + 20 + DETAIL_COVER_HEIGHT) + DETAIL_FOOTER_HEIGHT + 28)
    const { canvas, ctx } = createMenuSurface(canvasHeight)
    this.paintDetailContent(ctx, album, cover)
    paintHeader(ctx, '作品详情', '', [`JM${album.id}`])
    const footerTop = canvasHeight - DETAIL_FOOTER_HEIGHT - 14
    const prompt = options.prompt || `使用 jm.download ${album.id} 下载`
    paintFooter(ctx, prompt, footerTop, DETAIL_FOOTER_HEIGHT)
    const antiGzip = this.config.antiGzip?.enabled !== false
    if (antiGzip) drawRandomWatermark(ctx, MENU_WIDTH, canvasHeight)
    cover = null
    return encodeMenuJpeg(canvas, antiGzip)
  }

  paintDetailContent(ctx, album, cover) {
    const top = HEADER_LINE_Y + 20
    const coverX = PAD
    const coverY = top
    const infoX = PAD + DETAIL_COVER_WIDTH + 34
    const infoWidth = MENU_WIDTH - infoX - PAD

    ctx.save()
    drawRoundedRect(ctx, coverX, coverY, DETAIL_COVER_WIDTH, DETAIL_COVER_HEIGHT, 8)
    ctx.clip()
    ctx.fillStyle = STYLE.placeholder
    ctx.fillRect(coverX, coverY, DETAIL_COVER_WIDTH, DETAIL_COVER_HEIGHT)
    if (cover) drawImageCover(ctx, cover, coverX, coverY, DETAIL_COVER_WIDTH, DETAIL_COVER_HEIGHT)
    else {
      ctx.fillStyle = STYLE.faint
      ctx.font = `20px ${FONT}`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText('无封面', coverX + DETAIL_COVER_WIDTH / 2, coverY + DETAIL_COVER_HEIGHT / 2)
    }
    ctx.restore()
    ctx.strokeStyle = STYLE.border
    ctx.lineWidth = 1
    drawRoundedRect(ctx, coverX + 0.5, coverY + 0.5, DETAIL_COVER_WIDTH - 1, DETAIL_COVER_HEIGHT - 1, 8)
    ctx.stroke()

    let y = top
    ctx.textAlign = 'left'
    ctx.textBaseline = 'top'
    ctx.fillStyle = STYLE.text
    ctx.font = `bold 31px ${FONT}`
    const titleLines = wrapLines(ctx, album.name || `JM${album.id}`, infoWidth, 3)
    for (const line of titleLines) {
      ctx.fillText(line, infoX, y)
      y += 41
    }
    y += 8

    if (album.authors?.length) {
      ctx.font = `17px ${FONT}`
      ctx.fillStyle = STYLE.accentText
      ctx.fillText(ellipsize(ctx, `作者：${album.authors.join(' / ')}`, infoWidth), infoX, y)
      y += 28
    }

    const facts = []
    if (album.totalPhotos > 0) facts.push(`${formatNumber(album.totalPhotos)} 页`)
    if (album.series?.length > 1) facts.push(`${album.series.length} 章`)
    if (album.views > 0) facts.push(`${formatCount(album.views)} 观看`)
    if (album.likes > 0) facts.push(`${formatCount(album.likes)} 点赞`)
    if (album.commentCount > 0) facts.push(`${formatCount(album.commentCount)} 评论`)
    if (facts.length) {
      ctx.font = `15px ${FONT}`
      ctx.fillStyle = STYLE.muted
      ctx.fillText(ellipsize(ctx, facts.join(' · '), infoWidth), infoX, y)
      y += 27
    }

    ctx.strokeStyle = STYLE.line
    ctx.beginPath()
    ctx.moveTo(infoX, y + 4)
    ctx.lineTo(MENU_WIDTH - PAD, y + 4)
    ctx.stroke()
    y += 20

    const rows = []
    if (album.works?.length) rows.push({ label: '作品', chips: album.works })
    if (album.actors?.length) rows.push({ label: '角色', chips: album.actors })
    if (album.tags?.length) rows.push({ label: '标签', chips: album.tags })
    if (rows.length) {
      y = this.paintChipRows(ctx, rows, infoX, y, infoWidth) + 6
    }

    const description = singleLine(String(album.description || '').replace(/<[^>]+>/g, ' '))
    if (description) {
      ctx.font = `bold 15px ${FONT}`
      ctx.fillStyle = STYLE.muted
      ctx.fillText('简介', infoX, y)
      y += 25
      ctx.font = `16px ${FONT}`
      ctx.fillStyle = STYLE.text
      for (const line of wrapLines(ctx, description, infoWidth, 4)) {
        ctx.fillText(line, infoX, y)
        y += 25
      }
      y += 2
    }

    return Math.max(y, coverY + DETAIL_COVER_HEIGHT)
  }

  paintChipRows(ctx, rows, x, startY, width) {
    const labelWidth = 48
    const chipsX = x + labelWidth + 10
    const chipsMaxX = x + width
    const chipHeight = 30
    const gap = 8
    const lineGap = 10
    let y = startY
    for (const row of rows) {
      ctx.font = `14px ${FONT}`
      ctx.fillStyle = STYLE.muted
      ctx.textAlign = 'left'
      ctx.textBaseline = 'top'
      ctx.fillText(row.label, x, y + 7)
      let cursorX = chipsX
      let chipY = y
      let line = 1
      let drawn = 0
      for (const raw of row.chips) {
        ctx.font = `14px ${FONT}`
        let text = ellipsize(ctx, singleLine(raw), 250)
        let chipWidth = Math.ceil(ctx.measureText(text).width) + 22
        if (cursorX + chipWidth > chipsMaxX) {
          if (line >= 3) break
          cursorX = chipsX
          chipY += chipHeight + lineGap
          line++
        }
        ctx.fillStyle = STYLE.accentSoft
        drawRoundedRect(ctx, cursorX, chipY, chipWidth, chipHeight, 5)
        ctx.fill()
        ctx.strokeStyle = STYLE.chipBorder
        ctx.lineWidth = 1
        drawRoundedRect(ctx, cursorX + 0.5, chipY + 0.5, chipWidth - 1, chipHeight - 1, 5)
        ctx.stroke()
        ctx.fillStyle = STYLE.chipText
        ctx.textAlign = 'left'
        ctx.textBaseline = 'middle'
        ctx.fillText(text, cursorX + 11, chipY + chipHeight / 2 + 1)
        cursorX += chipWidth + gap
        drawn++
      }
      if (drawn < row.chips.length) {
        ctx.font = `14px ${FONT}`
        const more = `+${row.chips.length - drawn}`
        const moreWidth = Math.ceil(ctx.measureText(more).width) + 22
        if (cursorX + moreWidth <= chipsMaxX) {
          ctx.fillStyle = STYLE.placeholder
          drawRoundedRect(ctx, cursorX, chipY, moreWidth, chipHeight, 5)
          ctx.fill()
          ctx.fillStyle = STYLE.muted
          ctx.textAlign = 'left'
          ctx.textBaseline = 'middle'
          ctx.fillText(more, cursorX + 11, chipY + chipHeight / 2 + 1)
        }
      }
      y = chipY + chipHeight + lineGap
    }
    return y
  }
}

class MenuService {
  api: any
  config: Config
  renderer: MenuRenderer
  covers: Map<string, Buffer>
  pendingCovers: Map<string, Promise<Buffer | null>>

  constructor(api: any, config: Config) {
    this.api = api
    this.config = config
    this.renderer = new MenuRenderer(config)
    this.covers = new Map()
    this.pendingCovers = new Map()
  }

  available(): boolean {
    return canvasAvailable()
  }

  async getCover(albumId: string | number): Promise<Buffer | null> {
    const key = String(albumId)
    if (this.covers.has(key)) return this.covers.get(key)
    if (this.pendingCovers.has(key)) return this.pendingCovers.get(key)
    const promise = (async () => {
      try {
        const buffer = await this.api.fetchCover(key)
        if (this.covers.size >= 160) {
          this.covers.delete(this.covers.keys().next().value)
        }
        this.covers.set(key, buffer)
        return buffer
      } catch (error) {
        logger.debug(`封面加载失败（JM${key}）：${getErrorMessage(error)}`)
        return null
      } finally {
        this.pendingCovers.delete(key)
      }
    })()
    this.pendingCovers.set(key, promise)
    return promise
  }

  async getCovers(items: Array<{ id: string | number }>): Promise<Array<Buffer | null>> {
    return mapLimit(items, 4, (item) => this.getCover(item.id))
  }

  async sendSearchMenu(session: any, items: SearchItem[], options: any): Promise<void> {
    const covers = await this.getCovers(items)
    const buffer = await this.renderer.renderSearchMenu(items, covers.map((cover) => cover || Buffer.alloc(0)), options)
    await session.send(h.image(buffer, 'image/jpeg'))
    logger.debug(`渲染搜索菜单：第 ${options.page ?? 1} 页 · ${items.length} 项`)
  }

  async sendDetailMenu(session: any, album: Album, options: any = {}): Promise<void> {
    const cover = await this.getCover(album.id)
    const buffer = await this.renderer.renderDetailMenu(album, cover || Buffer.alloc(0), options)
    await session.send(h.image(buffer, 'image/jpeg'))
    logger.debug(`渲染详情菜单：JM${album.id}`)
  }

  dispose(): void {
    this.covers.clear()
    this.pendingCovers.clear()
  }
}

export {
  MenuRenderer,
  MenuService,
  canvasAvailable,
  loadCanvas,
  requireCanvas,
  drawRoundedRect,
  ellipsize,
  wrapLines,
}
