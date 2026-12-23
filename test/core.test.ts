const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { normalizeConfig, Config, DEFAULTS } = require('../src/config')
const {
  ORDER_ALIASES,
  APP_DATA_SECRET,
  APP_VERSION,
} = require('../src/constants')
const {
  hashText,
  parseAlbumInput,
  parseIndexRange,
  parseChapterRange,
  formatFailedPages,
  formatCount,
  normalizeOrder,
  normalizeTime,
  apiOrder,
  sanitizeFilename,
  decodeEntities,
  truncate,
  Semaphore,
} = require('../src/utils')
const {
  decryptApiText,
  parseServerList,
  buildAuthHeaders,
  normalizeAlbum,
  normalizeChapter,
  normalizeSearchItem,
  normalizeList,
  JmApiClient,
  readLimitedImage,
} = require('../src/api')
const image = require('../src/image')
const archive = require('../src/archive')
const { TaskStore, ListingStore, TaskCancelledError } = require('../src/stores')
const { extractGalleryLink, bufferToDataURI } = require('../src/handlers')
const { Logger } = require('koishi')
const { logger, setLoggerLevel } = require('../src/logger')
const helpers = require('./helpers')

test('normalizeConfig fills defaults and clamps unsafe values', () => {
  const defaults = normalizeConfig({})
  assert.equal(defaults.defaultOutput, 'pdf')
  assert.equal(defaults.searchMode, 'menu')
  assert.deepEqual(defaults.menuMode, { columns: 3, maxRows: 3 })
  assert.equal(defaults.antiGzip.enabled, true)
  assert.equal(defaults.textMode.searchResultLimit, 9)
  assert.equal(defaults.textMode.showTags, true)
  assert.equal(defaults.textMode.showLink, true)
  assert.equal(defaults.downloadConcurrency, 10)
  assert.equal(defaults.imageCompression.quality, 85)
  assert.equal(defaults.imageCompression.maxEdge, 2000)
  assert.equal(defaults.maxPages, 300)
  assert.equal(defaults.downloadCooldown, 60)
  assert.equal(defaults.searchOrder, 'mv')
  assert.equal(defaults.searchTime, 'a')
  assert.equal(defaults.logLevel, 'info')
  assert.equal(defaults.useForwardForDownload, true)
  assert.equal(defaults.outputPassword, true)

  const custom = normalizeConfig({
    defaultOutput: 'invalid',
    searchMode: 'text',
    menuMode: { columns: 99, maxRows: 0 },
    textMode: { searchResultLimit: 999, showTags: false, showLink: false },
    antiGzip: { enabled: false },
    downloadConcurrency: 0,
    downloadTimeout: 1,
    downloadRetries: 100,
    searchOrder: 'latest',
    searchTime: 'today',
    imageCompression: { quality: 1, maxEdge: -50 },
    apiServers: [' a.example ', ''],
    fileSendMethod: 'buffer',
    downloadPath: '   ',
  })
  assert.equal(custom.defaultOutput, 'pdf')
  assert.equal(custom.searchMode, 'text')
  assert.deepEqual(custom.menuMode, { columns: 5, maxRows: 1 })
  assert.equal(custom.textMode.searchResultLimit, 25)
  assert.equal(custom.textMode.showTags, false)
  assert.equal(custom.textMode.showLink, false)
  assert.equal(custom.antiGzip.enabled, false)
  assert.equal(custom.downloadConcurrency, 1)
  assert.equal(normalizeConfig({ downloadConcurrency: 99 }).downloadConcurrency, 20)
  assert.equal(normalizeConfig({ downloadCooldown: 99999 }).downloadCooldown, 3600)
  assert.equal(custom.downloadTimeout, 10)
  assert.equal(custom.downloadRetries, 5)
  assert.equal(custom.searchOrder, 'mv', 'non-all time range forces view order')
  assert.equal(custom.searchTime, 't')
  assert.equal(custom.imageCompression.quality, 60)
  assert.equal(custom.imageCompression.maxEdge, 0)
  assert.deepEqual(custom.apiServers, ['a.example'])
  assert.equal(custom.fileSendMethod, 'buffer')
  assert.equal(custom.downloadPath, './data/temp/jmcomic-downloader')

  const legacy = normalizeConfig({ searchResultLimit: 7, showTags: false, showLink: false })
  assert.equal(legacy.textMode.searchResultLimit, 7)
  assert.equal(legacy.textMode.showTags, false)
  assert.equal(legacy.textMode.showLink, false)

  assert.equal(normalizeConfig({ logLevel: 'warn' }).logLevel, 'warn')
  assert.equal(normalizeConfig({ logLevel: 'invalid' }).logLevel, 'info')
  assert.equal(normalizeConfig({ debug: true }).logLevel, 'debug', 'legacy debug flag is honored')
  assert.equal(normalizeConfig({ logLevel: 'warn', debug: true }).logLevel, 'warn')
  assert.equal(normalizeConfig({ logLevel: 'info', debug: true }).logLevel, 'debug', 'legacy flag survives schema defaults')
  assert.equal(normalizeConfig({ outputPassword: false }).outputPassword, false)
})

