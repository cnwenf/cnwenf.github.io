import {readFileSync, existsSync} from 'node:fs'
import assert from 'node:assert/strict'
const read=path=>readFileSync('dist/'+path,'utf8')
const colorScheme='<meta name="color-scheme" content="light dark"'
for(const [path,lang] of [['index.html','zh-CN'],['en/index.html','en']]){
  const html=read(path)
  assert(html.includes('<html lang="'+lang+'"'))
  assert(html.includes(colorScheme),path)
  assert(html.includes('rel="canonical"'))
  assert(html.includes('hreflang="en"')&&html.includes('hreflang="zh-CN"'))
  assert(!html.includes('id="page-views"'))
  for(const [,link] of html.matchAll(/class="entry" href="([^"]+)"/g)){
    const article=read(link.slice(1)+'index.html')
    assert(article.includes(colorScheme),link)
    const label=lang==='zh-CN'?'阅读量':'Views'
    assert(article.includes('id="page-views" hidden title="'+label+'"'),link)
    assert(article.includes('role="img" aria-label="'+label+'"'),link)
    assert(article.includes('rel="canonical" href="https://cnwenf.github.io'+link+'"'),link)
  }
  for(const [,link] of html.matchAll(/(?:href|src)="(\/[^"#]*)/g)){
    assert(existsSync('dist'+link),link)
  }
}
for(const lang of ['zh','en'])assert(read(lang+'/rss.xml').includes('<rss'))
assert(read('sitemap-index.xml').includes('sitemap-0.xml'))
assert(read('robots.txt').includes('sitemap-index.xml'))
assert(existsSync('dist/pagefind/pagefind.js'))
console.log('Blog checks passed')
