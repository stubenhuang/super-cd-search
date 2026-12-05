import { describe, it, expect } from 'vitest'
import { prepareSearchHtml, isBlockedPage } from '../src/main/parser/search-html'

const PAGE_URL = 'https://shop.example.com/search?q=X-1'

describe('prepareSearchHtml', () => {
  it('keeps card markup but removes scripts, styles and navigation blocks', () => {
    const html = `<html><body>
      <nav><a href="/nav">nav</a></nav>
      <script>var secret = 'injected instruction'</script>
      <style>.card{color:red}</style>
      <div class="card"><a href="/product/X-1"><h3>Album</h3></a><img src="/cover.jpg"><span>3000yen</span></div>
    </body></html>`
    const content = prepareSearchHtml(html, PAGE_URL)

    expect(content.text).toContain('class="card"')
    expect(content.text).toContain('Album')
    expect(content.text).not.toContain('injected instruction')
    expect(content.text).not.toContain('color:red')
    expect(content.text).not.toContain('>nav<')
  })

  it('absolutizes relative and protocol-relative URLs and filters unsafe ones', () => {
    const html = `<html><body>
      <a href="/product/X-1">p</a>
      <a href="//cdn.example.com/x">cdn</a>
      <a href="javascript:alert(1)">js</a>
      <a href="http://127.0.0.1/admin">private</a>
      <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">
      <img data-src="/covers/1.jpg">
    </body></html>`
    const content = prepareSearchHtml(html, PAGE_URL)

    expect(content.linkUrls).toContain('https://shop.example.com/product/X-1')
    expect(content.linkUrls).toContain('https://cdn.example.com/x')
    expect(content.imageUrls).toContain('https://shop.example.com/covers/1.jpg')
    expect(content.linkUrls.some(u => u.includes('127.0.0.1'))).toBe(false)
    expect(content.text).toContain('[IMAGE URLS]')
    expect(content.text).toContain('[LINK URLS]')
    expect(content.text).toContain('1. https://shop.example.com/product/X-1')
  })

  it('lists preferred product links first and honors the caps', () => {
    const anchors = Array.from({ length: 40 }, (_, i) => `<a href="/other/${i}">o</a>`).join('')
    const html = `<html><body>${anchors}<a href="/product/X-1">p</a></body></html>`
    const content = prepareSearchHtml(html, PAGE_URL, {
      productLinkPattern: /\/product\//,
      maxLinkUrls: 2
    })

    expect(content.linkUrls).toEqual([
      'https://shop.example.com/product/X-1',
      'https://shop.example.com/other/0'
    ])
  })

  it('appends structured data and truncates only the body', () => {
    const jsonLd = '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Album","brand":{"name":"Label"}}</script>'
    const html = `<html><head>${jsonLd}</head><body>${'<p>filler text</p>'.repeat(400)}</body></html>`
    const content = prepareSearchHtml(html, PAGE_URL, { maxBodyChars: 1000 })

    expect(content.structuredData.length).toBeGreaterThan(0)
    expect(content.text).toContain('...[truncated]')
    expect(content.text).toContain('[STRUCTURED DATA]')
    expect(content.text.indexOf('[STRUCTURED DATA]')).toBeGreaterThan(content.text.indexOf('...[truncated]'))
  })

  it('keeps a long class list bounded', () => {
    const cls = 'x'.repeat(500)
    const content = prepareSearchHtml(`<html><body><div class="${cls}">A</div></body></html>`, PAGE_URL)
    expect(content.text).toContain(`class="${'x'.repeat(120)}"`)
    expect(content.text).not.toContain('x'.repeat(200))
  })
})

function cannedSearchPage(): string {
  return '<html><body><div class="card">' + '<p>result</p>'.repeat(100) + '</div></body></html>'
}

describe('isBlockedPage', () => {
  it('detects WAF, rate-limit and retailer error bodies', () => {
    for (const html of [
      'local_rate_limited',
      '<html><title>403 Forbidden</title></html>',
      '<title>429 Too Many Requests</title>',
      '<html>ご覧になろうとしているページは現在表示できません。</html>',
      '<html>Just a moment...<div class="cf-challenge-running"></div></html>',
      '<html><h1>しばらくお待ちください</h1></html>',
      '<html>セキュリティ検証の実行</html>',
      '<html><iframe src="https://challenges.cloudflare.com/"></iframe></html>',
      '<title>500 Internal Server Error</title>'
    ]) {
      expect(isBlockedPage(html)).toBe(true)
    }
  })

  it('accepts a real search page', () => {
    expect(isBlockedPage(cannedSearchPage())).toBe(false)
  })
})