test('config schema groups the documented fields and matches normalized defaults', () => {
  assert.deepEqual(normalizeConfig({}), DEFAULTS)

  const groups = Config.list
  assert.deepEqual(groups.map((group) => group.meta.description), [
    '基础', '搜索与交互', '下载', '网络与重试', '图片处理', '发送', '存储', '高级',
  ])
  assert.equal(groups.at(-1).meta.collapse, true)

  const fields = groups.flatMap((group) => Object.keys(group.dict))
  assert.equal(new Set(fields).size, fields.length, 'every config key belongs to exactly one group')
  assert.equal(fields.length, Object.keys(DEFAULTS).length)

  assert.equal(groups[0].dict.defaultOutput.meta.role, 'radio')
  assert.equal(groups[0].dict.searchMode.meta.role, 'radio')
  assert.equal(groups[1].dict.searchOrder.meta.role, 'radio')
  assert.equal(groups[2].dict.downloadConcurrency.meta.role, 'slider')
  assert.equal(groups[4].dict.imageCompression.dict.quality.meta.role, 'slider')
  assert.equal(groups[5].dict.fileSendMethod.meta.role, 'radio')
  assert.equal(groups[7].dict.logLevel.meta.role, 'radio')
  assert.equal(groups[7].dict.logLevel.meta.default, 'info')

  const timeFields = [
    groups[1].dict.promptTimeout,
    groups[2].dict.downloadCooldown,
    groups[3].dict.downloadTimeout,
    groups[3].dict.retryDelay,
    groups[3].dict.requestInterval,
    groups[5].dict.imageSendDelay,
  ]
  for (const field of timeFields) assert.notEqual(field.meta.role, 'slider')
})

test('log levels control the emitted scope in order', () => {
  const originalTargets = Logger.targets
  const records = []
  Logger.targets = [{
    colors: 0,
    record(record) {
      if (record.name === 'jmcomic-downloader') records.push(record)
    },
  }]
  try {
    setLoggerLevel('error')
    logger.debug('debug')
    logger.info('info')
    logger.warn('warn')
    logger.error('error')
    assert.deepEqual(records.map((record) => record.type), ['error'])

    records.length = 0
    setLoggerLevel('warn')
    logger.debug('debug')
    logger.info('info')
    logger.warn('warn')
    logger.error('error')
    assert.deepEqual(records.map((record) => record.type), ['warn', 'error'])

    records.length = 0
    setLoggerLevel('silent')
    logger.error('error')
    assert.equal(records.length, 0)

    records.length = 0
    setLoggerLevel('info')
    logger.debug('debug')
    logger.info('info')
    logger.warn('warn')
    logger.error('error')
    assert.deepEqual(records.map((record) => record.type), ['info', 'warn', 'error'])

    records.length = 0
    setLoggerLevel('debug')
    logger.debug('debug')
    logger.info('info')
    logger.warn('warn')
    logger.error('error')
    assert.deepEqual(records.map((record) => record.type), ['debug', 'info', 'warn', 'error'])
  } finally {
    setLoggerLevel('info')
    Logger.targets = originalTargets
  }
})

test('input, range and formatting helpers', () => {
  assert.deepEqual(parseAlbumInput(' 12345 '), { id: '12345', kind: 'album' })
  assert.deepEqual(parseAlbumInput('JM12345'), { id: '12345', kind: 'album' })
  assert.deepEqual(parseAlbumInput('https://18comic.vip/album/12345/?from=search'), { id: '12345', kind: 'album' })
  assert.equal(parseAlbumInput('https://18comic.vip/photo/12345/').kind, 'photo')
  assert.equal(parseAlbumInput('https://example.com/not-a-gallery/1'), null)
  assert.equal(parseAlbumInput('not a link'), null)

  assert.deepEqual(parseIndexRange('1-3,5', 10), { indexes: [1, 2, 3, 5] })
  assert.deepEqual(parseIndexRange('', 10), {})
  assert.match(parseIndexRange('3-1', 10).error, /无法解析/)
  assert.match(parseIndexRange('1-20', 10).error, /超出范围/)
  assert.deepEqual(parseChapterRange('1,3-4', 5), { indexes: [1, 3, 4] })
  assert.match(parseChapterRange('9', 5).error, /章节超出范围/)
  assert.match(parseChapterRange('1-5001').error, /章节范围过大/)
  assert.match(parseChapterRange('1-999999999').error, /章节范围过大/)
  assert.match(parseIndexRange('1-5001').error, /页码范围过大/)

  assert.equal(formatFailedPages([1, 2, 3, 5, 7, 8]), '1-3, 5, 7-8')
  assert.equal(formatFailedPages([]), '无')
  assert.equal(normalizeOrder('pictures'), 'mp')
  assert.equal(normalizeOrder('unknown'), null)
  assert.equal(normalizeTime('week'), 'w')
  assert.equal(apiOrder('tf', 'a'), 'tf')
  assert.equal(apiOrder('tf', 'w'), 'mv_w')
  assert.equal(ORDER_ALIASES.view, 'mv')
  assert.equal(formatCount(12345), '1.2万')
  assert.equal(sanitizeFilename('a/b:c*?', 'fallback'), 'a_b_c__')
  assert.equal(decodeEntities('A &amp; B &#x4E2D;&#25991;'), 'A & B 中文')
  assert.equal(truncate('abcdef', 4), 'abc…')
})

test('TaskStore isolates scopes/galleries and cancels only the same gallery', () => {
  const store = new TaskStore()
  const first = store.start('scope-a', '1', 'pdf', 'dir-1')
  const otherGallery = store.start('scope-a', '2', 'zip', 'dir-2')
  const otherScope = store.start('scope-b', '1', 'img', 'dir-3')
  const replacement = store.start('scope-a', '1', 'img', 'dir-4')
  assert.equal(first.cancelled, true)
  assert.equal(replacement.cancelled, false)
  assert.equal(otherGallery.cancelled, false)
  assert.equal(otherScope.cancelled, false)
  assert.equal(store.get('scope-a', '1'), replacement)

  const cancelled = store.cancelScope('scope-a')
  assert.equal(cancelled.length, 2)
  assert.equal(replacement.cancelled, true)
  assert.equal(otherGallery.cancelled, true)
  assert.equal(otherScope.cancelled, false)

  store.setFailed('scope-a', '1', [3, 1, 3, 2])
  store.setFailed('scope-a', '2', [9])
  store.setFailed('scope-b', '1', [4])
  assert.deepEqual(store.takeFailed('scope-a', '1').indexes, [1, 2, 3])
  assert.deepEqual(store.takeFailed('scope-b', '1').indexes, [4])
  assert.equal(store.takeFailed('scope-a', '2').albumId, '2')
  assert.equal(store.takeFailed('scope-a').albumId, '2')
  store.setFailed('scope-a', '1', [])
  assert.equal(store.takeFailed('scope-a', '1'), undefined)
  store.clear()
  assert.equal(store.tasks.size, 0)
})

