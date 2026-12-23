const PLUGIN_NAME = 'jmcomic-downloader'
const PLUGIN_VERSION = '1.0.3'
const USER_AGENT = 'Mozilla/5.0 (Linux; Android 9; V1938CT Build/PQ3A.190705.11211812; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/91.0.4472.114 Safari/537.36'
const WEB_HOST = '18comic.vip'

// JMComic mobile API protocol constants. These are public protocol values used by
// the app and by the open-source JMComic-Crawler-Python / JMComic-Web clients.
const APP_VERSION = '3.2.0'
const APP_TOKEN_SECRET = '185Hcomic3PAPP7R'
const APP_CONTENT_SECRET = '18comicAPPContent'
const APP_DATA_SECRET = '185Hcomic3PAPP7R'
const DOMAIN_SERVER_SECRET = 'diosfjckwpqpdfjkvnqQjsik'

const DOMAIN_SERVER_URLS = [
  'https://rup4a04-c01.tos-ap-southeast-1.bytepluses.com/newsvr-2025.txt',
  'https://rup4a04-c02.tos-cn-hongkong.bytepluses.com/newsvr-2025.txt',
]

// Fallbacks are only used when the signed domain bootstrap is unavailable.
const DEFAULT_API_SERVERS = [
  'www.cdnutc.club',
  'www.cdnutc.cc',
  'www.cdngwc.net',
  'www.cdngwc.club',
]
const DEFAULT_IMAGE_HOSTS = [
  'https://cdn-msp.jmapiproxy1.cc',
  'https://cdn-msp.jmapiproxy2.cc',
  'https://cdn-msp2.jmapiproxy2.cc',
  'https://cdn-msp3.jmapiproxy2.cc',
  'https://cdn-msp.jmapinodeudzn.net',
  'https://cdn-msp3.jmapinodeudzn.net',
]

const SERVER_BOOTSTRAP_TTL_MS = 6 * 60 * 60 * 1000
const SERVER_FAILURE_TTL_MS = 30 * 60 * 1000
const REQUEST_TIMEOUT_MS = 20_000
const REQUEST_MAX_SERVERS = 4
const MAX_IMAGE_BYTES = 128 * 1024 * 1024
const SCRAMBLE_DEFAULT = 220980
const SCRAMBLE_THRESHOLDS = {
  FIRST: 220980,
  SECOND: 268850,
  THIRD: 421926,
}

const DEFAULT_OUTPUT = 'pdf'
const DEFAULT_SEARCH_LIMIT = 9
const DEFAULT_MENU_COLUMNS = 3
const DEFAULT_MENU_ROWS = 3
const DEFAULT_PROMPT_TIMEOUT = 60
const DEFAULT_CONCURRENCY = 10
const DEFAULT_TIMEOUT_SECONDS = 60
const DEFAULT_DOWNLOAD_RETRIES = 2
const DEFAULT_RETRY_DELAY_SECONDS = 2
const DEFAULT_REQUEST_INTERVAL_MS = 200
const DEFAULT_MAX_PAGES = 300
const DEFAULT_DOWNLOAD_COOLDOWN_SECONDS = 60
const DEFAULT_JPEG_QUALITY = 85
const DEFAULT_MAX_EDGE = 2000
const DEFAULT_IMAGE_SEND_DELAY = 1
const DEFAULT_FILE_SEND_METHOD = 'file'
const DEFAULT_DOWNLOAD_PATH = './data/temp/jmcomic-downloader'
const DEFAULT_CACHE_MINUTES = 10
const DEFAULT_SHOW_TAGS = true
const DEFAULT_SHOW_LINK = true
const DEFAULT_USE_FORWARD = true
const DEFAULT_PREPEND_ID = true

const ORDER_ALIASES = {
  view: 'mv',
  views: 'mv',
  mv: 'mv',
  latest: 'mr',
  newest: 'mr',
  mr: 'mr',
  like: 'tf',
  likes: 'tf',
  tf: 'tf',
  pictures: 'mp',
  pages: 'mp',
  mp: 'mp',
}
const ORDER_LABELS = { mv: '观看量', mr: '最新发布', tf: '点赞量', mp: '图片数' }
const TIME_ALIASES = { all: 'a', today: 't', day: 't', week: 'w', month: 'm' }
const TIME_LABELS = { a: '全部时间', t: '今日', w: '本周', m: '本月' }

const FORWARD_SUPPORTED_PLATFORMS = ['qq', 'onebot']
const FORWARD_BATCH_SIZE = 20
const FORWARD_BATCH_DELAY_MS = 600
const FAILED_RECORD_TTL_MS = 30 * 60 * 1000
const MAX_RANGE_INDEX = 5000

