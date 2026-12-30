import {createCanvas,GlobalFonts,loadImage} from '@napi-rs/canvas'
import {existsSync} from 'node:fs'
import {pages,coverId} from '../../../blog'

// 仅在构建时加载字体，避免 CI 缺少中文字体导致分享图片出现方框。
GlobalFonts.registerFromPath('node_modules/@embedpdf/fonts-sc/fonts/NotoSansHans-Bold.otf','Notes')
GlobalFonts.registerFromPath('node_modules/@embedpdf/fonts-sc/fonts/NotoSansHans-Regular.otf','NotesText')
const logo=loadImage('public/favicon.svg')
const stack=loadImage('public/stack.svg')

export function getStaticPaths(){
  return pages.map(page=>({
    params:{lang:page.lang,id:coverId(page)},props:{lang:page.lang,title:page.title,date:page.date,slug:page.slug}
  }))
}

function wrap(ctx,text,width){
  // 尽量在英文单词之间换行，中文可以按字换行。
  const lines=[]
  let line=''
  for(const part of text.match(/[a-z0-9]+(?:[.-][a-z0-9]+)*|./giu)??[]){
    if(ctx.measureText(line+part).width>width&&line){
      lines.push(line.trim())
      line=''
    }
    line+=part
  }
  if(line.trim())lines.push(line.trim())
  return lines
}

export async function GET({props:{lang,title,date,slug}}){
  const canvas=createCanvas(1200,630)
  const ctx=canvas.getContext('2d')
  ctx.fillStyle='#f6f9ff'
  ctx.fillRect(0,0,1200,630)
  ctx.drawImage(await logo,68,64,50,50)
  ctx.fillStyle='#14203b'
  ctx.font='bold 34px Notes'
  ctx.fillText('cnwenf',132,102)
  // 同一主题的中英文版本复用示意图，未提供插图的文章沿用站点图形。
  const artwork='public/images/'+slug+'.svg'
  ctx.drawImage(await (existsSync(artwork)?loadImage(artwork):stack),698,132,504,367)

  const [main,sub]=title.split(/[：:]\s*(.*)/u)
  let size=lang==='zh'?57:54,lines
  do{
    ctx.font='bold '+size+'px Notes'
    lines=wrap(ctx,main,620)
    if(lines.length===1||(lang==='en'&&lines.length===2)||lines.length<=3&&size<=45)break
    size-=3
  }while(size>=30)
  if(lines.length===2){
    const balanced=wrap(ctx,main,ctx.measureText(main).width*.57)
    if(balanced.length===2)lines=balanced
  }
  ctx.font='34px NotesText'
  const subSize=sub&&ctx.measureText(sub).width>620?30:34
  ctx.font=subSize+'px NotesText'
  const subtitle=sub?wrap(ctx,sub,620):[]
  const height=lines.length*size*1.3+subtitle.length*49
  let y=312-height/2
  ctx.textBaseline='top'
  ctx.font='bold '+size+'px Notes'
  for(const line of lines){
    ctx.fillText(line,68,y,620)
    y+=size*1.3
  }
  ctx.font=subSize+'px NotesText'
  ctx.fillStyle='#405273'
  for(const line of subtitle){
    ctx.fillText(line,68,y+14,620)
    y+=49
  }
  ctx.font='23px NotesText'
  ctx.fillStyle='#164ee5'
  ctx.fillText('cnwenf.github.io',68,538)
  if(date){
    ctx.textAlign='right'
    ctx.fillText(date,1128,538)
  }
  return new Response(canvas.toBuffer('image/png'),{headers:{'Content-Type':'image/png'}})
}
