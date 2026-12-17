import * as fs from 'fs'
import * as path from 'path'
import { createRequire } from 'node:module'
import * as jpeg from 'jpeg-js'
import { SCRAMBLE_THRESHOLDS, SCRAMBLE_DEFAULT } from './constants'
import { hashText, stripExtension } from './utils'
const localRequire = createRequire(__filename)
let codecPromise = null
let nativeCanvasLoaded = false
let nativeCanvasModule: any = null

function getNativeCanvas(): any {
  if (!nativeCanvasLoaded) {
    nativeCanvasLoaded = true
    try {
      nativeCanvasModule = localRequire('@napi-rs/canvas')
    } catch {
      nativeCanvasModule = null
    }
  }
  return nativeCanvasModule
}

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof ArrayBuffer) return Buffer.from(new Uint8Array(value))
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
  }
  return Buffer.from(value)
}

/**
 * jsquash ships ES modules whose generated glue tries to fetch file:// WASM URLs.
 * Node's fetch does not implement file URLs, so compile the bundled WASM modules
 * ourselves and pass them to the exported init() functions.
 */
async function loadCodecs() {
  if (codecPromise) return codecPromise
  codecPromise = (async () => {
    const webpRoot = path.dirname(localRequire.resolve('@jsquash/webp'))
    const pngRoot = path.dirname(localRequire.resolve('@jsquash/png'))
    const readWasm = async (file) => WebAssembly.compile(await fs.promises.readFile(file))
    const [webpDecode, webpEncode, pngDecode, pngEncode] = await Promise.all([
      import('@jsquash/webp/decode.js'),
      import('@jsquash/webp/encode.js'),
      import('@jsquash/png/decode.js'),
      import('@jsquash/png/encode.js'),
    ])
    const [webpDecWasm, webpEncWasm, pngDecWasm, pngEncWasm] = await Promise.all([
      readWasm(path.join(webpRoot, 'codec', 'dec', 'webp_dec.wasm')),
      readWasm(path.join(webpRoot, 'codec', 'enc', 'webp_enc_simd.wasm')),
      readWasm(path.join(pngRoot, 'codec', 'pkg', 'squoosh_png_bg.wasm')),
      readWasm(path.join(pngRoot, 'codec', 'pkg', 'squoosh_png_bg.wasm')),
    ])
    await Promise.all([
      webpDecode.init(webpDecWasm),
      webpEncode.init(webpEncWasm),
      pngDecode.init(pngDecWasm),
      pngEncode.init(pngEncWasm),
    ])
    return {
      webpDecode: webpDecode.default,
      webpEncode: webpEncode.default,
      pngDecode: pngDecode.default,
      pngEncode: pngEncode.default,
    }
  })().catch((error) => {
    codecPromise = null
    throw error
  })
  return codecPromise
}

function detectImageFormat(buffer) {
  if (!buffer || buffer.length < 12) return null
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png'
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg'
  if (
    buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46
    && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
  ) return 'webp'
  if (buffer.subarray(0, 6).toString('ascii') === 'GIF87a' || buffer.subarray(0, 6).toString('ascii') === 'GIF89a') return 'gif'
  return null
}

/**
 * Rows are stored top-to-bottom. Each index in the resulting map tells which
 * source row belongs at that destination row. Keeping the block calculation in
 * one place lets both the in-place JS reorderer and the native Canvas renderer
 * use exactly the same scramble rules.
 */
function getUnscrambleBlocks(height, partsInput) {
  const parts = Math.floor(Number(partsInput) || 0)
  if (parts <= 1) return []
  const base = Math.floor(height / parts)
  const over = height % parts
  const blocks = []
  for (let i = 0; i < parts; i++) {
    let rows = base
    const sourceY = height - (base * (i + 1)) - over
    let destY = base * i
    if (i === 0) rows += over
    else destY += over
    if (rows > 0) blocks.push({ sourceY, destY, rows })
  }
  return blocks
}

