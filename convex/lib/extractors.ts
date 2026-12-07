export interface DocumentExtractor {
  name: string
  matches: (mimeType: string, filename: string) => boolean
  extract: (blob: Blob) => Promise<string>
}

export class ExtractorRegistry {
  private readonly extractors: Array<DocumentExtractor> = []

  register(extractor: DocumentExtractor): this {
    this.extractors.push(extractor)
    return this
  }

  resolve(mimeType: string, filename: string): DocumentExtractor | undefined {
    return this.extractors.find((extractor) =>
      extractor.matches(mimeType, filename),
    )
  }

  async extract(
    blob: Blob,
    mimeType: string,
    filename: string,
  ): Promise<string> {
    const extractor = this.resolve(mimeType, filename)
    if (!extractor) {
      throw new Error(
        `Unsupported file type "${mimeType}". Supported: PDF, DOCX, TXT, Markdown, CSV, JSON, HTML.`,
      )
    }
    return await extractor.extract(blob)
  }
}

const pdfExtractor: DocumentExtractor = {
  name: 'pdf',
  matches: (mimeType, filename) =>
    mimeType === 'application/pdf' || /\.pdf$/i.test(filename),
  extract: async (blob) => {
    const { extractText: extractPdfText, getDocumentProxy } =
      await import('unpdf')
    const pdf = await getDocumentProxy(new Uint8Array(await blob.arrayBuffer()))
    const { text } = await extractPdfText(pdf, { mergePages: true })
    return text
  },
}

const docxExtractor: DocumentExtractor = {
  name: 'docx',
  matches: (mimeType, filename) =>
    mimeType ===
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    /\.docx$/i.test(filename),
  extract: async (blob) => {
    const mammoth = await import('mammoth')
    const result = await mammoth.extractRawText({
      buffer: Buffer.from(await blob.arrayBuffer()),
    })
    return result.value
  },
}

const htmlExtractor: DocumentExtractor = {
  name: 'html',
  matches: (mimeType, filename) =>
    mimeType === 'text/html' || /\.html?$/i.test(filename),
  extract: async (blob) => {
    const raw = await blob.text()
    return raw
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(
        /<\/(p|div|li|tr|h[1-6]|section|article|table|ul|ol)>|<br\s*\/?>/gi,
        '\n\n',
      )
      .replace(/<[^>]+>/g, ' ')
      .replace(/[ \t\f\v]+/g, ' ')
      .replace(/ ?\n ?/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  },
}

const TEXT_MIME_PREFIXES = ['text/']
const TEXT_MIME_TYPES = new Set([
  'application/json',
  'application/xml',
  'application/csv',
  'application/x-ndjson',
])

const plainTextExtractor: DocumentExtractor = {
  name: 'plain-text',
  matches: (mimeType, filename) =>
    TEXT_MIME_PREFIXES.some((prefix) => mimeType.startsWith(prefix)) ||
    TEXT_MIME_TYPES.has(mimeType) ||
    /\.(txt|md|markdown|csv|tsv|json|log|xml)$/i.test(filename),
  extract: async (blob) => await blob.text(),
}

export function createDefaultExtractorRegistry(): ExtractorRegistry {
  return new ExtractorRegistry()
    .register(pdfExtractor)
    .register(docxExtractor)
    .register(htmlExtractor)
    .register(plainTextExtractor)
}

export const defaultExtractorRegistry = createDefaultExtractorRegistry()
