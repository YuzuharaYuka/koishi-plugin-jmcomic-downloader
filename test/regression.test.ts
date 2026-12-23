const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { normalizeConfig } = require('../src/config')
const { DownloadManager, uniqueSortedChapters } = require('../src/download')
const { TaskStore, TaskCancelledError, ListingStore } = require('../src/stores')
const {
  handleSearchCommand,
  handleDownloadCommand,
  handleRetryCommand,
  handleInfoCommand,
  runListing,
  deliverOutcome,
  installLinkRecognition,
  promptAnswer,
  sessionScope,
} = require('../src/handlers')
const { MenuService } = require('../src/menu')
const image = require('../src/image')
const helpers = require('./helpers')

const codecsPromise = image.loadCodecs()
const webpPromise = codecsPromise.then(async (codecs) => {
  const result = await codecs.webpEncode(helpers.makeImage(8, 8), { quality: 82 })
  return Buffer.from(new Uint8Array(result))
})

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

class FakeApi {
  constructor(webpBuffer) {
    this.webpBuffer = webpBuffer
    this.failNames = new Set()
    this.failError = null
    this.calls = []
    this.slow = false
    this.chapterImages = {}
    this.album = null
    this.scrambleIds = {}
    this.scrambleCalls = []
    this.scrambleSignals = []
  }

  async getImageHosts() {
    return ['https://img.test']
  }

  async getScrambleId(chapterId, albumId, options = {}) {
    const id = String(chapterId)
    this.scrambleCalls.push({ chapterId: id, albumId: albumId === undefined ? undefined : String(albumId) })
    if (options.signal) this.scrambleSignals.push(options.signal)
    if (Object.prototype.hasOwnProperty.call(this.scrambleIds, id)) return this.scrambleIds[id]
    return 220980
  }

  async getAlbum() {
    return this.album
  }

  async getChapter(id, options = {}) {
    const images = this.chapterImages[id] || []
    if (!images.length && !options.allowEmpty) throw new Error(`Chapter ${id} has no images`)
    return { id: String(id), name: `Chapter ${id}`, images, series: [], seriesId: this.album?.id || String(id) }
  }