function resizedDimensions(width, height, maxEdge) {
  if (!maxEdge || maxEdge <= 0) return [width, height]
  const longest = Math.max(width, height)
  if (longest <= maxEdge) return [width, height]
  const scale = maxEdge / longest
  return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))]
}

function getScrambleNum(scrambleId, aid, filename) {
  const sid = Number(scrambleId)
  const albumId = Number(aid)
  if (!Number.isFinite(sid) || !Number.isFinite(albumId)) return 0
  // Animated GIFs are served without row scrambling; pass them through untouched.
  if (String(filename).toLowerCase().split('?')[0].endsWith('.gif')) return 0
  if (albumId < sid) return 0
  if (albumId < SCRAMBLE_THRESHOLDS.SECOND) return 10
  const x = albumId < SCRAMBLE_THRESHOLDS.THIRD ? 10 : 8
  const digest = hashText(`${albumId}${stripExtension(filename)}`, 'md5')
  const last = digest.charCodeAt(digest.length - 1)
  return (last % x) * 2 + 2
}

function decodeJpeg(buffer) {
  const decoded = jpeg.decode(buffer, { useTArray: true, formatAsRGBA: true, colorTransform: true })
  return { data: new Uint8ClampedArray(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength), width: decoded.width, height: decoded.height, format: 'jpeg' }
}

async function decodeImage(buffer) {
  const format = detectImageFormat(buffer)
  if (!format) throw new Error('无法识别的图片格式')
  if (format === 'gif') throw new Error('当前纯 JS 解码器不支持 GIF 转码')
  if (format === 'jpeg') return decodeJpeg(buffer)

  const codecs = await loadCodecs()
  const raw = (buffer.byteOffset === 0 && buffer.byteLength === buffer.buffer.byteLength
    ? buffer.buffer
    : buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)) as ArrayBuffer
  if (format === 'webp') {
    const image = await codecs.webpDecode(raw)
    return { data: image.data, width: image.width, height: image.height, format: 'webp' }
  }
  const image = await codecs.pngDecode(raw)
  return { data: image.data, width: image.width, height: image.height, format: 'png' }
}

/**
 * Undo JM's row-block shuffle. The server cuts the image into N horizontal
 * blocks from the bottom and pastes them to the top in the order described by
 * JMComic-Crawler-Python's JmImageTool.decode_and_save().
 */
function unscrambleImage(image, num) {
  const parts = Math.floor(Number(num) || 0)
  if (parts <= 0) return image
  const width = image.width
  const height = image.height
  const data = image.data
  const rowBytes = width * 4
  const blocks = getUnscrambleBlocks(height, parts)
  if (!blocks.length) return image
  const sourceRow = new Int32Array(height)
  for (const block of blocks) {
    for (let row = 0; row < block.rows; row++) {
      sourceRow[block.destY + row] = block.sourceY + row
    }
  }

  // Reorder row blocks in place to avoid a second full-size RGBA allocation.
  const seen = new Uint8Array(height)
  const temp = new Uint8ClampedArray(rowBytes)
  for (let start = 0; start < height; start++) {
    if (seen[start]) continue
    if (sourceRow[start] === start) {
      seen[start] = 1
      continue
    }
    temp.set(data.subarray(start * rowBytes, (start + 1) * rowBytes))
    let current = start
    for (;;) {
      const from = sourceRow[current]
      seen[current] = 1
      if (from === start) {
        data.set(temp, current * rowBytes)
        break
      }
      data.set(data.subarray(from * rowBytes, (from + 1) * rowBytes), current * rowBytes)
      current = from
    }
  }
  return image
}