test('TaskStore cooldown is scoped by session and expires', async () => {
  const store = new TaskStore()
  store.startCooldown('scope-a', '1', 30)
  assert.ok(store.getCooldown('scope-a', '1') > 0)
  assert.equal(store.getCooldown('scope-b', '1'), 0)
  assert.equal(store.getCooldown('scope-a', '2'), 0)
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(store.getCooldown('scope-a', '1'), 0)
  store.startCooldown('scope-a', '1', 1000)
  store.startCooldown('scope-a', '1', 0)
  assert.equal(store.getCooldown('scope-a', '1'), 0)
  store.startCooldown('scope-a', '1', 1000)
  store.clear()
  assert.equal(store.cooldowns.size, 0)
})

test('ListingStore remembers the latest result set per session', () => {
  const store = new ListingStore(1000)
  store.save('scope', [{ id: '10' }, { id: '20' }], 1)
  assert.equal(store.pick('scope', 2).id, '20')
  assert.equal(store.pick('scope', 3), undefined)
  assert.equal(store.get('missing'), undefined)
  store.clear()
  assert.equal(store.pick('scope', 1), undefined)
})

test('API crypto helpers round-trip AES payloads and server lists', () => {
  const timestamp = 1700000000
  const value = { hello: 'world', 列表: [1, 2, 3] }
  const payload = helpers.encryptApiPayload(value, timestamp)
  assert.deepEqual(decryptApiText(payload, timestamp), value)
  assert.throws(() => decryptApiText(JSON.stringify({ code: 403, message: 'denied' }), timestamp), /denied/)

  const servers = parseServerList(helpers.encryptServerList(['good.example', 'second.example']))
  assert.deepEqual(servers, ['good.example', 'second.example'])

  const headers = buildAuthHeaders(timestamp)
  assert.equal(headers.token, hashText(`${timestamp}${APP_DATA_SECRET}`))
  assert.equal(headers.tokenparam, `${timestamp},${APP_VERSION}`)
})

test('API payload normalizers handle JM field shapes', () => {
  const album = normalizeAlbum({
    id: 123,
    name: 'Test &amp; Title',
    author: ['Alice', 'Bob'],
    tags: ['中文', '全彩'],
    works: ['Series A'],
    actors: [],
    description: 'desc',
    total_photos: '42',
    total_views: '1234',
    likes: '5',
    comment_total: '2',
    series: [
      { id: '201', name: 'One', sort: '2' },
      { id: '202', name: 'Two', sort: '1' },
      { id: '', name: 'ignored', sort: '3' },
    ],
    series_id: '123',
  })
  assert.equal(album.name, 'Test & Title')
  assert.deepEqual(album.authors, ['Alice', 'Bob'])
  assert.equal(album.totalPhotos, 42)
  assert.equal(album.views, 1234)
  assert.equal(album.series.length, 2)
  assert.equal(album.series[0].id, '201')

  const chapter = normalizeChapter({ id: 201, name: 'One', images: ['00001.webp', '', '00002.png'], series: [] })
  assert.deepEqual(chapter.images, ['00001.webp', '00002.png'])
  const search = normalizeSearchItem({
    id: 456,
    name: 'Search &amp; item',
    author: 'Alice',
    category: { title: '同人' },
    tags: ['tag-a'],
    update_at: 100,
  })
  assert.equal(search.title, 'Search & item')
  assert.deepEqual(search.authors, ['Alice'])
  assert.equal(search.category, '同人')
  const list = normalizeList({ content: [{ id: 1, name: 'X' }], total: '25', redirect_aid: '9' })
  assert.equal(list.items.length, 1)
  assert.equal(list.total, 25)
  assert.equal(list.redirectId, '9')
})

test('JM image scramble math matches the Python reference values', () => {
  assert.equal(image.getScrambleNum(220980, 209156, '00001.webp'), 0)
  assert.equal(image.getScrambleNum(220980, 250000, '00001.webp'), 10)
  assert.equal(image.getScrambleNum(220980, 300000, '00001.webp'), 16)
  assert.equal(image.getScrambleNum(220980, 500000, '00001.webp'), 12)
  assert.equal(image.getScrambleNum(421926, 500000, '00042.webp'), 12)
  assert.equal(image.getScrambleNum(220980, 500000, '00042.gif'), 0)
})

test('unscrambleImage restores reversed row blocks with an overhang', () => {
  const width = 2
  const height = 11
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4
      data[offset] = y
      data[offset + 1] = y
      data[offset + 2] = y
      data[offset + 3] = 255
    }
  }
  const output = image.unscrambleImage({ data, width, height }, 3)
  const rows = []
  for (let y = 0; y < height; y++) rows.push(output.data[y * width * 4])
  assert.deepEqual(rows, [6, 7, 8, 9, 10, 3, 4, 5, 0, 1, 2])
  assert.equal(output.data.length, data.length)
  assert.equal(output.data, data, 'unscramble reorders the decoded buffer in place')
})

test('unscramble blocks map every source row exactly once', () => {
  for (const [height, parts] of [[11, 3], [12, 3], [13, 10], [7, 2], [3, 5]]) {
    const blocks = image.getUnscrambleBlocks(height, parts)
    const rows = Array(height).fill(-1)
    for (const block of blocks) {
      for (let row = 0; row < block.rows; row++) {
        const dest = block.destY + row
        assert.equal(rows[dest], -1, `row ${dest} must not be written twice`)
        rows[dest] = block.sourceY + row
      }
    }
    assert.deepEqual([...rows].sort((a, b) => a - b), Array.from({ length: height }, (_, i) => i))
    const data = new Uint8ClampedArray(height * 4)
    for (let y = 0; y < height; y++) data[y * 4] = y
    const output = image.unscrambleImage({ data, width: 1, height }, parts)
    assert.deepEqual(Array.from({ length: height }, (_, y) => output.data[y * 4]), rows)
  }
})

