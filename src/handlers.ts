import * as fs from 'fs'
import { h } from 'koishi'
import { pathToFileURL } from 'url'
import {
  MESSAGES,
  FORWARD_SUPPORTED_PLATFORMS,
  FORWARD_BATCH_SIZE,
  FORWARD_BATCH_DELAY_MS,
  ORDER_LABELS,
  TIME_LABELS,
} from './constants'
import {
  getErrorMessage,
  parseAlbumInput,
  parseIndexRange,
  parseChapterRange,
  formatFailedPages,
  formatBytes,
  formatCount,
  singleLine,
  truncate,
  clamp,
  sortedUnique,
  sleepAbortable,
  removePath,
  normalizeOrder,
  normalizeTime,
  apiOrder,
} from './utils'
import { TaskCancelledError } from './stores'
import { logger } from './logger'
const NEXT_INPUT = /^(f+|下一页|下页|下|翻页|next|more)$/i
const PREV_INPUT = /^(b+|上一页|上页|上|prev|back)$/i
const EXIT_INPUT = /^(n+|q|退出|取消|结束|exit|quit)$/i
const YES_INPUT = /^(y|yes|下载|下|好|是)$/i
const REFRESH_INPUT = /^(f+|换|换一个|下一个|next)$/i
const NO_INPUT = /^(n+|no|退出|取消|结束|quit)$/i
const GALLERY_PATH_RE = /\/(album|photo|chapter)\/\d+/i

function sessionScope(session) {
  return `${session.platform || 'unknown'}:${session.channelId ?? session.guildId ?? ''}:${session.userId ?? ''}`
}

/**
 * Send literal text. Koishi parses a plain string as XML-like message markup,
 * so API titles and user input must never be passed to session.send directly.
 */
function sendText(session, content) {
  return session.send(h.text(String(content)))
}

function bufferToDataURI(buffer, mime = 'image/jpeg') {
  return `data:${mime};base64,${buffer.toString('base64')}`
}

/**
 * Wait for the next message from the same user. Other group members do not
 * interrupt the prompt, and a timeout yields undefined.
 */
async function promptAnswer(session, timeoutMs) {
  const ownerId = session.userId
  while (true) {
    const value = await session.prompt((incoming) => {
      if (ownerId && incoming.userId !== ownerId) return null
      const text = String(incoming.stripped?.content ?? incoming.content ?? (incoming.elements ?? []).join('')).trim()
      return text || null
    }, { timeout: timeoutMs })
    if (value === undefined) return undefined
    if (value === null) continue
    return String(value).trim()
  }
}

function pageCountOf(total, limit) {
  return total === null || total === undefined ? null : Math.max(1, Math.ceil(total / Math.max(1, limit)))
}

function formatListingMessage(plugin, source, currentPage, visible, total, hasNext) {
  const pageCount = pageCountOf(total, source.limit)
  const heading = `【${source.title || '搜索结果'}】${source.subtitle || ''}`
  const overview = [pageCount ? `第 ${currentPage}/${pageCount} 页` : `第 ${currentPage} 页`]
  if (total !== null && total !== undefined) overview.push(`共 ${Number(total).toLocaleString('en-US')} 条`)
  const lines = [heading, overview.join(' · '), '']
  visible.forEach((item, index) => {
    lines.push(`${index + 1}. ${item.title || '（无标题）'}`)
    const facts = []
    if (item.authors.length) facts.push(`作者：${item.authors.join(' / ')}`)
    if (item.category) facts.push(`分类：${item.category}`)
    if (facts.length) lines.push(`   ${facts.join(' · ')}`)
    if (source.showTags && item.tags.length) lines.push(`   标签：${truncate(item.tags.join('、'), 100)}`)
    if (source.showLink) lines.push(`   ${plugin.api.getAlbumUrl(item.id)}`)
  })
  lines.push('')
  const actions = ['回复序号下载']
  if (hasNext) actions.push('F 下一页')
  if (currentPage > 1) actions.push('B 上一页')
  actions.push('N 退出')
  lines.push(actions.join(' · '))
  return lines.join('\n')
}