function resizeImage(image, maxEdge) {
  if (!maxEdge || maxEdge <= 0) return image
  const [width, height] = resizedDimensions(image.width, image.height, maxEdge)
  if (width === image.width && height === image.height) return image
  const src = image.data
  const out = new Uint8ClampedArray(width * height * 4)
  const sw = image.width
  const sh = image.height
  // The old loop recomputed the horizontal sample position for every row and
  // rounded in JS for every channel. Precompute byte offsets and use one set
  // of bilinear weights per destination pixel instead.
  const left = new Int32Array(width)
  const right = new Int32Array(width)
  const xWeight = new Float32Array(width)
  for (let x = 0; x < width; x++) {
    const fx = ((x + 0.5) * sw / width) - 0.5
    const x0 = Math.max(0, Math.min(sw - 1, Math.floor(fx)))
    const x1 = Math.max(0, Math.min(sw - 1, x0 + 1))
    left[x] = x0 * 4
    right[x] = x1 * 4
    xWeight[x] = Math.max(0, Math.min(1, fx - x0))
  }
  const rowStride = sw * 4
  const outStride = width * 4
  for (let y = 0; y < height; y++) {
    const fy = ((y + 0.5) * sh / height) - 0.5
    const y0 = Math.max(0, Math.min(sh - 1, Math.floor(fy)))
    const y1 = Math.max(0, Math.min(sh - 1, y0 + 1))
    const wy = Math.max(0, Math.min(1, fy - y0))
    const top = y0 * rowStride
    const bottom = y1 * rowStride
    const outRow = y * outStride
    for (let x = 0; x < width; x++) {
      const wx = xWeight[x]
      const iwx = 1 - wx
      const iwy = 1 - wy
      const w00 = iwx * iwy
      const w10 = wx * iwy
      const w01 = iwx * wy
      const w11 = wx * wy
      const i00 = top + left[x]
      const i10 = top + right[x]
      const i01 = bottom + left[x]
      const i11 = bottom + right[x]
      const o = outRow + x * 4
      out[o] = src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11
      out[o + 1] = src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11
      out[o + 2] = src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11
      out[o + 3] = src[i00 + 3] * w00 + src[i10 + 3] * w10 + src[i01 + 3] * w01 + src[i11 + 3] * w11
    }
  }
  return { data: out, width, height }
}

function flattenOnWhite(image) {
  const data = image.data
  let transparent = false
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) {
      transparent = true
      break
    }
  }
  if (!transparent) return image
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3] / 255
    data[i] = Math.round(data[i] * alpha + 255 * (1 - alpha))
    data[i + 1] = Math.round(data[i + 1] * alpha + 255 * (1 - alpha))
    data[i + 2] = Math.round(data[i + 2] * alpha + 255 * (1 - alpha))
    data[i + 3] = 255
  }
  return image
}

const WATERMARK_GLYPHS = [
  ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  ['01110', '10001', '00001', '00110', '00001', '10001', '01110'],
  ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  ['01110', '10000', '10000', '11110', '10001', '10001', '01110'],
  ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  ['01110', '10001', '10001', '01111', '00001', '00001', '01110'],
]

function pickRandomWatermark(width, height, rng = Math.random) {
  if (width < 7 || height < 9) return null

  let scale = Math.max(8, Math.floor(width / 150))
  while (scale > 1 && (5 * scale + Math.max(1, Math.floor(scale / 2)) * 2 > width
    || 7 * scale + Math.max(1, Math.floor(scale / 2)) * 2 > height)) {
    scale--
  }
  const margin = Math.max(1, Math.floor(scale / 2))
  if (5 * scale + margin * 2 > width || 7 * scale + margin * 2 > height) return null

  const digit = Math.min(9, Math.floor(rng() * 10))
  const position = Math.min(3, Math.floor(rng() * 4))
  const alpha = 0.12 + Math.min(1, rng()) * 0.04
  const textWidth = 5 * scale
  const textHeight = 7 * scale
  const x = position === 0 || position === 3 ? margin : width - margin - textWidth
  const y = position < 2 ? margin : height - margin - textHeight
  return { digit, alpha, scale, x, y }
}

/**
 * 在随机角落叠加低透明度的 5x7 数字水印。与 nhentai-downloader 的
 * antiGzip 水印同思路：只改少量像素、不改尺寸，但每次输出的 JPEG 哈希不同。
 */