test('readLimitedImage uses content-length to avoid a second full image copy', async () => {
  const makeRaw = (length) => ({
    headers: new Headers({ 'content-type': 'image/jpeg', 'content-length': String(length) }),
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]))
        controller.enqueue(new Uint8Array([3, 4]))
        controller.close()
      },
    }),
  })
  const exact = await readLimitedImage(makeRaw(4), 8)
  assert.deepEqual([...exact.buffer], [1, 2, 3, 4])

  const mismatched = await readLimitedImage(makeRaw(1), 8)
  assert.deepEqual([...mismatched.buffer], [1, 2, 3, 4])

  await assert.rejects(() => readLimitedImage(makeRaw(4), 3), /超过上限/)
})

test('Semaphore caps concurrent image processing', async () => {
  const gate = new Semaphore(2)
  let active = 0
  let peak = 0
  await Promise.all(Array.from({ length: 6 }, () => gate.run(async () => {
    active++
    peak = Math.max(peak, active)
    await new Promise((resolve) => setTimeout(resolve, 5))
    active--
  })))
  assert.equal(peak, 2)
  assert.equal(active, 0)
})

test('processing concurrency follows CPU count and is capped at four', () => {
  const { processingConcurrency } = require('../src/download')
  assert.equal(processingConcurrency(10, 6), 4)
  assert.equal(processingConcurrency(10, 2), 2)
  assert.equal(processingConcurrency(3, 6), 3)
  assert.equal(processingConcurrency(1, 6), 1)
  assert.equal(processingConcurrency(10, 1), 1)
})

test('image processing decodes, resizes and encodes a page', async () => {
  const codecs = await image.loadCodecs()
  const source = helpers.makeImage(16, 8)
  const webp = Buffer.from(new Uint8Array(await codecs.webpEncode(source, { quality: 85 })))
  assert.equal(image.detectImageFormat(webp), 'webp')

  const out = await image.processImage(webp, { scrambleNum: 0, outputType: 'pdf', quality: 90, maxEdge: 4 })
  assert.equal(out.extension, 'jpg')
  assert.equal(out.width, 4)
  assert.equal(out.height, 2)
  const jpeg = require('jpeg-js').decode(out.buffer, { useTArray: true })
  assert.equal(jpeg.width, 4)
  assert.equal(jpeg.height, 2)

  const fallback = await image.processImageWithJs(webp, { scrambleNum: 0, outputType: 'pdf', quality: 90, maxEdge: 4 })
  assert.equal(fallback.extension, 'jpg')
  assert.equal(fallback.width, 4)
  assert.equal(fallback.height, 2)
  const fallbackJpeg = require('jpeg-js').decode(fallback.buffer, { useTArray: true })
  assert.equal(fallbackJpeg.width, 4)
  assert.equal(fallbackJpeg.height, 2)

  const untouched = await image.processImage(webp, { scrambleNum: 0, outputType: 'zip', quality: 90, maxEdge: 4 })
  assert.equal(untouched.extension, 'webp')
  assert.ok(untouched.buffer.equals(webp))

  const png = Buffer.from(new Uint8Array(await codecs.pngEncode(source)))
  assert.equal(image.detectImageFormat(png), 'png')
  const pngOutput = await image.processImage(png, { scrambleNum: 0, outputType: 'zip', quality: 85, maxEdge: 0 })
  assert.equal(pngOutput.extension, 'png')
  assert.equal(image.detectImageFormat(pngOutput.buffer), 'png')
})

test('native Canvas and JS fallback both restore scrambled PNG rows', async () => {
  const canvas = require('@napi-rs/canvas')
  const width = 7
  const height = 11
  const parts = 3
  const source = canvas.createCanvas(width, height)
  const sourceContext = source.getContext('2d')
  for (let y = 0; y < height; y++) {
    sourceContext.fillStyle = `rgb(${y * 20}, ${100 + y}, ${200 - y})`
    sourceContext.fillRect(0, y, width, 1)
  }
  const png = Buffer.from(await source.encode('png'))
  const options = { scrambleNum: parts, outputType: 'zip', quality: 90, maxEdge: 0 }
  const outputs = [
    await image.processImageWithCanvas(canvas, png, options),
    await image.processImageWithJs(png, options),
  ]
  const expectedRows = [6, 7, 8, 9, 10, 3, 4, 5, 0, 1, 2]
  for (const output of outputs) {
    assert.equal(output.extension, 'png')
    assert.equal(output.width, width)
    assert.equal(output.height, height)
    const restored = await canvas.loadImage(output.buffer)
    const surface = canvas.createCanvas(width, height)
    const context = surface.getContext('2d')
    context.drawImage(restored, 0, 0)
    const pixels = context.getImageData(0, 0, width, height).data
    for (let y = 0; y < height; y++) {
      assert.equal(pixels[y * width * 4], expectedRows[y] * 20)
      assert.equal(pixels[y * width * 4 + 1], 100 + expectedRows[y])
      assert.equal(pixels[y * width * 4 + 3], 255)
    }
  }
})

test('GIF pages pass through the ZIP path without requiring a decoder', async () => {
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
  assert.equal(image.detectImageFormat(gif), 'gif')
  const scramble = image.getScrambleNum(220980, 300000, '00001.gif')
  assert.equal(scramble, 0)
  const output = await image.processImage(gif, {
    scrambleNum: scramble,
    outputType: 'zip',
    quality: 85,
    maxEdge: 0,
  })
  assert.equal(output.extension, 'gif')
  assert.ok(output.buffer.equals(gif), 'unscrambled GIF keeps its original bytes')
})