async function runListing(session, plugin, source) {
  const config = plugin.config
  let allItems = [...source.initial.items]
  let total = source.initial.total ?? null
  let nextApiPage = 2
  let serverHasMore = total === null ? allItems.length > 0 : allItems.length < total
  let currentPage = 1
  let invalidCount = 0
  let useMenu = Boolean(source.useMenu)
  let firstPageNeedsRetry = false

  for (;;) {
    let start = (currentPage - 1) * source.limit
    let loadFailed = false
    while (allItems.length < start + source.limit && serverHasMore) {
      try {
        const pageResult = await source.loadPage(nextApiPage)
        nextApiPage++
        if (!pageResult || !pageResult.items.length) {
          serverHasMore = false
          break
        }
        allItems.push(...pageResult.items)
        if (pageResult.total !== null && pageResult.total !== undefined) total = pageResult.total
        serverHasMore = total === null ? true : allItems.length < total
      } catch (error) {
        logger.warn(`搜索列表第 ${nextApiPage} 页加载失败：${getErrorMessage(error)}`)
        await sendText(session, MESSAGES.loadMoreFailed)
        loadFailed = true
        break
      }
    }
    if (loadFailed) {
      if (currentPage > 1) {
        // Keep the pointer on the page that was already shown. Pressing F again
        // retries the same API page instead of skipping the missing slice.
        currentPage--
        continue
      }
      // Page 1 may itself be shorter than the display limit. Show what exists,
      // then let F retry the fill instead of looping without user input.
      firstPageNeedsRetry = true
    }

    if (start >= allItems.length && currentPage > 1) {
      currentPage = Math.max(1, Math.ceil(allItems.length / source.limit))
      start = (currentPage - 1) * source.limit
    }
    if (!allItems.length) {
      await sendText(session, MESSAGES.noResults)
      return
    }

    const visible = allItems.slice(start, start + source.limit)
    const hasNext = start + visible.length < allItems.length || serverHasMore
    const pageCount = pageCountOf(total, source.limit)
    let menuFailed = false
    if (useMenu) {
      try {
        await plugin.menu.sendSearchMenu(session, visible, {
          title: source.title,
          subtitle: source.subtitle,
          total,
          page: currentPage,
          totalPages: pageCount,
          startIndex: start,
          hasPrev: currentPage > 1,
          hasNext,
        })
      } catch (error) {
        logger.warn(`图片菜单渲染失败，已回退文字列表：${getErrorMessage(error)}`)
        useMenu = false
        menuFailed = true
      }
    }
    if (!useMenu) {
      const notice = menuFailed ? `${MESSAGES.menuFailed}\n\n` : ''
      await sendText(session, notice + formatListingMessage(plugin, source, currentPage, visible, total, hasNext))
    }
    plugin.listings.save(sessionScope(session), visible, currentPage)

    const answer = await promptAnswer(session, config.promptTimeout * 1000)
    if (answer === undefined) {
      await sendText(session, MESSAGES.promptTimeout)
      return
    }
    if (EXIT_INPUT.test(answer)) return
    if (NEXT_INPUT.test(answer)) {
      if (firstPageNeedsRetry) {
        firstPageNeedsRetry = false
        invalidCount = 0
        continue
      }
      if (!hasNext) {
        await sendText(session, MESSAGES.noMoreResults)
        continue
      }
      currentPage++
      invalidCount = 0
      continue
    }
    if (PREV_INPUT.test(answer)) {
      if (currentPage <= 1) {
        await sendText(session, MESSAGES.alreadyFirstPage)
        continue
      }
      currentPage--
      invalidCount = 0
      continue
    }
    if (/^\d+$/.test(answer)) {
      const picked = Number(answer)
      if (picked < 1 || picked > visible.length) {
        invalidCount++
        if (invalidCount >= 2) {
          await sendText(session, MESSAGES.invalidInputCancelled)
          return
        }
        await sendText(session, MESSAGES.invalidSelection)
        continue
      }
      const item = visible[picked - 1]
      await session.execute(`jm.download ${item.id}`)
      return
    }
    invalidCount++
    if (invalidCount >= 2) {
      await sendText(session, MESSAGES.invalidInputCancelled)
      return
    }
    await sendText(session, MESSAGES.invalidSelection)
  }
}

