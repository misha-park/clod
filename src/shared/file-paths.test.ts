import { describe, expect, it } from 'vitest'
import { cleanPath, looksLikePath, resolvePath } from './file-paths'

describe('looksLikePath', () => {
  it('accepts paths', () => {
    for (const p of ['/Users/me/Documents/clod-scratch/', '~/Downloads/a.pdf', './x', '../y/z.ts', 'src/main/index.ts:42',
      'neuroscience_cv.docx', 'docs/My Notes.md', 'README.md']) expect(looksLikePath(p), p).toBe(true)
  })
  it('rejects code and prose', () => {
    for (const p of ['npm run dev', 'const x = 1', 'https://example.com/a', '[Month Year]', '3.6.4', 'foo()', 'a | b', 'true', 'useState'])
      expect(looksLikePath(p), p).toBe(false)
  })
})

describe('resolvePath', () => {
  it('expands home and joins relative paths to the working folder', () => {
    expect(resolvePath('~/a.txt', '/w', '/Users/me')).toBe('/Users/me/a.txt')
    expect(resolvePath('./b/c.ts:3', '~/proj/', '/Users/me')).toBe('/Users/me/proj/b/c.ts')
    expect(resolvePath('/abs/d', '/w', '/h')).toBe('/abs/d')
    expect(cleanPath('"x.md"')).toBe('x.md')
  })
})
