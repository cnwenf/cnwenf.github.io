---
title: "深入理解沙箱隔离：从 Linux Namespace 到 gVisor 与 Firecracker"
description: "两个 Python 进程写同一个路径，还能同时监听 8080 端口，为什么互不影响？用 Bubblewrap 做一次双沙箱实验，再跟着一次文件读取，比较 Linux 容器、gVisor 和 Firecracker 的隔离边界。"
date: "2026-12-30"
---

在研究[沙箱模板镜像共享](/zh/sandbox-storage-composefs/)和[沙箱内存共享](/zh/sandbox-memory-sharing/)时，我一直在想，怎么让 100 个沙箱尽量多地共享同一份 Python 文件，甚至同一批物理内存页。

直到我把问题反过来想。

**既然连物理内存都能共享，两个沙箱凭什么读不到对方刚写的文件？**

假设沙箱 A 先执行下面这段代码。

```python
with open("/workspace/hello.txt", "w") as f:
    f.write("Hello from A")
```

等 A 关掉文件，沙箱 B 再写一次。

```python
with open("/workspace/hello.txt", "w") as f:
    f.write("Hello from B")
```

现在让 A 重新打开 `/workspace/hello.txt`。它读到的是 `Hello from A`，还是 `Hello from B`？

先别急着回答。假如我把同一个可写存储卷挂载到两个沙箱的 `/workspace` 下，答案还一样吗？

再让两个进程同时监听 8080 端口。如果它们已经能读到对方写的文件，端口也会冲突吗？

这几个问题可以用一个很小的 Python 实验讲清楚。我们先看 Linux 怎么给同一个进程分配两个 PID，再动手创建两个沙箱，最后跟着一次 `open()`，看看在普通容器、gVisor 和 Firecracker 里，究竟是谁在处理这个路径。

---

## 一、假设我们什么隔离都不做

假设现在有一台 Linux 服务器。

```text
CPU       64 Core
Memory    256 GiB
Disk      2 TiB
```

我们先搭一个最简单的代码执行服务。

用户提交一段 Python 代码，服务端启动一个 Python 进程执行，然后返回结果。

```python
import subprocess

result = subprocess.run(
    ["python3", "main.py"],
    capture_output=True,
    text=True
)

print(result.stdout)
```

假设有三个用户同时提交代码。

此时服务器上的进程结构可能是这样的。

```text
                 Linux Server
                       │
                 Agent Runtime
                       │
          ┌────────────┼────────────┐
          ▼            ▼            ▼
       Python A     Python B     Python C
       PID 1001     PID 1002     PID 1003
```

这三个 Python 进程已经拥有各自独立的虚拟地址空间。

按照上一篇文章学习的知识，即使三个进程使用相同的虚拟内存地址，CPU 也可以通过不同的页表，将它们映射到不同的物理内存。

那么，是不是已经实现了沙箱隔离？

我们来看一下这三个进程还共享了什么。

| 资源 | 当前情况 |
|---|---|
| 虚拟地址空间 | 独立 |
| 文件系统 | 共享 |
| 网络协议栈 | 共享 |
| 端口空间 | 共享 |
| 进程编号空间 | 共享 |
| 用户身份 | 可能相同 |
| CPU | 共享，没有单独限额 |
| 物理内存 | 共享，没有单独限额 |
| Linux 内核 | 共享 |

假设三个进程使用同一个 Linux 用户运行，又都可以访问相同的工作目录。

那么用户 A 就有可能读取用户 B 的文件。

如果 A 的程序占满 CPU，B 的任务就可能变慢。如果 A 持续申请内存，宿主机和其他进程也会受到影响。

如果用户 A 和用户 B 都尝试监听同一个地址上的 8080 端口，后启动的服务通常会收到错误。

```text
Address already in use
```

所以，**进程隔离只是沙箱隔离的起点。**

我们还需要解决文件、网络、身份、资源和操作系统权限等一系列问题。

那么，Linux 是怎么解决这些问题的？

---

## 二、Linux 里面到底有没有沙箱这个概念？

在进一步研究之前，我一直有一个疑问。

Linux 内核中是不是有一个类似下面这样的数据结构？先用一段伪代码描述我的猜想。

```c
struct sandbox {
    int sandbox_id;
    filesystem_t filesystem;
    network_t network;
    memory_t memory;
    process_t processes;
};
```

创建一个沙箱时，内核分配一个 `sandbox_id`。

后续所有的操作都基于这个 ID 完成隔离。

实际上，Linux 原生容器的实现方式和这个想象有很大的区别。

Linux 提供了一系列可以独立组合的机制。

| 技术 | 解决的问题 |
|---|---|
| Virtual Memory | 进程能够访问哪些内存 |
| Namespace | 进程能够看到哪些系统资源 |
| Cgroups | 一组进程能够使用多少资源 |
| Capabilities | 进程拥有哪些特权 |
| Seccomp | 进程可以调用哪些系统调用 |
| AppArmor / SELinux | 进程可以对哪些对象执行哪些操作 |
| OverlayFS | 如何组合共享模板与独立写入层 |

Docker、containerd、runc 等容器技术，会根据运行配置组合这些能力。

这也是为什么我们在 Linux 宿主机上，可以直接看到普通 Docker 容器里的进程。

```text
                  Linux Kernel
                        │
       ┌────────────────┼────────────────┐
       ▼                ▼                ▼
   Process A        Process B        Process C
       │                │                │
   Namespace A      Namespace B      Namespace C
   Cgroup A         Cgroup B         Cgroup C
   Permissions A    Permissions B    Permissions C
```

从宿主机内核的角度来看，它们依然是普通的 Linux 任务，只是各自关联了不同的资源视图、权限和限制。