function formatAlbumInfo(plugin, album) {
  const lines = [
    `【JM${album.id}】${truncate(singleLine(album.name || `JM${album.id}`), 80)}`,
    `作者：${album.authors.join(' / ') || '未知'}`,
  ]
  const facts = []
  if (album.series.length > 1) facts.push(`${album.series.length} 章`)
  if (album.totalPhotos) facts.push(`${album.totalPhotos} 页`)
  if (album.views) facts.push(`${formatCount(album.views)} 观看`)
  if (album.likes) facts.push(`${formatCount(album.likes)} 点赞`)
  if (album.commentCount) facts.push(`${formatCount(album.commentCount)} 评论`)
  if (facts.length) lines.push(facts.join(' · '))
  if (album.tags.length) lines.push(`标签：${truncate(album.tags.join('、'), 120)}`)
  if (album.works.length) lines.push(`作品：${truncate(album.works.join('、'), 120)}`)
  if (album.actors.length) lines.push(`角色：${truncate(album.actors.join('、'), 120)}`)
  if (album.description) lines.push(`简介：${truncate(singleLine(album.description.replace(/<[^>]+>/g, ' ')), 180)}`)
  lines.push(plugin.api.getAlbumUrl(album.id))
  return lines.join('\n')
}

function wantsMenu(plugin: any, options: any = {}): boolean {
  if (options.text) return false
  if (options.menu) return true
  return plugin.config.searchMode === 'menu'
}

function menuUsable(plugin: any, options: any = {}): boolean {
  return wantsMenu(plugin, options) && Boolean(plugin.menu?.available())
}

async function handleSearchCommand(session: any, plugin: any, queryParts: any, options: any = {}): Promise<void> {
  const config = plugin.config
  const query = (Array.isArray(queryParts) ? queryParts.join(' ') : String(queryParts ?? '')).trim()

  let requestedOrder
  if (options.sort) {
    requestedOrder = normalizeOrder(options.sort)
    if (!requestedOrder) return sendText(session, MESSAGES.invalidSort)
  }
  let requestedTime
  if (options.time) {
    requestedTime = normalizeTime(options.time)
    if (!requestedTime) return sendText(session, MESSAGES.invalidTime)
  }

  if (!query && !requestedOrder && !requestedTime) return sendText(session, MESSAGES.missingSearchInput)
  if (query && parseAlbumInput(query) && !requestedOrder && !requestedTime) {
    return handleInfoCommand(session, plugin, query, { text: options.text, menu: options.menu })
  }

  const time = requestedTime || config.searchTime
  if (time !== 'a' && requestedOrder && requestedOrder !== 'mv') {
    return sendText(session, MESSAGES.sortTimeConflict)
  }
  let order = requestedOrder || config.searchOrder
  if (time !== 'a') order = 'mv'
  const limitValue = Number.parseInt(String(options.limit ?? ''), 10)
  const useMenu = menuUsable(plugin, options)
  if (wantsMenu(plugin, options) && !useMenu) logger.debug(MESSAGES.menuUnavailable)
  const menuLimit = config.menuMode.columns * config.menuMode.maxRows
  const limit = useMenu
    ? clamp(Number.isInteger(limitValue) && limitValue > 0 ? limitValue : menuLimit, 1, menuLimit)
    : clamp(Number.isInteger(limitValue) && limitValue > 0 ? limitValue : config.textMode.searchResultLimit, 1, 25)
  const showTags = options.noTags ? false : config.textMode.showTags
  const showLink = config.textMode.showLink
  const filterLabel = `${ORDER_LABELS[apiOrder(order, time)] || ORDER_LABELS[order] || order} · ${TIME_LABELS[time] || time}`
  const title = options._title || (query ? '搜索结果' : '浏览')
  const subtitle = options._subtitle ?? [query ? truncate(query, 50) : '', filterLabel].filter(Boolean).join(' · ')

  try {
    const first = query
      ? await plugin.api.search(query, { page: 1, order, time })
      : await plugin.api.browse({ page: 1, order, time })
    if (first.redirectId) return handleInfoCommand(session, plugin, first.redirectId)
    if (!first.items.length) {
      await sendText(session, MESSAGES.noResults)
      return
    }
    await runListing(session, plugin, {
      title,
      subtitle,
      initial: first,
      limit,
      showTags,
      showLink,
      useMenu,
      loadPage: (page) => query
        ? plugin.api.search(query, { page, order, time })
        : plugin.api.browse({ page, order, time }),
    })
  } catch (error) {
    logger.warn(`搜索失败：${getErrorMessage(error)}`)
    await sendText(session, `${MESSAGES.searchFailed}：${getErrorMessage(error)}`)
  }
}