test('antiGzip random watermark changes image hashes without changing dimensions', async () => {
  const codecs = await image.loadCodecs()
  const source = helpers.makeImage(320, 480)
  const webp = Buffer.from(new Uint8Array(await codecs.webpEncode(source, { quality: 85 })))
  const plain = await image.processImage(webp, { scrambleNum: 0, outputType: 'img', quality: 85, maxEdge: 0 })
  const first = await image.processImage(webp, {
    scrambleNum: 0, outputType: 'img', quality: 85, maxEdge: 0, antiGzip: true, rng: () => 0.1,
  })
  const second = await image.processImage(webp, {
    scrambleNum: 0, outputType: 'img', quality: 85, maxEdge: 0, antiGzip: true, rng: () => 0.6,
  })
  const repeat = await image.processImage(webp, {
    scrambleNum: 0, outputType: 'img', quality: 85, maxEdge: 0, antiGzip: true, rng: () => 0.1,
  })
  assert.equal(first.width, 320)
  assert.equal(first.height, 480)
  assert.equal(second.width, 320)
  assert.notEqual(plain.buffer.toString('hex'), first.buffer.toString('hex'))
  assert.notEqual(first.buffer.toString('hex'), second.buffer.toString('hex'))
  assert.notEqual(first.buffer.toString('hex'), repeat.buffer.toString('hex'), 'repeated sends stay byte-unique')
})

test('archive helpers write a non-empty PDF and ZIP', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jm-archive-test-'))
  try {
    const page = path.join(tmp, '0001.jpg')
    const jpeg = require('jpeg-js').encode(helpers.makeImage(8, 8), 85)
    await fs.promises.writeFile(page, jpeg.data)
    const pdfPath = path.join(tmp, 'out.pdf')
    const pdf = await archive.createPdf([{ index: 1, path: page, width: 8, height: 8 }], pdfPath, {})
    assert.equal(pdf.pages, 1)
    const pdfBuffer = await fs.promises.readFile(pdfPath)
    assert.equal(pdfBuffer.subarray(0, 5).toString(), '%PDF-')
    assert.ok(pdfBuffer.length > 100)

    const zipPath = path.join(tmp, 'out.zip')
    const zip = await archive.createZip([{ index: 1, path: page, extension: 'jpg' }], zipPath, {})
    assert.equal(zip.pages, 1)
    const zipBuffer = await fs.promises.readFile(zipPath)
    assert.equal(zipBuffer.subarray(0, 2).toString(), 'PK')
    assert.ok(zipBuffer.includes(Buffer.from('001.jpg')))
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
})

test('image menus render search grids and album details as JPEG', async () => {
  const { MenuRenderer, canvasAvailable } = require('../src/menu')
  assert.equal(canvasAvailable(), true)
  const renderer = new MenuRenderer(normalizeConfig({}))
  const jpeg = require('jpeg-js')
  const cover = Buffer.from(jpeg.encode(helpers.makeImage(60, 80), 80).data)
  const items = Array.from({ length: 8 }, (_, index) => ({
    id: String(1498700 + index),
    title: `[C108] 图片菜单排版测试 ${index + 1}`,
    authors: ['大山樹奈'],
    category: '同人',
    tags: [],
  }))
  const menu = await renderer.renderSearchMenu(items, Array(8).fill(cover), {
    title: '搜索结果',
    subtitle: 'C108 · 最新 · 全部时间',
    total: 1424,
    page: 1,
    totalPages: 179,
    startIndex: 0,
    hasPrev: false,
    hasNext: true,
  })
  assert.equal(menu[0], 0xff)
  assert.equal(menu[1], 0xd8)
  const menuDecoded = jpeg.decode(menu, { useTArray: true })
  assert.equal(menuDecoded.width, 3000)
  assert.ok(menuDecoded.height > 2250)
  const menuAgain = await renderer.renderSearchMenu(items, Array(8).fill(cover), {
    title: '搜索结果',
    subtitle: 'C108 · 最新 · 全部时间',
    total: 1424,
    page: 1,
    totalPages: 179,
    startIndex: 0,
    hasPrev: false,
    hasNext: true,
  })
  assert.equal(menu.equals(menuAgain), false, 'repeated menu sends get a fresh watermark')

  const album = {
    id: '1498734',
    name: '[C108] 图片菜单详情排版测试',
    authors: ['大山樹奈', '作者二号'],
    tags: ['全彩', '中文', '同学', '教师'],
    works: ['作品一'],
    actors: ['角色一'],
    description: '简介排版测试。'.repeat(30),
    totalPhotos: 42,
    series: [
      { id: '1', name: '一', sort: 1 },
      { id: '2', name: '二', sort: 2 },
    ],
    views: 1234567,
    likes: 9087,
    commentCount: 12,
  }
  const detail = await renderer.renderDetailMenu(album, cover, { prompt: 'Y 下载 · N 退出' })
  assert.equal(detail[0], 0xff)
  const detailDecoded = jpeg.decode(detail, { useTArray: true })
  assert.equal(detailDecoded.width, 3000)
  assert.ok(detailDecoded.height > 1250)
  const detailAgain = await renderer.renderDetailMenu(album, cover, { prompt: 'Y 下载 · N 退出' })
  assert.equal(detail.equals(detailAgain), false, 'repeated detail sends get a fresh watermark')
})

test('MenuService caches covers and de-duplicates concurrent fetches', async () => {
  const { MenuService } = require('../src/menu')
  const jpeg = require('jpeg-js')
  const cover = Buffer.from(jpeg.encode(helpers.makeImage(60, 80), 80).data)
  let calls = 0
  const service = new MenuService({
    async fetchCover(id) {
      calls++
      assert.equal(id, '123')
      return cover
    },
  }, normalizeConfig({}))
  const [first, second] = await Promise.all([service.getCover('123'), service.getCover('123')])
  assert.equal(first, cover)
  assert.equal(second, cover)
  assert.equal(calls, 1)
  assert.equal(await service.getCover('123'), cover)
  assert.equal(calls, 1)
  service.dispose()
})

