import rss from '@astrojs/rss'
import {posts,homes} from '../../blog'
export function getStaticPaths(){return homes.map(page=>({params:{lang:page.lang}}))}
export function GET({params:{lang},site}){
  const page=homes.find(p=>p.lang===lang)
  return rss({site:new URL(page.url,site),title:'cnwenf · '+page.title,
    description:page.description,
    items:posts.filter(p=>p.lang===lang).map(p=>({title:p.title,description:p.description,pubDate:new Date(p.date),link:p.url}))})
}
