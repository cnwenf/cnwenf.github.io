const modules=import.meta.glob('./content/blog/*/*.md',{eager:true})
export const posts=Object.entries(modules).map(([file,mod])=>{
  const [,lang,slug]=file.match(/blog\/(zh|en)\/([a-z0-9-]+)\.md$/)
  return {...mod.frontmatter,lang,slug,Content:mod.Content,headings:mod.getHeadings(),url:'/'+lang+'/'+slug+'/'}
}).filter(p=>!p.draft).sort((a,b)=>Date.parse(b.date)-Date.parse(a.date))
export const home=lang=>lang==='zh'?'/':'/en/'