test('JmApiClient boots via encrypted domain list, falls back between servers and caches', async () => {
  const tsFrom = (options) => Number(String(options?.headers?.tokenparam ?? options?.headers?.tokenParam ?? '').split(',')[0])
  const calls = []
  const searched = {
    search_query: 'one piece',
    total: '1',
    content: [{
      id: '1337',
      name: 'Test &amp; Search',
      author: 'Alice',
      category: { title: '同人' },
      tags: [],
    }],
  }
  const album = {
    id: 1337,
    name: 'Test Album',
    author: ['Alice'],
    tags: ['中文'],
    works: [],
    actors: [],
    description: 'desc',
    total_photos: 2,
    total_views: '10',
    likes: '3',
    comment_total: '0',
    series: [],
    series_id: '1337',
  }
  const chapter = { id: 1337, name: 'Test Album', images: ['00001.webp', '00002.webp'], series: [], series_id: '1337' }

  async function fakeHttp(url, options = {}) {
    const parsed = new URL(url)
    calls.push(`${parsed.hostname}${parsed.pathname}`)
    if (parsed.pathname.endsWith('.txt')) {
      return { data: helpers.encryptServerList(['bad.test', 'good.test']), url }
    }
    if (parsed.hostname === 'bad.test') throw new Error('this line is blocked')
    if (parsed.hostname !== 'good.test') throw new Error(`unexpected host ${parsed.hostname}`)
    if (parsed.pathname === '/chapter_view_template') {
      return { data: '<html><script>var scramble_id = 220980;</script></html>', url }
    }
    const ts = tsFrom(options)
    if (!ts) throw new Error('missing tokenparam')
    let body
    if (parsed.pathname === '/setting') body = { img_host: 'https://img.example' }
    else if (parsed.pathname === '/search') body = searched
    else if (parsed.pathname === '/album') body = album
    else if (parsed.pathname === '/chapter') body = chapter
    else throw new Error(`unexpected API path ${parsed.pathname}`)
    return { data: helpers.encryptApiPayload(body, ts), url }
  }

  const config = normalizeConfig({ requestInterval: 0, cacheMaxAge: 10 })
  const api = new JmApiClient({ http: fakeHttp }, config)
  const result = await api.search('one piece', { order: 'mv', time: 'a' })
  assert.equal(result.total, 1)
  assert.equal(result.items[0].title, 'Test & Search')
  assert.equal(api.servers[0], 'good.test', 'successful line moves to the front')

  const albumResult = await api.getAlbum('1337')
  assert.equal(albumResult.totalPhotos, 2)
  assert.equal(albumResult.authors[0], 'Alice')
  const chapterResult = await api.getChapter('1337')
  assert.deepEqual(chapterResult.images, ['00001.webp', '00002.webp'])
  assert.equal(await api.getScrambleId('1337', '1337'), 220980)
  assert.equal(await api.getScrambleId('1337', '1337'), 220980)
  assert.equal(calls.filter((item) => item.includes('/chapter_view_template')).length, 1, 'scramble result is cached')
  assert.ok((await api.getImageHosts()).includes('https://img.example'))

  const albumCalls = () => calls.filter((item) => item.includes('/album')).length
  const before = albumCalls()
  await api.getAlbum('1337')
  assert.equal(albumCalls(), before, 'album response is cached')
  api.dispose()
})

test('gallery link extractor only accepts JMComic links', () => {
  assert.equal(
    extractGalleryLink('看看这个 https://18comic.vip/album/12345/?from=share，不错'),
    'https://18comic.vip/album/12345/?from=share',
  )
  assert.equal(extractGalleryLink('https://example.com/album/12345/'), null)
  assert.equal(extractGalleryLink('https://jmcomic.me/photo/88'), 'https://jmcomic.me/photo/88')
  assert.equal(extractGalleryLink('没有链接'), null)
  assert.equal(bufferToDataURI(Buffer.from('abc'), 'image/jpeg'), 'data:image/jpeg;base64,YWJj')
})

test('getScrambleId caches per chapter without sharing across an album', async () => {
  const values = { c1: 111, c2: 222 }
  const templateCalls = []
  const http = async (url) => {
    const parsed = new URL(url)
    if (parsed.pathname.endsWith('.txt')) {
      return { data: helpers.encryptServerList(['s.test']), url }
    }
    if (parsed.pathname === '/chapter_view_template') {
      const id = parsed.searchParams.get('id')
      templateCalls.push(id)
      return { data: '<html><script>var scramble_id = ' + values[id] + ';</script></html>', url }
    }
    throw new Error('unexpected request ' + url)
  }
  const api = new JmApiClient({ http }, normalizeConfig({ requestInterval: 0 }))
  assert.equal(await api.getScrambleId('c1', '777'), 111)
  assert.equal(await api.getScrambleId('c2', '777'), 222)
  assert.equal(await api.getScrambleId('c1', '888'), 111)
  assert.equal(await api.getScrambleId('c2', '777'), 222)
  assert.deepEqual(templateCalls, ['c1', 'c2'], 'each chapter requests its own scramble_id once')
  assert.equal(api.scrambleCache.has('alb:777'), false, 'no album-wide shortcut cache')
  api.dispose()
})

