// 两种语言共用同一组参数。每格代表 16 MiB 的传输量，不标识具体页地址。
(() => {
  const lab = document.getElementById('precopy-lab')
  const zh = document.documentElement.lang === 'zh-CN'
  const stages = zh ? ['整份内存', '补传脏页', '最后补传'] : ['Full copy', 'Dirty pages', 'Final copy']
  const running = zh ? 'A 运行中' : 'A running'
  const paused = zh ? 'A 已暂停' : 'A paused'
  const bandwidth = 1024 // MiB/s
  const memory = 1024 // MiB
  const ms = mib => Number((1000 * mib / bandwidth).toFixed(1)) + ' ms'

  lab.innerHTML = `
    <strong>${zh ? '两轮预拷贝后，暂停时还要传多少内存？' : 'How much is left to copy during the pause?'}</strong>
    <div class="pc-note">${zh ? '内存 1 GiB · 带宽 1 GiB/s · 每格 16 MiB' : '1 GiB RAM · 1 GiB/s · 16 MiB/square'}</div>
    <div class="pc-line">
      <label for="pc-rate">${zh ? '每秒新写脏的内存' : 'Page dirtying rate'}</label>
      <b id="pc-value"></b>
    </div>
    <input id="pc-rate" type="range" min="0" max="${bandwidth}" step="128" value="128">
    <div class="pc-line pc-note"><span>${zh ? '只读' : 'Read only'}</span><span>${zh ? '写脏速度等于带宽' : 'Matches bandwidth'}</span></div>
    ${stages.map((title, i) => `
      <div class="pc-round ${i === 2 ? 'pc-stop' : ''}">
        <div>${title}<span>${i === 2 ? paused : running}</span></div>
        <div class="pc-pages" aria-hidden="true">${'<i></i>'.repeat(memory / 16)}</div>
        <div class="pc-amount"><b></b><span></span></div>
      </div>`).join('')}
    <div class="pc-legend">
      <span>${zh ? '运行时传' : 'While running'}</span>
      <span>${zh ? '暂停时传' : 'While paused'}</span>
      <span>${zh ? '本轮不用传' : 'Skipped this round'}</span>
    </div>
    <output class="summary" for="pc-rate" aria-live="polite"><b></b><span></span></output>`

  const slider = lab.querySelector('input')
  const rows = lab.querySelectorAll('.pc-round')
  function draw() {
    const rate = slider.valueAsNumber
    const label = rate + ' MiB/s'
    lab.querySelector('#pc-value').textContent = label
    slider.setAttribute('aria-valuetext', label)

    // 上一轮耗时乘以写脏速度，就是下一轮要重传的量。第三轮源端已暂停。
    const delta = memory / bandwidth * rate
    const final = delta / bandwidth * rate
    const sizes = [memory, delta, final]
    rows.forEach((row, index) => {
      const size = sizes[index]
      row.querySelectorAll('i').forEach((cell, i) => cell.classList.toggle('sent', i * 16 < size))
      row.querySelector('.pc-amount b').textContent = size + ' MiB'
      row.querySelector('.pc-amount span').textContent = ms(size)
    })
    lab.querySelector('output b').textContent = (zh ? '暂停期间传内存 ' : 'Copy time while paused ') + ms(final)
    lab.querySelector('output span').textContent = (zh ? '三轮传输共 ' : 'All three rounds ') + ms(memory + delta + final)
  }
  slider.addEventListener('input', draw)
  draw()
  lab.hidden = false
})()