function applyRandomWatermark(image, rng = Math.random) {
  const width = image.width
  const height = image.height
  const mark = pickRandomWatermark(width, height, rng)
  if (!mark) return image
  const glyph = WATERMARK_GLYPHS[mark.digit]
  const { alpha, scale, x, y } = mark
  const keep = 1 - alpha
  const data = image.data

  for (let gy = 0; gy < 7; gy++) {
    for (let gx = 0; gx < 5; gx++) {
      if (glyph[gy][gx] !== '1') continue
      for (let py = 0; py < scale; py++) {
        for (let px = 0; px < scale; px++) {
          const offset = ((y + gy * scale + py) * width + x + gx * scale + px) * 4
          data[offset] = Math.round(data[offset] * keep)
          data[offset + 1] = Math.round(data[offset + 1] * keep)
          data[offset + 2] = Math.round(data[offset + 2] * keep)
        }
      }
    }
  }
  return image
}

/**
 * 菜单走 Canvas 原生栅格化，直接在上下文上绘制同一套随机数字水印，
 * 避免为了水印再复制整张 3000×N 的 ImageData。
 */
function drawRandomWatermark(ctx, width, height, rng = Math.random): boolean {
  const mark = pickRandomWatermark(width, height, rng)
  if (!mark) return false
  const glyph = WATERMARK_GLYPHS[mark.digit]
  ctx.save()
  ctx.fillStyle = `rgba(0, 0, 0, ${mark.alpha})`
  for (let gy = 0; gy < 7; gy++) {
    for (let gx = 0; gx < 5; gx++) {
      if (glyph[gy][gx] !== '1') continue
      ctx.fillRect(mark.x + gx * mark.scale, mark.y + gy * mark.scale, mark.scale, mark.scale)
    }
  }
  ctx.restore()
  return true
}

let watermarkSequence = Math.floor(Math.random() * 0x7fffffff)
const JPEG_EOI = Buffer.from([0xff, 0xd9])

/**
 * 除了随机像素水印再写入一个 JPEG 注释段（不影响解码），
 * 用递增序号保证同一进程内连续发送的 JPEG 字节哈希一定不同。
 */
function stampJpegDelivery(image) {
  if (!image?.buffer?.length) return image
  watermarkSequence = (watermarkSequence + 1) >>> 0
  const payload = Buffer.from(
    `jmcomic-watermark:${Date.now().toString(36)}:${process.pid}:${watermarkSequence.toString(36)}:${Math.random().toString(36).slice(2, 10)}`,
    'ascii',
  )
  const header = Buffer.alloc(4)
  header[0] = 0xff
  header[1] = 0xfe
  header.writeUInt16BE(payload.length + 2, 2)
  const marker = Buffer.concat([header, payload])
  const eoi = image.buffer.lastIndexOf(JPEG_EOI)
  const insertAt = eoi < 0 ? image.buffer.length : eoi
  // One allocation and one pass over the encoded JPEG; the previous nested
  // Buffer.concat copied the prefix twice for every antiGzip image.
  const buffer = Buffer.allocUnsafe(image.buffer.length + marker.length)
  image.buffer.copy(buffer, 0, 0, insertAt)
  marker.copy(buffer, insertAt)
  image.buffer.copy(buffer, insertAt + marker.length, insertAt)
  return { ...image, buffer }
}

async function encodeJpeg(image, quality) {
  const canvas = getNativeCanvas()
  if (canvas) {
    let surface: any
    try {
      surface = canvas.createCanvas(image.width, image.height)
      const ctx = surface.getContext('2d')
      ctx.putImageData(new canvas.ImageData(image.data, image.width, image.height), 0, 0)
      const encoded = await surface.encode('jpeg', quality)
      return { buffer: toBuffer(encoded), extension: 'jpg', width: image.width, height: image.height }
    } catch {
      // Fall back to the pure-JS encoder if the native surface is unavailable.
    } finally {
      if (surface) {
        try {
          surface.width = 1
          surface.height = 1
        } catch {}
      }
    }
  }
  const encoded = jpeg.encode({ data: image.data, width: image.width, height: image.height }, quality)
  return { buffer: toBuffer(encoded.data), extension: 'jpg', width: image.width, height: image.height }
}

