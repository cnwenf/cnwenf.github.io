import {readFileSync,readdirSync,existsSync} from 'node:fs'
import assert from 'node:assert/strict'
import {parse} from 'parse5'

const site='https://cnwenf.github.io'
const read=path=>readFileSync('dist/'+path,'utf8')
const sitemap=read('sitemap-0.xml')
const pages=new Map()

// 检查爬虫实际收到的 HTML，包括自动新增的系列页和单语文章。
for(const path of readdirSync('dist',{recursive:true}).filter(p=>p.endsWith('index.html'))){
  const url=new URL('/'+path.slice(0,-10),site)
  const nodes=[]
  function collect(node){
    if(node.tagName)nodes.push({tag:node.tagName,...Object.fromEntries(node.attrs.map(a=>[a.name,a.value])),node})
    for(const child of node.childNodes??[])collect(child)
  }
  collect(parse(read(path)))
  const find=tag=>nodes.filter(n=>n.tag===tag)
  const meta=key=>find('meta').find(m=>(m.name??m.property)===key)?.content
  const data=JSON.parse(find('script').find(n=>n.type==='application/ld+json').node.childNodes[0].value)
  assert.equal(find('h1').length,1,path)
  assert.equal(find('link').find(n=>n.rel==='canonical').href,url.href,path)
  assert.equal(data.url,url.href,path)
  assert(data.description&&data.description===meta('description'),path)
  assert.equal(data.image,meta('og:image'),path)
  assert.equal(data.image,meta('twitter:image'),path)
  assert.equal(meta('twitter:card'),'summary_large_image',path)
  assert.equal(new URL(data.image).origin,site,path)
  const image=readFileSync('dist'+new URL(data.image).pathname)
  assert.equal(image.toString('ascii',1,4),'PNG',path)
  assert.deepEqual([image.readUInt32BE(16),image.readUInt32BE(20)],[1200,630],path)
  const entry=sitemap.split('<url>').find(item=>item.startsWith('<loc>'+url.href+'</loc>'))
  assert(entry,path)
  if(data.dateModified)assert(entry.includes('<lastmod>'+data.dateModified),path)
  const anchors=find('a')
  for(const a of anchors.filter(a=>a.href?.startsWith('/'))){
    assert(existsSync('dist'+new URL(a.href,site).pathname),path+' → '+a.href)
  }
  pages.set(url.href,{translations:find('link').filter(n=>n.hreflang),anchors,data})
  if(data['@type']!=='BlogPosting')continue

  assert(data.datePublished<=data.dateModified,path)
  assert.equal(data.headline,find('h1')[0].node.childNodes[0].value,path)
  assert.equal(data.author.url,new URL(anchors.find(a=>a.rel==='author').href,site).href,path)
  const sections=find('h2').map(h=>h.id)
  const toc=anchors.filter(a=>a['data-index']).map(a=>decodeURIComponent(a.href.slice(1)))
  assert.deepEqual(toc,sections,path)
  if(find('h3').length)assert(sections.length,path)
  assert(read(url.pathname.split('/')[1]+'/rss.xml').includes(url.href),path)
}

// 翻译互链和上一篇、下一篇都应能走回原文。
for(const [url,{translations,anchors}] of pages){
  for(const {href,hreflang} of translations){
    const peer=pages.get(href)
    assert.equal(peer?.data.inLanguage,hreflang,href)
    assert(peer.translations.some(t=>t.href===url),url)
  }
  for(const {href,rel} of anchors.filter(a=>['prev','next'].includes(a.rel))){
    const peer=pages.get(new URL(href,site).href)
    assert(peer.anchors.some(a=>a.rel===(rel==='prev'?'next':'prev')&&new URL(a.href,site).href===url),href)
  }
}
console.log('Search and sharing checks passed for '+pages.size+' pages')
