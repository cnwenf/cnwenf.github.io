// 四种组合只模拟固定顺序下的读取和绑定结果，不访问读者的文件或端口。
(() => {
  const lab = document.getElementById('isolation-lab')
  const zh = document.documentElement.lang === 'zh-CN'
  lab.innerHTML = `
    <strong>${zh ? 'A 先写入并监听，B 随后执行' : 'A writes and listens first, then B tries'}</strong>
    <div class="controls">
      <button type="button" aria-pressed="false">${zh ? '共享工作目录' : 'Share workspace'}</button>
      <button type="button" aria-pressed="false">${zh ? '共享网络空间' : 'Share network namespace'}</button>
    </div>
    <div class="pair">
      <div><strong>Sandbox A</strong><br><span data-file></span><br>8080 · ${zh ? '监听成功' : 'listening'}</div>
      <div><strong>Sandbox B</strong><br>hello.txt → sandbox-b<br><span data-port></span></div>
    </div>
    <output class="summary" aria-live="polite"></output>`
  const [files, net] = lab.querySelectorAll('button')
  const pressed = button => button.getAttribute('aria-pressed') === 'true'
  function show() {
    const shared = pressed(files), conflict = pressed(net)
    // 共享目录时 B 后写，两个进程重新打开文件都会读到 B 的内容。
    lab.querySelector('[data-file]').textContent = 'hello.txt → sandbox-' + (shared ? 'b' : 'a')
    lab.querySelector('[data-port]').textContent = '8080 · ' + (conflict ? (zh ? '端口冲突' : 'in use') : (zh ? '监听成功' : 'listening'))
    lab.querySelector('output').textContent = zh
      ? (shared ? '两边都读到 B 最后写的内容。' : '两个进程读到各自的文件。') +
        (conflict ? 'A 已占用同一网络空间中的 8080 端口，B 绑定失败。' : '两个网络空间各有一个 8080 端口。')
      : (shared ? 'Both read the last value written by B. ' : 'Each process reads its own file. ') +
        (conflict ? 'A already holds port 8080 in this namespace, so B cannot bind it.' : 'Each network namespace has its own port 8080.')
  }
  for (const button of [files, net]) {
    button.onclick = () => {
      button.setAttribute('aria-pressed', String(!pressed(button)))
      button.classList.toggle('next', pressed(button))
      show()
    }
  }
  show()
  lab.hidden = false
})()