test('normalizeAlbum rejects unsafe album ids and series ids', async () => {
  assert.equal(normalizeAlbum({ id: '../123', name: 'x' }).id, '')
  assert.equal(normalizeAlbum({ id: '12/34', name: 'x' }).id, '')
  assert.equal(normalizeAlbum({ id: 'abc', name: 'x' }).id, '')
  assert.equal(normalizeAlbum(null).id, '')
  const safe = normalizeAlbum({
    id: 123,
    name: 'ok',
    series_id: '../9',
    series: [{ id: '../evil', sort: 1 }, { id: 'c1', name: 'One', sort: 2 }],
  })
  assert.equal(safe.id, '123')
  assert.equal(safe.seriesId, '')
  assert.deepEqual(safe.series.map((item) => item.id), ['c1'])
  let requested = 0
  const api = new JmApiClient({ http: async () => { requested++; throw new Error('should not request') } }, normalizeConfig({ requestInterval: 0 }))
  await assert.rejects(() => api.getAlbum('../1'), /编号无效/)
  assert.equal(requested, 0)
  api.dispose()
})

test('Semaphore aborts queued waiters without running them and keeps release counts', async () => {
  const gate = new Semaphore(1)
  await gate.acquire()
  let ran = 0
  const controller = new AbortController()
  const pending = gate.run(() => { ran++; return 'never' }, controller.signal)
  controller.abort()
  await assert.rejects(pending, (error) => error?.name === 'AbortError')
  assert.equal(gate.waiters.length, 0)
  assert.equal(gate.active, 1)
  assert.equal(ran, 0)
  gate.release()
  assert.equal(gate.active, 0)
  assert.equal(ran, 0)

  const already = new AbortController()
  already.abort()
  await assert.rejects(() => gate.run(() => { ran++ }, already.signal))
  assert.equal(gate.active, 0)
  assert.equal(ran, 0)

  const second = new Semaphore(1)
  await second.acquire()
  let order = []
  const firstController = new AbortController()
  const firstWaiter = second.run(() => { order.push('first'); return 1 }, firstController.signal)
  const secondWaiter = second.run(() => { order.push('second'); return 2 })
  firstController.abort()
  await assert.rejects(firstWaiter)
  second.release()
  assert.equal(await secondWaiter, 2)
  assert.deepEqual(order, ['second'])
  assert.equal(second.active, 0)
  assert.equal(second.waiters.length, 0)
  assert.equal(await gate.run(() => 42), 42)
  assert.equal(gate.active, 0)
})

test('readLimitedImage does not preallocate large untrusted content-length and still enforces limits', async () => {
  const { shouldPreallocateImage, IMAGE_PREALLOCATE_LIMIT } = require('../src/api')
  assert.ok(IMAGE_PREALLOCATE_LIMIT <= 4 * 1024 * 1024)
  assert.equal(shouldPreallocateImage(4, 8), true)
  assert.equal(shouldPreallocateImage(128 * 1024 * 1024, 128 * 1024 * 1024), false)

  const makeRaw = (length) => ({
    headers: new Headers({ 'content-type': 'image/jpeg', 'content-length': String(length) }),
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]))
        controller.enqueue(new Uint8Array([3, 4]))
        controller.close()
      },
    }),
  })
  const big = await readLimitedImage(makeRaw(128 * 1024 * 1024), 256 * 1024 * 1024)
  assert.deepEqual([...big.buffer], [1, 2, 3, 4])
  assert.ok(Buffer.isBuffer(big.buffer))

  const chunked = {
    headers: new Headers({ 'content-type': 'image/jpeg' }),
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]))
        controller.enqueue(new Uint8Array([4, 5, 6]))
        controller.close()
      },
    }),
  }
  await assert.rejects(() => readLimitedImage(chunked, 4), /超过上限/)
  await assert.rejects(() => readLimitedImage(makeRaw(100), 10), /超过上限/)

  const empty = {
    headers: new Headers({ 'content-type': 'image/jpeg' }),
    body: new ReadableStream({ start(controller) { controller.close() } }),
  }
  await assert.rejects(() => readLimitedImage(empty, 10), /为空/)
})

test('archive helpers reject fast on abort, clean partial files and avoid unhandled rejections', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jm-archive-abort-'))
  let unhandled = 0
  const onUnhandled = () => { unhandled++ }
  process.on('unhandledRejection', onUnhandled)
  try {
    const page = path.join(tmp, '0001.jpg')
    const jpeg = require('jpeg-js').encode(helpers.makeImage(8, 8), 85)
    await fs.promises.writeFile(page, jpeg.data)

    const prePdf = new AbortController()
    prePdf.abort(new Error('cancelled-pdf'))
    const pdfPath = path.join(tmp, 'pre.pdf')
    const started = Date.now()
    await assert.rejects(() => archive.createPdf([{ index: 1, path: page, width: 8, height: 8 }], pdfPath, { signal: prePdf.signal }), /cancelled-pdf/)
    assert.ok(Date.now() - started < 1000)
    assert.equal(fs.existsSync(pdfPath), false)

    const preZip = new AbortController()
    preZip.abort(new Error('cancelled-zip'))
    const zipPath = path.join(tmp, 'pre.zip')
    await assert.rejects(() => archive.createZip([{ index: 1, path: page, extension: 'jpg' }], zipPath, { signal: preZip.signal }), /cancelled-zip/)
    assert.equal(fs.existsSync(zipPath), false)

    const midPdf = new AbortController()
    const midPdfPath = path.join(tmp, 'mid.pdf')
    await assert.rejects(() => archive.createPdf(
      [{ index: 1, path: page, width: 8, height: 8 }, { index: 2, path: page, width: 8, height: 8 }],
      midPdfPath,
      { signal: midPdf.signal, onProgress() { midPdf.abort(new Error('mid-pdf')) } },
    ), /mid-pdf/)
    assert.equal(fs.existsSync(midPdfPath), false)

    const midZip = new AbortController()
    const midZipPath = path.join(tmp, 'mid.zip')
    await assert.rejects(() => archive.createZip(
      [{ index: 1, path: page, extension: 'jpg' }],
      midZipPath,
      { signal: midZip.signal, onProgress() { midZip.abort(new Error('mid-zip')) } },
    ), /mid-zip/)
    assert.equal(fs.existsSync(midZipPath), false)

    const badPdf = path.join(tmp, 'bad.pdf')
    await assert.rejects(() => archive.createPdf(
      [{ index: 1, path: path.join(tmp, 'missing.jpg'), width: 8, height: 8 }],
      badPdf,
      {},
    ), /PDF 生成失败/)
    assert.equal(fs.existsSync(badPdf), false)

    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(unhandled, 0)
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
})

