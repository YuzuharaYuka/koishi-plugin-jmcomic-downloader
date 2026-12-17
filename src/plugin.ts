import { PLUGIN_NAME, PLUGIN_VERSION, MESSAGES } from './constants'
import { normalizeConfig } from './config'
import { setLoggerLevel, logger } from './logger'
import { JmApiClient } from './api'
import { DownloadManager } from './download'
import { TaskStore, ListingStore } from './stores'
import { registerCommands } from './commands'
import { installLinkRecognition, sendText } from './handlers'
import { MenuService } from './menu'
import { getErrorMessage } from './utils'
import type { Context, Session } from 'koishi'
import type { Config as JmConfig } from './types'
const usage = `
JMComic（禁漫天堂）搜索与下载。

| 指令 | 别名 | 说明 |
| :--- | :--- | :--- |
| \`jm.search <关键词>\` | \`jm搜索\` | \`-s\` 排序、\`-t\` 时间、\`-n\` 条数 |
| \`jm.download <编号/链接/序号>\` | \`jm下载\` | \`-p\` PDF、\`-z\` ZIP、\`-i\` 图片、\`-k\` 密码、\`-r\` 页码 |
| \`jm.info <编号/链接>\` | \`jm详情\` | 查看详情 |
| \`jm.popular\` | \`jm热门\` | 今日热门 |
| \`jm.latest\` | \`jm最新\` | 最新更新 |
| \`jm.random\` | \`jm随机\` | 随机推荐 |
| \`jm.cancel\` | \`jm取消\` | 取消下载 |
| \`jm.retry\` | \`jm重试\` | 重试失败页 |

内容涉及成人向漫画，请在合理范围内使用。
`

class JmcomicService {
  ctx: Context
  config: JmConfig
  api: JmApiClient
  downloads: DownloadManager
  menu: MenuService
  tasks: TaskStore
  listings: ListingStore
  initialized: boolean
  initError: Error | null

  constructor(ctx: Context, config: JmConfig) {
    this.ctx = ctx
    this.config = config
    this.api = new JmApiClient(ctx, config)
    this.downloads = new DownloadManager(ctx, config, this.api)
    this.menu = new MenuService(this.api, config)
    this.tasks = new TaskStore()
    this.listings = new ListingStore(10 * 60 * 1000)
    this.initialized = false
    this.initError = null
  }

  async initialize(): Promise<void> {
    try {
      await this.downloads.initialize()
    } catch (error) {
      this.initError = error
      logger.error(`初始化失败：${getErrorMessage(error)}`)
    }
    this.initialized = true
    if (this.config.searchMode === 'menu' && !this.menu.available()) {
      logger.warn(MESSAGES.menuUnavailable)
    }
    // Preload domain list and /setting in the background; never block startup.
    this.api.warmup().catch((error) => {
      logger.debug(`API 预热失败：${getErrorMessage(error)}`)
    })
  }

  dispose(): void {
    this.tasks.clear()
    this.listings.clear()
    this.menu.dispose()
    this.api.dispose()
  }
}

function apply(ctx: Context, rawConfig: any): void {
  const config = normalizeConfig(rawConfig)
  setLoggerLevel(config.logLevel)
  const service = new JmcomicService(ctx, config)

  const ensureInitialized = (session: Session): boolean => {
    if (!service.initialized) {
      void sendText(session, MESSAGES.initializing).catch(() => undefined)
      return false
    }
    if (service.initError) {
      void sendText(session, MESSAGES.initializationFailed).catch(() => undefined)
      return false
    }
    return true
  }

  registerCommands(ctx, service, ensureInitialized)
  installLinkRecognition(ctx, service)

  ctx.on('ready', async () => {
    await service.initialize()
    logger.info(`已就绪`)
  })

  ctx.on('dispose', () => {
    service.dispose()
    logger.debug('已释放资源')
  })
}

export { usage, apply, JmcomicService }
export const name = PLUGIN_NAME
export const version = PLUGIN_VERSION
export const inject = { required: ['http'] }