async function handlePopularCommand(session, plugin) {
  return handleSearchCommand(session, plugin, [], { sort: 'view', time: 'today', _title: '今日热门' })
}

async function handleLatestCommand(session, plugin) {
  const config = plugin.config
  try {
    const first = await plugin.api.latest(1)
    if (!first.items.length) {
      await sendText(session, MESSAGES.noResults)
      return
    }
    const useMenu = menuUsable(plugin)
    if (wantsMenu(plugin) && !useMenu) logger.debug(MESSAGES.menuUnavailable)
    const limit = useMenu
      ? config.menuMode.columns * config.menuMode.maxRows
      : config.textMode.searchResultLimit
    await runListing(session, plugin, {
      title: '最新更新',
      subtitle: '最新发布',
      initial: first,
      limit,
      showTags: config.textMode.showTags,
      showLink: config.textMode.showLink,
      useMenu,
      loadPage: (page) => plugin.api.latest(page),
    })
  } catch (error) {
    logger.warn(`获取最新更新失败：${getErrorMessage(error)}`)
    await sendText(session, `${MESSAGES.latestFailed}：${getErrorMessage(error)}`)
  }
}

function albumListingItem(album) {
  return {
    id: album.id,
    title: album.name,
    authors: album.authors,
    category: '',
    tags: album.tags,
  }
}

async function sendAlbumDetail(session: any, plugin: any, album: any, options: any = {}): Promise<void> {
  let menuFailed = false
  if (menuUsable(plugin, options)) {
    try {
      await plugin.menu.sendDetailMenu(session, album, {
        prompt: options.prompt || `发送 jm.download ${album.id} 下载`,
      })
      return
    } catch (error) {
      logger.warn(`详情菜单渲染失败，已回退文字列表：${getErrorMessage(error)}`)
      menuFailed = true
    }
  }
  const text = formatAlbumInfo(plugin, album)
  const body = options.prompt ? `${text}\n\n${options.prompt}` : `${text}\n\n下载：jm.download ${album.id}`
  await sendText(session, menuFailed ? `${MESSAGES.menuFailed}\n\n${body}` : body)
}

async function handleInfoCommand(session: any, plugin: any, input: any, options: any = {}): Promise<void> {
  const parsed = parseAlbumInput(input)
  if (!parsed) return sendText(session, MESSAGES.invalidAlbumInput)
  try {
    const album = await plugin.downloads.resolveAlbum(parsed)
    plugin.listings.save(sessionScope(session), [albumListingItem(album)], 1)
    await sendAlbumDetail(session, plugin, album, { text: options.text, menu: options.menu })
  } catch (error) {
    logger.warn(`获取详情 JM${parsed.id} 失败：${getErrorMessage(error)}`)
    await sendText(session, `${MESSAGES.galleryInfoFailed(parsed.id)}：${getErrorMessage(error)}`)
  }
}

async function sendOutcomeImages(session, plugin, task, outcome) {
  const config = plugin.config
  const useForward = config.useForwardForDownload && FORWARD_SUPPORTED_PLATFORMS.includes(session.platform)
  const images = outcome.images
  const readImage = async (item) => {
    task.throwIfCancelled()
    const buffer = await fs.promises.readFile(item.path)
    task.throwIfCancelled()
    return buffer
  }

  if (useForward) {
    for (let i = 0; i < images.length; i += FORWARD_BATCH_SIZE) {
      task.throwIfCancelled()
      const batch = []
      for (const item of images.slice(i, i + FORWARD_BATCH_SIZE)) {
        const buffer = await readImage(item)
        batch.push(h('message', {}, [h.image(bufferToDataURI(buffer, 'image/jpeg'))]))
      }
      if (batch.length) {
        await session.send(h('message', { forward: true }, batch))
      }
      if (i + FORWARD_BATCH_SIZE < images.length) {
        await sleepAbortable(FORWARD_BATCH_DELAY_MS, task.signal)
      }
    }
  } else {
    for (let i = 0; i < images.length; i++) {
      task.throwIfCancelled()
      const buffer = await readImage(images[i])
      await session.send(h.image(bufferToDataURI(buffer, 'image/jpeg')))
      if (i + 1 < images.length) {
        await sleepAbortable(config.imageSendDelay * 1000, task.signal)
      }
    }
  }
}

