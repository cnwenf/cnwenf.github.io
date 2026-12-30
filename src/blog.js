const modules=import.meta.glob('./content/blog/*/*.md',{eager:true})
export const home=lang=>lang==='zh'?'/':'/en/'
export const about=lang=>'/'+lang+'/about/'
export const github='https://github.com/cnwenf'
const topics={
  sandbox:{
    zh:['深入理解沙箱','启动 100 个沙箱，磁盘上要存几份 Python？运行起来，内存里又要放几份？从读取一个文件到修改一个字节，逐层追踪 Linux 如何共享数据。'],
    en:['Inside sandboxes','How many copies of Python do 100 sandboxes need on disk and in RAM? Follow a file read and a one-byte write through Linux to see where sharing begins and ends.']
  }
}

export const posts=Object.entries(modules).map(([file,mod])=>{
  const [,lang,slug]=file.match(/blog\/(zh|en)\/([a-z0-9-]+)\.md$/)
  const meta=mod.frontmatter
  // 按文件名前缀自动归入已定义的系列，也允许文章显式指定系列或退出。
  const topic=meta.series??slug.split('-')[0]
  return {...meta,lang,slug,kind:'post',modified:meta.updated||meta.date,
    topic:topics[topic]?topic:null,Content:mod.Content,headings:mod.getHeadings(),url:'/'+lang+'/'+slug+'/'}
}).filter(p=>!p.draft).sort((a,b)=>b.date.localeCompare(a.date)||b.slug.localeCompare(a.slug))

const latest=list=>list.map(p=>p.modified).sort().at(-1)
export const languages=['zh','en']
export const series=languages.flatMap(lang=>Object.entries(topics).map(([topic,labels])=>{
  const [title,description]=labels[lang]
  const items=posts.filter(p=>p.lang===lang&&p.topic===topic).reverse()
  return {lang,kind:'series',topic,slug:topic,title,description,items,
    modified:latest(items),url:'/'+lang+'/series/'+topic+'/'}
}).filter(s=>s.items.length))

const tagline='Programmer. Investor. New Dad.'
export const profiles=languages.map(lang=>{
  const bio=lang==='zh'?'写代码，做投资，陪孩子长大。':'Writing code, investing, and raising my little one.'
  return {
    lang,kind:'about',slug:'about',url:about(lang),modified:'2026-12-30',
    title:lang==='zh'?'关于 cnwenf':'About cnwenf',
    tagline,bio,description:tagline+' '+bio
  }
})
export const homes=languages.map(lang=>({
  lang,kind:'home',slug:'index',url:home(lang),modified:latest(posts.filter(p=>p.lang===lang)),
  title:lang==='zh'?'工程笔记':'Engineering Notes',
  description:lang==='zh'?'cnwenf 的双语技术博客，从 OpenSandbox 实验出发，深入理解沙箱模板、Linux 文件系统、内存共享与分布式系统。':'Bilingual engineering notes by cnwenf on sandbox templates, Linux filesystems, memory sharing and distributed systems, with experiments from OpenSandbox.'
}))
export const pages=[...homes,...series,...profiles,...posts]
export const coverId=page=>page.kind==='home'||page.kind==='about'?page.kind:page.kind+'-'+page.slug
export const cover=page=>'/covers/'+page.lang+'/'+coverId(page)+'.png'

export function readingOrder(post){
  const group=series.find(s=>s.lang===post.lang&&s.topic===post.topic)
  const list=group?.items??posts.filter(p=>p.lang===post.lang&&!p.topic).reverse()
  const i=list.findIndex(p=>p.url===post.url)
  const prev=list[i-1],next=list[i+1]
  // 同一篇文章只展示一次，系列篇数增长后再补充更多相关阅读。
  const related=group?list.filter((_,index)=>Math.abs(i-index)>1).reverse().slice(0,3):[]
  return {group,prev,next,related}
}