[OCI Linux 容器运行时规范](https://github.com/opencontainers/runtime-spec/blob/main/config-linux.md)中也定义了这些能力的配置方式。

我们先从最有意思的 Namespace 开始。

---

## 三、为什么两个沙箱都可以拥有 PID 1？

假设我们分别进入两个独立的容器沙箱，执行下面的命令。

```bash
ps -ef
```

沙箱 A 中看到的结果如下。

```text
UID     PID   PPID   CMD
root      1      0   python3 main.py
root     12      1   ps -ef
```

沙箱 B 中看到的结果如下。

```text
UID     PID   PPID   CMD
root      1      0   python3 server.py
root      8      1   ps -ef
```

两个 Python 进程的 PID 居然都是 1。

但是，同一个 Linux 操作系统里面，怎么可能存在两个 PID 都是 1 的进程？

我们回到宿主机上观察。

```text
UID     PID     PPID    CMD
root      1        0    /sbin/init
root   8301     8200    python3 main.py
root   9401     9300    python3 server.py
```

我们发现，宿主机看到的 PID 分别是 8301 和 9401。

这是怎么实现的？

### 3.1 PID Namespace

Linux 提供了一种叫作 **PID Namespace** 的机制。

它允许不同的进程拥有不同的 PID 编号空间。

```text
                  宿主机 PID Namespace
                  ────────────────────

                   PID 1     systemd

                   PID 8301  Python A
                   PID 9401  Python B
                       │          │
            ┌──────────┘          └──────────┐
            ▼                                ▼
     PID Namespace A                  PID Namespace B
     ───────────────                  ───────────────

       PID 1 Python A                   PID 1 Python B
```

同一个 Python 进程，在不同层级的 PID Namespace 中，可以拥有不同的 PID。

| 进程 | 宿主机看到的 PID | 沙箱 A 看到的 PID | 沙箱 B 看到的 PID |
|---|---:|---:|---:|
| Python A | 8301 | 1 | 不可见 |
| Python B | 9401 | 不可见 | 1 |
| 宿主机 systemd | 1 | 不可见 | 不可见 |

这里假设两个沙箱处于独立的同级 PID Namespace，并正确挂载了各自的 `/proc`。

让 Python A 查询自己的 PID。

```python
import os

print(os.getpid())
```

Linux 会按照这个进程所在的 PID Namespace 返回对应的 PID。

```text
1
```

此时我们已经可以看出，Linux 完全可以让不同的进程对同一台服务器拥有不同的认识。

参考 [Linux PID Namespace 文档](https://man7.org/linux/man-pages/man7/pid_namespaces.7.html)。

### 3.2 Linux 一共有多少种 Namespace？

目前 Linux 提供了八类 Namespace。

| Namespace | 隔离的资源 | 一个直观的例子 |
|---|---|---|
| PID | 进程编号和可见范围 | 两个沙箱都可以有 PID 1 |
| Mount | 文件系统挂载视图 | 两个沙箱都有自己的 `/workspace` |
| Network | 网络设备、协议栈、端口等 | 两个沙箱都可以监听 8080 |
| User | 用户 ID、用户组及相关权限 | 沙箱内 root 对应宿主机普通用户 |
| UTS | 主机名、NIS 域名 | 每个沙箱拥有自己的 hostname |
| IPC | System V IPC、POSIX 消息队列 | 不同沙箱使用独立的消息队列空间 |
| Cgroup | Cgroup 层级的可见视图 | 沙箱看到自己的资源组根目录 |
| Time | 单调时钟、启动时钟的偏移 | 不同沙箱看到不同的启动时长 |

注意，Cgroup Namespace 负责资源组的可见视图，真正实施资源限额的是 Cgroups 控制器。

参考 [Linux Namespace 官方手册](https://man7.org/linux/man-pages/man7/namespaces.7.html)。

只看这张表，很难想象一个普通的 Python 进程怎么会突然拥有自己的主机名、进程编号和文件系统。我们先写几行代码，亲手试一次。

---

## 四、用 Python 和 Bubblewrap 做一个 Linux 沙箱

前面我们已经知道，Linux 提供了八种 Namespace，可以分别隔离进程、文件系统、网络和用户身份等资源。

但是，这些 Namespace 到底是怎么创建出来的？

从一个普通的 Python 进程到能隔离路径和端口的沙箱，中间还差几步？

假设 `code` 里放着同一段 Python 程序，我们希望这样启动两个沙箱。

```python
sandbox_a = Sandbox("sandbox-a")
sandbox_b = Sandbox("sandbox-b")

a = sandbox_a.start(code)
b = sandbox_b.start(code)
```

两个沙箱拥有各自独立的运行环境。

```text
             Linux Host
                  │
         ┌────────┴────────┐
         ▼                 ▼
      Sandbox A         Sandbox B
      ─────────         ─────────
      PID 1             PID 1
      /workspace        /workspace
      127.0.0.1         127.0.0.1
      Port 8080         Port 8080
      sandbox-a         sandbox-b
```

我们一步一步实现它。

> 前四步用独立的小程序观察 Linux 的行为，需要 Python 3.12 或更高版本，以及允许普通用户创建 User Namespace 的 Linux 环境。第六步和第七步合在一起才是完整的双沙箱实验。请在测试环境里使用文中的示例程序。

### 4.1 第一步，创建一个普通的 Linux 进程

首先来看一段非常简单的 Python 代码。

```python
import os

pid = os.fork()

if pid == 0:
    print("我是子进程", os.getpid())
else:
    print("我是父进程", os.getpid())
    os.waitpid(pid, 0)
```

假设输出如下。

```text
我是父进程 1001
我是子进程 1002
```

这个过程我们在上一篇内存共享的文章中已经研究过了。

```text
           Python
           PID 1001
               │
             fork()
               │
        ┌──────┴──────┐
        ▼             ▼
      Parent        Child
      PID 1001      PID 1002
```

父子进程通过 Copy-on-Write 共享了大量初始物理内存。

但是，它们仍然处于相同的 Namespace 中。

如果我们希望子进程拥有独立的运行环境，应该怎么办？

Linux 提供了三个非常重要的系统调用。

| 系统调用 | 作用 |
|---|---|
| `clone()` | 创建新任务时，可以同时创建新的 Namespace |
| `unshare()` | 让当前进程解除部分资源共享关系，创建新的 Namespace |
| `setns()` | 让进程加入指定的已有 Namespace |

我们先使用最容易理解的 `unshare()`。

从 Python 3.12 开始，标准库 `os` 已经直接提供了这个接口。

参考 [Python os.unshare 文档](https://docs.python.org/3.12/library/os.html#os.unshare)。

### 4.2 第二步，让子进程拥有独立的主机名

先从最简单的 UTS Namespace 开始。

```python
import os
import socket

print("宿主机名称", socket.gethostname(), flush=True)

pid = os.fork()

if pid == 0:
    # 创建独立的用户空间和主机名空间
    os.unshare(
        os.CLONE_NEWUSER |
        os.CLONE_NEWUTS
    )

    socket.sethostname(b"sandbox-a")

    print("沙箱主机名", socket.gethostname(), flush=True)

    os._exit(0)

os.waitpid(pid, 0)

print("宿主机名称", socket.gethostname())
```

在允许普通用户创建 User Namespace 的 Linux 环境中，预期会得到下面的结果。

```text
宿主机名称 worker-01
沙箱主机名 sandbox-a
宿主机名称 worker-01
```

非常有意思。

我们明明在子进程中修改了主机名，为什么宿主机的主机名没有发生变化？

关键就在这行代码。

```python
os.unshare(os.CLONE_NEWUSER | os.CLONE_NEWUTS)
```

执行之前，父子进程共享同一个 UTS Namespace。

```text
        Parent         Child
           │              │
           └──────┬───────┘
                  ▼
            UTS Namespace
            hostname:
            worker-01
```

执行之后，子进程拥有了新的 UTS Namespace。

```text
        Parent                  Child
           │                       │
           ▼                       ▼
    UTS Namespace A          UTS Namespace B

       worker-01                sandbox-a
```

这里同时创建 User Namespace，是为了让普通用户在新建的命名空间内获得执行这项操作所需的权限。

仅仅几行代码，我们就已经实现了第一项资源隔离。

而且没有使用 Docker。

### 4.3 第三步，让沙箱拥有自己的 PID 1

接下来，我们尝试创建独立的 PID Namespace。

```python
import os

print("宿主机 PID", os.getpid(), flush=True)

os.unshare(
    os.CLONE_NEWUSER |
    os.CLONE_NEWPID
)

pid = os.fork()

if pid == 0:
    print("沙箱内部 PID", os.getpid(), flush=True)
    os._exit(0)

print("沙箱外部 PID", pid, flush=True)

os.waitpid(pid, 0)
```

假设输出如下。

```text
宿主机 PID 1001
沙箱外部 PID 1002
沙箱内部 PID 1
```

同一个进程，在宿主机中是 PID 1002，在沙箱内部是 PID 1。

```text
            Host PID Namespace
                     │
                 PID 1001
                     │
                  fork()
                     │
                  PID 1002
                     │
            ┌────────┴────────┐
            │  PID Namespace  │
            │                 │
            │      PID 1      │
            │                 │
            └─────────────────┘
```

这里有一个非常值得注意的细节。

为什么前面的 UTS Namespace 可以直接调用 `unshare()`，而 PID Namespace 创建完之后，还需要执行一次 `fork()`？

因为 Linux 已经为当前进程分配了 PID。

再看一次创建 PID Namespace 的调用。

```python
os.unshare(os.CLONE_NEWPID)
```

Linux 会为这个进程**后续创建的子进程**准备一个新的 PID Namespace。

当前进程依然保留在原来的 PID Namespace 中。

第一个创建出来的子进程，才会成为新空间中的 PID 1。

另外，如果我们希望 `ps` 等工具也正确展示沙箱内的进程，还需要配合 Mount Namespace，重新挂载对应的 `/proc`。

父子进程由内核分别调度，后两行的输出顺序可能互换。

参考 [Linux unshare 系统调用文档](https://man7.org/linux/man-pages/man2/unshare.2.html)。

### 4.4 第四步，一次性创建多个 Namespace

既然 Linux 的 `unshare()` 支持传入多个标志位，我们完全可以一次性创建多个 Namespace。

```python
import os

flags = (
    os.CLONE_NEWUSER  |  # 用户隔离
    os.CLONE_NEWPID   |  # 进程隔离
    os.CLONE_NEWNS    |  # 挂载视图隔离
    os.CLONE_NEWNET   |  # 网络隔离
    os.CLONE_NEWUTS   |  # 主机名隔离
    os.CLONE_NEWIPC      # IPC 隔离
)

os.unshare(flags)
```

创建这些空间的调用只有一行。

```python
os.unshare(flags)
```

但是 Linux 内核在背后已经为我们准备了多个新的 Namespace。

```text
                 Python Runtime
                       │
                unshare(flags)
                       │
                       ▼
                  Linux Kernel
                       │
       ┌───────┬───────┼───────┬───────┬───────┐
       ▼       ▼       ▼       ▼       ▼       ▼
      User    PID    Mount    Net     UTS     IPC
       NS      NS      NS      NS      NS      NS
```

那么，到这里是不是已经实现了一个完整的沙箱？

还没有。

假设我们只执行这段代码，然后尝试读取文件。

```python
with open("/etc/hostname") as f:
    print(f.read())
```

我们仍然可能读取到宿主机的文件。

为什么？

因为新创建的 Mount Namespace，初始状态会继承原有的挂载视图。

**创建一个独立的挂载空间，并不会自动生成一份干净的文件系统。**

我们还需要主动为这个空间准备一个新的根文件系统。

这才是容器运行时真正需要完成的大量工作之一。

---

### 4.5 第五步，为沙箱准备一个独立的文件系统

假设我们希望创建一个最小化的 Python 沙箱。

它只需要下面这些目录。

```text
/
├── usr
│   ├── bin
│   │   └── python3
│   └── lib
├── lib
├── lib64
├── proc
├── dev
├── tmp
└── workspace
```

其中，不同目录拥有不同的访问权限。

| 目录 | 数据来源 | 权限 |
|---|---|---|
| `/usr` | 宿主机软件目录 | 只读共享 |
| `/lib` | 宿主机动态链接库 | 只读共享 |
| `/lib64` | 宿主机动态链接库 | 只读共享 |
| `/proc` | 沙箱自己的进程视图 | 独立挂载 |
| `/dev` | 最小设备集合 | 受限访问 |
| `/tmp` | 独立 tmpfs | 可读写 |
| `/workspace` | 独立 tmpfs | 可读写 |

这个设计是不是和我们之前研究的模板共享非常相似？

```text
                 Host Filesystem
                  /usr  /lib
                       │
                   只读共享
                       │
           ┌───────────┴───────────┐
           ▼                       ▼
        Sandbox A               Sandbox B
           │                       │
       /workspace              /workspace
        tmpfs A                 tmpfs B
```

两个沙箱可以共享同一份 Python 解释器和动态链接库，同时拥有完全独立的工作目录。

如果全部使用 Python 从底层实现，我们还需要处理 UID/GID 映射、挂载传播、`mount()`、`pivot_root()`、权限收缩等操作。

为了让示例更容易运行，我们这里使用一个非常轻量级的 Linux 工具，叫作 **Bubblewrap**。

它封装了这些底层操作，命令名称是 `bwrap`。

它不需要 Docker Daemon，也不需要启动虚拟机。

---

### 4.6 第六步，用 Python 实现一个可以运行的 Sandbox 类

这里以 Debian 常见的目录布局为例，系统需要提供 `/usr/bin/python3`，允许普通用户创建 User Namespace，并支持下面用到的 Bubblewrap 选项。

先安装依赖。

```bash
sudo apt install bubblewrap
```

新建一个 `sandbox_demo.py`，先写入下面的 `Sandbox` 类。

```python
import subprocess

class Sandbox:

    def __init__(self, name):
        self.name = name

    def start(self, code):
        command = [
            "bwrap",

            # 创建独立的 Namespace
            "--unshare-user",
            "--unshare-pid",
            "--unshare-net",
            "--unshare-uts",
            "--unshare-ipc",

            # 独立的主机名
            "--hostname", self.name,

            # 共享只读的软件环境
            "--ro-bind", "/usr", "/usr",
            "--ro-bind", "/lib", "/lib",
            "--ro-bind-try", "/lib64", "/lib64",

            # 独立的运行时文件系统
            "--proc", "/proc",
            "--dev", "/dev",

            # 每个沙箱独立的可写空间
            "--tmpfs", "/tmp",
            "--tmpfs", "/workspace",

            "--chdir", "/workspace",

            # 清理继承的环境变量和特权
            "--clearenv",
            "--cap-drop", "ALL",
            "--new-session",
            "--die-with-parent",

            # 执行用户程序
            "/usr/bin/python3", "-I", "-u", "-c", code,
        ]

        return subprocess.Popen(
            command,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
```

Bubblewrap 默认就会创建新的 Mount Namespace，并从一个空的根文件系统开始构建运行环境。

所以我们没有单独指定 `--unshare-mount`。

参考 [Bubblewrap 使用手册](https://manpages.debian.org/trixie/bubblewrap/bwrap.1.en.html)。

运行一次 `start()`，Bubblewrap 就会准备一份新的挂载视图和一个新的 `/workspace`。下面用两个同时运行的进程来验证这一点。

---

### 4.7 第七步，同时启动两个沙箱，看看能否相互隔离

继续在同一个 `sandbox_demo.py` 里追加下面两段代码。第一段交给沙箱内部的 Python 执行。

```python
code = """
import os
import socket

name = socket.gethostname()

# 创建同名文件
with open("/workspace/hello.txt", "w") as f:
    f.write(name)

# 监听相同端口
server = socket.socket()
server.bind(("0.0.0.0", 8080))
server.listen()

print("READY")

# 等待另一个沙箱也完成文件写入和端口监听
input()

# 重新读取文件
with open("/workspace/hello.txt") as f:
    content = f.read()

print("Hostname:", name)
print("PID:", os.getpid())
print("Workspace:", os.getcwd())
print("File:", content)
print("Port:", server.getsockname()[1])
"""
```

第二段由宿主机上的 Python 执行，用来启动两个沙箱，等它们都就绪，再通知它们读取文件。

```python
sandbox_a = Sandbox("sandbox-a")
sandbox_b = Sandbox("sandbox-b")

with sandbox_a.start(code) as a, sandbox_b.start(code) as b:

    # 确保两个沙箱同时存活
    for process in (a, b):
        if process.stdout.readline().strip() != "READY":
            raise RuntimeError("沙箱启动失败")

    # 两边都写完文件之后，再读取各自的文件
    for process in (a, b):
        output, _ = process.communicate("\n", timeout=5)
        print(output)
```

保存后，在 Linux 测试机上以普通用户执行 `python3 sandbox_demo.py`。下面是两组预期输出。

#### 沙箱 A

```text
Hostname: sandbox-a
PID: 2
Workspace: /workspace
File: sandbox-a
Port: 8080
```

#### 沙箱 B

```text
Hostname: sandbox-b
PID: 2
Workspace: /workspace
File: sandbox-b
Port: 8080
```

这里 Python 的 PID 通常是 2，因为 Bubblewrap 默认会在新 PID Namespace 中创建一个 PID 1 的初始化进程，负责回收退出的子进程。

把两边的输出放在一起看，就能分清哪些资源共用、哪些资源各自独立。

| 验证项 | Sandbox A | Sandbox B | 结果 |
|---|---|---|---|
| 主机名 | sandbox-a | sandbox-b | 独立 |
| Python PID | 2 | 2 | 可以重复 |
| 工作目录路径 | `/workspace` | `/workspace` | 相同 |
| 文件名 | hello.txt | hello.txt | 相同 |
| 文件内容 | sandbox-a | sandbox-b | 独立 |
| 监听端口 | 8080 | 8080 | 不冲突 |
| Python 解释器 | `/usr/bin/python3` | `/usr/bin/python3` | 共享只读文件 |

尤其需要注意实验中的这行代码。

```python
input()
```

为什么两个沙箱都要停下来等待？

因为我们必须确保两个沙箱**同时处于运行状态**。

如果等 Sandbox A 退出，再启动 Sandbox B，那么即使两个程序成功监听了 8080 端口，也无法证明它们的网络环境是相互隔离的。

文件这边也有一个陷阱。如果 A 写完马上就读，B 还没来得及写，哪怕两边挂了同一份存储，A 也能读到自己的内容。这里让两个进程都报告 `READY`，再分别打开文件，排除了这个干扰。

这里列出的是根据隔离机制推导的预期结果。不同 Linux 发行版和容器环境对非特权 User Namespace 的支持和限制会有差异。

---

### 4.8 如果只共享工作目录，端口也会冲突吗？

试着一次只改一个条件。下面的示意图固定让 A 先写入并监听，B 随后尝试相同操作。为了能单独观察文件结果，即使 B 绑定端口失败，图里也会继续演示两边重新打开文件。这一步是浏览器里的模拟。

<div id="isolation-lab" class="page-lab" data-pagefind-ignore hidden></div>
<script src="/isolation-lab.js" defer></script>

单独打开「共享工作目录」，两个沙箱就都读到了 B 最后写入的内容，两个 8080 端口却照常工作。再把工作目录分开，只共享网络空间，结果刚好反过来。

回到 Python 程序。我们为两个沙箱分别创建了 tmpfs 和网络命名空间，底层关系可以画成这样。

```text
                    Python Sandbox Manager
                              │
                 ┌────────────┴────────────┐
                 ▼                         ▼
              bwrap A                   bwrap B
                 │                         │
          创建 Namespace             创建 Namespace
                 │                         │
        ┌────────┴────────┐       ┌────────┴────────┐
        │    Sandbox A    │       │    Sandbox B    │
        │                 │       │                 │
        │ Host: sandbox-a │       │ Host: sandbox-b │
        │ PID:  2         │       │ PID:  2         │
        │ Port: 8080      │       │ Port: 8080      │
        │                 │       │                 │
        │ /workspace      │       │ /workspace      │
        │ tmpfs A         │       │ tmpfs B         │
        │                 │       │                 │
        │ /usr   (RO)     │       │ /usr   (RO)     │
        └────────┬────────┘       └────────┬────────┘
                 │                         │
                 └────────────┬────────────┘
                              ▼
                    Shared Linux Kernel
                              │
                         Hardware
```

整个过程中，我们既没有启动新的操作系统，也没有创建虚拟机。

只是创建了两个进程，为它们分别准备了不同的 Namespace 和文件系统环境。

它们就已经表现得像两个独立的 Linux 运行环境了。

这就是 Linux 容器最基本的实现原理。

---

### 4.9 我们距离一个真正的生产级沙箱还有多远？

刚才我们只用了几十行 Python 代码，就实现了一个具备多项隔离能力的运行环境。

那么，是不是可以直接拿它去运行互联网上任意用户提交的代码了？

还远远不够。

我们来检查一下刚才实现的能力。

| 能力 | 示例的配置 | 相应机制 |
|---|---|---|
| 进程隔离 | 已配置 | PID Namespace |
| 主机名隔离 | 已配置 | UTS Namespace |
| 网络空间隔离 | 已配置 | 当前未配置外部网络 |
| 文件系统视图隔离 | 已配置 | Mount Namespace |
| 独立写入空间 | 已配置 | 当前使用临时内存文件系统 |
| 用户权限隔离 | 基础配置 | 更完整的身份和权限策略 |
| CPU 限制 | 未配置 | Cgroups |
| 内存限制 | 未配置 | Cgroups |
| 进程数量限制 | 未配置 | Cgroups |
| 工作盘容量限制 | 未配置 | 文件系统配额等 |
| 系统调用过滤 | 未配置 | Seccomp |
| 持久化存储 | 未配置 | 独立存储卷 |
| 执行超时和强制回收 | 未配置 | 生命周期管理 |
| 独立应用内核 | 未配置 | gVisor 或 microVM 等 |

此外，示例直接只读挂载了宿主机的 `/usr`，实际生产环境还需要使用经过审核的最小化运行模板，严格控制暴露给沙箱的文件。

所以，这个实验应该用于学习 Linux 隔离原理，不适合直接承载不可信的多租户代码。

不过，到这里，我们终于可以理解 Docker 到底帮我们做了什么。

再看一条常用的 Docker 命令。

```bash
docker run --rm \
    --memory=2g \
    --cpus=1 \
    --network=none \
    python:3.12 \
    python -c "print('hello')"
```

在典型的 Linux 容器运行环境中，底层需要完成一系列类似的操作。

```text
准备镜像文件系统
        │
        ▼
创建独立可写层
        │
        ▼
创建 Namespace
        │
        ▼
配置 Cgroups
        │
        ▼
准备根文件系统和挂载点
        │
        ▼
配置 Capabilities
        │
        ▼
加载 Seccomp 策略
        │
        ▼
执行用户进程
        │
        ▼
回收进程和运行资源
```

实验里有两件事值得再仔细看一遍。一个是两个沙箱都能打开 `/workspace/hello.txt`，另一个是两个沙箱都能监听 8080 端口。

**这两个沙箱仍然共享同一个 Linux 内核。它怎么知道该把文件写到哪里，又该把网络请求交给谁？**

---

## 五、为什么两个沙箱可以拥有完全相同的文件路径？

在第四章的实验里，两个沙箱都往 `/workspace/hello.txt` 写入了自己的主机名。现在回到文章最开始的问题。

两个沙箱都执行下面的代码。

```python
with open("/workspace/hello.txt", "w") as f:
    f.write("Hello")
```

如果把 `/workspace` 下的文件内容换成同一个字符串，又该怎么判断这两次写入落到了哪里？

我们先来看一下没有容器时，Linux 是怎么找到一个文件的。

### 5.1 Linux 如何解析一个文件路径？

假设我们要打开下面的文件。

```text
/workspace/hello.txt
```

Linux 需要从当前进程的根目录开始，依次查找路径中的每一个组成部分。

```text
        /
        │
        ▼
    workspace
        │
        ▼
    hello.txt
        │
        ▼
      inode
        │
        ▼
    文件数据
```

在这个过程中，Linux 还需要处理挂载点、符号链接和权限检查。

请注意刚才这句话。

**Linux 从当前进程的根目录开始查找。**

那么，能不能让不同的进程拥有不同的根目录和挂载视图？

当然可以。

这就是 Mount Namespace 发挥作用的地方。

参考 [Linux 路径解析机制](https://man7.org/linux/man-pages/man7/path_resolution.7.html)。

### 5.2 Mount Namespace 如何隔离文件系统？

假设宿主机上准备了两个目录。

```text
/data/sandboxes/A/rootfs/
/data/sandboxes/B/rootfs/
```

容器运行时为两个沙箱分别建立独立的 Mount Namespace，准备好各自的根文件系统，并切换进程使用的根目录。

```text
                  Host Filesystem
                         │
              /data/sandboxes/
                         │
              ┌──────────┴──────────┐
              ▼                     ▼
           A/rootfs              B/rootfs
              │                     │
       ┌──────┼──────┐       ┌──────┼──────┐
       ▼      ▼      ▼       ▼      ▼      ▼
      usr    etc  workspace usr    etc  workspace
```

沙箱 A 看到的文件系统如下。

```text
/
├── usr
├── etc
└── workspace
```

沙箱 B 看到的文件系统也是这样。

```text
/
├── usr
├── etc
└── workspace
```

但是它们访问相同的路径时，最终可能找到完全不同的文件。

```text
Sandbox A

/workspace/hello.txt
        │
        ▼
/data/sandboxes/A/rootfs/workspace/hello.txt
```

```text
Sandbox B

/workspace/hello.txt
        │
        ▼
/data/sandboxes/B/rootfs/workspace/hello.txt
```

这里用宿主机路径简化展示。实际的 OverlayFS、块设备或者远程存储可以拥有不同的底层组织方式。

Mount Namespace 负责隔离挂载列表，运行时还需要正确配置根目录、挂载内容和挂载传播关系。

参考 [Linux Mount Namespace 文档](https://man7.org/linux/man-pages/man7/mount_namespaces.7.html)。

### 5.3 那么，之前学习的模板镜像共享是怎么结合进来的？

如果每一个沙箱都需要复制一份完整的 Linux 文件系统，运行成本依然很高。

假设一个 Python 模板大小为 5 GB。

```text
100 个沙箱 × 5 GB = 500 GB
```

所以我们在第一篇文章中引入了 OverlayFS。

现在，可以把这两项技术结合起来了。

```text
                 共享只读模板
              Python / NumPy / Git
                         │
                OverlayFS Lower
                         │
           ┌─────────────┴─────────────┐
           ▼                           ▼
      OverlayFS A                 OverlayFS B
           ▲                           ▲
           │                           │
       Upper A                     Upper B
       独立写层                     独立写层
           │                           │
           ▼                           ▼
    Mount Namespace A           Mount Namespace B
           │                           │
           ▼                           ▼
       Sandbox A                   Sandbox B
```

假设两个沙箱执行下面的操作。

| 操作 | 沙箱 A | 沙箱 B | 底层行为 |
|---|---|---|---|
| 读取 Python | 读取 | 读取 | 可以共享模板数据 |
| 读取 NumPy | 读取 | 读取 | 可以共享文件及页缓存 |
| 创建 `hello.txt` | 写入 A | 写入 B | 分别写入独立可写层 |
| 修改模板内的文件 | 修改 | 保持原样 | A 按需复制到自己的上层 |
| 删除模板内的文件 | 删除 | 仍然可见 | A 的上层记录删除状态 |

这就是模板共享和文件系统隔离能够同时成立的原因。

- Mount Namespace 决定进程看到怎样的文件系统。
- OverlayFS 负责组合共享的只读层和独立的可写层。
- ComposeFS 可以进一步减少不同模板之间的重复文件数据。

参考 [Linux OverlayFS 实现文档](https://docs.kernel.org/filesystems/overlayfs.html)。

### 5.4 如果两个沙箱挂载了同一个存储卷呢？

这是一个非常重要的问题。

假设我们给两个沙箱挂载了同一个存储卷。

```text
                  Shared Volume
                 /data/project
                       │
            ┌──────────┴──────────┐
            ▼                     ▼
       Sandbox A              Sandbox B
       /workspace             /workspace
```

此时，沙箱 A 修改了一个文件。

沙箱 B 能看到吗？

只要存储系统的可见性语义和访问权限允许，就可以看到。

即使它们拥有完全独立的 Mount Namespace。

因为平台主动将同一份底层数据挂载给了这两个沙箱。

所以，我们还可以得到一个非常重要的结论。

**文件系统视图相互隔离，并不意味着所有底层文件都必须相互独立。**

沙箱平台可以根据业务需要选择共享哪些文件、哪些目录，以及允许谁修改它们。

这也进一步解释了模板、工作盘和存储卷之间的区别。

| 存储类型 | 主要用途 | 典型共享方式 |
|---|---|---|
| 模板镜像 | 提供初始软件环境 | 多沙箱共享只读数据 |
| 沙箱工作盘 | 保存实例运行期间的修改 | 每个实例独立 |
| 持久化存储卷 | 保存需要跨生命周期保留的数据 | 根据授权独占或共享 |

存储卷可以作为沙箱自己的持久化写空间，也可以用于多个沙箱之间经过授权的数据协作。

参考 [Docker Volume 文档](https://docs.docker.com/engine/storage/volumes/)。

---

## 六、为什么两个沙箱都可以监听 8080 端口？

我们再来看一个例子。

假设两个 Agent 都在开发一个 Web 应用，并执行下面的代码。

```python
from http.server import HTTPServer
from http.server import SimpleHTTPRequestHandler

server = HTTPServer(
    ("0.0.0.0", 8080),
    SimpleHTTPRequestHandler
)

server.serve_forever()
```

如果两个进程运行在普通的 Linux 网络环境中，通常只有第一个进程能够成功监听。

那么，在沙箱里为什么两个进程都可以成功？

### 6.1 Network Namespace

Linux 可以为不同的进程提供独立的网络环境。

每个网络空间有自己的网络设备、IP 地址、路由表、端口和协议栈。下面用一座 Linux 网桥和两对虚拟网卡把它们接起来。

```text
                  Linux Host
                      │
              Physical Network
                      │
                Linux Bridge
                  /        \
                 /          \
             veth A         veth B
                │              │
        ┌───────┴──────┐ ┌─────┴────────┐
        │  Network NS A│ │ Network NS B │
        │              │ │              │
        │ 10.0.0.11    │ │ 10.0.0.12    │
        │              │ │              │
        │ TCP 8080     │ │ TCP 8080     │
        │ 127.0.0.1    │ │ 127.0.0.1    │
        └──────────────┘ └──────────────┘
```

沙箱 A 在自己的网络空间中监听 8080。

沙箱 B 也在自己的网络空间中监听 8080。

因为它们属于不同的网络协议栈，所以不会发生端口冲突。

再让两个沙箱访问完全相同的地址。

```text
http://127.0.0.1:8080
```

两个请求分别回到了各自的回环接口，访问的是各自内部的服务。

参考 [Linux Network Namespace 文档](https://man7.org/linux/man-pages/man7/network_namespaces.7.html)。

### 6.2 那么两个沙箱之间就无法通信了吗？

答案是，仍然可能通信。

第四章的实验只创建了独立的网络空间，没有给它连接外部网络。现在我们给两个沙箱分别接上虚拟网卡，配置 IP 地址。

```text
Sandbox A    10.0.0.11
Sandbox B    10.0.0.12
```

如果网络路由是连通的，又没有配置访问控制，那么沙箱 A 仍然可能通过沙箱 B 的 IP 地址访问它的服务。

```text
Sandbox A
    │
    │ http://10.0.0.12:8080
    │
    ▼
Sandbox B
```

Network Namespace 解决了网络资源的独立性。

我们还需要配置网络访问策略，决定谁可以和谁通信。

对于一个面向多租户的沙箱平台，我会考虑下面这样的默认策略。

| 访问目标 | 默认策略 |
|---|---|
| 沙箱自己的 localhost | 允许 |
| 其他租户的沙箱 | 禁止 |
| 宿主机管理服务 | 禁止 |
| 云平台实例元数据服务 | 禁止 |
| 内部生产数据库 | 禁止 |
| 公网 | 按沙箱策略授权 |
| 指定的软件包镜像源 | 按需允许 |
| 用户明确授权的业务服务 | 按需允许 |

这些能力可以通过网络插件、NetworkPolicy、eBPF、宿主机防火墙、出口代理等机制实现。

在 Kubernetes 中，如果没有其他网络安全机制，且没有配置 NetworkPolicy，默认情况下 Pod 之间的网络访问通常是允许的。NetworkPolicy 也需要底层网络实现提供支持。

参考 [Kubernetes Network Policies](https://kubernetes.io/docs/concepts/services-networking/network-policies/)。

这里还有一个特别值得注意的细节。

**同一个 Kubernetes Pod 里面的多个容器，通常共享同一个网络 Namespace。**

所以它们可以通过 localhost 相互通信，也可能发生端口冲突。

这意味着我们设计沙箱时，必须明确自己的隔离单位到底是进程、容器、Pod，还是虚拟机。

参考 [Kubernetes Pod 网络模型](https://kubernetes.io/docs/concepts/workloads/pods/)。

---

## 七、为什么沙箱里的 root 不一定是宿主机的 root？

假设我们进入一个沙箱，执行下面的命令。

```bash
whoami
```

返回结果如下。

```text
root
```

继续执行。

```bash
id
```

```text
uid=0(root) gid=0(root)
```

这是什么情况？

如果用户在沙箱中拥有 root 权限，还怎么保证安全？

我们首先需要搞清楚 Linux 里的 root 到底是什么。

### 7.1 User Namespace

Linux 使用 UID 和 GID 表示用户及用户组身份。

传统意义上的 root，UID 是 0。

Linux 的 User Namespace 允许在不同的用户空间中使用不同的 UID 映射。

假设我们为两个沙箱分别配置如下映射。

```text
     Sandbox A                    Host

       UID 0    ──────────────► UID 100000
       UID 1    ──────────────► UID 100001
       UID 2    ──────────────► UID 100002
```

```text
     Sandbox B                    Host

       UID 0    ──────────────► UID 200000
       UID 1    ──────────────► UID 200001
       UID 2    ──────────────► UID 200002
```

此时两个沙箱内部看到的用户都是 root。

但是宿主机看到的是两个不同的普通用户。

| 身份 | 沙箱内部 UID | 宿主机 UID |
|---|---:|---:|
| Sandbox A root | 0 | 100000 |
| Sandbox B root | 0 | 200000 |
| Host root | — | 0 |

这样，沙箱 A 可以在自己的权限范围内管理很多资源，同时无法直接获得宿主机 root 的全部权限。

当然，这需要运行时实际启用并正确配置 User Namespace。

并非所有普通容器都默认做了这种 UID 映射。

参考 [Linux User Namespace 文档](https://man7.org/linux/man-pages/man7/user_namespaces.7.html)。

### 7.2 Linux 能不能把 root 权限拆开？

假设我们希望 Agent 在沙箱里面拥有以下能力。

- 安装 Python 软件包。
- 修改自己的工作目录。
- 启动 Web 服务。
- 创建自己的子进程。

但是，我们不希望它拥有管理宿主机网络、加载内核模块等能力。

应该怎么办？

Linux 提供了 **Capabilities** 机制，将大量传统 root 特权拆分为不同的能力。

| Capability | 代表的能力 |
|---|---|
| `CAP_CHOWN` | 修改文件所有者 |
| `CAP_SETUID` | 修改进程用户身份 |
| `CAP_NET_BIND_SERVICE` | 绑定受特权限制的低端口 |
| `CAP_NET_ADMIN` | 管理网络配置 |
| `CAP_SYS_PTRACE` | 执行特定的进程跟踪操作 |
| `CAP_SYS_MODULE` | 管理内核模块 |
| `CAP_SYS_ADMIN` | 大量系统管理操作 |

运行时可以删除不需要的能力，仅保留业务必要的权限。

```text
                  Linux Privileges
                         │
       ┌─────────────────┼─────────────────┐
       ▼                 ▼                 ▼
   文件管理权限       网络管理权限       系统管理权限
       │                 │                 │
    按需保留           删除特权           删除特权
```

它与 User Namespace 还可以结合使用。

一个进程可能在自己的 User Namespace 中拥有某项管理能力，同时对宿主机所属的资源没有对应权限。

参考 [Linux Capabilities 文档](https://man7.org/linux/man-pages/man7/capabilities.7.html)。

到这里，我们已经实现了进程、文件系统、网络和用户身份的隔离。

但是还有一个问题。

如果用户在沙箱里消耗了大量 CPU 和内存，怎么办？

---

## 八、如何保证一个沙箱不会把整台服务器拖垮？

假设我们创建了 100 个沙箱，每个沙箱规格如下。

```text
CPU       1 Core
Memory    2 GiB
Disk      10 GiB
```

某个沙箱中的 Python 程序出现了内存泄漏，不断申请新的内存。

如果没有资源限制，它就有可能导致整个宿主机出现内存不足的问题。

Linux 是怎么解决这个问题的？

### 8.1 Cgroups 是什么？

Cgroups 的全称是 Control Groups，也就是控制组。

它允许 Linux 将一组进程组织在一起，并对这一组进程的资源使用进行统计和限制。

```text
                    Linux Host
                        │
                    Root Cgroup
                        │
          ┌─────────────┼─────────────┐
          ▼             ▼             ▼
       Cgroup A      Cgroup B      Cgroup C
       1 CPU         1 CPU         2 CPU
       2 GiB         2 GiB         4 GiB
          │             │             │
       Python A      Python B      Python C
       Node A        Git B         Bash C
```

注意，一个沙箱里面通常会存在很多进程。

例如，Agent 可能先启动一个 Shell，然后启动 Python、Git、Node.js 和测试工具。

```text
Sandbox A
    │
    └── bash
         ├── python3
         ├── git
         ├── node
         └── pytest
```

我们希望限制的是整个沙箱的资源总量。

这正是 Cgroups 非常适合解决的问题。

### 8.2 如何限制 CPU？

在 Cgroups v2 中，可以通过 `cpu.max` 配置 CPU 时间配额。

假设配置如下。

```text
cpu.max

100000 100000
```

表示对于受该控制器限制的普通调度任务，每 100 毫秒的周期，整个控制组最多可以获得 100 毫秒的 CPU 执行时间。

相当于平均一个 CPU 核心的计算额度。

现在把配额减半。

```text
50000 100000
```

这个沙箱平均能使用半个 CPU 核心的时间。

```text
         100 ms 调度周期

0 ms                 50 ms              100 ms
  │                    │                    │
  ├────────────────────┼────────────────────┤
  │      执行任务       │      配额耗尽       │
  └────────────────────┴────────────────────┘
```

这里展示的是单线程持续运行的简化情况。

如果沙箱内部有多个并行线程，它们可能在多个物理核心上同时运行，更早消耗完这一周期的总额度。

所以我们平时购买的 1 vCPU 沙箱，并不一定意味着平台给它独占绑定了一个物理 CPU 核心。

### 8.3 如何限制内存？

假设我们给沙箱配置以下内存限制。

```text
memory.max

2147483648
```

也就是 2 GiB。

当这个控制组的内存使用达到限制时，Linux 会尝试回收可以释放的内存。

如果仍然无法满足新的内存申请，就可能在这个控制组内部触发 OOM 处理。

```text
          Sandbox A
        Memory 2 GiB
              │
         申请更多内存
              │
              ▼
        尝试内存回收
              │
         能否满足申请？
          /         \
        可以         不可以
         │             │
      继续运行      Cgroup OOM
```

这可以大幅降低单个沙箱耗尽整台宿主机内存的风险。

但平台仍然需要为宿主机内核、运行时和系统服务预留资源，并处理超卖和整机内存压力。

### 8.4 如何限制进程数量？

Cgroups v2 还提供了 `pids.max`。

假设限额为 512。

```text
pids.max

512
```

表示对控制组创建的新任务数量进行限制。

这里的任务也包括线程。

此外，Linux 还提供了 I/O 等资源控制能力。

| 控制项 | 用途 |
|---|---|
| `cpu.max` | CPU 时间配额 |
| `cpu.weight` | CPU 竞争时的相对权重 |
| `memory.max` | 内存使用上限 |
| `memory.high` | 内存压力控制阈值 |
| `pids.max` | 任务数量上限 |
| `io.max` | 块设备读写带宽和 IOPS 限制 |

磁盘容量限制则通常需要配合文件系统配额、独立块设备或者存储系统自身的能力实现。

参考 [Linux Cgroup v2 官方文档](https://docs.kernel.org/admin-guide/cgroup-v2.html)。

到这里，我们可以用两句话记住 Namespace 和 Cgroups 的区别。

**Namespace 决定你看到什么。**

**Cgroups 决定你能用多少。**

但是，即使这两项技术都已经使用，普通容器仍然存在一个非常重要的问题。

---

## 九、为什么普通容器仍然需要额外的安全隔离？

我们已经给每个沙箱配置了独立的文件系统、网络、用户身份和资源配额。

看起来，每个沙箱都像一台独立的 Linux 服务器。

那么，它们还共享什么？

答案是 Linux 内核。

```text
       Sandbox A      Sandbox B      Sandbox C
           │              │              │
         Python         Python         Python
           │              │              │
           └──────────────┼──────────────┘
                          ▼
                  Shared Linux Kernel
                          │
                          ▼
                       Hardware
```

为什么共享 Linux 内核会成为一个安全问题？

我们需要先理解应用程序是如何与操作系统交互的。

### 9.1 什么是系统调用？

假设 Python 执行下面的代码。

```python
with open("/workspace/hello.txt", "r") as f:
    data = f.read()
```

Python 程序无法直接操作底层磁盘。

它需要通过操作系统提供的接口完成这些操作。

在典型的 Linux 环境中，这段代码最终可能涉及以下系统调用。

```text
openat()
read()
close()
```

执行过程可以简化为下面这样。

```text
             Python Application
                     │
                  open()
                     │
               Python Runtime
                     │
               libc / syscall
                     │
        ─────────────┼─────────────
                  用户态
                  内核态
        ─────────────┼─────────────
                     ▼
                Linux Kernel
                     │
                     ▼
                    VFS
                     │
                     ▼
             Filesystem / Cache
                     │
                     ▼
                  Storage
```

CPU 在执行普通用户代码时，通常处于用户态。

当用户程序需要操作系统提供服务时，可以通过系统调用进入内核态。

在 x86-64 Linux 上，这个过程通常会使用 `syscall` 指令。

Linux 内核拥有比用户态应用更高的权限，负责检查请求、访问资源，并返回结果。

### 9.2 普通容器的系统调用由谁处理？

假设三个容器分别执行下面的操作。

```text
Sandbox A    openat()
Sandbox B    mmap()
Sandbox C    socket()
```

它们最终都进入同一个宿主机 Linux 内核。

```text
     Sandbox A     Sandbox B     Sandbox C
          │             │             │
       openat()       mmap()       socket()
          │             │             │
          └─────────────┼─────────────┘
                        ▼
             Host Linux Kernel
             ┌─────────────────┐
             │ VFS             │
             │ Memory Manager  │
             │ Network Stack   │
             │ Process Manager │
             │ Device Drivers  │
             └─────────────────┘
```

Linux 内核会结合当前进程的 Namespace、身份和权限判断操作是否允许。

正常情况下，这些机制能够保证不同容器之间的隔离。

但是，Linux 是一个非常复杂的软件系统。

文件系统、网络协议、内存管理、设备驱动等模块都可能存在缺陷。

对于一个公开的 AI 代码执行平台，我们又必须假设用户提交的代码是不可信的。

这时，所有沙箱都直接使用宿主机内核提供的系统调用接口，就意味着它们共享了一个非常重要的安全边界。

能不能减少沙箱可以使用的内核接口？

可以。

这就是 Seccomp。

---

## 十、能不能只允许沙箱使用一部分系统调用？

假设我们只需要在沙箱里运行一个 Python 数据分析任务。

它可能需要以下能力。

```text
读取文件
写入结果
申请内存
创建线程
获取时间
```

但是它通常不需要直接管理内核模块或者执行系统级管理操作。

那么，我们能不能限制它可以使用的系统调用？

Linux 提供了一项叫作 **Seccomp** 的技术。

它的全称是 Secure Computing Mode。

### 10.1 Seccomp 如何工作？

运行时可以提前为进程配置系统调用过滤规则。

当进程发起系统调用时，Linux 根据规则判断是否允许执行。

```text
              Python Application
                       │
                 System Call
                       │
                       ▼
                 Seccomp Filter
                       │
               是否允许该调用？
                 /           \
                是            否
                │             │
                ▼             ▼
           内核继续处理    返回错误等处理
```

以这份简化的策略为例。

| 系统调用 | 示例策略 |
|---|---|
| `read` | 允许 |
| `write` | 允许 |
| `openat` | 允许 |
| `mmap` | 允许 |
| `close` | 允许 |
| `mount` | 拒绝 |
| `init_module` | 拒绝 |
| `reboot` | 拒绝 |

实际的生产规则要复杂得多，还需要考虑运行时、CPU 架构、系统调用参数以及应用兼容性。

这样，沙箱可以访问的宿主机内核功能范围就缩小了。

### 10.2 既然 Seccomp 可以过滤系统调用，它能不能限制文件路径？

假设我希望 Python 可以打开下面的文件。

```text
/workspace/data.csv
```

但是不能打开其他目录的文件。

能不能通过 Seccomp 配置下面这样的规则？

```text
openat("/workspace/*")    Allow

openat("其他路径")         Deny
```

普通 Seccomp BPF 过滤器无法直接这样做。

为什么？

我们来看一下 `openat()` 的参数。

```c
int openat(
    int dirfd,
    const char *pathname,
    int flags,
    ...
);
```

这里的 `pathname` 是一个指针。

Seccomp 可以检查系统调用编号和直接传入的参数值，但普通过滤程序不能直接解引用这个指针，读取用户态内存中的路径字符串。

所以，Seccomp 更适合限制系统调用及其直接参数。

对于文件访问权限，还需要使用文件系统权限、Mount Namespace 和 Linux Security Modules 等机制。

下面三种机制都能进一步限制访问范围。

| 技术 | 主要能力 |
|---|---|
| AppArmor | 基于路径等信息限制程序访问资源 |
| SELinux | 基于安全标签和策略控制访问 |
| Landlock | 允许进程进一步限制自身及后代的资源访问 |

参考 [Linux Seccomp 官方文档](https://docs.kernel.org/userspace-api/seccomp_filter.html)、[Linux Security Modules](https://docs.kernel.org/admin-guide/LSM/index.html) 和 [Landlock](https://docs.kernel.org/userspace-api/landlock.html)。

现在，我们已经了解了普通 Linux 容器的主要隔离技术。

```text
                   Application
                        │
                 System Calls
                        │
                 Seccomp Filter
                        │
              Linux Security Checks
                        │
            ┌───────────┴───────────┐
            ▼                       ▼
       Namespaces               Cgroups
       资源可见性                资源使用量
            │                       │
            └───────────┬───────────┘
                        ▼
                  Linux Kernel
                        │
                     Hardware
```

但我还有一个问题。

既然共享宿主机 Linux 内核会带来风险。

**能不能让沙箱里的应用程序，连宿主机 Linux 内核提供的系统调用接口都不能直接使用？**

这就是 gVisor 非常有意思的地方。

---

## 十一、Google gVisor 到底做了什么？

第一次接触 gVisor 的时候，我看到它被描述为一个用户态内核。

当时我有一个疑问。

内核不是应该运行在内核态吗？

为什么还会有用户态内核？

我们先抛开这些术语，来看一个非常简单的例子。

### 11.1 假设我们自己实现一个 Linux 内核接口

假设 Python 执行下面的代码。

```python
import os

print(os.getpid())
```

正常情况下，这个请求会由 Linux 内核处理。

```text
Python
   │
getpid()
   │
   ▼
Linux Kernel
   │
   ▼
返回 PID
```

现在，我们在 Python 和宿主机 Linux 内核之间增加一个组件。

这个组件负责接管应用发起的系统调用。

当 Python 调用 `getpid()` 时，它可以直接从自己维护的进程信息中返回 PID。

```text
Python
   │
getpid()
   │
   ▼
我们实现的内核组件
   │
   ▼
返回虚拟 PID
```

这次操作甚至可能完全不需要宿主机执行对应的 `getpid()` 系统调用。

那么，能不能继续实现其他功能？

```text
openat()
read()
write()
mmap()
socket()
fork()
execve()
```

如果我们实现了足够多的 Linux 系统调用语义，就有机会让普通的 Linux 应用运行在这个组件之上。

这就是理解 gVisor 最直观的方式。

### 11.2 gVisor 的核心组件 Sentry

gVisor 使用 Go 实现了一个名为 **Sentry** 的用户态应用内核。

它负责实现应用程序需要的大量 Linux 内核功能。

包括进程管理、内存管理、文件系统、网络协议栈和信号处理等。

```text
              Sandbox Application
             Python / Node / Java
                       │
                Linux System Calls
                       │
                       ▼
             ┌───────────────────┐
             │      Sentry       │
             │                   │
             │ Process Manager   │
             │ Memory Manager    │
             │ Virtual FS        │
             │ Network Stack     │
             │ Signal Handling   │
             └───────────────────┘
                       │
                受限制的宿主机接口
                       │
                       ▼
                 Host Linux
                       │
                    Hardware
```

对于沙箱里的 Python 来说，它依然认为自己运行在一个 Linux 环境中。

但是，它请求的很多操作已经由 Sentry 接管。

Sentry 自己则作为宿主机上的用户态程序运行，并受到 Namespace、Seccomp 等机制的进一步限制。

这也解释了为什么它被称为用户态内核。

它向沙箱内应用提供了操作系统内核的接口和行为，同时又是宿主机上的用户态软件。

参考 [gVisor Security Model](https://gvisor.dev/docs/architecture_guide/security/)。

### 11.3 Python 发起系统调用时，gVisor 是怎么接管的？

这里有一个更深层次的问题。

Python 最终执行的是 CPU 的 `syscall` 指令。

这个指令本来就会进入操作系统内核。

一个普通的用户态程序，怎么接管它？

gVisor 提供了不同的底层执行平台。

| 平台 | 基本原理 |
|---|---|
| ptrace | 通过 Linux 进程跟踪机制截获系统调用，属于早期方案 |
| systrap | 结合 Seccomp 和信号机制，将系统调用交给 gVisor 处理 |
| KVM | 使用硬件虚拟化能力管理应用执行和地址空间切换 |

其中，systrap 已经在 2023 年取代 ptrace，成为 gVisor 的默认平台。

我们以 systrap 为例，简化一下执行过程。

```text
             Python Application
                      │
               syscall 指令
                      │
                      ▼
              Host Linux Kernel
                      │
                Seccomp Trap
                      │
                   SIGSYS
                      │
                      ▼
             gVisor 执行平台
                      │
                      ▼
                 Sentry
                      │
              实现系统调用语义
                      │
                      ▼
              返回应用执行结果
```

这里有一个容易忽略的细节。

使用 systrap 时，CPU 仍然会进入宿主机内核，宿主机负责完成系统调用截获等工作。

关键区别在于，应用原本请求的系统调用不会直接按照应用提供的参数，在宿主机内核中继续执行。

gVisor 会接管请求，并按照自己的实现完成相应操作。

参考 [gVisor Platform Guide](https://gvisor.dev/docs/architecture_guide/platforms/)。

### 11.4 gVisor 如何读取文件？

现在，我们重新执行最开始的代码。

```python
with open("/workspace/hello.txt", "r") as f:
    data = f.read()
```

在普通容器中，文件访问大致如下。

```text
Python
   │
   ▼
Host Linux VFS
   │
   ▼
Host Filesystem
```

在 gVisor 中，中间增加了一套由 Sentry 管理的虚拟文件系统。

```text
Python
   │
   ▼
Sentry VFS
   │
   ▼
授权的文件系统访问机制
   │
   ▼
Host Filesystem
```

gVisor 中还有一个非常重要的组件，叫作 **Gofer**。

我们可以将它理解为负责向沙箱提供文件系统访问能力的独立进程。

在传统的 Gofer 代理模式下，文件操作可以通过 RPC 完成。

```text
     Sandbox
        │
        ▼
      Sentry
        │
       RPC
        │
        ▼
      Gofer
        │
        ▼
  Host Filesystem
```

但是，如果每一次文件访问都需要跨进程通信，文件密集型应用的性能就可能受到影响。

所以 gVisor 还实现了 Directfs。

Gofer 可以将经过授权的挂载点文件描述符交给 Sentry，Sentry 再使用基于文件描述符的系统调用访问这些文件。

```text
                 Gofer
                   │
            提供授权目录的 FD
                   │
                   ▼
Python ────────► Sentry
                   │
              openat / read
                   │
                   ▼
            指定的文件系统
```

目前 `runsc` 默认启用了 Directfs。

这意味着 gVisor 在设计上也需要平衡隔离强度和文件系统访问性能。

参考 [gVisor Filesystem Guide](https://gvisor.dev/docs/user_guide/filesystem/)。

### 11.5 gVisor 还能共享物理内存吗？

当然可以。

现在我们又回到了上一篇文章研究的问题。

假设两个独立的 gVisor 沙箱都需要读取相同的 Node.js 可执行文件。

```text
       Sandbox A                 Sandbox B
           │                         │
        Sentry A                  Sentry B
           │                         │
           ▼                         ▼
       File Mapping A           File Mapping B
           │                         │
           └────────────┬────────────┘
                        ▼
                Host Page Cache
                        │
                   Physical Page
```

只要底层文件、映射方式和运行时实现满足共享条件，宿主机依然可以让它们映射到同一批物理页。

这里非常有意思。

两个沙箱拥有独立的 Sentry、进程管理和虚拟地址空间，却仍然可以共享宿主机上的只读物理页。

这与我们前面研究的内存共享完全兼容。

参考 [gVisor Resource Model](https://gvisor.dev/docs/architecture_guide/resources/)。

### 11.6 为什么不把所有沙箱都切换为 gVisor？

因为它也有自己的代价。

假设我们执行一段纯计算代码。

```python
result = 0

for i in range(10_000_000):
    result += i
```

其中大部分工作都在用户态完成。

如果没有大量系统调用，gVisor 额外引入的开销可能相对有限。

但是，如果程序要频繁地与内核交互，情况就不同了。

```text
打开文件
查询文件属性
创建进程
执行网络请求
进行大量系统调用
```

就可能产生更多的处理和切换开销。

除此之外，Sentry 需要自己实现 Linux 内核接口，因此它与原生 Linux 的功能兼容性也存在差异。

这就引出了另外一个问题。

既然我们希望每个沙箱拥有自己的内核，又希望能够直接使用真正的 Linux 内核。

**为什么不给每个沙箱启动一台虚拟机呢？**

---

## 十二、Firecracker 为什么要给每个沙箱一台虚拟机？

以 KVM 和 QEMU 组成的传统虚拟化方案为例。

每个沙箱都可以拥有自己的 Linux 内核。

```text
        Virtual Machine A         Virtual Machine B
        ┌────────────────┐        ┌────────────────┐
        │ Python A       │        │ Python B       │
        │                │        │                │
        │ Guest Linux A  │        │ Guest Linux B  │
        │                │        │                │
        │ Virtual CPU    │        │ Virtual CPU    │
        │ Virtual Memory │        │ Virtual Memory │
        │ Virtual Disk   │        │ Virtual Disk   │
        └───────┬────────┘        └───────┬────────┘
                │                         │
                └────────────┬────────────┘
                             ▼
                       KVM / Host
                             │
                          Hardware
```

用户 A 的 Python 程序调用 `openat()` 时，由虚拟机 A 内部的 Linux 内核处理。

用户 B 的 Python 程序调用 `openat()` 时，由虚拟机 B 内部的 Linux 内核处理。

即使用户 A 在自己的虚拟机里面拥有完整的 root 权限，虚拟机内部的权限仍然受到外层硬件虚拟化边界约束。

这看起来非常适合运行不可信代码。

但是，传统虚拟机也存在不少资源开销。

- 每个虚拟机需要自己的内核。
- 需要准备和管理虚拟硬件。
- 启动操作系统需要时间。
- 虚拟设备和管理程序本身存在额外开销。

如果我们需要在一台服务器上运行数百个甚至更多的沙箱，怎么办？

AWS 开源的 Firecracker 就是为这类场景设计的轻量级虚拟化技术。

### 12.1 Firecracker 到底是什么？

Firecracker 是一个 VMM。

VMM 的全称是 Virtual Machine Monitor，虚拟机监控器。

在经典的 Linux KVM 部署方式下，它运行在宿主机用户态，使用 KVM 创建和管理轻量级虚拟机。

这种虚拟机通常被称为 **microVM**。

Firecracker 针对云端函数、容器和多租户工作负载，精简了通用虚拟机需要支持的设备和管理功能。

```text
              Firecracker microVM
             ┌────────────────────┐
             │   AI Application   │
             │                    │
             │    Guest Linux     │
             │                    │
             │ vCPU    Memory     │
             │ Disk    Network    │
             └──────────┬─────────┘
                        │
                Firecracker VMM
                        │
                       KVM
                        │
                   Host Linux
                        │
                     Hardware
```

与完整的桌面虚拟机相比，一个运行 Python 的沙箱通常不需要显卡显示、USB 控制器、声卡、鼠标、键盘等大量传统硬件设备。

它只需要足够的计算、内存、磁盘、网络和必要的通信能力。

精简这些设备模型，可以降低运行开销，也可以减少需要维护和保护的虚拟设备接口。

参考 [Firecracker 官方介绍](https://firecracker-microvm.github.io/)。

### 12.2 KVM 到底做了什么？

KVM 的全称是 Kernel-based Virtual Machine。

现代 CPU 提供了硬件虚拟化能力，例如 Intel VT-x 和 AMD-V。

KVM 利用这些能力，让虚拟机运行自己的操作系统。

假设虚拟机运行下面的程序。

```python
a = 10
b = 20

print(a + b)
```

这里面的普通计算指令可以直接在物理 CPU 上执行。

当涉及需要虚拟化层处理的特定事件时，CPU 可以从 Guest 执行环境退出，由 KVM 或用户态 VMM 接管。

```text
             Physical CPU
                  │
           Guest 执行环境
                  │
          执行普通 CPU 指令
                  │
        发生需要处理的特定事件
                  │
                  ▼
                VM Exit
                  │
                  ▼
             KVM / VMM
                  │
              处理完成
                  │
                  ▼
                VM Entry
```

这里有一个非常关键的区别。

**虚拟机里面的普通 Linux 系统调用，并不必然导致 VM Exit。**

例如虚拟机里的 Python 调用 `getpid()`，通常可以直接进入虚拟机自己的 Linux 内核并返回。

整个过程都可以发生在 Guest 环境中。

这也是为什么硬件虚拟化可以拥有相当好的 CPU 执行性能。

### 12.3 虚拟机内部的 Linux 内核已经有最高权限，为什么不能直接访问宿主机内存？

这个问题可以从[上一篇文章里的虚拟内存](/zh/sandbox-memory-sharing/)讲起。

在普通的 Linux 进程中，我们学习过下面这个地址转换过程。

```text
Virtual Address
      │
      ▼
   Page Table
      │
      ▼
Physical Address
```

Linux 内核负责管理页表。

那么，如果虚拟机内部也运行了一个 Linux 内核，它是不是也可以随意修改页表，将自己的虚拟地址映射到宿主机的任意物理地址？

答案是，在典型的硬件辅助虚拟化环境中，它还需要经过第二层地址转换。

---

## 十三、深入理解虚拟机的内存隔离：EPT 与 NPT

我们先定义三个概念。

| 名称 | 全称 | 含义 |
|---|---|---|
| GVA | Guest Virtual Address | 虚拟机内部进程看到的虚拟地址 |
| GPA | Guest Physical Address | 虚拟机内部内核看到的物理地址 |
| HPA | Host Physical Address | 宿主机的物理地址 |

普通 Linux 进程主要涉及一层地址转换。

而在采用二阶段地址转换的虚拟化环境中，过程如下。

```text
       Guest Virtual Address
                 │
                 ▼
          Guest Page Table
                 │
                 ▼
       Guest Physical Address
                 │
                 ▼
              EPT / NPT
                 │
                 ▼
        Host Physical Address
```

两层映射由不同的组件管理。

- 第一层页表由虚拟机内部的 Linux 内核管理。
- 第二层地址映射由宿主机虚拟化层管理，并由硬件执行。

Intel 将相关机制称为 EPT，Extended Page Tables。

AMD 将其称为 NPT，Nested Page Tables。

### 13.1 两个虚拟机可以拥有相同的物理地址吗？

可以。

假设现在有两个 microVM。

两个虚拟机内部的 Python 进程都访问相同的虚拟地址。

```text
0x70002008
```

甚至它们内部的 Linux 内核都将这个地址映射到相同的 Guest 物理页。

```text
0x00064008
```

把两次地址转换画在一起，就能看到差别。

```text
         microVM A                    microVM B

      GVA 0x70002008               GVA 0x70002008
              │                            │
       Guest Page Table A          Guest Page Table B
              │                            │
              ▼                            ▼
      GPA 0x00064008               GPA 0x00064008
              │                            │
            EPT A                        EPT B
              │                            │
              ▼                            ▼
      HPA 0x10064008               HPA 0x30064008
```

最终，它们访问的是两块不同的宿主机物理内存。

| 地址类型 | microVM A | microVM B |
|---|---|---|
| Guest 虚拟地址 | `0x70002008` | `0x70002008` |
| Guest 物理地址 | `0x00064008` | `0x00064008` |
| Host 物理地址 | `0x10064008` | `0x30064008` |

现在，假设用户 A 已经完全控制了自己虚拟机内部的 Linux 内核。

它甚至可以任意修改第一层页表。

但它能够直接修改宿主机维护的第二层页表吗？

正常情况下不可以。

因此，即使虚拟机内部认为自己正在访问某个物理地址，这个地址最终仍然需要经过外层虚拟化机制的转换和权限检查。

**虚拟机内部所谓的物理内存，对于宿主机来说，依然是一份经过映射的资源。**

这就是硬件虚拟化能够提供额外内存隔离边界的重要原因。

参考 [Linux KVM x86 MMU 官方文档](https://docs.kernel.org/virt/kvm/x86/mmu.html)。

### 13.2 那么 microVM 之间还能共享物理内存吗？

我们再把问题反过来。

假设两个虚拟机中的某一页，保存了完全相同的 Python 解释器代码。

能不能让它们最终指向同一个宿主机物理页？

从地址映射原理上来说，是可以的。

```text
         microVM A                 microVM B

         Guest Page               Guest Page
              │                        │
              ▼                        ▼
            EPT A                    EPT B
              │                        │
              └───────────┬────────────┘
                          ▼
                 Shared Physical Page
                       Read Only
```

如果虚拟化平台通过相同的只读后端、共享快照或者合适的写时复制机制建立映射，就有机会共享物理页。

当其中一个虚拟机需要修改数据时，再为它提供独立的物理页。

这和上一篇文章中的 COW 原理可以联系起来。

当然，实际能够共享哪些内存，取决于 VMM、内存后端、快照恢复方式和安全策略。

跨租户内存去重还需要评估侧信道等安全风险。

现在再看这两个虚拟机。

**资源共享和资源隔离可以同时存在。决定安全性的关键，在于谁能够访问这些资源，以及谁拥有修改映射和权限的能力。**

---

## 十四、虚拟机又是怎么访问宿主机磁盘和网络的？

现在虚拟机已经拥有自己的 Linux 内核、自己的进程、自己的页表。

但是，真正的 SSD 和物理网卡仍然安装在宿主机上。

虚拟机怎么访问这些硬件？

### 14.1 虚拟块设备

假设宿主机上有两个磁盘镜像文件。

```text
/data/vm-A/rootfs.ext4
/data/vm-B/rootfs.ext4
```

Firecracker 可以将这些文件分别提供给对应的虚拟机作为虚拟块设备。

```text
             microVM A
                 │
            Guest Linux
                 │
              /dev/vda
                 │
             virtio-blk
                 │
                 ▼
          Firecracker VMM
                 │
                 ▼
       /data/vm-A/rootfs.ext4
                 │
                 ▼
              Host SSD
```

此时，虚拟机内部的 Linux 可以像操作普通磁盘一样，在虚拟块设备上使用 ext4 文件系统。

再让 Python 往同一个文件里写数据。

```python
with open("/workspace/hello.txt", "w") as f:
    f.write("Hello")
```

典型的块设备访问过程可以简化为下面这样。

```text
Python
   │
   ▼
Guest Linux VFS
   │
   ▼
Guest ext4
   │
   ▼
Guest Page Cache / Block Layer
   │
   ▼
virtio-blk
   │
   ▼
Firecracker
   │
   ▼
Host Storage Backend
```

这里有一个与 gVisor 非常不同的地方。

在这种基于虚拟块设备的方案中，虚拟机内部自己的 Linux 内核负责解析 `/workspace/hello.txt`。

底层 VMM 主要处理的是块设备读写请求。

它通常不需要理解 Guest 内部这个文件的路径。

### 14.2 Virtio 是什么？

如果每一次磁盘和网络操作，都需要完整模拟一套真实硬件，开销会比较高。

所以虚拟化技术中广泛使用了 Virtio。

Virtio 提供了一套面向虚拟化环境的设备接口。

Guest 内核中的驱动与宿主机一侧的设备实现，可以通过共享内存中的队列交换请求。

这些队列叫作 Virtqueue。

```text
        Guest Linux
             │
        Virtio Driver
             │
             ▼
    ┌──────────────────┐
    │    Virtqueue     │
    │                  │
    │    Request 1     │
    │    Request 2     │
    │    Request 3     │
    └──────────────────┘
             │
             ▼
      Virtual Device
             │
             ▼
       Storage / NIC
```

我们在这里又看到了共享内存。

虚拟机和设备实现之间，可以通过受控的共享内存区域高效通信。

整个虚拟机的其他内存依然受到虚拟化边界保护。

参考 [Linux Virtio 官方文档](https://docs.kernel.org/driver-api/virtio/virtio.html)。

### 14.3 microVM 的网络隔离

Firecracker 的网络也可以通过类似的方式实现。

```text
           microVM A
               │
          Guest TCP/IP
               │
           virtio-net
               │
               ▼
          Firecracker
               │
           TAP Device
               │
               ▼
        Host Network Stack
               │
        Firewall / Routing
               │
               ▼
          Physical NIC
```

每个 microVM 可以拥有自己的虚拟网卡、IP 地址、路由表和网络协议栈。

宿主机再负责外层的网络连接和访问控制。

所以，即使使用了硬件虚拟化，沙箱平台依然需要配置网络安全策略。

虚拟机可以隔离操作系统，应用所获得的网络访问权限仍然由平台负责管理。

---

## 十五、主流沙箱产品如何选择隔离技术？

研究到这里，我们终于可以看懂现在业界的各种沙箱产品了。

它们虽然都叫 Sandbox，但底层采用的技术路线可能完全不同。

### 15.1 普通容器、gVisor 和 microVM 的区别

我们先把三种架构放在一起。

#### 第一种，普通 Linux 容器

```text
┌──────────────┐ ┌──────────────┐
│ Application A│ │ Application B│
│              │ │              │
│ Namespace A  │ │ Namespace B  │
│ Cgroup A     │ │ Cgroup B     │
└──────┬───────┘ └──────┬───────┘
       │                │
       └────────┬───────┘
                ▼
        Host Linux Kernel
                │
             Hardware
```

#### 第二种，gVisor 沙箱

```text
┌──────────────┐ ┌──────────────┐
│ Application A│ │ Application B│
│              │ │              │
│   Sentry A   │ │   Sentry B   │
└──────┬───────┘ └──────┬───────┘
       │                │
       └────────┬───────┘
                ▼
        Host Linux Kernel
                │
             Hardware
```

#### 第三种，Firecracker microVM

```text
┌──────────────┐ ┌──────────────┐
│ Application A│ │ Application B│
│              │ │              │
│ Guest Linux A│ │ Guest Linux B│
└──────┬───────┘ └──────┬───────┘
       │                │
  Firecracker A    Firecracker B
       │                │
       └────────┬───────┘
                ▼
         KVM / Host Linux
                │
             Hardware
```

我们用一张表格进行对比。

| 能力 | 普通 Linux 容器 | gVisor | Firecracker microVM |
|---|---|---|---|
| 主要隔离机制 | Linux 内核安全机制 | 用户态应用内核 | 硬件虚拟化 |
| 每个沙箱独立 Linux 内核 | 否 | 独立 Sentry，重实现 Linux 接口 | 是 |
| 应用系统调用处理者 | 宿主机 Linux | Sentry | Guest Linux |
| 应用直接使用宿主机系统调用接口 | 是，受策略限制 | 通过 Sentry 接管 | 由 Guest 内核处理 |
| 独立网络协议栈 | Network Namespace | 通常使用用户态 Netstack | Guest Linux 网络栈 |
| Linux 兼容性 | 高，受宿主机和权限限制 | 部分接口存在差异 | 高，取决于 Guest 配置 |
| 启动开销 | 通常较低 | 通常较低 | 需要启动或恢复虚拟机 |
| 基础内存开销 | 通常较低 | 需要 Sentry 等组件 | 需要 Guest 内核和 VMM |
| 硬件虚拟化要求 | 无 | systrap 模式不需要 | 经典 KVM 模式需要 |
| 共享宿主机文件页缓存 | 较直接 | 支持符合条件的映射 | 取决于存储及内存后端 |
| 主要安全边界 | 宿主机内核 | Sentry 与受限宿主机接口 | Guest、虚拟硬件、VMM 和虚拟化层 |

实际性能和资源开销需要结合工作负载测试，尤其是文件密集型任务、网络任务和内存快照恢复任务。

### 15.2 Kata Containers 又是什么？

在 Kubernetes 的安全容器领域，我们还经常听到一个名字。

Kata Containers。

它的核心思路是，在虚拟机内部运行容器。

```text
                    Kubernetes
                         │
                       Pod A
                         │
                 Kata Runtime
                         │
                         ▼
               Lightweight VM
              ┌─────────────────┐
              │   Container A   │
              │   Container B   │
              │                 │
              │   Guest Linux   │
              └─────────────────┘
                         │
                     Hypervisor
                         │
                        KVM
```

对 Kubernetes 来说，它依然在管理 Pod 和容器。

而底层运行时会为 Pod 建立虚拟机隔离环境。

所以，Kata Containers 和 Firecracker 其实处在不同的技术层次。

| 技术 | 定位 |
|---|---|
| KVM | Linux 内核提供的硬件虚拟化能力 |
| Firecracker | 轻量级虚拟机监控器 |
| QEMU | 通用虚拟机监控器及设备模拟器 |
| Cloud Hypervisor | 面向云工作负载的虚拟机监控器 |
| Kata Containers | 将虚拟机隔离与容器运行时体系结合 |
| gVisor | 用户态应用内核及沙箱运行时 |
| runc | 基于 Linux 原生隔离机制的 OCI 容器运行时 |

参考 [Kata Containers 虚拟化架构](https://github.com/kata-containers/kata-containers/blob/main/docs/design/virtualization.md)。

### 15.3 主流沙箱产品的技术选型

根据目前各产品公开的技术资料，可以整理出下面这张表。

| 产品 | 公开的隔离技术 | 隔离单位 |
|---|---|---|
| [E2B](https://e2b.dev/resources/firecracker-vs-gvisor-for-ai-agent-sandboxes) | Firecracker microVM | 每个沙箱独立 microVM |
| [AWS Bedrock AgentCore Runtime](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-sessions.html) | 独立 microVM | 每个运行会话 |
| [Google GKE Sandbox](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/sandbox-pods) | gVisor 或 microVM | Pod |
| [Modal Sandbox](https://modal.com/docs/guide/runtime-and-platform) | gVisor 或硬件虚拟化 VM | Sandbox |
| [Kata Containers](https://github.com/kata-containers/kata-containers/blob/main/docs/design/virtualization.md) | 轻量级虚拟机 | Kubernetes Pod |
| 普通 Docker 容器 | Namespace、Cgroups、Capabilities 等 | 容器 |

同一款沙箱产品，也可能同时提供多种不同的隔离底座。

例如 Modal 既支持 gVisor，也支持独立的虚拟机运行时。

因为不同的 Agent 对运行环境有不同的要求。

一个只需要运行 Python 数据分析任务的 Agent，与一个需要启动 Docker、数据库、复杂构建工具的编程 Agent，对 Linux 内核兼容性的要求是不同的。

### 15.4 除了这些，还有其他隔离方式吗？

还有一种非常值得了解的技术。

WebAssembly，简称 WASM。

它采用了另外一条技术路线。

```text
             WASM Application
                     │
                Linear Memory
                     │
                WASM Runtime
                     │
             Explicit Host APIs
                     │
                  Host OS
```

WASM 模块拥有受约束的线性内存，通过运行时明确提供的接口访问外部资源。

例如，在 Wasmtime 的 WASI 实现中，可以只向模块授予指定目录的访问权限。

这种方式非常适合执行插件、函数和经过适配的计算任务。

如果 Agent 需要运行完整的 Linux 软件生态，包括任意原生二进制程序、Shell 和复杂系统工具，通常还是需要考虑容器、gVisor 或者虚拟机。

参考 [Wasmtime Security Model](https://docs.wasmtime.dev/security.html)。

---

## 十六、有了 microVM，Agent 就安全了吗？

我们先来看一个非常现实的场景。

假设我们给 Agent 分配了一台完全独立的 Firecracker microVM。

它拥有自己的操作系统、内存、磁盘和网络。

硬件虚拟化隔离也完全正常。

但是，为了让 Agent 能够完成研发任务，我们又给它配置了以下资源。

```text
Git Repository Token
Database Credentials
Cloud Access Credentials
Object Storage Permissions
Internal Network Access
```

现在，Agent 从网上下载了一段不可信代码，并在自己的沙箱内部执行。

这段代码能够读取沙箱内部已经获得授权的资源吗？

当然可能。

它甚至不需要突破虚拟机隔离边界。

这也是 Agent 沙箱容易被忽略的一个边界。

**我们不仅需要保护沙箱外面的资源，也需要管理主动交给沙箱的权限。**

### 16.1 沙箱至少需要考虑七个维度的隔离

| 隔离维度 | 需要解决的问题 | 典型实现 |
|---|---|---|
| 计算隔离 | 能否干扰其他用户的任务 | Cgroups、CPU 调度、限额 |
| 内存隔离 | 能否读取其他用户的内存 | MMU、页表、EPT、NPT |
| 存储隔离 | 能否读取或修改其他用户的数据 | Mount Namespace、独立工作盘、存储权限 |
| 网络隔离 | 能否访问未授权的服务 | NetworkPolicy、防火墙、出口代理 |
| 内核隔离 | 不可信程序能够接触哪些内核接口 | Seccomp、gVisor、microVM |
| 身份隔离 | Agent 可以代表谁访问哪些资源 | 独立身份、短期凭据、最小权限 |
| 生命周期隔离 | 下一个用户能否获得上一个用户留下的数据 | 实例销毁、状态清理、快照管理 |

例如，AWS AgentCore Runtime 的安全实践也特别强调了会话边界，以及运行环境内部执行角色凭据的暴露范围。

参考 [AWS AgentCore Runtime Security Best Practices](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-security-best-practices.html)。

### 16.2 为什么做了预热池之后，隔离问题反而更值得关注？

现在我们把前面几篇文章的内容全部串起来。

为了提高沙箱创建速度，我们可能提前准备一批已经启动的沙箱。

```text
                   Warm Pool
                       │
          ┌────────────┼────────────┐
          ▼            ▼            ▼
       Sandbox 1    Sandbox 2    Sandbox 3
       Python Ready Python Ready Python Ready
```

当用户 A 发起请求时，直接分配 Sandbox 1。

用户使用完成后，我们希望回收 Sandbox 1，下次再分配给用户 B。

那么，有一个非常重要的问题。

我们怎么证明 Sandbox 1 已经恢复到了最初的干净状态？

我们需要考虑的内容包括。

| 资源 | 用户 A 可能留下的状态 |
|---|---|
| 文件系统 | 上传的文件、生成的代码 |
| 内存 | Python 变量、模型输入、业务数据 |
| 进程 | 后台任务、子进程 |
| 网络 | 已建立的连接、监听端口 |
| 环境变量 | 用户凭据、访问 Token |
| 临时目录 | 缓存、中间计算结果 |
| 文件描述符 | 仍然打开的文件、连接 |
| 共享内存 | 其他进程留下的数据 |
| 身份 | 临时授权、已经签发的访问凭证 |

仅仅删除 `/workspace` 目录显然是不够的。

对于不可信的多租户场景，一个更容易验证的设计是维护干净的预热实例，以及经过审核的初始快照。

```text
                  Clean Template
                        │
                 Clean Snapshot
                        │
              ┌─────────┴─────────┐
              ▼                   ▼
          Sandbox A           Sandbox B
              │                   │
          用户 A 使用          用户 B 使用
              │                   │
              ▼                   ▼
           销毁实例             销毁实例
```

用户运行期间产生的私有状态，在会话结束后按照生命周期策略销毁或保存到该用户自己的持久化空间。

新的沙箱从干净的初始状态创建，并重新初始化实例身份、随机数状态和访问凭据等信息。

这也是我们未来研究内存模板时，必须解决的一个重要问题。

---

## 十七、回到我们的 OpenSandbox，应该怎么理解整个隔离架构？

回到我们在前两篇文章中研究的 [OpenSandbox](https://github.com/OpenSandbox-Labs/OpenSandbox)。假设让我们重新设计这个沙箱平台，应该先从哪里入手？

看完上面几种实现，很容易一上来就问这三个问题。

```text
应该使用 Docker？
应该使用 gVisor？
应该使用 Firecracker？
```

我们可以先把整个隔离问题分层。

```text
                    Agent
                       │
                       ▼
               Sandbox Control Plane
               身份、授权、配额、生命周期
                       │
                       ▼
                Sandbox Runtime
          ┌────────────┼────────────┐
          ▼            ▼            ▼
        runc        gVisor       microVM
          │            │            │
          └────────────┼────────────┘
                       ▼
                Resource Isolation
              CPU / Memory / IO
                       │
          ┌────────────┴────────────┐
          ▼                         ▼
    Storage Isolation         Network Isolation
    模板、工作盘、存储卷        网络策略、出口控制
          │                         │
          └────────────┬────────────┘
                       ▼
                   Host Linux
                       │
                    Hardware
```

如果继续沿着我们之前研究的 gVisor 技术路线，那么可以重点考虑下面这些能力。

| 能力 | 可以采用的技术 |
|---|---|
| 沙箱模板共享 | ComposeFS、EROFS |
| 沙箱独立写层 | OverlayFS |
| 文件页缓存共享 | Linux Page Cache |
| 初始化内存共享 | Snapshot、私有映射、COW，待验证 |
| 应用内核隔离 | gVisor Sentry |
| 进程隔离 | gVisor 进程模型、Linux Namespace |
| CPU 和内存限制 | Cgroups v2 |
| 网络隔离 | gVisor Netstack、外层网络策略 |
| 文件访问控制 | Sentry VFS、Gofer、Directfs |
| 宿主机接口限制 | Seccomp、Capabilities、LSM |
| 多租户身份隔离 | 独立工作区、授权体系、短期凭据 |
| 沙箱回收 | 干净模板恢复、私有状态清理 |

这里是一份技术设计思路，具体哪些能力已经实现、哪些需要进一步验证，还要结合实际运行环境判断。

如果未来需要更完整的 Linux 兼容性或者硬件虚拟化边界，还可以在同样的管控体系下考虑引入 microVM 运行时。

---

## 十八、同一次文件读取，谁在解析路径？

经过前面这么多内容，我们已经学习了不少技术名词。

```text
Namespace
Cgroups
Capabilities
Seccomp
Sentry
Gofer
KVM
EPT
Virtio
Firecracker
```

现在，让我们暂时忘掉这些名词。

重新回到最开始的一行 Python 代码。

```python
with open("/workspace/hello.txt", "r") as f:
    print(f.read())
```

这次只追踪一件事。

**这行代码到底交给谁来处理？**

### 普通 Linux 容器

```text
Python
   │
   ▼
宿主机 Linux 内核
   │
   ▼
根据进程的挂载视图和权限
找到对应的文件
```

### gVisor 沙箱

```text
Python
   │
   ▼
Sentry 用户态内核
   │
   ▼
解析沙箱内部的文件路径
   │
   ▼
通过受限制的宿主机接口访问文件
```

### 使用虚拟块设备的 Firecracker microVM

```text
Python
   │
   ▼
虚拟机自己的 Linux 内核
   │
   ▼
解析虚拟机内部的文件路径
   │
   ▼
访问虚拟块设备
   │
   ▼
Firecracker 和宿主机存储
```

这三种技术的核心区别，其实已经非常清楚了。

| 技术路线 | 核心思想 |
|---|---|
| 普通容器 | 让同一个 Linux 内核为不同进程提供独立、受限制的资源视图 |
| gVisor | 为沙箱提供一个独立的用户态应用内核，接管应用的系统调用 |
| Firecracker | 为沙箱提供一台轻量级虚拟机，让它运行自己的 Linux 内核 |

---

## 十九、回到那两个同名文件

最后，我们把这三篇文章放到一起。

第一篇文章，我们研究了沙箱的模板镜像共享。

```text
100 个沙箱
     │
     ▼
共享一份只读文件数据
```

第二篇文章，我们研究了沙箱的内存共享。

```text
100 个沙箱
     │
     ▼
共享一批只读物理内存页
```

第三篇文章，我们研究了沙箱的隔离。

```text
100 个沙箱
     │
     ▼
各自拥有独立的资源视图和访问权限
```

把三张图放在一起，最上面是我们希望复用的初始数据，下面是需要为每个沙箱单独维护的状态。

```text
                      物理服务器

              ┌───────────────────────┐
              │       共享资源         │
              │                       │
              │    Python 文件        │
              │    NumPy 文件         │
              │    模型文件            │
              │    文件页缓存          │
              │    干净的初始快照      │
              └───────────┬───────────┘
                          │
             ┌────────────┼────────────┐
             ▼            ▼            ▼
         Sandbox A    Sandbox B    Sandbox C
         ─────────    ─────────    ─────────
         独立进程      独立进程      独立进程
         独立地址空间  独立地址空间  独立地址空间
         独立可写层    独立可写层    独立可写层
         独立网络      独立网络      独立网络
         独立身份      独立身份      独立身份
         独立资源配额  独立资源配额  独立资源配额
```

现在可以回答开头的问题了。

按开头的顺序，A 先写，B 后写。如果两个 `/workspace` 各自挂着独立的 tmpfs，A 重新打开文件时仍会读到 `Hello from A`。如果它们指向同一个可写的本地目录，A 会读到 `Hello from B`。两次实验里的路径一字未变。

即使 A 已经能读到 B 的文件，只要它们还处在各自的网络命名空间里，两个进程照样能同时监听 8080。

所以，下次有人说两个沙箱是隔离的，我会多问一句，**它们各自拿到的文件、网络和凭据，最终指向哪些资源？**

**共享解决的是运行成本问题，隔离解决的是信任边界问题。**

最适合复用的是经过授权的干净初始数据。执行中产生的修改、身份和连接，都要有明确的归属。

---

### 下一篇，跟着 runsc 启动一个沙箱

我认为接下来有一个特别值得深入研究的问题。

我们已经知道，gVisor 在 Python 和宿主机 Linux 内核之间增加了一个 Sentry。

那么，当我们真正启动一个 gVisor 沙箱时，宿主机上到底发生了什么？

```bash
docker run --rm --runtime=runsc python:3.12 python -c 'print("hello")'
```

从这条命令出发，有几个问题值得继续追下去。

- containerd 是怎么调用 runsc 的？
- runsc 到底创建了几个宿主机进程？
- Sentry 和 Gofer 分别运行在哪里？
- 沙箱里面的 Python 进程，在宿主机上对应什么？
- Python 创建一个子进程时，宿主机也会创建一个进程吗？
- Python 申请 1 GB 内存时，Sentry 如何使用 `memfd` 管理它？
- 为什么之前我们的内存实验中，宿主机看到的是 `shmem`？
- Sentry 如何暂停所有应用线程，并将它们保存为一份可以恢复的快照？

如果我们把这些问题搞清楚，就可以进一步研究此前一直关心的那个问题。

**能不能在保证每个沙箱拥有独立隔离边界的前提下，让 100 个 gVisor 沙箱共享同一份已经初始化完成的 Python 运行环境？**
