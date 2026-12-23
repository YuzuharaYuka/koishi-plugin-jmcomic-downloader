import * as fs from 'fs'
import { fileSize, removePath, getErrorMessage, abortError } from './utils'
function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : abortError(signal)
}

function waitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function waitSettled(promise: Promise<unknown>, timeoutMs = 1000): Promise<void> {
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    promise.then(finish, finish)
  })
}

async function createPdf(pages: any[], outPath: string, options: any = {}): Promise<{ pages: number; size: number }> {
  if (!pages.length) throw new Error('没有可写入 PDF 的页面')
  assertNotAborted(options.signal)
  const { default: PDFDocument } = await import('pdfkit')
  assertNotAborted(options.signal)
  const docOptions: any = { autoFirstPage: false }
  if (options.password) {
    docOptions.userPassword = options.password
    docOptions.ownerPassword = options.password
  }
  const doc = new PDFDocument(docOptions)
  const output = fs.createWriteStream(outPath)
  const finished = new Promise<void>((resolve, reject) => {
    output.on('finish', resolve)
    output.on('close', resolve)
    output.on('error', reject)
    doc.on('error', reject)
  })
  // 保持已挂的 catch，避免后续销毁触发 unhandledRejection。
  finished.catch(() => undefined)

  try {
    doc.pipe(output)
    for (let i = 0; i < pages.length; i++) {
      assertNotAborted(options.signal)
      const page = pages[i]
      const buffer = await fs.promises.readFile(page.path)
      assertNotAborted(options.signal)
      const width = page.width > 0 ? page.width : 595
      const height = page.height > 0 ? page.height : 842
      doc.addPage({ size: [width, height], margin: 0 })
      doc.image(buffer, 0, 0, { width, height })
      options.onProgress?.(i + 1, pages.length)
    }
    assertNotAborted(options.signal)
    doc.end()
    await waitWithAbort(finished, options.signal)
    assertNotAborted(options.signal)
    return { pages: pages.length, size: await fileSize(outPath) }
  } catch (error) {
    const aborted = Boolean(options.signal?.aborted)
    if (aborted) {
      try { doc.destroy?.() } catch {}
    } else {
      try { doc.end() } catch {}
    }
    try { output.destroy() } catch {}
    await waitSettled(finished)
    await removePath(outPath)
    if (aborted) throw abortError(options.signal)
    throw new Error(`PDF 生成失败：${getErrorMessage(error)}`)
  }
}

let archiverPromise: Promise<any> | null = null
async function loadArchiver(): Promise<any> {
  if (!archiverPromise) {
    archiverPromise = (async () => {
      const archiverModule = await import('archiver')
      const encryptedModule = await import('archiver-zip-encrypted')
      const archiver = archiverModule.default || archiverModule
      const encrypted = encryptedModule.default || encryptedModule
      if (!archiver.isRegisteredFormat('zip-encrypted')) {
        archiver.registerFormat('zip-encrypted', encrypted)
      }
      return archiver
    })().catch((error) => {
      archiverPromise = null
      throw error
    })
  }
  return archiverPromise
}

async function createZip(pages: any[], outPath: string, options: any = {}): Promise<{ pages: number; size: number }> {
  if (!pages.length) throw new Error('没有可写入 ZIP 的页面')
  assertNotAborted(options.signal)
  const archiver = await loadArchiver()
  assertNotAborted(options.signal)
  const format = options.password ? 'zip-encrypted' : 'zip'
  const archiveOptions: any = { zlib: { level: 0 } }
  if (options.password) {
    archiveOptions.encryptionMethod = 'aes256'
    archiveOptions.password = options.password
  }

  const zip = archiver(format, archiveOptions)
  const output = fs.createWriteStream(outPath)
  const finished = new Promise<void>((resolve, reject) => {
    output.on('close', resolve)
    output.on('error', reject)
    zip.on('error', reject)
  })
  finished.catch(() => undefined)
  zip.pipe(output)

  try {
    const width = Math.max(3, String(pages[pages.length - 1].index).length)
    for (let i = 0; i < pages.length; i++) {
      assertNotAborted(options.signal)
      const page = pages[i]
      const name = `${String(page.index).padStart(width, '0')}.${page.extension}`
      zip.file(page.path, { name })
      options.onProgress?.(i + 1, pages.length)
    }
    assertNotAborted(options.signal)
    const finalizePromise = Promise.resolve(zip.finalize())
    finalizePromise.catch(() => undefined)
    await waitWithAbort(finalizePromise, options.signal)
    await waitWithAbort(finished, options.signal)
    assertNotAborted(options.signal)
    return { pages: pages.length, size: await fileSize(outPath) }
  } catch (error) {
    const aborted = Boolean(options.signal?.aborted)
    try { zip.abort?.() } catch {}
    try { output.destroy() } catch {}
    await waitSettled(finished)
    await removePath(outPath)
    if (aborted) throw abortError(options.signal)
    throw new Error(`ZIP 生成失败：${getErrorMessage(error)}`)
  }
}

export { createPdf, createZip }
