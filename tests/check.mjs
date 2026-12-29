import {readFileSync, existsSync} from 'node:fs'
import assert from 'node:assert/strict'
const read=path=>readFileSync('dist/'+path,'utf8')
for(const [path,lang] of [['index.html','zh-CN'],['en/index.html','en']]){
  const html=read(path)
  assert(html.includes('<html lang="'+lang+'"'))
  assert(html.includes('rel="canonical"'))
  assert(html.includes('hreflang="en"')&&html.includes('hreflang="zh-CN"'))
  for(const [,link] of html.matchAll(/(?:href|src)="(\/[^"#]*)/g)){
    assert(existsSync('dist'+link),link)
  }
}
for(const lang of ['zh','en'])assert(read(lang+'/rss.xml').includes('<rss'))
assert(read('sitemap-index.xml').includes('sitemap-0.xml'))
assert(read('robots.txt').includes('sitemap-index.xml'))
assert(existsSync('dist/pagefind/pagefind.js'))
console.log('Blog checks passed')
