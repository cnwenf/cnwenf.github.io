import rss from '@astrojs/rss'
import {posts,home} from '../../blog'
export function getStaticPaths(){return ['zh','en'].map(lang=>({params:{lang}}))}
export function GET({params:{lang},site}){
  return rss({site:new URL(home(lang),site),title:'cnwenf · '+(lang==='zh'?'工程笔记':'Engineering notes'),
    description:'AI infrastructure, Linux & distributed systems',
    items:posts.filter(p=>p.lang===lang).map(p=>({title:p.title,description:p.description,pubDate:new Date(p.date),link:p.url}))})
}