function failedPageLines(outcome) {
  const indexes = outcome.failedIndexes || []
  if (!indexes.length) return []
  return [
    MESSAGES.failedPages(indexes.length, formatFailedPages(indexes)),
    MESSAGES.retryHint,
  ]
}

/**
 * @returns {Promise<boolean>} true when the local file must be kept because
 *   the adapter could not send it.
 */
async function deliverOutcome(session, plugin, task, outcome) {
  const config = plugin.config
  const password = task.options.password || ''
  const warning = failedPageLines(outcome)
  const label = task.album?.id ? `JM${task.album.id}` : outcome.filename

  if (outcome.type === 'img') {
    try {
      await sendOutcomeImages(session, plugin, task, outcome)
    } catch (error) {
      if (task.cancelled || error instanceof TaskCancelledError) throw error
      logger.warn(`发送图片失败，保留 ${outcome.partialDir}：${getErrorMessage(error)}`)
      await sendText(session, [MESSAGES.imageSendFailed, ...warning].join('\n')).catch(() => undefined)
      return true
    }
    await sendText(session, [`【下载完成】${label} · ${outcome.successCount}/${outcome.total} 张`, ...warning].join('\n'))
    return false
  }

  const lines = [`【下载完成】${label} · ${outcome.successCount}/${outcome.total} 页 · ${formatBytes(outcome.size)}`]
  if (password) lines.push(config.outputPassword ? `密码：${password}` : '已加密')
  lines.push(...warning)

  const mime = outcome.type === 'pdf' ? 'application/pdf' : 'application/zip'
  try {
    if (config.fileSendMethod === 'buffer') {
      const buffer = await fs.promises.readFile(outcome.path)
      task.throwIfCancelled()
      await session.send(h.file(buffer, mime, { title: outcome.filename }))
    } else {
      await session.send(h.file(pathToFileURL(outcome.path).href, { title: outcome.filename }))
    }
  } catch (error) {
    if (task.cancelled || error instanceof TaskCancelledError) throw error
    logger.warn(`发送文件 ${outcome.filename} 失败，保留 ${outcome.path}：${getErrorMessage(error)}`)
    await sendText(session, [MESSAGES.fileSendFailed, ...warning].join('\n')).catch(() => undefined)
    return true
  }
  task.throwIfCancelled()
  await sendText(session, lines.join('\n'))
  return false
}

