export type OutputFormat = 'pdf' | 'zip' | 'img'
export type SearchMode = 'menu' | 'text'
export type SortCode = 'mv' | 'mr' | 'tf' | 'mp'
export type TimeCode = 'a' | 't' | 'w' | 'm'
export type LogLevel = 'silent' | 'error' | 'warn' | 'info' | 'debug'

export interface MenuModeConfig {
  columns: number
  maxRows: number
}

export interface TextModeConfig {
  searchResultLimit: number
  showTags: boolean
  showLink: boolean
}

export interface ImageCompressionConfig {
  quality: number
  maxEdge: number
}

export interface AntiGzipConfig {
  enabled: boolean
}

export interface Config {
  defaultOutput: OutputFormat
  searchMode: SearchMode
  enableLinkRecognition: boolean
  defaultPassword: string
  searchOrder: SortCode
  searchTime: TimeCode
  menuMode: MenuModeConfig
  textMode: TextModeConfig
  promptTimeout: number
  downloadConcurrency: number
  downloadTimeout: number
  downloadRetries: number
  retryDelay: number
  maxPages: number
  downloadCooldown: number
  requestInterval: number
  imageCompression: ImageCompressionConfig
  antiGzip: AntiGzipConfig
  imageSendDelay: number
  useForwardForDownload: boolean
  downloadPath: string
  fileSendMethod: 'file' | 'buffer'
  prependIdToFile: boolean
  outputPassword: boolean
  cacheMaxAge: number
  apiServers: string[]
  imageHost: string
  logLevel: LogLevel
}

export interface SearchItem {
  id: string
  title: string
  authors: string[]
  category: string
  tags: string[]
  cover: string
  updatedAt: number
}

export interface SeriesItem {
  id: string
  name: string
  sort: number
}

export interface Album {
  id: string
  name: string
  authors: string[]
  tags: string[]
  works: string[]
  actors: string[]
  description: string
  totalPhotos: number
  views: number
  likes: number
  commentCount: number
  series: SeriesItem[]
  seriesId: string
  addedAt: string
}

export interface Chapter {
  id: string
  name: string
  images: string[]
  series: SeriesItem[]
  seriesId: string
  tags: string
}

export interface SearchResult {
  items: SearchItem[]
  total: number | null
  redirectId: string | null
}

export interface PageEntry {
  index: number
  chapterId: string
  chapterName: string
  chapterIndex: number
  imageIndex: number
  filename: string
}

export interface ChapterPlanEntry {
  id: string
  name: string
  index: number
  sort: number
  imageCount: number
}

export interface DownloadPlan {
  album: Album
  chapters: ChapterPlanEntry[]
  pages: PageEntry[]
  total: number
  scrambleId: number
  /** 每个有图片的选中章节各自的 scramble_id，按章节 ID 索引 */
  scrambleIds: Record<string, number>
}

export interface DownloadOptions {
  format: OutputFormat
  password: string
  indexes?: number[]
}

export interface ProcessedFile {
  index: number
  path: string
  extension: string
  width: number
  height: number
  size: number
}

export interface DownloadOutcome {
  type: OutputFormat
  filename: string
  failedIndexes: number[]
  total: number
  successCount: number
  elapsedMs: number
  path?: string
  size?: number
  isTemporary?: boolean
  images?: ProcessedFile[]
  partialDir?: string
}

export interface FailedRecord {
  albumId: string
  indexes: number[]
  chapterIndexes: number[] | null
  at: number
}

export interface ListingEntry {
  items: SearchItem[]
  page: number
  updatedAt: number
}
