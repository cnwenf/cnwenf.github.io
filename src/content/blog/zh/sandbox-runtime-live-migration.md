---
title: "深入理解沙箱热迁移：gVisor、Firecracker 与最后一个脏页"
description: "Python 在 Worker A 打印了 3600，能在 Worker B 接着打印 3601 吗？跟着一次文件读取和一条 TCP 连接，看看 gVisor 与 Firecracker 如何保存运行状态，再用交互实验算出脏页对迁移停顿的影响。"
date: "2026-12-30"
---

一个正在运行的沙箱，能不能从一台物理服务器搬到另一台物理服务器，里面的程序继续运行，甚至用户都感知不到？

我们前面已经研究了三个问题。

- [模板镜像共享](/zh/sandbox-storage-composefs/)，100 个沙箱如何共享同一份磁盘数据？
- [内存共享](/zh/sandbox-memory-sharing/)，100 个沙箱如何共享同一批物理内存页？
- [沙箱隔离](/zh/sandbox-runtime-isolation/)，既然底层资源可以共享，为什么不同沙箱之间还能互不影响？

上一篇文章的最后，我们还留下了一个问题。gVisor 的 Sentry 如何暂停所有应用线程，并将它们保存成一份可以恢复的快照？

这恰好是今天研究**热迁移（Live Migration）**的起点。

---

## 一、假设我们有一个正在运行的沙箱

假设现在有两台物理服务器。

```text
        Worker A                    Worker B
    ┌─────────────────┐       ┌─────────────────┐
    │                 │       │                 │
    │   Sandbox 01    │       │                 │
    │                 │       │                 │
    │   Python        │       │                 │
    │   Memory 4 GiB  │       │                 │
    │   Disk 20 GiB   │       │                 │
    │   Port 8080     │       │                 │
    │                 │       │                 │
    └─────────────────┘       └─────────────────┘
```

沙箱里面运行着一段 Python 代码。

```python
import time

count = 0

while True:
    count += 1
    print(count, flush=True)
    time.sleep(1)
```

程序运行了大约一个小时。

```text
3598
3599
3600
```

现在 Worker A 需要进行硬件维护，我们希望把这个沙箱迁移到 Worker B。

迁移完成以后，用户看到的应该是这样的。

```text
3598
3599
3600
3601    ← 已经在 Worker B 上运行
3602
3603
```

这里有一个非常简单的问题。

**Worker B 怎么知道 count 已经是 3600 了？**

我们没有把 `count` 写入任何文件。即使 Worker B 上有完全相同的 Python、相同的代码、相同的工作目录，重新启动这个程序，第一行输出仍然是 `1`。

那个 `3600` 只存在于 Worker A 的内存里面。

那么，把内存复制过去，是不是就可以了？

## 二、只复制内存，够不够？

我们稍微修改一下程序，继续使用上一篇文章里的 `/workspace/hello.txt`。假设文件里只有 `Hello from A`，结尾没有换行。

```python
with open("/workspace/hello.txt", "rb", buffering=0) as f:
    print(f.read(6))

    # 假设此时发生热迁移

    print(f.read())
```

第一次读取返回 `b'Hello '`，迁移之后第二次读取应该返回 `b'from A'`。

那么，谁记住了这个文件已经读了 6 个字节？

是内核。我特意关掉了 Python 的读缓冲，这样我们就能直接观察底层打开文件的读取位置。

再假设 Python 还启动了一个 HTTP Server，正在监听 8080 端口，并且已经和用户建立了一条 TCP 连接。

谁维护着这条 TCP 连接的发送序号、接收序号和缓冲区？

也是内核。

甚至 Python 线程下一条应该执行哪条机器指令，都需要从 CPU 的寄存器状态中找到答案。

我们把这些状态整理一下。

| 资源 | 迁移时需要保留或重新建立的状态 |
|---|---|
| CPU | 寄存器、程序计数器、栈指针 |
| 内存 | Python 对象、堆、栈、内存映射 |
| 进程 | PID、线程、信号、等待状态 |
| 文件 | 文件描述符、读取位置、打开模式 |
| 磁盘 | 沙箱运行期间写入的数据 |
| 网络 | IP、Socket、TCP 连接状态 |
| 时间 | 定时器、时钟相关状态 |
| 设备 | 虚拟设备状态、队列、未完成的 I/O |

这时候，我们上一篇文章学习的知识就派上用场了。

**这些状态究竟由谁管理？**

这正是 gVisor 和 Firecracker 实现迁移时最大的区别。

## 三、gVisor 和 microVM 分别需要搬什么？

先回忆一下两种沙箱的架构。microVM 有很多种实现，我们继续用 Firecracker 举例。

```text
           gVisor                     Firecracker

    ┌──────────────────┐       ┌──────────────────┐
    │      Python      │       │      Python      │
    ├──────────────────┤       ├──────────────────┤
    │                  │       │                  │
    │      Sentry      │       │   Guest Linux    │
    │                  │       │                  │
    ├──────────────────┤       ├──────────────────┤
    │  systrap / KVM   │       │ Firecracker VMM  │
    │                  │       │       KVM        │
    ├──────────────────┤       ├──────────────────┤
    │    Host Linux    │       │    Host Linux    │
    └──────────────────┘       └──────────────────┘
```

