// 两种语言共用同一个四步实验。只模拟映射变化，不读取读者设备的内存。
(()=>{
  const root=document.getElementById('cow-lab')
  const zh=document.documentElement.lang==='zh-CN'
  const steps=zh?['① A 读完','② B 也读完','③ B 写入 99','④ B 改回 42']:
    ['① A reads','② B reads','③ B writes 99','④ B restores 42']
  const values=zh?['尚未读取','读到 42','读到 99','读到 42 · 仍用 P4']:
    ['Unread','Reads 42','Reads 99','Reads 42 · still on P4']
  const label=zh?'值 ':'Byte '
  root.innerHTML=`
    <strong>${zh?'同一份 16 KiB 文件，两个私有映射':'One 16 KiB file, two private mappings'}</strong>
    <div class="offset">${zh?'每页 4 KiB · 观察偏移 8,200 的字节':'4 KiB pages · Byte at offset 8,200'}</div>
    <div class="steps" role="group" aria-label="${zh?'选择实验步骤':'Select a step'}">
      ${steps.map(s=>'<button type="button">'+s+'</button>').join('')}
    </div>
    <div class="cap"><strong>${zh?'沙箱 A 的虚拟页':"A's virtual pages"}</strong><span>${values[1]}</span></div>
    <div class="lane" data-mapping="A"></div>
    <svg class="band" aria-hidden="true"></svg>
    <div class="lane" role="group" aria-label="${zh?'宿主机的物理页':'Physical frames on the host'}">
      <div class="frame">P0</div>
      <div class="frame">P1</div>
      <div class="pair">
        <div class="frame">P2<span>${label}42</span></div>
        <div class="frame alt" hidden>P4<span></span></div>
      </div>
      <div class="frame">P3</div>
    </div>
    <svg class="band" aria-hidden="true"></svg>
    <div class="lane" data-mapping="B"></div>
    <div aria-live="polite" aria-atomic="true">
      <div class="cap"><strong>${zh?'沙箱 B 的虚拟页':"B's virtual pages"}</strong><span data-b></span></div>
      <div class="note">
        <span class="tag">${zh?'文件页':'File page'}</span>
        <span class="tag last">${zh?'私有副本':'Private copy'}</span>
        <strong class="sum"></strong>
      </div>
    </div>`
  const buttons=[...root.querySelectorAll('button')]
  const lanes=[...root.querySelectorAll('[data-mapping]')]
  const bands=[...root.querySelectorAll('.band')]
  const extra=root.querySelector('.alt')
  const filePages=[...root.querySelectorAll('.frame:not(.alt)')]
  let step=0
  function connect(){
    // 连线按可见页框的中心定位，分裂后两条线各自指向实际读写的物理页。
    bands.forEach((band,row)=>{
      const rect=band.getBoundingClientRect()
      if(!rect.width)return
      band.setAttribute('viewBox','0 0 '+rect.width+' '+rect.height)
      band.replaceChildren()
      if(row===1&&step===0)return
      const center=el=>{
        const box=el.getBoundingClientRect()
        return box.x-rect.x+box.width/2
      }
      for(const [i,cell] of [...lanes[row].children].entries()){
        const copy=cell.classList.contains("changed")
        const x=center(cell),end=center(copy?extra:filePages[i])
        const path=document.createElementNS('http://www.w3.org/2000/svg','path')
        if(row)path.setAttribute('transform','translate(0 34) scale(1 -1)')
        path.setAttribute('d','M'+x+' 3 C'+x+' 17 '+end+' 17 '+end+' 30 M'+(end-3.5)+' 26 L'+end+' 30 L'+(end+3.5)+' 26')
        path.setAttribute('stroke',copy?'var(--copy)':i===2?'var(--base)':'var(--rail)')
        path.setAttribute('stroke-width',i===2?'1.9':'1.3')
        path.setAttribute('fill','none')
        band.append(path)
      }
    })
  }
  function show(index){
    step=index
    // 改回原值只改变私有页里的字节，B 的页表仍指向 P4。
    const split=step>=2
    buttons.forEach((btn,i)=>btn.setAttribute('aria-pressed',String(i===step)))
    extra.hidden=!split
    extra.querySelector('span').textContent=label+(step===2?99:42)
    lanes.forEach((lane,row)=>{
      lane.replaceChildren()
      for(let i=0;i<4;i++){
        const copy=split&&row===1&&i===2
        const frame=row===1&&step===0?(zh?'未读':'Unread'):copy?'P4':'P'+i
        const cell=document.createElement('div')
        cell.className='vp'+(i===2?' watch':'')+(copy?' changed':'')
        cell.innerHTML=`<b>${zh?'页':'Page'} ${i}</b><span>${frame}</span>`
        lane.append(cell)
      }
    })
    const n=split?5:4
    root.querySelector('[data-b]').textContent=values[step]
    root.querySelector('.sum').textContent=n+(zh?' 个物理页':' physical pages')+' · '+n*4+' KiB'
    connect()
  }
  buttons.forEach((button,i)=>button.addEventListener('click',()=>show(i)))
  show(0)
  new ResizeObserver(connect).observe(root)
})()
