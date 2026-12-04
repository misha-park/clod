/**
 * Spotting file paths in Claude's replies, so they can be clicked to show
 * the file in Finder. Kept free of Node and Electron so it can be tested.
 */

/** "src/app.ts:42" or "src/app.ts:42:7" → "src/app.ts"; also trims quotes. */
export function cleanPath(text: string): string {
  return text.trim().replace(/^['"`]|['"`]$/g, '').replace(/:\d+(?::\d+)?$/, '')
}

/**
 * Whether inline code (or a link's target) looks like a path rather than
 * code: absolute (/..., ~/...), relative (./x, a/b.txt), or a bare file name
 * with an extension (notes.md). Whether it exists is checked separately.
 */
export function looksLikePath(text: string): boolean {
  const p = cleanPath(text)
  if (!p || p.length > 1024 || /[\n<>|*?{}$;=]/.test(p)) return false
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(p)) return false // a URL
  if (/^(~\/|~$|\/|\.{1,2}\/)/.test(p)) return true
  if (/\s/.test(p) && !p.includes('/')) return false // words, not a file
  if (/^[\w@.+-][\w @.+()-]*(\/[\w @.+()-]+)+\/?$/.test(p)) return true
  return /^[\w@+-][\w @.+()-]*\.[a-z0-9]{1,10}$/i.test(p) && !/^\d+(\.\d+)+$/.test(p)
}

/** Resolve against the home folder and the tab's working folder. */
export function resolvePath(text: string, cwd: string, home: string): string {
  const expand = (p: string) => (p === '~' ? home : p.startsWith('~/') ? home + p.slice(1) : p)
  const p = expand(cleanPath(text))
  if (p.startsWith('/')) return p
  const base = expand(cwd || '~').replace(/\/+$/, '')
  return `${base}/${p.replace(/^\.\//, '')}`
}