  async fetchImage(host, chapterId, filename, options = {}) {
    this.calls.push({ host, chapterId, filename })
    const signal = options.signal
    if (signal?.aborted) throw signal.reason || new Error('aborted')
    if (this.slow) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve({ buffer: this.webpBuffer, contentType: 'image/webp' }), 5000)
        const onAbort = () => {
          clearTimeout(timer)
          reject(signal?.reason || new Error('aborted'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    }
    if (this.failNames.has(filename)) throw this.failError || new Error(`simulated failure for ${filename}`)
    return { buffer: this.webpBuffer, contentType: 'image/webp' }
  }
}

function makePages(count, chapterId = '900001') {
  return Array.from({ length: count }, (_, index) => ({
    index: index + 1,
    chapterId,
    chapterName: 'Test Chapter',
    chapterIndex: 1,
    imageIndex: index + 1,
    filename: `${String(index + 1).padStart(5, '0')}.webp`,
  }))
}

function makeAlbum(id = '900001') {
  return { id, name: 'Integration Test Album', authors: ['Tester'], tags: [], series: [], totalPhotos: 0 }
}

async function makeManager(baseDir, api, overrides = {}) {
  const config = normalizeConfig({
    downloadPath: 'downloads',
    downloadConcurrency: 2,
    downloadRetries: 0,
    downloadTimeout: 30,
    retryDelay: 0,
    requestInterval: 0,
    maxPages: 300,
    ...overrides,
  })
  const manager = new DownloadManager({ baseDir }, config, api)
  await manager.initialize()
  return manager
}

function startTask(store, manager, album, plan, format, options = {}) {
  const task = store.start('scope:guild:user', album.id, format, path.join(manager.root, `placeholder-${Math.random()}`))
  task.album = album
  task.plan = plan
  task.options = { format, password: '', indexes: options.indexes }
  return task
}

async function makeTask(manager, store, api, options = {}) {
  const album = makeAlbum()
  const pages = makePages(options.pageCount ?? 3)
  const plan = {
    album,
    chapters: [{ id: album.id, name: 'Test Chapter', index: 1, sort: 1, imageCount: pages.length }],
    pages,
    total: pages.length,
    scrambleId: 999999,
  }
  const dir = await manager.createTaskDir(album)
  const task = startTask(store, manager, album, plan, options.format || 'img', options)
  task.dir = dir
  return { task, dir, plan, album }
}

test('plan deduplicates chapter sorts, flattens page indexes and supports chapter selection', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jm-plan-test-'))
  try {
    const api = new FakeApi(await webpPromise)
    api.chapterImages = {
      c1: ['a.webp', 'b.webp'],
      c2: ['c.webp'],
      c3: ['ignored.webp'],
      c4: ['d.webp'],
    }
    const manager = await makeManager(tmp, api)
    const album = {
      id: '500',
      name: 'Series',
      series: [
        { id: 'c1', name: 'One', sort: 1 },
        { id: 'c2', name: 'Two', sort: 2 },
        { id: 'c3', name: 'Duplicate sort', sort: 2 },
        { id: 'c4', name: 'Three', sort: 3 },
      ],
    }
    assert.equal(uniqueSortedChapters(album).length, 3)
    const plan = await manager.plan(album)
    assert.equal(plan.total, 4)
    assert.deepEqual(plan.chapters.map((item) => item.id), ['c1', 'c2', 'c4'])
    assert.deepEqual(plan.pages.map((item) => [item.index, item.chapterId, item.filename]), [
      [1, 'c1', 'a.webp'],
      [2, 'c1', 'b.webp'],
      [3, 'c2', 'c.webp'],
      [4, 'c4', 'd.webp'],
    ])
    const selected = await manager.plan(album, { chapterIndexes: [2] })
    assert.equal(selected.total, 1)
    assert.equal(selected.chapters.length, 1)
    assert.equal(selected.chapters[0].index, 2)
    assert.equal(selected.pages[0].chapterId, 'c2')
    await assert.rejects(() => manager.plan(album, { chapterIndexes: [99] }), /章节范围/)
    await assert.rejects(() => manager.plan(album, { chapterIndexes: [1, 99] }), /章节范围超出/)
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
})

test('download pipeline creates isolated task dirs and sends only the selected pages', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jm-download-test-'))
  try {
    const api = new FakeApi(await webpPromise)
    const manager = await makeManager(tmp, api)
    const store = new TaskStore()
    const { task, dir } = await makeTask(manager, store, api, { format: 'img', pageCount: 4, indexes: [2, 4] })
    const outcome = await manager.download(task)
    assert.equal(outcome.type, 'img')
    assert.equal(outcome.successCount, 2)
    assert.deepEqual(outcome.failedIndexes, [])
    assert.deepEqual(outcome.images.map((item) => item.index), [2, 4])
    for (const item of outcome.images) {
      const buffer = await fs.promises.readFile(item.path)
      assert.equal(buffer[0], 0xff)
      assert.equal(buffer[1], 0xd8)
      assert.equal(item.width, 8)
      assert.equal(item.height, 8)
    }
    assert.equal(api.calls.length, 2)
    assert.equal(api.calls[0].chapterId, '900001')
    assert.ok(dir.startsWith(manager.root))
    assert.notEqual(dir, await manager.createTaskDir(makeAlbum()))
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
})

test('download pipeline records partial failures and keeps the ZIP valid', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jm-zip-test-'))
  try {
    const api = new FakeApi(await webpPromise)
    api.failNames.add('00002.webp')
    const manager = await makeManager(tmp, api, { downloadConcurrency: 2 })
    const store = new TaskStore()
    const { task } = await makeTask(manager, store, api, { format: 'zip', pageCount: 3 })
    const outcome = await manager.download(task)
    assert.equal(outcome.type, 'zip')
    assert.equal(outcome.successCount, 2)
    assert.deepEqual(outcome.failedIndexes, [2])
    const buffer = await fs.promises.readFile(outcome.path)
    assert.equal(buffer.subarray(0, 2).toString(), 'PK')
    assert.ok(buffer.includes(Buffer.from('001.webp')))
    assert.ok(buffer.includes(Buffer.from('003.webp')))
    assert.equal(buffer.includes(Buffer.from('002.webp')), false)
    assert.equal(await fs.promises.stat(outcome.path).then((stat) => stat.size > 0), true)
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
})

test('direct image output uses antiGzip random watermark', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jm-antigzip-test-'))
  try {
    const codecs = await image.loadCodecs()
    const bigImage = Buffer.from(new Uint8Array(await codecs.webpEncode(helpers.makeImage(64, 64), 82)))
    const api = new FakeApi(bigImage)
    const manager = await makeManager(tmp, api, { downloadConcurrency: 1 })
    const store = new TaskStore()
    const first = await makeTask(manager, store, api, { format: 'img', pageCount: 1 })
    const firstOutcome = await manager.download(first.task)
    const firstBytes = await fs.promises.readFile(firstOutcome.images[0].path)

    manager.config.antiGzip.enabled = false
    const second = await makeTask(manager, store, api, { format: 'img', pageCount: 1 })
    const secondOutcome = await manager.download(second.task)
    const secondBytes = await fs.promises.readFile(secondOutcome.images[0].path)

    assert.equal(firstOutcome.images[0].width, 64)
    assert.equal(secondOutcome.images[0].width, 64)
    assert.notEqual(firstBytes.toString('hex'), secondBytes.toString('hex'))
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
})

test('an abort-like timeout error remains a failed page instead of cancelling the task', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jm-timeout-test-'))
  try {
    const api = new FakeApi(await webpPromise)
    api.failNames.add('00002.webp')
    api.failError = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
    const manager = await makeManager(tmp, api, { downloadConcurrency: 2 })
    const store = new TaskStore()
    const { task } = await makeTask(manager, store, api, { format: 'img', pageCount: 3 })
    const outcome = await manager.download(task)
    assert.equal(outcome.successCount, 2)
    assert.deepEqual(outcome.failedIndexes, [2])
    assert.equal(task.cancelled, false)
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
})

test('download cancellation propagates through the image fetch and cleans the pages dir', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jm-cancel-test-'))
  try {
    const api = new FakeApi(await webpPromise)
    api.slow = true
    const manager = await makeManager(tmp, api, { downloadConcurrency: 1 })
    const store = new TaskStore()
    const { task } = await makeTask(manager, store, api, { format: 'img', pageCount: 2 })
    const timer = setTimeout(() => task.cancel(), 20)
    await assert.rejects(() => manager.download(task), (error) => error instanceof TaskCancelledError)
    clearTimeout(timer)
    assert.equal(task.cancelled, true)
    assert.equal(fs.existsSync(path.join(task.dir, 'pages')), false)
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
})

test('handleSearchCommand renders results and accepts F then a numeric selection', async () => {
  const sent = []
  const executed = []
  const answers = ['f', '1']
  const session = {
    platform: 'test',
    userId: 'u1',
    guildId: 'g1',
    channelId: 'c1',
    messageId: 'm1',
    elements: [],
    stripped: { content: 'jm.search test' },
    async send(content) {
      sent.push(content)
      return ['msg']
    },
    async prompt(callback) {
      if (!answers.length) return undefined
      const answer = answers.shift()
      return callback({ userId: 'u1', elements: [answer] })
    },
    async execute(command) {
      executed.push(command)
    },
  }
  const items = Array.from({ length: 12 }, (_, index) => ({
    id: String(1000 + index),
    title: `Result ${index + 1}`,
    authors: ['A'],
    category: '同人',
    tags: ['tag'],
  }))
  const api = {
    getAlbumUrl: (id) => `https://18comic.vip/album/${id}/`,
    async search() { return { items, total: 12, redirectId: null } },
    async browse() { return { items, total: 12, redirectId: null } },
  }
  const config = normalizeConfig({
    searchMode: 'text',
    textMode: { searchResultLimit: 2, showTags: true, showLink: true },
  })
  const service = {
    config,
    api,
    listings: new (require('../src/stores').ListingStore)(),
  }
  await handleSearchCommand(session, service, ['test'], { limit: 2 })
  const firstListing = sent.map(String).find((message) => message.includes('【搜索结果】test'))
  assert.ok(firstListing)
  assert.ok(firstListing.includes('第 1/6 页 · 共 12 条\n\n1. Result 1\n   作者：A · 分类：同人'))
  assert.ok(firstListing.includes('   标签：tag\n   https://18comic.vip/album/1000/\n2. Result 2'))
  assert.ok(firstListing.includes('回复序号下载 · F 下一页 · N 退出'))
  assert.equal(sent.some((message) => String(message).includes('正在搜索')), false)
  assert.ok(sent.some((message) => String(message).includes('Result 1')))
  assert.ok(sent.some((message) => String(message).includes('1. Result 3')), 'numbers reset per page')
  assert.deepEqual(executed, ['jm.download 1002'])
  assert.equal(service.listings.pick(sessionScope(session), 1).id, '1002')
})

test('search and info in menu mode send JPEG image elements', async () => {
  const jpeg = require('jpeg-js')
  const cover = Buffer.from(jpeg.encode(helpers.makeImage(60, 80), 80).data)
  const items = Array.from({ length: 8 }, (_, index) => ({
    id: String(1200 + index),
    title: `Menu Result ${index + 1}`,
    authors: ['A'],
    category: '同人',
    tags: [],
  }))
  const api = {
    getAlbumUrl: (id) => `https://18comic.vip/album/${id}/`,
    async search() { return { items, total: 8, redirectId: null } },
    async browse() { return { items, total: 8, redirectId: null } },
    async fetchCover() { return cover },
  }
  const config = normalizeConfig({
    searchMode: 'menu',
    menuMode: { columns: 4, maxRows: 2 },
    promptTimeout: 10,
  })
  const service = {
    config,
    api,
    listings: new (require('../src/stores').ListingStore)(),
    menu: new MenuService(api, config),
  }
  const sent = []
  const session = {
    platform: 'test',
    userId: 'u1',
    guildId: 'g1',
    channelId: 'c1',
    messageId: 'm1',
    elements: [],
    stripped: { content: 'jm.search menu' },
    async send(content) { sent.push(content); return ['msg'] },
    async prompt(callback) { return callback({ userId: 'u1', elements: ['n'] }) },
    async execute() {},
  }
  await handleSearchCommand(session, service, ['menu'], {})
  const menuImage = sent.find((message) => message?.type === 'img')
  assert.ok(menuImage, 'search should send an image menu')
  assert.match(menuImage.attrs.src, /^data:image\/jpeg;base64,/)
  assert.equal(sent.some((message) => typeof message === 'string' && message.includes('1. Menu Result')), false)

  const album = {
    ...makeAlbum('920001'),
    totalPhotos: 8,
    views: 100,
    likes: 10,
    commentCount: 1,
    works: [],
    actors: [],
    description: '',
  }
  service.downloads = { resolveAlbum: async () => album }
  const infoSent = []
  const infoSession = { ...session, async send(content) { infoSent.push(content); return ['msg'] } }
  await handleInfoCommand(infoSession, service, '920001')
  assert.ok(infoSent.some((message) => message?.type === 'img'))
  assert.equal(service.listings.pick(sessionScope(infoSession), 1).id, '920001')
  service.menu.dispose()
})

test('handleDownloadCommand runs end-to-end and finishes with an image message', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jm-handler-test-'))
  try {
    const api = new FakeApi(await webpPromise)
    const album = makeAlbum('900001')
    album.series = []
    api.album = album
    api.chapterImages = { '900001': ['00001.webp'] }
    const config = normalizeConfig({ downloadPath: 'downloads', downloadRetries: 0, requestInterval: 0, imageSendDelay: 0, useForwardForDownload: false })
    const manager = new DownloadManager({ baseDir: tmp }, config, api)
    await manager.initialize()
    const { TaskStore: Store, ListingStore } = require('../src/stores')
    const service = {
      config,
      api,
      downloads: manager,
      tasks: new Store(),
      listings: new ListingStore(),
    }
    const sent = []
    const session = {
      platform: 'test',
      userId: 'u1',
      guildId: 'g1',
      channelId: 'c1',
      messageId: 'm1',
      elements: [],
      stripped: { content: 'jm.download 900001' },
      async send(content) { sent.push(content); return ['msg'] },
    }
    await handleDownloadCommand(session, service, '900001', { image: true })
    assert.equal(service.tasks.tasks.size, 0)
    assert.equal(sent.length, 3)
    assert.equal(String(sent[0]), '开始下载 JM900001 · 1 页 · 逐张图片\n发送 jm.cancel 可取消')
    assert.equal(sent[1].type, 'img')
    assert.equal(String(sent[2]), '【下载完成】JM900001 · 1/1 张')
    assert.equal(sent.some((message) => String(message).includes('正在获取作品')), false)

    sent.length = 0
    const callsBefore = api.calls.length
    await handleDownloadCommand(session, service, '900001', { image: true })
    assert.equal(api.calls.length, callsBefore, 'a repeated request during the cooldown must not download again')
    assert.equal(sent.length, 1)
    assert.match(String(sent[0]), /^JM900001 刚刚已下载，请 \d+ 秒后再试。$/)
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
})

test('a repeated request while the same album is downloading does not replace the task', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jm-active-duplicate-test-'))
  try {
    const api = new FakeApi(await webpPromise)
    const album = makeAlbum('900002')
    api.album = album
    api.chapterImages = { '900002': ['00001.webp'] }
    api.slow = true
    const config = normalizeConfig({
      downloadPath: 'downloads',
      downloadRetries: 0,
      requestInterval: 0,
      imageSendDelay: 0,
      useForwardForDownload: false,
    })
    const manager = new DownloadManager({ baseDir: tmp }, config, api)
    await manager.initialize()
    const service = {
      config,
      api,
      downloads: manager,
      tasks: new TaskStore(),
      listings: new ListingStore(),
    }
    const sent = []
    const session = {
      platform: 'test',
      userId: 'u1',
      guildId: 'g1',
      channelId: 'c1',
      async send(content) { sent.push(content); return ['msg'] },
    }
    const first = handleDownloadCommand(session, service, '900002', { image: true })
    const deadline = Date.now() + 1000
    while (!api.calls.length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.equal(api.calls.length, 1)
    const before = sent.length
    await handleDownloadCommand(session, service, '900002', { image: true })
    assert.ok(sent.slice(before).map(String).join('\n').includes('JM900002 正在下载中，请稍候。'))
    assert.equal(service.tasks.tasks.size, 1, 'the running task is kept')
    assert.equal(api.calls.length, 1, 'the repeated request did not fetch the image again')

    service.tasks.cancelScope(sessionScope(session))
    await first
    assert.equal(service.tasks.tasks.size, 0)
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
})

test('chapter-limited failures keep their chapter selection for jm.retry', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jm-chapter-retry-test-'))
  try {
    const api = new FakeApi(await webpPromise)
    const album = {
      id: '910001',
      name: 'Series Retry Test',
      authors: ['Tester'],
      tags: [],
      series: [
        { id: 'c1', name: 'Chapter One', sort: 1 },
        { id: 'c2', name: 'Chapter Two', sort: 2 },
      ],
      totalPhotos: 2,
    }
    api.album = album
    api.chapterImages = { c1: ['a.webp'], c2: ['b.webp'] }
    api.failNames.add('b.webp')
    const config = normalizeConfig({
      downloadPath: 'downloads',
      downloadRetries: 0,
      requestInterval: 0,
      imageSendDelay: 0,
    })
    const manager = new DownloadManager({ baseDir: tmp }, config, api)
    await manager.initialize()
    const { TaskStore: Store, ListingStore } = require('../src/stores')
    const service = {
      config,
      api,
      downloads: manager,
      tasks: new Store(),
      listings: new ListingStore(),
    }
    const sent = []
    const session = {
      platform: 'test',
      userId: 'u1',
      guildId: 'g1',
      channelId: 'c1',
      messageId: 'm1',
      elements: [],
      stripped: { content: '' },
      async send(content) { sent.push(content); return ['msg'] },
    }

    await handleDownloadCommand(session, service, '910001', { image: true, chapters: '2' })
    const record = service.tasks.takeFailed(sessionScope(session))
    assert.ok(record, 'a failed page record exists')
    assert.deepEqual(record.chapterIndexes, [2], 'chapter selection is stored with the failure')
    assert.deepEqual(record.indexes, [1], 'page index is relative to the selected chapter')
    assert.ok(api.calls.every((call) => call.chapterId === 'c2'), 'chapter one was never downloaded')
    assert.ok(sent.some((message) => String(message).includes('没有下载到页面')))
    assert.ok(sent.some((message) => String(message).includes('没有下载到页面（0/1）\n发送 jm.retry 重试失败页')))

    api.failNames.clear()
    await handleRetryCommand(session, service)
    assert.equal(service.tasks.takeFailed(sessionScope(session)), undefined)
    assert.ok(api.calls.every((call) => call.chapterId === 'c2'), 'retry kept the original chapter selection')
    assert.ok(sent.some((message) => String(message).includes('【下载完成】JM910001')))
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
})

test('resolveAlbum follows a chapter link to its parent series', async () => {
  const calls = []
  const albums = {
    100: { ...makeAlbum('100'), seriesId: '0' },
    200: { ...makeAlbum('200'), name: 'Chapter as album', seriesId: '100' },
  }
  const api = {
    async getAlbum(id) {
      calls.push(`album:${id}`)
      if (!albums[id]) throw new Error(`album ${id} not found`)
      return albums[id]
    },
    async getChapter(id) {
      calls.push(`chapter:${id}`)
      if (String(id) === '300') return { id: '300', name: 'Fallback chapter', images: [], seriesId: '100' }
      throw new Error(`chapter ${id} not found`)
    },
  }
  const manager = new DownloadManager({ baseDir: process.cwd() }, normalizeConfig({}), api)

  assert.equal((await manager.resolveAlbum({ id: '200', kind: 'photo' })).id, '100')
  calls.length = 0
  assert.equal((await manager.resolveAlbum({ id: '300', kind: 'chapter' })).id, '100')
  assert.deepEqual(calls, ['album:300', 'chapter:300', 'album:100'])
  calls.length = 0
  assert.equal((await manager.resolveAlbum({ id: '100', kind: 'album' })).id, '100')
  assert.deepEqual(calls, ['album:100'])
})

test('plan skips an empty chapter instead of failing the whole album', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jm-empty-chapter-test-'))
  try {
    const api = new FakeApi(await webpPromise)
    const manager = await makeManager(tmp, api)
    api.chapterImages = { c1: ['a.webp'], c2: [] }
    const album = {
      ...makeAlbum('777'),
      series: [
        { id: 'c1', name: 'One', sort: 1 },
        { id: 'c2', name: 'Empty', sort: 2 },
      ],
    }
    const plan = await manager.plan(album)
    assert.deepEqual(plan.chapters.map((item) => item.id), ['c1'])
    assert.deepEqual(plan.pages.map((item) => item.filename), ['a.webp'])
    assert.equal(plan.total, 1)
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
})

test('sessionScope separates channels in the same guild and promptAnswer accepts stripped replies', async () => {
  const base = { platform: 'test', userId: 'u1', guildId: 'g1', channelId: 'c1' }
  assert.notEqual(sessionScope(base), sessionScope({ ...base, channelId: 'c2' }))
  const answer = await promptAnswer({
    userId: 'u1',
    async prompt(callback) {
      return callback({
        userId: 'u1',
        elements: [{ type: 'at', attrs: { id: 'bot' } }, { type: 'text', attrs: { content: ' 2' } }],
        stripped: { content: '2' },
      })
    },
  }, 100)
  assert.equal(answer, '2')
})

test('a failed page load keeps the page pointer so retrying does not skip results', async () => {
  const items = Array.from({ length: 200 }, (_, index) => ({
    id: String(index + 1),
    title: `Item ${index + 1}`,
    authors: [],
    category: '',
    tags: [],
  }))
  let pageTwoCalls = 0
  const answers = ['f', 'f', 'f', 'f', 'n']
  const sent = []
  const session = {
    platform: 'test',
    userId: 'u1',
    channelId: 'c1',
    async send(content) { sent.push(String(content)); return ['msg'] },
    async prompt(callback) {
      if (!answers.length) return undefined
      return callback({ userId: 'u1', stripped: { content: answers.shift() } })
    },
    async execute() {},
  }
  const source = {
    title: '分页回归',
    subtitle: '',
    initial: { items: items.slice(0, 80), total: 200, redirectId: null },
    limit: 25,
    showTags: false,
    showLink: false,
    useMenu: false,
    async loadPage(page) {
      if (page === 2) {
        pageTwoCalls++
        if (pageTwoCalls === 1) throw new Error('transient page failure')
      }
      return { items: items.slice((page - 1) * 80, page * 80), total: 200, redirectId: null }
    },
  }
  const plugin = {
    config: normalizeConfig({ promptTimeout: 10, textMode: { searchResultLimit: 25 } }),
    listings: new ListingStore(),
  }
  await runListing(session, plugin, source)
  const pages = sent.filter((text) => text.includes('共 200 条'))
  assert.equal(pageTwoCalls, 2)
  assert.ok(sent.some((text) => text.includes('加载更多失败')))
  assert.ok(pages.some((text) => text.includes('1. Item 1')))
  assert.ok(pages.some((text) => text.includes('1. Item 76') && text.includes('25. Item 100')))
  assert.equal(pages.some((text) => text.includes('Item 101')), false)
})

test('a short first page waits for F before retrying a failed fill', async () => {
  const items = Array.from({ length: 20 }, (_, index) => ({
    id: String(index + 1),
    title: `Item ${index + 1}`,
    authors: [],
    category: '',
    tags: [],
  }))
  const answers = ['f', 'f', 'n']
  const sent = []
  let loadCalls = 0
  let promptCalls = 0
  const session = {
    platform: 'test',
    userId: 'u1',
    channelId: 'c1',
    async send(content) { sent.push(String(content)); return ['msg'] },
    async prompt(callback) {
      promptCalls++
      assert.equal(loadCalls, promptCalls, 'the flow must wait for input instead of retrying in a loop')
      if (!answers.length) return undefined
      return callback({ userId: 'u1', stripped: { content: answers.shift() } })
    },
    async execute() {},
  }
  const source = {
    title: '首屏补页',
    subtitle: '',
    initial: { items: items.slice(0, 10), total: 20, redirectId: null },
    limit: 25,
    showTags: false,
    showLink: false,
    useMenu: false,
    async loadPage(page) {
      loadCalls++
      assert.equal(page, 2)
      if (loadCalls < 3) throw new Error('still unavailable')
      return { items: items.slice(10), total: 20, redirectId: null }
    },
  }
  const plugin = {
    config: normalizeConfig({ promptTimeout: 10, textMode: { searchResultLimit: 25 } }),
    listings: new ListingStore(),
  }
  await runListing(session, plugin, source)
  assert.equal(loadCalls, 3)
  assert.equal(promptCalls, 3)
  assert.equal(sent.filter((text) => text.includes('加载更多失败')).length, 2)
  assert.ok(sent.some((text) => text.includes('共 20 条') && text.includes('20. Item 20')))
})

test('search routes a JM link to info and rejects a conflicting sort/time combination', async () => {
  const album = {
    ...makeAlbum('12345'),
    works: [],
    actors: [],
    description: '',
    tags: [],
  }
  let searchCalls = 0
  let parsed
  const service = {
    config: normalizeConfig({ searchMode: 'text' }),
    api: { getAlbumUrl: (id) => `https://18comic.vip/album/${id}/`, async search() { searchCalls++; return { items: [], total: 0, redirectId: null } } },
    listings: new ListingStore(),
    downloads: {
      async resolveAlbum(value) { parsed = value; return album },
    },
  }
  const sent = []
  const session = {
    platform: 'test', userId: 'u1', channelId: 'c1',
    async send(content) { sent.push(String(content)); return ['msg'] },
  }
  await handleSearchCommand(session, service, ['https://18comic.vip/album/12345/'], {})
  assert.deepEqual(parsed, { id: '12345', kind: 'album' })
  assert.equal(searchCalls, 0)
  assert.ok(sent.some((text) => text.includes('Integration Test Album')))

  sent.length = 0
  await handleSearchCommand(session, service, ['test'], { sort: 'latest', time: 'week' })
  assert.equal(searchCalls, 0)
  assert.ok(sent.some((text) => text.includes('只支持按观看量排序')))
})

test('remote titles and search terms remain literal text in Koishi messages', async () => {
  const { h } = require('koishi')
  const sent = []
  const items = [{
    id: '7001',
    title: '<at id="all"/> 标题 &lt;img src="x"/&gt;',
    authors: ['<at id="all"/>'],
    category: '<img src="x"/>',
    tags: ['<at id="all"/>'],
  }]
  const service = {
    config: normalizeConfig({ searchMode: 'text', textMode: { searchResultLimit: 1 } }),
    api: {
      getAlbumUrl: (id) => `https://18comic.vip/album/${id}/`,
      async search() { return { items, total: 1, redirectId: null } },
    },
    listings: new ListingStore(),
  }
  const session = {
    platform: 'test', userId: 'u1', channelId: 'c1',
    async send(content) { sent.push(...h.normalize(content)); return ['msg'] },
    async prompt(callback) { return callback({ userId: 'u1', stripped: { content: 'n' } }) },
    async execute() {},
  }
  await handleSearchCommand(session, service, ['<at id="all"/>'], { limit: 1 })
  assert.equal(sent.length >= 1, true)
  assert.ok(sent.every((element) => element.type === 'text'), 'API values must not become message elements')
  const contents = sent.map((element) => element.attrs.content)
  assert.ok(contents.some((content) => content.includes('<at id="all"/> 标题')))
  assert.ok(contents.some((content) => content.includes('<img src="x"/>')))
})

test('link recognition does not re-run a JM command written with a custom prefix', async () => {
  let middleware
  installLinkRecognition({ middleware(callback) { middleware = callback } }, {
    config: { enableLinkRecognition: true },
  })
  const executed = []
  let nextCalls = 0
  const next = () => { nextCalls++ }
  const url = 'https://18comic.vip/album/123/'
  await middleware({
    stripped: { content: `/jm.download ${url}`, prefix: '/' },
    async execute(command) { executed.push(command) },
  }, next)
  assert.equal(nextCalls, 1)
  assert.deepEqual(executed, [])

  await middleware({ stripped: { content: `/看看 ${url}`, prefix: '/' }, async execute(command) { executed.push(command) } }, next)
  assert.deepEqual(executed, [`jm.download ${url}`])
})

test('file delivery ignores message-id results and controls password output by config', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jm-delivery-test-'))
  try {
    const file = path.join(tmp, 'book.pdf')
    await fs.promises.writeFile(file, Buffer.from('%PDF-1.4 test'))
    const config = normalizeConfig({ fileSendMethod: 'file', defaultPassword: 'top-secret' })
    const sent = []
    const session = {
      platform: 'test',
      async send(content) {
        sent.push(content)
        return []
      },
    }
    const task = {
      options: { format: 'pdf', password: 'top-secret' },
      cancelled: false,
      throwIfCancelled() {},
    }
    const outcome = {
      type: 'pdf',
      filename: 'book.pdf',
      failedIndexes: [],
      total: 1,
      successCount: 1,
      elapsedMs: 1,
      path: file,
      size: 13,
    }
    const kept = await deliverOutcome(session, { config }, task, outcome)
    assert.equal(kept, false)
    assert.equal(sent.filter((item) => item?.type === 'file').length, 1)
    assert.equal(sent.some((item) => String(item).includes('送达确认')), false)
    assert.ok(sent.some((item) => String(item).includes('密码：top-secret')))

    sent.length = 0
    const quiet = normalizeConfig({
      fileSendMethod: 'file',
      defaultPassword: 'top-secret',
      outputPassword: false,
    })
    assert.equal(await deliverOutcome(session, { config: quiet }, task, outcome), false)
    assert.equal(sent.some((item) => String(item).includes('top-secret')), false)
    assert.ok(sent.some((item) => String(item).includes('已加密')))
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
})

test('empty message-id results do not interrupt image delivery or trigger warnings', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jm-image-delivery-test-'))
  try {
    const api = new FakeApi(await webpPromise)
    const album = makeAlbum('930001')
    api.album = album
    api.chapterImages = { '930001': ['00001.webp', '00002.webp', '00003.webp'] }
    const config = normalizeConfig({
      downloadPath: 'downloads',
      downloadRetries: 0,
      requestInterval: 0,
      imageSendDelay: 0,
    })
    const manager = new DownloadManager({ baseDir: tmp }, config, api)
    await manager.initialize()
    const service = {
      config,
      api,
      downloads: manager,
      tasks: new TaskStore(),
      listings: new ListingStore(),
    }
    const sent = []
    let imageSends = 0
    const session = {
      platform: 'test', userId: 'u1', guildId: 'g1', channelId: 'c1',
      async send(content) {
        sent.push(content)
        if (content?.type === 'img' && ++imageSends === 1) return []
        return ['msg']
      },
    }
    await handleDownloadCommand(session, service, '930001', { image: true })
    assert.equal(imageSends, 3)
    assert.ok(sent.some((message) => String(message).includes('【下载完成】JM930001 · 3/3 张')))
    assert.equal(sent.some((message) => String(message).includes('送达确认')), false)
    assert.equal(service.tasks.tasks.size, 0)
    const files = await fs.promises.readdir(path.join(tmp, 'downloads'), { recursive: true })
    assert.equal(files.some((file) => String(file).endsWith('.jpg')), false)
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
})

test('plan resolves distinct scramble ids for every selected chapter with images', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jm-multi-scramble-'))
  try {
    const api = new FakeApi(await webpPromise)
    api.chapterImages = { c1: ['a.webp'], c2: ['b.webp'], c3: ['c.webp'], empty: [] }
    api.scrambleIds = { c1: 111, c2: 222, c3: 333 }
    const manager = await makeManager(tmp, api)
    const album = {
      id: '600',
      name: 'Multi scramble',
      series: [
        { id: 'c1', name: 'One', sort: 1 },
        { id: 'empty', name: 'Empty', sort: 2 },
        { id: 'c2', name: 'Two', sort: 3 },
        { id: 'c3', name: 'Three', sort: 4 },
      ],
    }
    const controller = new AbortController()
    const plan = await manager.plan(album, { signal: controller.signal })
    assert.deepEqual(plan.chapters.map((chapter) => chapter.id), ['c1', 'c2', 'c3'])
    assert.deepEqual(plan.scrambleIds, { c1: 111, c2: 222, c3: 333 })
    assert.equal(plan.scrambleId, 111)
    assert.notEqual(plan.scrambleIds.c1, plan.scrambleIds.c2)
    assert.deepEqual(api.scrambleCalls.map((call) => call.chapterId).sort(), ['c1', 'c2', 'c3'])
    assert.ok(api.scrambleCalls.every((call) => call.albumId === '600'))
    assert.equal(api.scrambleSignals.length, 3)
    assert.ok(api.scrambleSignals.every((signal) => signal === controller.signal))

    api.scrambleCalls.length = 0
    api.scrambleSignals.length = 0
    const selected = await manager.plan(album, { chapterIndexes: [3] })
    assert.deepEqual(selected.scrambleIds, { c2: 222 })
    assert.equal(selected.scrambleId, 222)
    assert.deepEqual(api.scrambleCalls.map((call) => call.chapterId), ['c2'])
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
})

test('createTaskDir rejects album ids with traversal or path separators', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jm-taskdir-test-'))
  try {
    const api = new FakeApi(await webpPromise)
    const manager = await makeManager(tmp, api)
    const invalidIds = ['../escape', '..' + String.fromCharCode(92) + 'escape', '12/34', 'abc', '']
    for (const id of invalidIds) {
      await assert.rejects(() => manager.createTaskDir({ id, name: 'Evil' }), /无效的作品编号/)
    }
    const escaped = await fs.promises.readdir(tmp)
    assert.equal(escaped.some((entry) => entry.includes('escape')), false)
    const ok = await manager.createTaskDir(makeAlbum('123456'))
    assert.ok(ok.startsWith(path.join(manager.root, '.jmcomic-123456-')))
    await fs.promises.rm(ok, { recursive: true, force: true })
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
})

test('jm.retry is rejected while the original task is active without cancelling it', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jm-retry-active-test-'))
  try {
    const config = normalizeConfig({ downloadPath: 'downloads', requestInterval: 0 })
    const store = new TaskStore()
    const sent = []
    const session = {
      platform: 'test', userId: 'u1', guildId: 'g1', channelId: 'c1', messageId: 'm1', elements: [], stripped: { content: '' },
      async send(content) { sent.push(content); return ['msg'] },
    }
    const scope = sessionScope(session)
    const active = store.start(scope, '950001', 'img', path.join(tmp, 'active-dir'))
    store.setFailed(scope, '950001', [1])
    let resolveCalls = 0
    const service = {
      config,
      api: {},
      tasks: store,
      listings: new ListingStore(),
      downloads: { resolveAlbum: async () => { resolveCalls++; throw new Error('unexpected resolve') } },
    }
    await handleRetryCommand(session, service)
    assert.equal(resolveCalls, 0)
    assert.equal(active.cancelled, false)
    assert.equal(store.get(scope, '950001'), active)
    assert.equal(store.isRetrying(scope, '950001'), false)
    assert.ok(store.takeFailed(scope, '950001'), 'failed record is retained for a later retry')
    assert.ok(sent.some((message) => String(message).includes('JM950001 正在下载中，请稍候。')))
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true })
  }
})

