import { defaultChunker } from '@convex-dev/rag'

// Hard ceiling per chunk. defaultChunker only splits on line breaks, so text
// without them (minified JSON, one-line files) can produce chunks of ~10K chars.
const MAX_CHUNK_CHARS = 1500

function stripControlChars(text: string): string {
  let out = ''
  for (const ch of text) {
    const code = ch.charCodeAt(0)
    if (
      code === 0x7f ||
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)
    ) {
      continue
    }
    out += ch
  }
  return out
}

// Removes text people can't see but the AI reads: HTML comments, zero-width and
// bidi-control characters, and other control characters (newlines and tabs stay).
function sanitize(text: string): string {
  return stripControlChars(
    text
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, ''),
  )
}

export function chunkText(text: string): Array<string> {
  const out: Array<string> = []
  for (const chunk of defaultChunker(sanitize(text))) {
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