async function handleDownloadCommand(session: any, plugin: any, input: any, rawOptions: any = {}, retryRecord: any = null): Promise<void> {
  const config = plugin.config
  const options = rawOptions || {}
  let target = retryRecord ? String(retryRecord.albumId) : String(input ?? '').trim()
  if (!target) return sendText(session, MESSAGES.invalidAlbumInput)

  if (!retryRecord && /^\d{1,2}$/.test(target)) {
    const picked = plugin.listings.pick(sessionScope(session), Number.parseInt(target, 10))
    if (picked && picked.id) target = picked.id
  }
  const parsed = parseAlbumInput(target)
  if (!parsed) return sendText(session, MESSAGES.invalidAlbumInput)
  if ([options.pdf, options.zip, options.image].filter(Boolean).length > 1) {
    return sendText(session, MESSAGES.multipleFormats)
  }
  const scope = sessionScope(session)
  const getBlockedMessage = (albumId: string): string => {
    if (plugin.tasks.get(scope, albumId)) return MESSAGES.downloadInProgress(albumId)
    if (retryRecord) return ''
    const remaining = plugin.tasks.getCooldown(scope, albumId)
    if (remaining > 0) return MESSAGES.downloadCooldown(albumId, Math.ceil(remaining / 1000))
    return ''
  }
  if (parsed.kind === 'album') {
    const blocked = getBlockedMessage(parsed.id)
    if (blocked) return sendText(session, blocked)
  }

  let album
  try {
    album = await plugin.downloads.resolveAlbum(parsed)
  } catch (error) {
    logger.warn(`获取作品 JM${parsed.id} 失败：${getErrorMessage(error)}`)
    await sendText(session, `${MESSAGES.galleryInfoFailed(parsed.id)}：${getErrorMessage(error)}`)
    return
  }
  const blockedBeforePlan = getBlockedMessage(album.id)
  if (blockedBeforePlan) return sendText(session, blockedBeforePlan)

  let chapterRange: { indexes?: number[]; error?: string } = {}
  if (retryRecord?.chapterIndexes?.length) {
    chapterRange = { indexes: [...retryRecord.chapterIndexes] }
  } else if (options.chapters) {
    chapterRange = parseChapterRange(options.chapters)
    if (chapterRange.error) return sendText(session, chapterRange.error)
  }

  let plan
  try {
    plan = await plugin.downloads.plan(album, { chapterIndexes: chapterRange.indexes })
  } catch (error) {
    logger.warn(`JM${album.id} 生成下载计划失败：${getErrorMessage(error)}`)
    await sendText(session, `无法获取页面：${getErrorMessage(error)}`)
    return
  }

  let indexes
  if (retryRecord) {
    indexes = retryRecord.indexes
  } else {
    const range = parseIndexRange(options.pages, plan.total)
    if (range.error) return sendText(session, range.error)
    indexes = range.indexes
  }
  if (indexes) {
    const valid = indexes.filter((value) => Number.isInteger(value) && value >= 1 && value <= plan.total)
    if (valid.length !== indexes.length) {
      logger.debug(`页码越界：请求 ${indexes.length} 页，有效 ${valid.length} 页`)
    }
    if (!valid.length) return sendText(session, `没有可下载的页面（共 ${plan.total} 页）。`)
    indexes = valid
  }
  const selectedCount = indexes ? indexes.length : plan.total
  if (config.maxPages > 0 && selectedCount > config.maxPages) {
    await sendText(session, MESSAGES.tooManyPages(selectedCount, config.maxPages))
    return
  }

  const format = options.pdf ? 'pdf' : options.zip ? 'zip' : options.image ? 'img' : config.defaultOutput
  const formatLabel = format === 'pdf' ? 'PDF' : format === 'zip' ? 'ZIP' : '逐张图片'
  let password = ''
  if (options.key !== undefined && options.key !== null && String(options.key).trim() !== '') {
    password = String(options.key).trim()
  } else if (!options.noPassword) {
    password = config.defaultPassword
  }
  let task
  let dir
  try {
    dir = await plugin.downloads.createTaskDir(album)
    const blocked = getBlockedMessage(album.id)
    if (blocked) {
      await removePath(dir)
      return sendText(session, blocked)
    }
    task = plugin.tasks.start(scope, album.id, format, dir)
    task.album = album
    task.plan = plan
    task.options = { format, password, indexes }
  } catch (error) {
    if (dir) await removePath(dir)
    logger.warn(`创建任务失败：${getErrorMessage(error)}`)
    await sendText(session, `无法开始下载：${getErrorMessage(error)}`)
    return
  }
  const action = retryRecord ? '开始重试' : '开始下载'
  logger.info(`${action}：JM${album.id} · ${selectedCount} 页 · ${formatLabel}`)
  await sendText(session, `${action} JM${album.id} · ${selectedCount} 页 · ${formatLabel}\n发送 jm.cancel 可取消`)

  let keepDirectory = false
  try {
    const outcome = await plugin.downloads.download(task)
    task.throwIfCancelled()

    const attempted = new Set(indexes || plan.pages.map((page) => page.index))
    const previous = plugin.tasks.takeFailed(scope, album.id)
    const chapterIndexes = chapterRange.indexes || null
    const sameSelection = previous
      && JSON.stringify(previous.chapterIndexes || null) === JSON.stringify(chapterIndexes)
    const pending = sameSelection
      ? previous.indexes.filter((index) => !attempted.has(index) && index >= 1 && index <= plan.total)
      : []
    const merged = sortedUnique([...pending, ...outcome.failedIndexes])
    plugin.tasks.setFailed(scope, album.id, merged, { chapterIndexes })

    if (outcome.successCount === 0) {
      await sendText(session, `${MESSAGES.allPagesFailed}（${outcome.successCount}/${outcome.total}）\n${MESSAGES.retryHint}`)
      return
    }
    keepDirectory = await deliverOutcome(session, plugin, task, outcome)
    plugin.tasks.startCooldown(scope, album.id, config.downloadCooldown * 1000)
  } catch (error) {
    if (task.cancelled || error instanceof TaskCancelledError) {
      logger.info(`取消下载：JM${album.id}`)
      await sendText(session, MESSAGES.cancelled).catch(() => undefined)
      return
    }
    logger.error(`JM${album.id} 失败：${getErrorMessage(error)}`)
    await sendText(session, `下载失败：${getErrorMessage(error)}`).catch(() => undefined)
  } finally {
    plugin.tasks.finish(task.key, task)
    if (!keepDirectory) await removePath(task.dir)
  }
}