| 问题 | gVisor | Firecracker microVM |
|---|---|---|
| 应用使用的内核 | Sentry | Guest Linux |
| 谁理解应用进程 | Sentry | Guest Linux |
| 谁负责保存状态 | gVisor 自己 | Firecracker 与 KVM |
| 迁移的基本单位 | 应用内核对象和应用内存 | 整台虚拟机的运行状态 |
| 是否需要理解 Python | 不需要 | 不需要 |
| 是否需要理解 Linux 进程结构 | Sentry 自己实现了这些结构 | VMM 通常无须理解 |

刚才那个值为 6 的文件偏移量，在左边由 Sentry 管理，在右边由虚拟机里面的 Linux 内核管理。

接下来我们分别深入研究。

## 四、gVisor 是怎么实现迁移的？

### 4.1 gVisor 有一个天然的优势

我们上一篇文章讲过，gVisor 使用 Go 语言实现了一套用户态应用内核，叫作 Sentry。

假设 Python 执行 `f = open("/workspace/hello.txt")`，读完前 6 个字节。Sentry 内部需要维护一系列数据结构。

下面是简化后的示意图。网络部分假设使用 gVisor 自己的网络协议栈。

```text
Sentry
│
├── Task（Python 进程）
│   ├── PID = 100
│   ├── CPU Registers
│   ├── MemoryManager
│   └── FDTable
│       ├── 0 → stdin
│       ├── 1 → stdout
│       ├── 2 → stderr
│       └── 3 → hello.txt
│                └── offset = 6
│
├── Network Stack
│   └── TCP Socket
│       ├── Local Port = 8080
│       ├── Send Buffer
│       └── Receive Buffer
│
└── Timers
```

这些内核状态，大量存在于 Sentry 自己管理的 Go 对象里面。

既然这些对象是自己创建、自己维护的，那么能不能把它们序列化保存下来？

完全可以。这就是 gVisor 的 Checkpoint / Restore 机制。

### 4.2 第一步，暂停所有应用线程

为什么要先暂停？

假设我们正在保存 Python 的内存。

```text
正在保存内存中的 count = 3600
              │
              ▼
Python 继续执行 count += 1
              │
              ▼
正在保存 CPU 寄存器和执行位置
```

恢复以后，执行位置显示加法已经做完了，可内存里保存的还是加法之前的值。程序可能会再打印一次 `3600`。

所以 gVisor 需要先让整个沙箱进入一个可以一致保存的状态。

我查了一下 gVisor 的源码，`Kernel.Pause()` 的核心步骤非常直观。下面省略了锁操作。

```go
k.tasks.BeginExternalStop()

k.tasks.runningGoroutines.Wait()
k.tasks.aioGoroutines.Wait()
```

1. 通知所有应用任务停止执行。
2. 等待正在运行的任务停下来。
3. 等待相关异步 I/O 操作完成。

