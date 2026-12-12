/**
 * Signatures of WAF/rate-limit/error pages that must never be handed to the
 * LLM or cached as "no results". Retailers serve these with HTTP 200 or 4xx/5xx
 * bodies that are still long enough to look like a real page.
 *
 * Dependency-free on purpose: the URL verification script bundles this module
 * with esbuild so its `blocked` verdict uses exactly the app's signature table.
 */
export const BLOCKED_PAGE_PATTERNS = [
  'local_rate_limited',
  '<title>403 Forbidden',
  '<title>429 Too Many Requests',
  'ご覧になろうとしているページは現在表示できません',
  'Just a moment...',
  'しばらくお待ちください',
  'セキュリティ検証の実行',
  'challenges.cloudflare.com',
  'cf-challenge-running',
  'Attention Required! | Cloudflare',
  'Access Denied',
  '<title>500 Internal Server Error',
  // Plain-HTTP sources (Jina Reader Markdown / NDL RSS) are not HTML pages:
  // these signatures catch their rate-limit and security-check bodies too.
  'Warning: Target URL returned error',
  '通常と異なるトラフィック',
  '同時アクセス数の上限',
  'Security check'
]

export function isBlockedPage(html: string): boolean {
  return BLOCKED_PAGE_PATTERNS.some(pattern => html.includes(pattern))
}

/** Same guard for Markdown / XML text bodies returned by the HTTP sources. */
export function isBlockedText(text: string): boolean {
  return isBlockedPage(text)
}
