import { getErrorMessage } from './utils'
import { logger } from './logger'
import * as handlers from './handlers'
async function safe(session, label, fn) {
  try {
    await fn()
  } catch (error) {
    logger.error(`命令「${label}」执行失败：${getErrorMessage(error)}`)
    await handlers.sendText(session, `执行失败：${getErrorMessage(error)}`).catch(() => undefined)
  }
}

function registerCommands(ctx, service, ensureInitialized) {
  const jm = ctx.command('jm', 'JMComic（禁漫天堂）搜索与下载')
    .usage([
      '搜索后回复序号下载：F 下一页，B 上一页，N 退出。',
      '下载：-p PDF · -z ZIP · -i 图片 · -k 密码 · -r 页码 · --chapters 章节',
    ].join('\n'))

  jm.subcommand('.search [...query:string]', '搜索关键词、JM 编号或链接')
    .alias('jm搜索')
    .option('sort', '-s <value:string> 排序：view / latest / like / pictures')
    .option('time', '-t <value:string> 时间：all / today / week / month（非 all 时只支持 view 排序）')
    .option('limit', '-n <count:number> 每页条数（1-25）')
    .option('menu', '--menu 强制图片菜单')
    .option('text', '--text 强制文字列表')
    .option('noTags', '--no-tags 不显示标签')
    .action(async ({ session, options }, ...query) => {
      if (!session) return
      if (!ensureInitialized(session)) return
      return safe(session, '搜索', () => handlers.handleSearchCommand(session, service, query, options || {}))
    })

  jm.subcommand('.download <input:string>', '按编号、链接或列表序号下载')
    .alias('jm下载')
    .option('pdf', '-p PDF')
    .option('zip', '-z ZIP')
    .option('image', '-i 逐张图片')
    .option('key', '-k <password:string> PDF / ZIP 密码')
    .option('noPassword', '--no-password 忽略默认密码')
    .option('pages', '-r <pages:string> 页码，如 1-20,25')
    .option('chapters', '--chapters <chapters:string> 章节，如 1-3,5')
    .action(async ({ session, options }, input) => {
      if (!session) return
      if (!ensureInitialized(session)) return
      if (!input) return handlers.sendText(session, '请提供编号、链接或列表序号。')
      return safe(session, '下载', () => handlers.handleDownloadCommand(session, service, input, options || {}))
    })

  jm.subcommand('.info <input:string>', '查看详情')
    .alias('jm详情')
    .option('menu', '--menu 强制图片菜单')
    .option('text', '--text 强制文字列表')
    .action(async ({ session, options }, input) => {
      if (!session) return
      if (!ensureInitialized(session)) return
      if (!input) return handlers.sendText(session, '请提供编号或链接。')
      return safe(session, '详情', () => handlers.handleInfoCommand(session, service, input, options || {}))
    })

  jm.subcommand('.popular', '今日热门')
    .alias('jm热门')
    .action(async ({ session }) => {
      if (!session) return
      if (!ensureInitialized(session)) return
      return safe(session, '热门', () => handlers.handlePopularCommand(session, service))
    })

  jm.subcommand('.latest', '最新更新')
    .alias('jm最新')
    .action(async ({ session }) => {
      if (!session) return
      if (!ensureInitialized(session)) return
      return safe(session, '最新', () => handlers.handleLatestCommand(session, service))
    })

  jm.subcommand('.random', '随机推荐')
    .alias('jm随机')
    .action(async ({ session }) => {
      if (!session) return
      if (!ensureInitialized(session)) return
      return safe(session, '随机', () => handlers.handleRandomCommand(session, service))
    })

  jm.subcommand('.cancel', '取消下载')
    .alias('jm取消')
    .action(async ({ session }) => {
      if (!session) return
      if (!ensureInitialized(session)) return
      return safe(session, '取消', () => handlers.handleCancelCommand(session, service))
    })

  jm.subcommand('.retry', '重试失败页')
    .alias('jm重试')
    .action(async ({ session }) => {
      if (!session) return
      if (!ensureInitialized(session)) return
      return safe(session, '重试', () => handlers.handleRetryCommand(session, service))
    })

  return jm
}

export { registerCommands }