async function handleCancelCommand(session, plugin) {
  const cancelled = plugin.tasks.cancelScope(sessionScope(session))
  if (!cancelled.length) {
    await sendText(session, MESSAGES.noActiveTask)
  }
}

async function handleRetryCommand(session, plugin) {
  const scope = sessionScope(session)
  const record = plugin.tasks.takeFailed(scope)
  if (!record) return sendText(session, MESSAGES.noFailedTask)
  if (!plugin.tasks.tryStartRetry(scope, record.albumId)) {
    return sendText(session, MESSAGES.downloadInProgress(record.albumId))
  }
  try {
    return await handleDownloadCommand(session, plugin, record.albumId, { image: true, noPassword: true }, record)
  } finally {
    plugin.tasks.finishRetry(scope, record.albumId)
  }
}

async function handleRandomCommand(session, plugin) {
  const config = plugin.config
  let lastId = null
  for (;;) {
    let album
    try {
      const list = await plugin.api.latest(1)
      if (!list.items.length) throw new Error('没有候选作品')
      let item = list.items[Math.floor(Math.random() * list.items.length)]
      if (lastId && String(item.id) === lastId && list.items.length > 1) {
        const others = list.items.filter((entry) => String(entry.id) !== lastId)
        item = others[Math.floor(Math.random() * others.length)]
      }
      lastId = String(item.id)
      album = await plugin.api.getAlbum(item.id)
    } catch (error) {
      logger.warn(`随机获取失败：${getErrorMessage(error)}`)
      await sendText(session, MESSAGES.randomFailed)
      return
    }
    await sendAlbumDetail(session, plugin, album, { prompt: MESSAGES.randomPrompt })
    const answer = await promptAnswer(session, config.promptTimeout * 1000)
    if (answer === undefined) return sendText(session, MESSAGES.promptTimeout)
    if (NO_INPUT.test(answer)) return
    if (YES_INPUT.test(answer)) {
      await session.execute(`jm.download ${album.id}`)
      return
    }
    if (REFRESH_INPUT.test(answer)) continue
    await sendText(session, MESSAGES.randomInvalid)
    return
  }
}

function extractGalleryLink(text) {
  const urls = String(text || '').match(/https?:\/\/[^\s<>"'，。；！？、）】》]+/gi) || []
  for (const candidate of urls) {
    const cleaned = candidate.replace(/[),.;!?，。；！？）]+$/u, '')
    try {
      const url = new URL(cleaned)
      if (!/(?:18comic|jmcomic)/i.test(url.hostname)) continue
      if (!GALLERY_PATH_RE.test(url.pathname)) continue
      return cleaned
    } catch {}
  }
  return null
}

function installLinkRecognition(ctx, plugin) {
  ctx.middleware(async (session, next) => {
    if (!plugin.config.enableLinkRecognition) return next()
    const content = session.stripped?.content ?? session.content ?? ''
    const stripped = String(session.stripped?.content ?? '').trimStart()
    const prefix = session.stripped?.prefix
    const commandText = typeof prefix === 'string' && stripped.startsWith(prefix)
      ? stripped.slice(prefix.length).trimStart()
      : stripped
    if (/^(?:jm(?:comic)?(?:[.\s]|$)|jm(?:搜索|下载|详情|热门|最新|随机|取消|重试))/.test(commandText)) {
      return next()
    }
    const link = extractGalleryLink(content)
    if (!link) return next()
    logger.debug('识别到 JM 链接，进入下载流程')
    return session.execute(`jm.download ${link}`)
  })
}

export {
  sessionScope,
  sendText,
  promptAnswer,
  runListing,
  formatListingMessage,
  formatAlbumInfo,
  handleSearchCommand,
  handlePopularCommand,
  handleLatestCommand,
  handleInfoCommand,
  handleDownloadCommand,
  handleCancelCommand,
  handleRetryCommand,
  handleRandomCommand,
  deliverOutcome,
  extractGalleryLink,
  installLinkRecognition,
  bufferToDataURI,
}
