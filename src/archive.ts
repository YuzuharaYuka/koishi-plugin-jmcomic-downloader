import * as fs from 'fs'
import { fileSize, removePath, getErrorMessage, abortError } from './utils'
function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : abortError(signal)
}

async function createPdf(pages: any[], outPath: string, options: any = {}): Promise<{ pages: number; size: number }> {
  if (!pages.length) throw new Error('没有可写入 PDF 的页面')
  const { default: PDFDocument } = await import('pdfkit')
  const docOptions: any = { autoFirstPage: false }
  if (options.password) {
    docOptions.userPassword = options.password
    docOptions.ownerPassword = options.password
  }
  const doc = new PDFDocument(docOptions)
  const output = fs.createWriteStream(outPath)
  const finished = new Promise((resolve, reject) => {
    output.on('finish', resolve)
    output.on('error', reject)
    doc.on('error', reject)
  })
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
    await finished
    assertNotAborted(options.signal)
    return { pages: pages.length, size: await fileSize(outPath) }
  } catch (error) {
    try { doc.end() } catch {}
    output.destroy()
    await removePath(outPath)
    if (options.signal?.aborted) throw options.signal.reason instanceof Error ? options.signal.reason : error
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
  const archiver = await loadArchiver()
  const format = options.password ? 'zip-encrypted' : 'zip'
  const archiveOptions: any = { zlib: { level: 0 } }
  if (options.password) {
    archiveOptions.encryptionMethod = 'aes256'
    archiveOptions.password = options.password
  }

  const zip = archiver(format, archiveOptions)
  const output = fs.createWriteStream(outPath)
  const finished = new Promise((resolve, reject) => {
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
    await zip.finalize()
    await finished
    assertNotAborted(options.signal)
    return { pages: pages.length, size: await fileSize(outPath) }
  } catch (error) {
    try { zip.abort?.() } catch {}
    output.destroy()
    await finished.catch(() => undefined)
    await removePath(outPath)
    if (options.signal?.aborted) throw options.signal.reason instanceof Error ? options.signal.reason : error
    throw new Error(`ZIP 生成失败：${getErrorMessage(error)}`)
  }
}

export { createPdf, createZip }