function releaseCanvas(canvas: any): void {
  if (!canvas) return
  try {
    canvas.width = 1
    canvas.height = 1
  } catch {}
}

function drawUnscrambledBlocks(ctx: any, source: any, blocks: any[]): void {
  for (const block of blocks) {
    // drawImage takes source and destination rectangles, so the native surface
    // copies whole row blocks without materialising an RGBA pixel array in JS.
    ctx.drawImage(
      source,
      0,
      block.sourceY,
      source.width,
      block.rows,
      0,
      block.destY,
      source.width,
      block.rows,
    )
  }
}

/**
 * Native Canvas pipeline: decode, row-block reorder, downscale, flatten onto
 * white and JPEG-encode without copying the RGBA bitmap through JavaScript.
 * All expensive steps stay inside Skia and can run off the main thread.
 */
async function processImageWithCanvas(canvas: any, rawBuffer: any, options: any) {
  const outputType = options.outputType || 'pdf'
  const quality = Number(options.quality) || 85
  const maxEdge = Number(options.maxEdge) || 0
  const scrambleNum = Number(options.scrambleNum) || 0
  const originalFormat = detectImageFormat(rawBuffer)
  if (!originalFormat) throw new Error('无法识别的图片格式')
  if (originalFormat === 'gif') throw new Error('当前纯 JS 解码器不支持 GIF 转码')

  const source = await canvas.loadImage(rawBuffer)
  const sourceWidth = source.width
  const sourceHeight = source.height
  if (!sourceWidth || !sourceHeight) throw new Error('无法读取图片尺寸')
  const blocks = getUnscrambleBlocks(sourceHeight, scrambleNum)

  if (outputType === 'zip') {
    const target = canvas.createCanvas(sourceWidth, sourceHeight)
    try {
      const ctx = target.getContext('2d')
      if (blocks.length) drawUnscrambledBlocks(ctx, source, blocks)
      else ctx.drawImage(source, 0, 0)
      const encoded = originalFormat === 'jpeg'
        ? await target.encode('jpeg', quality)
        : originalFormat === 'webp'
          ? await target.encode('webp', quality)
          : await target.encode('png')
      return {
        buffer: toBuffer(encoded),
        extension: originalFormat === 'jpeg' ? 'jpg' : originalFormat,
        width: sourceWidth,
        height: sourceHeight,
      }
    } finally {
      releaseCanvas(target)
    }
  }

  const [width, height] = resizedDimensions(sourceWidth, sourceHeight, maxEdge)
  const output = canvas.createCanvas(width, height)
  try {
    const ctx = output.getContext('2d')
    // Filling first matches flattenOnWhite: transparent source pixels become
    // white before JPEG encoding, while opaque pixels stay untouched.
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, width, height)
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'

    if (blocks.length && (width !== sourceWidth || height !== sourceHeight)) {
      // Unscramble at source resolution, then resize the complete image. This
      // avoids seams or edge clamping at row-block boundaries when scaling.
      const scratch = canvas.createCanvas(sourceWidth, sourceHeight)
      try {
        drawUnscrambledBlocks(scratch.getContext('2d'), source, blocks)
        ctx.drawImage(scratch, 0, 0, sourceWidth, sourceHeight, 0, 0, width, height)
      } finally {
        releaseCanvas(scratch)
      }
    } else if (blocks.length) {
      drawUnscrambledBlocks(ctx, source, blocks)
    } else {
      ctx.drawImage(source, 0, 0, sourceWidth, sourceHeight, 0, 0, width, height)
    }

    if (options.antiGzip) drawRandomWatermark(ctx, width, height, options.rng || Math.random)
    const encoded = await output.encode('jpeg', quality)
    const result = {
      buffer: toBuffer(encoded),
      extension: 'jpg',
      width,
      height,
    }
    return options.antiGzip ? stampJpegDelivery(result) : result
  } finally {
    releaseCanvas(output)
  }
}

