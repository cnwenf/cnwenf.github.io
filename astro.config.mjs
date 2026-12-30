import { defineConfig } from 'astro/config'
import { unified } from '@astrojs/markdown-remark'
import sitemap from '@astrojs/sitemap'
import tailwindcss from '@tailwindcss/vite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { visit } from 'unist-util-visit'
import { toString } from 'mdast-util-to-string'

function articleMarkdown() {
  return (tree,file) => {
    // 正文从二级标题开始，先处理语法树再由 Astro 生成目录和锚点。代码示例中的 # 保持原样。
    const headings=[]
    visit(tree,'heading',node=>{ headings.push(node) })
    const shift=2-Math.min(...headings.map(h=>h.depth))
    for(const heading of headings) heading.depth=Math.min(6,heading.depth+shift)

    // 优先采用作者摘要。没有摘要时，从正文开头的自然段提取纯文本。
    const meta=file.data.astro.frontmatter
    if(!meta.description){
      const text=tree.children.filter(n=>n.type==='paragraph').map(n=>toString(n)).join(' ').replace(/\s+/g,' ').trim()
      const zh=file.path.includes('/zh/')
      const limit=zh?110:180
      const excerpt=text.slice(0,limit)
      meta.description=text.length<=limit?text:(zh?excerpt:excerpt.replace(/\s+\S*$/,''))+'…'
      meta.description ||= meta.title
    }
  }
}

function serialize(item){
  // 读取最终页面声明的内容更新时间，避免每次构建都把旧文标记为刚刚更新。
  const html=readFileSync(join('dist',new URL(item.url).pathname,'index.html'),'utf8')
  const modified=html.match(/"dateModified":"(\d{4}-\d{2}-\d{2})"/)?.[1]
  if(modified)item.lastmod=modified
  return item
}

export default defineConfig({
  site:'https://cnwenf.github.io',
  integrations:[sitemap({serialize})],
  vite:{plugins:[tailwindcss()]},
  // 预生成两套语法颜色，读者切换外观时只需重新应用 CSS。
  markdown:{processor:unified({remarkPlugins:[articleMarkdown]}),shikiConfig:{
    themes:{light:'github-light-default',dark:'github-dark-default'},
    defaultColor:false
  }}
})