const MESSAGES = {
  initializing: '正在初始化，请稍候…',
  initializationFailed: '初始化失败，请检查配置和日志。',
  invalidAlbumInput: '编号或链接无效。',
  invalidSort: '排序无效，可用：view / latest / like / pictures。',
  invalidTime: '时间无效，可用：all / today / week / month。',
  missingSearchInput: '请提供关键词、JM 编号或链接。',
  noResults: '没有找到结果。',
  searchFailed: '搜索失败',
  latestFailed: '获取最新更新失败',
  loadMoreFailed: '加载更多失败，请回复 F 重试。',
  noMoreResults: '没有更多结果。',
  alreadyFirstPage: '已是第一页。',
  promptTimeout: '等待超时，已退出。',
  invalidSelection: '无效选择，请回复序号或 F / B / N。',
  invalidInputCancelled: '连续无效输入，已退出。',
  galleryInfoFailed: (id) => `获取作品 JM${id} 失败`,
  allPagesFailed: '没有下载到页面',
  retryHint: '发送 jm.retry 重试失败页',
  cancelled: '已取消下载。',
  noActiveTask: '没有进行中的下载。',
  noFailedTask: '没有可重试的失败页。',
  noPages: '没有可下载的页面。',
  downloadInProgress: (id) => `JM${id} 正在下载中，请稍候。`,
  downloadCooldown: (id, seconds) => `JM${id} 刚刚已下载，请 ${seconds} 秒后再试。`,
  tooManyPages: (count, max) => `本次需要 ${count} 页，超过上限 ${max} 页。\n请用 -r 或 --chapters 缩小范围。`,
  failedPages: (count, pages) => `失败 ${count} 页：${pages}`,
  fileSendFailed: '文件发送失败，临时文件已保留，请联系管理员查看日志。',
  imageSendFailed: '部分图片发送失败，临时文件已保留，请联系管理员查看日志。',
  menuUnavailable: '图片菜单不可用，将使用文字列表。',
  menuFailed: '图片菜单生成失败，已改用文字列表。',
  randomPrompt: 'Y 下载 · F 换一个 · N 退出',
  randomFailed: '随机获取失败，请重试。',
  randomInvalid: '无效输入，已退出。',
  sortTimeConflict: '时间筛选只支持按观看量排序，请去掉 -s 或改用 -s view。',
  multipleFormats: '一次只能选择一种输出格式：-p PDF、-z ZIP、-i 图片。',
}

export {
  PLUGIN_NAME,
  PLUGIN_VERSION,
  USER_AGENT,
  WEB_HOST,
  APP_VERSION,
  APP_TOKEN_SECRET,
  APP_CONTENT_SECRET,
  APP_DATA_SECRET,
  DOMAIN_SERVER_SECRET,
  DOMAIN_SERVER_URLS,
  DEFAULT_API_SERVERS,
  DEFAULT_IMAGE_HOSTS,
  SERVER_BOOTSTRAP_TTL_MS,
  SERVER_FAILURE_TTL_MS,
  REQUEST_TIMEOUT_MS,
  REQUEST_MAX_SERVERS,
  MAX_IMAGE_BYTES,
  SCRAMBLE_DEFAULT,
  SCRAMBLE_THRESHOLDS,
  DEFAULT_OUTPUT,
  DEFAULT_SEARCH_LIMIT,
  DEFAULT_MENU_COLUMNS,
  DEFAULT_MENU_ROWS,
  DEFAULT_PROMPT_TIMEOUT,
  DEFAULT_CONCURRENCY,
  DEFAULT_TIMEOUT_SECONDS,
  DEFAULT_DOWNLOAD_RETRIES,
  DEFAULT_RETRY_DELAY_SECONDS,
  DEFAULT_REQUEST_INTERVAL_MS,
  DEFAULT_MAX_PAGES,
  DEFAULT_DOWNLOAD_COOLDOWN_SECONDS,
  DEFAULT_JPEG_QUALITY,
  DEFAULT_MAX_EDGE,
  DEFAULT_IMAGE_SEND_DELAY,
  DEFAULT_FILE_SEND_METHOD,
  DEFAULT_DOWNLOAD_PATH,
  DEFAULT_CACHE_MINUTES,
  DEFAULT_SHOW_TAGS,
  DEFAULT_SHOW_LINK,
  DEFAULT_USE_FORWARD,
  DEFAULT_PREPEND_ID,
  ORDER_ALIASES,
  ORDER_LABELS,
  TIME_ALIASES,
  TIME_LABELS,
  FORWARD_SUPPORTED_PLATFORMS,
  FORWARD_BATCH_SIZE,
  FORWARD_BATCH_DELAY_MS,
  FAILED_RECORD_TTL_MS,
  MAX_RANGE_INDEX,
  MESSAGES,
}
