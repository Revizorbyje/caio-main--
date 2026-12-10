import { defaultChunker } from '@convex-dev/rag'

const MAX_CHUNK_CHARS = 1500

export function chunkText(text: string): Array<string> {
  const out: Array<string> = []
  for (const chunk of defaultChunker(text)) {
    let rest = chunk
    while (rest.length > MAX_CHUNK_CHARS) {
      let cut = rest.lastIndexOf(' ', MAX_CHUNK_CHARS)
      if (cut < MAX_CHUNK_CHARS / 2) cut = MAX_CHUNK_CHARS // no good space: hard cut
      out.push(rest.slice(0, cut).trim())
      rest = rest.slice(cut).trim()
    }
    if (rest) out.push(rest)
  }
  return out
}