test('requestApi validates before caching, retries malformed responses on the next line and never caches bad data', async () => {
  const tsFrom = (options) => Number(String(options?.headers?.tokenparam ?? options?.headers?.tokenParam ?? '').split(',')[0])
  const calls = []
  const http = async (url, options = {}) => {
    const parsed = new URL(url)
    calls.push(parsed.hostname + parsed.pathname)
    if (parsed.pathname.endsWith('.txt')) {
      return { data: helpers.encryptServerList(['bad.test', 'good.test']), url }
    }
    const ts = tsFrom(options)
    if (parsed.hostname === 'bad.test') {
      return { data: helpers.encryptApiPayload({}, ts), url }
    }
    if (parsed.hostname === 'good.test') {
      return { data: helpers.encryptApiPayload({ content: [{ id: 42, name: 'Good' }], total: '1' }, ts), url }
    }
    throw new Error('unexpected host ' + parsed.hostname)
  }
  const api = new JmApiClient({ http }, normalizeConfig({ requestInterval: 0, cacheMaxAge: 10 }))
  const result = await api.search('x')
  assert.equal(result.items[0].id, '42')
  const searchCalls = calls.filter((item) => item.endsWith('/search'))
  assert.deepEqual(searchCalls, ['bad.test/search', 'good.test/search'])
  await api.search('x')
  assert.equal(calls.filter((item) => item.endsWith('/search')).length, 2, 'validated result is cached')
  api.dispose()

  let malformedCalls = 0
  const alwaysBad = async (url, options = {}) => {
    const parsed = new URL(url)
    if (parsed.pathname.endsWith('.txt')) {
      return { data: helpers.encryptServerList(['broken.test']), url }
    }
    malformedCalls++
    return { data: helpers.encryptApiPayload({}, tsFrom(options)), url }
  }
  const broken = new JmApiClient({ http: alwaysBad }, normalizeConfig({ requestInterval: 0, cacheMaxAge: 10 }))
  await assert.rejects(() => broken.search('x'), /数据无效/)
  const firstRound = malformedCalls
  assert.equal(firstRound, 2, 'both attempts ran after malformed data')
  assert.equal(broken.cache.size, 0, 'malformed data was not cached')
  await assert.rejects(() => broken.search('x'), /数据无效/)
  assert.ok(malformedCalls > firstRound, 'repeated request hits the network again instead of a bad cache')
  await assert.rejects(() => broken.getAlbum('123'), /数据无效/)
  await assert.rejects(() => broken.getChapter('456'), /数据无效/)
  await assert.rejects(() => broken.getSetting(), /数据无效/)
  broken.dispose()
})

test('TaskStore prunes expired failed records on write and caps history', () => {
  const { FAILED_RECORD_TTL_MS } = require('../src/constants')
  const store = new TaskStore()
  for (let i = 0; i < 20; i++) store.setFailed('scope-a', String(i), [i + 1])
  assert.equal(store.failed.size, 20)
  for (const record of store.failed.values()) record.at = Date.now() - FAILED_RECORD_TTL_MS - 1000
  store.setFailed('scope-a', 'new', [7])
  assert.equal(store.failed.size, 1)
  assert.deepEqual(store.takeFailed('scope-a', 'new').indexes, [7])
  assert.equal(store.takeFailed('scope-a').albumId, 'new')
  store.clearFailed('scope-a')

  for (let i = 0; i < 5; i++) store.setFailed('scope-b', String(i), [1])
  for (const record of store.failed.values()) record.at = Date.now() - FAILED_RECORD_TTL_MS - 1000
  store.setFailed('scope-b', 'x', [])
  assert.equal(store.failed.size, 0)

  for (let i = 0; i < 520; i++) store.setFailed('scope-c', 'id' + i, [1])
  assert.ok(store.failed.size <= 500)
  assert.equal(store.takeFailed('scope-c', 'id0'), undefined, 'oldest record evicted')
  assert.ok(store.takeFailed('scope-c', 'id519'))

  assert.equal(store.tryStartRetry('scope-d', '9'), true)
  assert.equal(store.tryStartRetry('scope-d', '9'), false)
  store.clear()
  assert.equal(store.isRetrying('scope-d', '9'), false)
  assert.equal(store.tryStartRetry('scope-d', '9'), true)
  assert.equal(store.failed.size, 0)
})

test('normalizeOrder and normalizeTime ignore prototype keys', () => {
  for (const key of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'unknown']) {
    assert.equal(normalizeOrder(key), null)
    assert.equal(normalizeTime(key), null)
  }
  assert.equal(normalizeOrder('PICTURES'), 'mp')
  assert.equal(normalizeTime('WEEK'), 'w')
  assert.equal(normalizeOrder('', 'mv'), 'mv')
  assert.equal(normalizeTime(null, 'a'), 'a')
})

test('sanitizeFilename protects Windows reserved device names with extensions', () => {
  for (const name of ['CON', 'con', 'Con.txt', 'PRN.jpg', 'aux', 'NUL.tar.gz', 'COM1', 'com9.log', 'LPT1', 'lpt9.txt']) {
    const safe = sanitizeFilename(name, 'fallback')
    assert.match(safe, /^_/)
    assert.equal(/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(safe), false)
  }
  assert.equal(sanitizeFilename('COM0.txt', 'fallback'), 'COM0.txt')
  assert.equal(sanitizeFilename('LPT10', 'fallback'), 'LPT10')
  assert.equal(sanitizeFilename('normal name', 'fallback'), 'normal name')
})