源码见 [gVisor kernel.go](https://github.com/gvisor/gvisor/blob/master/pkg/sentry/kernel/kernel.go#L1856-L1869) 和 [state.go](https://github.com/gvisor/gvisor/blob/master/pkg/sentry/state/state.go)。

### 4.3 第二步，把 Sentry 的状态保存下来

假设 Worker A 上已经有一个由 `runsc` 启动的容器 `sandbox01`。我们可以使用下面的命令，把它保存到一个新的快照目录。默认情况下，快照完成后源容器里的进程会停止。

```bash
runsc checkpoint \
  --image-path=/snapshots/sandbox01 \
  sandbox01
```

在未压缩的分文件快照模式下，可以看到类似这样的结构。

```text
/snapshots/sandbox01/
│
├── checkpoint.img
├── pages_meta.img
├── pages.img
└── fs/                  可选的文件系统快照
```

| 文件 | 保存的内容 |
|---|---|
| `checkpoint.img` | Sentry 管理的内核对象、进程状态、文件描述符等 |
| `pages_meta.img` | 内存页的位置和映射信息 |
| `pages.img` | 需要保存的应用内存数据 |
| `fs/` | 按配置单独保存的文件系统内容，路径可以指定 |

还记得我们之前研究内存共享时提到的 `memfd`、`shmem` 吗？宿主机上原来的内存文件描述符只在本机有意义。到了另一台机器，Sentry 需要知道每一段内存应该放回哪里，以及里面原来装着什么。

把页的位置和内容分开保存，后面我们就可以单独读取某一段内存了。

gVisor 团队在 2026 年 11 月专门发表了[一篇介绍快照恢复优化的文章](https://gvisor.dev/blog/2026/11/12/checkpoint-restore/)，里面详细解释了为什么要拆分这些文件。

### 4.4 第三步，在另外一台机器上恢复

现在把快照传输到 Worker B，或者将它保存在两台机器都可以访问的存储上。

```text
       Worker A                         Worker B
    ┌──────────────┐                 ┌──────────────┐
    │    Python    │                 │    Python    │
    │    Sentry    │                 │  New Sentry  │
    └──────┬───────┘                 └──────▲───────┘
           │                                │
       Checkpoint                        Restore
           │                                │
           ▼                                │
    ┌───────────────────────────────────────────────┐
    │   checkpoint.img          pages.img           │
    │   pages_meta.img          fs/                 │
    └───────────────────────────────────────────────┘
```

假设两台机器的 CPU 特性和运行时兼容，Worker B 已经准备好相同的 OCI 配置、根文件系统和外部挂载。进入目标端的 OCI bundle 目录，使用一个新的容器 ID，保留源端所需的 `runsc` 全局参数。这里以默认配置为例。

```bash
runsc create sandbox01-b
runsc restore \
  --image-path=/snapshots/sandbox01 \
  sandbox01-b
```

新的 Sentry 会重新构建内核对象，恢复应用地址空间、线程状态、文件描述符等，并重新连接所需的宿主机资源。

随后，Python 继续执行。

```text
3601
3602
3603
```

整个过程中，Python 脚本没有从第一行重新跑。沙箱平台仍然可以把它叫作 `Sandbox 01`，尽管目标机器上运行着一个新的 Sentry。

具体的配置要求见 [gVisor Checkpoint/Restore 指南](https://gvisor.dev/docs/user_guide/checkpoint_restore/)。

### 4.5 这算热迁移吗？

假设沙箱有 16 GiB 需要传输的内存，实际有效带宽是 1 GiB/s。

仅仅传输内存就需要 16 秒。再加上快照生成、落盘、加载和资源恢复的时间，用户可能需要等待更久。

```text
Worker A   ──运行──┤ 暂停 ├──────────────────────
                         │
                      保存快照
                      传输快照
                      恢复快照
                         │
Worker B   ──────────────────────────┤ 继续运行 ├──
```

这种方式通常叫作 **Stop-and-Copy，停机拷贝**。它已经实现了跨机器的运行状态迁移。要把用户感受到的停顿缩短到几十毫秒，还得想其他办法。

这里还有一个容易产生误解的参数，`runsc checkpoint --leave-running`。

它允许沙箱在完成快照之后继续运行。保存过程中仍然需要暂停，而且快照生成后的修改不会自动同步到目标机器。

举个例子，保存快照时 `count` 是 3600，等你把快照传到 Worker B，源端已经打印到了 3616。如果直接恢复这份快照，Worker B 仍然会从 3601 接着打印。刚才的 16 个数字就重复了。

这也是为什么我们需要关心**最后一次写入发生在什么时候**。

## 五、microVM 是怎么实现迁移的？

我们还是以之前学习的 Firecracker 为例。

### 5.1 Firecracker 需要知道 Python 的 PID 吗？

需要知道 Python 打开了哪些文件吗？

需要知道 Python 的 `count` 变量保存在哪里吗？

**都不需要。**

因为 Firecracker 管理的是一台虚拟计算机。

```text
           Firecracker microVM

    ┌─────────────────────────────┐
    │      Guest Physical RAM     │
    │   ┌─────────────────────┐   │
    │   │ Python              │   │
    │   │ count = 3600        │   │
    │   ├─────────────────────┤   │
    │   │ Guest Linux Kernel  │   │
    │   │                     │   │
    │   │ Task                │   │
    │   │ File Descriptor     │   │
    │   │ TCP Socket          │   │
    │   │ Page Table          │   │
    │   └─────────────────────┘   │
    ├─────────────────────────────┤
    │ vCPU │ Virtio │ Interrupts  │
    └─────────────────────────────┘
```

Python 的内存和 Guest Linux 内核维护的数据结构，都已经包含在虚拟机的物理内存中了。

所以 Firecracker 可以从更底层保存整个运行环境。

### 5.2 Firecracker 需要保存哪些东西？

主要分为三个部分。

```text
microVM
│
├── memory
│   └── Guest 物理内存
│
├── vmstate
│   ├── vCPU 状态
│   ├── KVM 状态
│   ├── 虚拟设备状态
│   └── 中断控制器等状态
│
└── disk
    ├── rootfs
    └── writable disk
```

前两部分由 Firecracker 的快照机制负责。磁盘后端需要沙箱平台另外维护。

我也查了一下 Firecracker 的 Rust 源码，它定义了一个非常直接的数据结构。

```rust
pub struct MicrovmState {
    pub vm_info: VmInfo,
    pub kvm_state: KvmState,
    pub vm_state: VmState,
    pub vcpu_states: Vec<VcpuState>,
    pub device_states: DevicesState,
}
```

源码见 [Firecracker persist.rs](https://github.com/firecracker-microvm/firecracker/blob/main/src/vmm/src/persist.rs#L90-L101)。

你会发现，里面根本没有 Python、Process、File Descriptor 这些概念。

我们再回到 `hello.txt`。文件偏移量 `6` 已经存在于 Guest Linux 的内核数据结构中，跟着内存一起搬过去了。文件剩下的几个字节可能还在磁盘上，所以恢复后也要能读到同一份磁盘数据。

### 5.3 CPU 寄存器为什么能迁移？

我们之前讲过 KVM。在 x86-64 架构下，一个虚拟 CPU 存在大量寄存器状态。

```text
RAX   通用寄存器
RBX   通用寄存器
RSP   栈指针
RIP   指令指针
CR3   页表相关信息
```

KVM 提供了一系列接口。

```text
KVM_GET_REGS           KVM_SET_REGS
KVM_GET_SREGS          KVM_SET_SREGS
KVM_GET_MSRS           KVM_SET_MSRS
```

VMM 可以通过这些接口读取和恢复相应的虚拟 CPU 状态。

假设 Worker A 暂停虚拟 CPU 时，`RIP = 0x401028`。

在 Worker B 上重新创建兼容的虚拟 CPU，恢复内存、寄存器和相关设备状态。当虚拟 CPU 再次运行时，就可以从原来的执行位置继续。

甚至虚拟机里面的 Linux 内核都不需要重新启动。

参考 [Linux KVM API 文档](https://docs.kernel.org/virt/kvm/api.html)。

### 5.4 两台服务器上的物理内存地址完全不同，怎么办？

这个问题刚好和上一篇文章里面的 EPT、NPT 联系起来了。

假设 Worker A 上存在这样的地址映射。

```text
Guest Virtual Address     0x1000
             │
             ▼
Guest Physical Address    0x3000
             │
             ▼
Host Physical Address     0x8000
```

到了 Worker B，可能变成这样。

```text
Guest Virtual Address     0x1000
             │
             ▼
Guest Physical Address    0x3000
             │
             ▼
Host Physical Address     0xD000
```

发现了吗？

Guest 看见的虚拟地址和物理地址都没有变化。变化的是最下面一层的宿主机物理地址。

Worker B 上的 KVM 可以重新建立第二阶段地址映射。Python 对象里原有的指针仍然能指向正确的数据。

**虚拟机所看到的物理内存，本身就是一层抽象。**

## 六、真正的热迁移，怎么做到边运行边复制？

到目前为止，我们已经知道怎么保存和恢复一个沙箱了。

接下来才是整个热迁移技术里面最精彩的部分。

假设有一个 16 GiB 的沙箱。如果每次都需要暂停十几秒，用户体验显然不够好。

那我们能不能在 Python 仍然运行的时候，提前把内存复制过去？

可以。这种技术叫作 **Pre-copy Live Migration，预拷贝热迁移**。

下面我们先讲经典的虚拟机迁移算法。gVisor 和 Firecracker 各自提供了哪些接口，我们在第九节再回来对照。

### 6.1 第一轮，沙箱继续运行，同时复制内存

为了方便理解，假设一个沙箱只有 8 个内存页。

```text
Worker A

[P1][P2][P3][P4][P5][P6][P7][P8]
 │   │   │   │   │   │   │   │
 ▼   ▼   ▼   ▼   ▼   ▼   ▼   ▼
[P1][P2][P3][P4][P5][P6][P7][P8]

Worker B
```

复制期间，Python 仍然在执行。假设 P2、P5 在各自被复制之后又被修改了。

```text
Worker A

[P1][P2'][P3][P4][P5'][P6][P7][P8]
      ↑            ↑
    已修改        已修改

Worker B

[P1][P2 ][P3][P4][P5 ][P6][P7][P8]
```

此时 Worker B 的 P2、P5 已经过期了。

这些被修改的内存页，有一个我们经常听到的名字。

**Dirty Page，脏页。**

### 6.2 怎么知道哪些内存页被修改了？

这就涉及 KVM 的 Dirty Page Tracking。

KVM 可以为虚拟机的内存区域维护脏页记录。简化理解，可以把它看作一个 Bitmap。

```text
内存页     P1 P2 P3 P4 P5 P6 P7 P8

Dirty     0  1  0  0  1  0  0  0
```

在第一轮拷贝之前就要打开跟踪。虚拟机运行过程中，KVM 结合硬件和内存管理机制跟踪写入。VMM 可以通过 [`KVM_GET_DIRTY_LOG`](https://docs.kernel.org/virt/kvm/api.html#kvm-get-dirty-log) 等接口获取脏页信息。

如果 P2 在一轮里被写了 1000 次，Bitmap 里的那一位还是 1。我们下一轮只需要再传一次这一页。

所以，衡量预拷贝能不能追上应用时，要看一轮里有多少**不同的内存页**被写脏。光看程序写了多少字节，很容易算错。

实际实现还要正确处理脏页记录的清除、拷贝过程中的并发写入，以及虚拟设备产生的内存修改。

### 6.3 第二轮，只复制被修改的内存页

```text
Worker A

[P1][P2'][P3][P4][P5'][P6][P7][P8]
      │            │
      ▼            ▼
[P1][P2'][P3][P4][P5'][P6][P7][P8]

Worker B
```

这一次只需要复制两个内存页。复制期间，假设 Python 又修改了 P7，那么第三轮只需要复制 P7。

整个过程就变成了这样。

```text
第一轮    复制 8 个内存页    A 继续运行
第二轮    复制 2 个内存页    A 继续运行
第三轮    复制 1 个内存页    A 暂停执行
```

当剩余的脏页足够少时，我们就可以进行最后一次切换。

### 6.4 最后一轮，短暂暂停沙箱

```text
时间 ───────────────────────────────────────────►

Worker A
████████████████████████████│ 暂停 │

       全量复制
       ─────────────►
                      增量复制
                      ─────►
                             最终状态
                             ─────►

Worker B
                                   │████████████
                                     继续运行
```

最后的暂停窗口内，需要完成下面几件事。

1. 停止源端 CPU 执行。
2. 处理尚未完成的 I/O，确保设备不会再悄悄修改内存。
3. 复制最后一批脏页。
4. 同步 CPU 和设备状态。
5. 完成磁盘写权限和网络切换。
6. 在目标机器上恢复运行。

这个例子里，网络一共传输了 11 页数据，超过了沙箱原有的 8 页。用户需要等的却只有最后 1 页和其余切换工作。

这就是经典的虚拟机预拷贝热迁移原理。参考 [QEMU 迁移框架中的迭代拷贝](https://www.qemu.org/docs/master/devel/migration/main.html)。

## 七、一个 1 GiB 的沙箱，能不能只暂停十几毫秒？

我们来做一个可以调整参数的实验。

- 沙箱需要传输 1 GiB 内存。
- 有效传输带宽为 1 GiB/s。
- 每秒新写脏 128 MiB 不同的内存页。
- 运行期间进行两轮预拷贝，然后暂停补传。

先算一遍。第一轮传输 1024 MiB，花了 1 秒。这 1 秒里，Python 又写脏了 128 MiB。

第二轮只需要传 128 MiB，花了 0.125 秒。按刚才的速度，这段时间又有 `128 × 0.125 = 16 MiB` 内存被写脏。

现在暂停 Python，传输这 16 MiB 需要多久？

```text
16 MiB ÷ 1024 MiB/s = 0.015625 s ≈ 15.6 ms
```

拖动下面的滑块，观察每一轮需要传多少数据。每个小格代表 16 MiB 内存，用来表示数据量，不对应固定的物理页地址。

<div id="precopy-lab" class="page-lab" data-pagefind-ignore hidden></div>
<script src="/precopy-lab.js" defer></script>

试着把滑块拖到最右边。

第一轮传了 1 GiB，期间又有 1 GiB 被写脏。第二轮还是要传 1 GiB，传完以后，又回到了刚才的状态。

**在这个模型里，如果每一轮新写脏的内存和传出去的一样多，继续拷贝多少轮，剩余的数据量都不会减少。**

这叫作热迁移的收敛问题。实际的迁移系统可以限制迭代次数、降低应用的写入速度、接受一次更长的暂停，或者换一种迁移方式。

再把滑块拖到最左边。最后补传内存的时间变成了 0 ms，整个迁移仍然需要切换 CPU、设备、存储和网络。

这里所有数字都是理想模型的推算值。**15.6 ms 只计算暂停期间传内存的时间。** 从 Worker A 最后一次响应，到 Worker B 第一次响应，用户实际会等多久，还得通过端到端测试来回答。

## 八、反过来思考，能不能先恢复，再复制内存？

这种技术叫作 **Post-copy Live Migration，后拷贝热迁移**。

### 8.1 为什么一定要等所有内存复制完成？

假设 Python 占用了 16 GiB 内存，但是接下来执行的 100 毫秒里面，可能只会访问其中的 20 MiB。

既然如此，为什么一定要等 16 GiB 全部复制完才能运行？

我们可以先暂停源端，完成必要的 CPU、设备和执行权切换，让 Worker B 开始运行。

```text
Worker A                    Worker B

[P1][P2][P3][P4]            [  ][  ][  ][  ]
[P5][P6][P7][P8]            [  ][  ][  ][  ]

原始内存仍然保留              CPU 已经恢复运行
```

假设 Python 接下来需要读取 P3，但是 Worker B 上还没有 P3。

会发生什么？

还记得我们第二篇文章里面研究的缺页异常吗？

**Page Fault。**

这一次，Guest Linux 可能认为这个页面一直都在。缺少物理页的是 Worker B 上给虚拟机提供内存的那一层。

### 8.2 Linux 的 userfaultfd 又派上用场了

Linux 提供了一个非常有意思的机制，叫作 `userfaultfd`，简称 UFFD。它允许用户态程序参与处理特定内存区域的缺页事件。

```text
Worker B

        Python 访问 P3
               │
               ▼
           Page Fault
               │
               ▼
          userfaultfd
               │
               ▼
       用户态缺页处理程序
               │
               │  请求 P3
               ├──────────────────► Worker A
               │                       │
               │  返回 P3              │
               ◄───────────────────────┘
               │
               ▼
         填充本地内存页
               │
               ▼
          Python 继续执行
```

这里的 `userfaultfd` 负责把缺页事件交给用户态处理程序。到底去哪里读 P3、怎样通过网络把它拿回来，要由处理程序实现。

与此同时，后台线程也可以持续迁移剩余内存。最终，所有需要保留的内存页都进入 Worker B，Worker A 就可以释放了。

参考 [Linux userfaultfd 文档](https://docs.kernel.org/admin-guide/mm/userfaultfd.html) 和 [QEMU Post-copy 设计文档](https://www.qemu.org/docs/master/devel/migration/postcopy.html)。

### 8.3 两种方式有什么区别？

| 问题 | Pre-copy | Post-copy |
|---|---|---|
| 什么时候复制内存 | 切换之前为主 | 切换之后为主 |
| 源机器何时停止执行应用 | 预拷贝结束时 | 在目标端开始运行前 |
| 内存是否可能重复传输 | 会 | 通常可以避免重复传输 |
| 大量内存写入 | 可能难以收敛 | 没有同样的收敛问题 |
| 目标端启动后的远程缺页延迟 | 通常没有 | 可能较高 |
| 迁移中的故障恢复 | 切换前通常较容易回退 | 更复杂 |

Post-copy 有一个非常大的风险。

假设 Worker B 已经开始执行，但是还有 8 GiB 的内存只存在于 Worker A。此时 Worker A 突然宕机，Worker B 后续需要的内存页就可能永远拿不到了。

再想一步，Worker B 也已经修改了自己的内存。即使 Worker A 还活着，直接让旧进程继续执行，也会丢掉切换以后发生的修改。

所以实际系统也会采用混合方案，先进行几轮 Pre-copy，再使用 Post-copy 完成剩余迁移。

## 九、那么 gVisor 和 Firecracker 现在到底支持到什么程度？

我们把刚才的技术原理和开源项目提供的能力放在一起看看。以下按 2026 年 12 月可查到的官方文档和上游源码整理，具体部署时还要核对所用的发行版本。

### 9.1 gVisor 已经支持后台内存恢复

回到第四节的例子。在目标端新建好容器之后，可以给恢复命令加上 `--background`。

```bash
runsc restore \
  --background \
  --image-path=/snapshots/sandbox01 \
  sandbox01-b
```

对于支持的未压缩快照，可以在内核对象恢复之后，让应用先运行，内存数据继续在后台加载。

如果应用访问了尚未加载的页面，gVisor 会优先加载对应的页面。

```text
恢复 Sentry 内核对象    ████████
恢复应用执行                    ███████████████████►
加载内存页              █████████████████████
```

这和 Post-copy 的思想非常接近。区别在于，gVisor 可以从已经生成的快照中按需读取内存。完整的跨主机 Post-copy 热迁移还需要处理源端内存、传输协议和执行权切换。

gVisor 团队做过一个很有意思的实验。他们让一个 Python 应用持有 2 GiB 的随机数据，在同一台机器上用相同的 `runsc` 进行快照、删除和恢复，测量从开始恢复到应用第一次输出的时间。

开启后台加载后，从约 450 MB/s 的磁盘恢复需要 939 毫秒。快照已经在宿主机 Page Cache 中时，只需要 71 毫秒。

为什么磁盘读完 2 GiB 要四五秒，Python 却能在一秒内开始输出？

因为第一行输出只需要访问一部分内存。此时，剩下的数据还在后台加载。

这些是官方的单机恢复数据。跨机器迁移还要考虑源端生成快照、传输与切换的时间。gVisor 团队在同一篇文章里把增量检查点和进一步缩短保存停顿列为后续优化方向。参考 [gVisor 的实验和结果](https://gvisor.dev/blog/2026/11/12/checkpoint-restore/)。

### 9.2 Firecracker 已经提供了多项底层能力

Firecracker 提供了下面这些能力。

- Full Snapshot，全量快照。
- Diff Snapshot，差异快照，目前仍有开发预览限制。
- KVM Dirty Page Tracking，脏页跟踪。
- 基于 `mmap` 的按需内存恢复。
- 基于 `userfaultfd` 的自定义缺页恢复。

但是，Firecracker 标准的 `CreateSnapshot` 接口仍然要求先暂停 microVM。

打开脏页跟踪，能帮助 Firecracker 判断哪些页需要写入差异快照。要在虚拟机运行时连续读取、传输和追踪这些页，还需要额外的机制。

同样，`mmap` 可以让本机按需读取内存文件。要让缺页处理程序跨网络去请求 P3，还得实现上一节那条网络链路。

参考 [Firecracker Snapshot 官方文档](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md) 和 [自定义缺页处理程序](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/handling-page-faults-on-snapshot-resume.md)。

还有一个非常值得我们关注的新能力。

Firecracker 增加了一个名为 **SharedMemfd** 的内存后端，目前处于开发预览阶段。

```text
          Firecracker
               │
               ▼
        ┌─────────────┐
        │    memfd    │
        │ Guest 内存  │
        └──────┬──────┘
               │
               ▼
        外部内存管理进程
               │
               ▼
        自定义热迁移服务
```

它允许同一台宿主机上受信任的外部进程直接访问运行中的 Guest 内存。这个进程拥有读写整台虚拟机内存的权限，需要和 VMM 一样受到保护。

外部进程拿到的是本机的文件描述符。跨主机复制内存、跟踪变化、切换执行权，仍然需要迁移服务来完成。

Firecracker 官方明确将 Pre-copy 和 Post-copy 热迁移列为这个机制的目标场景之一。参考 [SharedMemfd 官方设计文档](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/shared-memfd.md)。

### 9.3 有没有已经实现完整热迁移接口的轻量虚拟机？

有。例如 **Cloud Hypervisor**，同样是基于 Rust 和 KVM 的虚拟机管理器。

目标端先通过 `receive-migration` 准备接收，源端再通过 `send-migration` 发起迁移。

它支持跨主机迁移、预拷贝、停顿时间目标设置以及实验性的 Post-copy。平台仍然需要提前准备好两端所需的磁盘和网络等资源。

参考 [Cloud Hypervisor Live Migration](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/main/docs/live_migration.md)。

| 能力 | gVisor | Firecracker | Cloud Hypervisor |
|---|---|---|---|
| 运行状态快照 | 支持 | 支持 | 支持 |
| 跨机器恢复 | 有兼容条件 | 有兼容条件 | 有兼容条件 |
| 按需加载内存 | 支持 | 支持 | 支持 |
| KVM 虚拟机脏页跟踪 | 不直接适用 | 支持 | 支持 |
| 原生跨主机 Pre-copy 迁移接口 | 未提供完整接口 | 未提供完整接口 | 支持 |
| 原生跨主机 Post-copy 迁移接口 | 未提供完整接口 | 提供部分基础机制 | 实验性支持 |

**microVM 是一种虚拟化形态，具体的热迁移能力取决于选择的 VMM。**

## 十、内存迁移完了，磁盘怎么办？

还记得我们第一篇文章研究的模板镜像共享吗？现在它的另一个价值就体现出来了。

假设一个沙箱的磁盘由下面几部分组成。

```text
Sandbox
│
├── Template Image       10 GB
│   ├── Ubuntu
│   ├── Python
│   └── Node.js
│
├── Writable Layer        2 GB
│   ├── pip install
│   └── 临时文件
│
└── Persistent Volume   100 GB
    └── 用户工作目录
```

这 112 GB 都需要迁移吗？

不一定。

### 10.1 模板镜像

如果 Worker A 和 Worker B 都已经缓存了相同内容的只读模板镜像，直接复用即可。最好用镜像摘要确认两边拿到的是同一份数据。

### 10.2 独立可写层

如果运行期间安装的包、生成的文件保存在本地可写层，就可以在迁移前提前同步大部分数据，最后暂停时同步剩余的修改。

也可以直接使用远端存储。

### 10.3 持久化存储卷

假设数据已经保存在共享存储系统上。

```text
       Worker A                  Worker B
          │                         │
          │                         │
          └────────────┬────────────┘
                       │
                       ▼
              ┌─────────────────┐
              │   持久化存储卷    │
              │     100 GB      │
              └─────────────────┘
```

迁移过程中可以重新挂载或切换存储访问权，无须重新传输全部数据。

当然，必须保证内存快照与磁盘状态一致，同时防止两个 Worker 在切换过程中并发写入同一个独占磁盘。

回想一下 `hello.txt`。如果 Worker B 恢复了偏移量 6，却挂载了旧版本的文件，接着读到的内容就可能完全不一样。

这也是为什么我们设计沙箱平台时，要把模板镜像、独立可写层和持久化存储卷分开考虑。

## 十一、最容易被忽略的问题，网络连接怎么迁移？

假设用户正在通过 WebSocket 操作沙箱里面的终端。

```text
用户电脑
   │
   │ WebSocket
   ▼
Worker A
   │
   ▼
Sandbox
```

现在沙箱迁移到 Worker B 了。

```text
用户电脑
   │
   │ WebSocket
   ▼
Worker A                 Worker B
   │                        │
   ×                        ▼
                         Sandbox
```

即使内存和 CPU 已经完整恢复，用户的网络请求仍然可能发往 Worker A。

怎么办？

### 11.1 保持沙箱的网络身份

可以通过虚拟网络，使沙箱跨主机迁移时保持原有 IP，并更新相关转发规则。

```text
              Sandbox IP
              10.0.0.10
                  │
          ┌───────┴───────┐
          │               │
       迁移前            迁移后
          │               │
       Worker A        Worker B
```

如果 TCP 状态也成功恢复，外部路由、NAT 状态等得到正确处理，并且迁移停顿没有超过对端的超时时间，原来的 TCP 连接就有机会继续使用。

有一个很简单的测试方法。迁移前先建立一条长连接，迁移之后继续在**同一条连接**上收发数据。如果你只是重新访问了一次 8080 端口，那只能证明新连接可以建立。

### 11.2 在沙箱外部增加一层网关

对于 Agent 使用的沙箱，我认为这个方案非常值得研究。

```text
               Agent / User
                    │
                    │ WebSocket
                    ▼
              ┌────────────┐
              │  Gateway   │
              └──────┬─────┘
                     │
              Sandbox ID = 01
                     │
           ┌─────────┴─────────┐
           │                   │
        Worker A            Worker B
           │                   │
        原沙箱               迁移后的沙箱
```

用户始终连接 Gateway。Gateway 维护会话和沙箱的路由关系。

迁移期间暂时缓冲用户输入，目标端恢复后，通过支持会话续接的协议重新连接对应的终端。两端需要知道哪些输入已经执行、哪些输出已经交付，避免用户敲一次回车，命令却执行了两次。

这种方式主要解决由网关代理的连接。沙箱主动发起的数据库连接、外部 HTTP 长连接等依然需要单独处理。

而且两个运行时本身也存在限制。

- gVisor 使用 Host Network 时，已经建立的连接无法直接恢复，应用需要重连。使用内置网络栈时，也要核对具体的连接和链路是否支持恢复。参考 [gVisor 网络恢复说明](https://gvisor.dev/docs/user_guide/checkpoint_restore/#networking) 和 [TCP 端点的保存逻辑](https://github.com/gvisor/gvisor/blob/master/pkg/tcpip/transport/tcp/endpoint_state.go)。
- Firecracker 官方明确说明，快照恢复后不能保证所有网络连接存活，原有的已连接 vsock 也会关闭。参考 [Firecracker 快照限制](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md)。

所以，**进程迁移成功、网络连接保持、用户完全无感知，是三个需要分别验证的目标。**

## 十二、如果是我们自己设计沙箱平台，应该怎么做？

结合我们之前研究的存储、内存和隔离技术，我会把热迁移设计成下面这样的架构。

```text
                     Control Plane
                           │
                  Migration Controller
                           │
             ┌─────────────┴─────────────┐
             │                           │
         Worker A                    Worker B
    ┌─────────────────┐         ┌─────────────────┐
    │ Migration Agent │◄───────►│ Migration Agent │
    │                 │         │                 │
    │   Sandbox 01    │         │   Sandbox 01    │
    │                 │         │                 │
    │ Runtime         │         │ Runtime         │
    │ gVisor/microVM  │         │ gVisor/microVM  │
    └────────┬────────┘         └────────┬────────┘
             │                           │
             └─────────────┬─────────────┘
                           │
               ┌───────────┴───────────┐
               │                       │
          Shared Storage          Image Cache
```

整个迁移过程由管控层协调。

```text
RUNNING
   │
   ▼
PREPARING       准备目标机器、镜像、存储和网络
   │
   ▼
COPYING         提前同步可写数据和支持预拷贝的内存
   │
   ▼
FREEZING        暂停源端执行，补齐最后一批修改
   │
   ▼
RESTORING       在目标端恢复状态，暂不执行应用
   │
   ▼
SWITCHING       切换存储写权限、执行权和网络路由
   │
   ▼
RUNNING         目标端继续执行
   │
   ▼
CLEANUP         释放源端剩余资源
```

这是一个逻辑上的流程。如果运行时在恢复时就会启动应用，就要在调用恢复之前收回源端的执行权。使用 Post-copy 时，还要等目标端不再依赖源端内存，才能清理 Worker A。

其中有一条非常重要的原则。

**同一个沙箱，任何时刻最多只能有一个拥有执行权的实例。**

否则一个正在执行部署任务、发送邮件、调用外部 API 的 Agent，可能在两台机器上同时执行同一个操作。

如果切换到一半，管控层到 Worker A 的网络突然断开了呢？

这时，仅凭心跳超时，还无法证明 Worker A 上的程序已经停止。平台需要让旧实例失去继续写入的能力，例如由存储端拒绝旧一代的写入凭证。对于已经发往外部系统的请求，仍然要依靠幂等键或执行记录确认结果。

如果是我们自己的沙箱产品，我会分三个阶段实现。

| 阶段 | 实现能力 | 主要解决的问题 |
|---|---|---|
| 第一阶段 | 完整快照、跨机器恢复 | 搬走一个正在运行的沙箱，保留内存和进程 |
| 第二阶段 | 按需加载、后台恢复、网关会话续接 | 缩短用户等待时间 |
| 第三阶段 | 增量内存同步、Pre-copy、Post-copy | 实现低停顿的在线迁移 |

这是架构设计。前面的交互实验是计算模型，这里没有给出自建集群的热迁移实测结果。

## 十三、回到那个打印 3600 的 Python 程序

最后，再把前面学习的知识串起来。

| 技术 | 解决的问题 |
|---|---|
| 模板镜像共享 | 如何避免重复存储相同的数据 |
| 内存共享 | 如何避免重复占用相同的物理内存 |
| 沙箱隔离 | 如何保证不同沙箱之间互不影响 |
| 沙箱热迁移 | 如何让运行状态脱离某一台物理服务器 |

你会发现，前面学习的很多技术，都在热迁移里面再次出现了。

```text
Copy-on-Write       写时复制
Dirty Page          脏页跟踪
Page Fault          缺页异常
userfaultfd         用户态缺页处理
memfd               内存文件
EPT / NPT           二阶段地址转换
Checkpoint          运行状态保存
Restore             运行状态恢复
```

如果用一句话来概括 gVisor 和 Firecracker 的区别，我认为可以这样理解。

**gVisor 通过保存和重建自己管理的应用内核状态和应用内存，让一个运行中的 Linux 应用环境搬到另一台机器。**

**Firecracker 通过保存和恢复虚拟计算机的硬件状态及物理内存，让整个操作系统连同应用一起搬到另一台机器。**

而热迁移最核心的优化，就是尽可能把耗时的工作放在沙箱仍然运行的时候完成，把必须暂停的操作压缩到最短。

如果让我验收一次迁移，我会回到文章开头，盯着三个地方看。

- Worker A 打印了 3600，Worker B 的下一行是不是 3601？中间隔了多久？
- 读过 6 个字节的 `hello.txt`，接下来读到的是不是 `b'from A'`？
- 迁移前已经连上 8080 的客户端，有没有重新建立连接？

当这三个问题都有了答案，我们才知道这次迁移究竟保留了什么。

---

### 接下来，能不能用一份快照启动 100 个沙箱？

既然 gVisor 可以把运行中的 Python 程序保存成快照，我们能不能只初始化一次 Python、NumPy、Pandas，然后在另外 100 台机器上，几乎同时恢复出 100 个独立的沙箱？

再把其中几个沙箱放到同一台机器上。如果它们都从同一份内存快照恢复，能不能连物理内存都共享？

这就把热迁移、沙箱休眠唤醒、毫秒级冷启动和我们之前学习的内存共享技术，全部联系到了一起。