test('two concurrent jm.retry calls start only one retry', async () => {
  const sent = []
  const session = {
    platform: 'test', userId: 'u1', guildId: 'g1', channelId: 'c1', messageId: 'm1', elements: [], stripped: { content: '' },
    async send(content) { sent.push(content); return ['msg'] },
  }
  const scope = sessionScope(session)
  const store = new TaskStore()
  store.setFailed(scope, '950002', [1])
  const gate = deferred()
  let resolveCalls = 0
  const service = {
    config: normalizeConfig({}),
    api: {},
    tasks: store,
    listings: new ListingStore(),
    downloads: {
      resolveAlbum: async () => {
        resolveCalls++
        return await gate.promise
      },
    },
  }
  const first = handleRetryCommand(session, service)
  const second = handleRetryCommand(session, service)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(resolveCalls, 1)
  assert.equal(store.isRetrying(scope, '950002'), true)
  assert.ok(sent.some((message) => String(message).includes('JM950002 正在下载中，请稍候。')))
  gate.reject(new Error('stop test'))
  await Promise.all([first, second])
  assert.equal(store.isRetrying(scope, '950002'), false)
  assert.equal(resolveCalls, 1)
  assert.ok(store.takeFailed(scope, '950002'), 'failed record is still available')
})

test('info menus honor --menu in text mode and --text in menu mode', async () => {
  const jpeg = require('jpeg-js')
  const cover = Buffer.from(jpeg.encode(helpers.makeImage(60, 80), 80).data)
  const api = {
    getAlbumUrl: (id) => 'https://18comic.vip/album/' + id + '/',
    async fetchCover() { return cover },
  }
  const album = {
    ...makeAlbum('920002'),
    totalPhotos: 4,
    views: 1,
    likes: 1,
    commentCount: 0,
    works: [],
    actors: [],
    description: '',
  }
  const textConfig = normalizeConfig({ searchMode: 'text', menuMode: { columns: 4, maxRows: 2 }, promptTimeout: 10 })
  const textService = {
    config: textConfig,
    api,
    listings: new ListingStore(),
    menu: new MenuService(api, textConfig),
    downloads: { resolveAlbum: async () => album },
  }
  const menuConfig = normalizeConfig({ searchMode: 'menu', menuMode: { columns: 4, maxRows: 2 }, promptTimeout: 10 })
  const menuService = {
    config: menuConfig,
    api,
    listings: new ListingStore(),
    menu: new MenuService(api, menuConfig),
    downloads: { resolveAlbum: async () => album },
  }
  try {
    const sent = []
    const session = {
      platform: 'test', userId: 'u1', guildId: 'g1', channelId: 'c1', messageId: 'm1', elements: [], stripped: { content: 'jm.search 920002 --menu' },
      async send(content) { sent.push(content); return ['msg'] },
      async prompt(callback) { return callback({ userId: 'u1', elements: ['n'] }) },
      async execute() {},
    }
    await handleSearchCommand(session, textService, ['920002'], { menu: true })
    assert.ok(sent.some((message) => message?.type === 'img'), 'jm.search 920002 --menu sends an image menu in text mode')
    assert.equal(sent.some((message) => typeof message === 'string' && message.includes('Integration Test Album')), false)

    const infoSent = []
    const infoSession = { ...session, async send(content) { infoSent.push(content); return ['msg'] } }
    await handleInfoCommand(infoSession, textService, '920002', { menu: true })
    assert.ok(infoSent.some((message) => message?.type === 'img'))

    await handleInfoCommand(infoSession, menuService, '920002', { text: true })
    const last = infoSent[infoSent.length - 1]
    assert.notEqual(last?.type, 'img')
    assert.ok(String(last).includes('920002'), '--text forces the text detail view')
    assert.equal(infoSent.slice(1).some((message) => message?.type === 'img'), false)

    const { registerCommands } = require('../src/commands')
    const subs = {}
    const makeNode = (name) => {
      const node = {
        name,
        options: [],
        aliases: [],
        usage() { return node },
        alias(value) { node.aliases.push(value); return node },
        option(value) { node.options.push(value); return node },
        action(fn) { node.action = fn; return node },
      }
      return node
    }
    const root = makeNode('jm')
    root.subcommand = (signature) => {
      const key = signature.split(' ')[0]
      const node = makeNode(key)
      subs[key] = node
      return node
    }
    registerCommands({ command() { return root } }, textService, () => true)
    assert.ok(subs['.info'].options.includes('menu'))
    assert.ok(subs['.info'].options.includes('text'))
    const commandSent = []
    const commandSession = { ...session, async send(content) { commandSent.push(content); return ['msg'] } }
    await subs['.info'].action({ session: commandSession, options: { menu: true } }, '920002')
    assert.ok(commandSent.some((message) => message?.type === 'img'), '.info --menu forwards its options')
  } finally {
    textService.menu.dispose()
    menuService.menu.dispose()
  }
})
