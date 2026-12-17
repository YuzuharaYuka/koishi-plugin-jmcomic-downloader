import { Logger } from 'koishi'
import { PLUGIN_NAME } from './constants'
import type { LogLevel } from './types'

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
}

const nativeLogger = new Logger(PLUGIN_NAME)
let currentLevel: LogLevel = 'info'

function write(level: Exclude<LogLevel, 'silent'>, format: any, ...params: any[]): void {
  if (LEVEL_WEIGHT[level] > LEVEL_WEIGHT[currentLevel]) return
  nativeLogger[level](format, ...params)
}

const logger: Pick<Logger, 'error' | 'warn' | 'info' | 'debug'> = {
  error: (format, ...params) => write('error', format, ...params),
  warn: (format, ...params) => write('warn', format, ...params),
  info: (format, ...params) => write('info', format, ...params),
  debug: (format, ...params) => write('debug', format, ...params),
}

function setLoggerLevel(level: LogLevel): void {
  currentLevel = level
  // The wrapper owns per-level filtering; the native logger is only kept open
  // wide enough for the levels that can actually be emitted.
  nativeLogger.level = level === 'silent'
    ? Logger.SILENT
    : level === 'debug' ? Logger.DEBUG : Logger.INFO
}

export { LEVEL_WEIGHT, logger, setLoggerLevel }