async function encodeOriginal(image, format, quality) {
  const codecs = await loadCodecs()
  if (format === 'jpeg') return encodeJpeg(image, quality)
  if (format === 'webp') {
    const result = await codecs.webpEncode({ data: image.data, width: image.width, height: image.height }, { quality })
    return { buffer: toBuffer(result), extension: 'webp', width: image.width, height: image.height }
  }
  if (format === 'png') {
    const result = await codecs.pngEncode({ data: image.data, width: image.width, height: image.height })
    return { buffer: toBuffer(result), extension: 'png', width: image.width, height: image.height }
  }
  throw new Error(`不支持编码为 ${format}`)
}

/**
 * Decode one downloaded JM page, undo the row shuffle and encode the final file.
 * PDF / image output is JPEG; ZIP keeps the original format when it had to be
 * decoded and can pass through already-unscrambled source bytes untouched.
 */
async function processImageWithJs(rawBuffer, options) {
  const scrambleNum = Number(options.scrambleNum) || 0
  const outputType = options.outputType || 'pdf'
  const quality = Number(options.quality) || 85
  const maxEdge = Number(options.maxEdge) || 0
  const originalFormat = detectImageFormat(rawBuffer)

  if (outputType === 'zip' && scrambleNum === 0) {
    if (!originalFormat) throw new Error('无法识别的图片格式')
    return {
      buffer: rawBuffer,
      extension: originalFormat === 'jpeg' ? 'jpg' : originalFormat,
      width: 0,
      height: 0,
    }
  }

  let decoded: any = await decodeImage(rawBuffer)
  const format = decoded.format
  let current = unscrambleImage(decoded, scrambleNum)
  decoded = null

  if (outputType === 'zip') {
    if (format === 'gif') throw new Error('当前纯 JS 编码器不支持 GIF 转码')
    return encodeOriginal(current, format, quality)
  }

  if (maxEdge > 0) current = resizeImage(current, maxEdge)
  let flat = flattenOnWhite(current)
  current = null
  if (options.antiGzip) applyRandomWatermark(flat, options.rng || Math.random)
  const encoded = await encodeJpeg(flat, quality)
  return options.antiGzip ? stampJpegDelivery(encoded) : encoded
}

async function processImage(rawBuffer, options) {
  const scrambleNum = Number(options.scrambleNum) || 0
  const outputType = options.outputType || 'pdf'
  const originalFormat = detectImageFormat(rawBuffer)
  if (outputType === 'zip' && scrambleNum === 0) {
    if (!originalFormat) throw new Error('无法识别的图片格式')
    return {
      buffer: rawBuffer,
      extension: originalFormat === 'jpeg' ? 'jpg' : originalFormat,
      width: 0,
      height: 0,
    }
  }

  // Native Canvas is already a dependency for image menus and is an order of
  // magnitude faster for JPEG decode and bilinear scaling than jpeg-js and the
  // JS pixel loops. Keep the JS pipeline as fallback (e.g. when the optional
  // platform binding cannot be loaded). GIFs still pass through untouched.
  const canvas = getNativeCanvas()
  if (canvas && originalFormat !== 'gif') {
    try {
      return await processImageWithCanvas(canvas, rawBuffer, options)
    } catch {
      // A malformed/unsupported image should still reach the JS fallback so it
      // can return the established error message.
    }
  }
  return processImageWithJs(rawBuffer, options)
}

export {
  loadCodecs,
  detectImageFormat,
  getScrambleNum,
  getUnscrambleBlocks,
  decodeImage,
  unscrambleImage,
  resizeImage,
  flattenOnWhite,
  applyRandomWatermark,
  drawRandomWatermark,
  stampJpegDelivery,
  processImage,
  processImageWithCanvas,
  processImageWithJs,
  encodeJpeg,
  encodeOriginal,
  SCRAMBLE_DEFAULT,
}
