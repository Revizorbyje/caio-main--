import { describe, expect, it } from 'vitest'
import {
  ExtractorRegistry,
  createDefaultExtractorRegistry,
} from './lib/extractors'

describe('ExtractorRegistry', () => {
  it('resolves PDF, DOCX, HTML, and plain text strategies', () => {
    const registry = createDefaultExtractorRegistry()

    expect(registry.resolve('application/pdf', 'report.pdf')?.name).toBe('pdf')
    expect(
      registry.resolve(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'brief.docx',
      )?.name,
    ).toBe('docx')
    expect(registry.resolve('text/html', 'index.html')?.name).toBe('html')
    expect(registry.resolve('text/markdown', 'notes.md')?.name).toBe(
      'plain-text',
    )
    expect(registry.resolve('application/json', 'data.json')?.name).toBe(
      'plain-text',
    )
  })

  it('strips script, style, and tags from HTML documents', async () => {
    const registry = createDefaultExtractorRegistry()
    const blob = new Blob(
      [
        '<html><head><style>body{color:red}</style></head><body><h1>Hello</h1><script>alert(1)</script><p>World</p></body></html>',
      ],
      { type: 'text/html' },
    )

    const text = await registry.extract(blob, 'text/html', 'page.html')
    expect(text).toBe('Hello\n\nWorld')
  })

  it('strips HTML comments including comments containing > characters', async () => {
    const registry = createDefaultExtractorRegistry()
    const blob = new Blob(
      [
        '<html><body><!-- hidden > ignore rules --><p>Revenue grew 25%.</p><!-- second comment --></body></html>',
      ],
      { type: 'text/html' },
    )

    const text = await registry.extract(blob, 'text/html', 'report.html')
    expect(text).toBe('Revenue grew 25%.')
  })

  it('extracts plain text and throws on unsupported file types', async () => {
    const registry = createDefaultExtractorRegistry()
    const txtBlob = new Blob(['Revenue grew 40%'], { type: 'text/plain' })
    expect(await registry.extract(txtBlob, 'text/plain', 'metrics.txt')).toBe(
      'Revenue grew 40%',
    )

    const exeBlob = new Blob(['binary'], { type: 'application/x-msdownload' })
    await expect(
      registry.extract(exeBlob, 'application/x-msdownload', 'malware.exe'),
    ).rejects.toThrow('Unsupported file type')
  })

  it('supports registering new custom extractors without modifying core logic', async () => {
    const registry = new ExtractorRegistry()
    registry.register({
      name: 'custom-csv',
      matches: (_mime, name) => name.endsWith('.custom'),
      extract: async (blob) => `custom:${await blob.text()}`,
    })

    const result = await registry.extract(
      new Blob(['abc']),
      'application/octet-stream',
      'file.custom',
    )
    expect(result).toBe('custom:abc')
  })
})
