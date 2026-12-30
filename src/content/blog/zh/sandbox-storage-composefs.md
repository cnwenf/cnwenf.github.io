---
title: "深入理解 AI 沙箱模板镜像共享：从 Linux 文件系统到 EROFS 与 ComposeFS"
description: "如何让一台物理服务器承载更多的 AI 沙箱？从 Linux 文件系统到 EROFS 与 ComposeFS，理解沙箱如何共享磁盘空间和物理内存。"
date: "2026-12-29"
---

在开发 [OpenSandbox](https://github.com/OpenSandbox-Labs/OpenSandbox) 的过程中，我一直在思考一个问题，如何让一台物理服务器承载更多的 AI 沙箱？

假设我们有 100 个不同的沙箱模板，每个模板都包含相同的 Ubuntu、Python、PyTorch 等基础依赖，只有几十 MB 的业务代码不同。

那么：

- 相同的基础依赖，需要在磁盘上存储 100 份吗？
- 100 个沙箱同时加载 PyTorch，需要消耗 100 份物理内存吗？
- 如果两个文件的路径、属主、权限都不同，但内容完全相同，还能共享吗？
- Docker 已经实现了镜像分层，为什么还需要 ComposeFS？

带着这些问题，我开始重新研究 Linux 的文件系统和内存管理机制。

这篇文章会从 Linux 最底层的文件存储原理开始，一层层往上讲，从 inode、Hard Link、Reflink、Page Cache，到 EROFS、OverlayFS 和 ComposeFS，最后回到 AI 沙箱的存储架构设计。

希望读完这篇文章，你也能理解，**如何在保持沙箱相互隔离的前提下，尽可能地共享磁盘空间和物理内存。**

---

# 一、先理解 Linux 普通文件系统

假设我们在 Linux 上执行：

```bash
cat /usr/lib/python3.12/model.bin
```

这个文件大小为 100 MB。

在 ext4 文件系统里面，一个文件主要由三个部分组成。

```text
                  ext4 文件系统

  Directory Entry      Inode          Data Blocks
  目录项                元数据          真实数据

  ┌─────────────┐     ┌────────────┐
  │ model.bin   │     │ inode 1024 │
  │             │────▶│ size 100MB │
  │ inode 1024  │     │ uid 1000   │
  └─────────────┘     │ mode 0644  │
                      │ mtime ...  │
                      │            │
                      │ 数据块索引  │─────┐
                      └────────────┘     │
                                         ▼
                  ┌──────┬──────┬──────┬──────┐
                  │ 4 KB │ 4 KB │ 4 KB │ ...  │
                  └──────┴──────┴──────┴──────┘
                              100 MB
```

## 1.1 Directory Entry 目录项

目录中保存了文件名和 inode 编号之间的对应关系。

例如：

```text
/usr/lib/python3.12/

文件名              inode 编号
--------------------------------
model.bin           1024
numpy.so            1025
torch.so            1026
```

Linux 通过文件名找到 inode。

## 1.2 Inode 文件元数据

inode 保存了文件的属性以及定位真实文件内容所需的信息。

```text
inode 1024
├── 文件大小       100 MB
├── 文件权限       0644
├── 所属用户       1000
├── 所属用户组     1000
├── 修改时间
├── 硬链接数量
└── 数据块映射
```

你可以直接在 Linux 上查看。

```bash
stat model.bin
ls -li model.bin
```

现代 ext4 通常使用 extent 描述一段连续的数据块，减少索引开销。

## 1.3 Data Blocks 数据块

真正的文件内容存储在数据块里面。

假设文件系统块大小为 4 KiB，那么一个 100 MiB 的完整文件需要：

```text
100 × 1024 × 1024 ÷ 4096 = 25600 个数据块
```

所以你平时看到的一个文件，在 Linux 内部其实包含了三种不同的信息。

| 组成 | 保存什么 |
|---|---|
| Directory Entry | 文件叫什么、在哪里 |
| Inode | 文件有什么属性、如何找到数据 |
| Data Blocks | 文件的真实内容 |

**记住这个结构，后面的 ComposeFS 就非常好理解了。**

---

# 二、Linux 已经有哪些文件共享技术？

## 2.1 普通复制 cp

```bash
cp --reflink=never model.bin model2.bin
```

假设两个文件都是 100 MB。

```text
model.bin  ──▶ inode 1024 ──▶ Data A  100 MB

model2.bin ──▶ inode 2048 ──▶ Data B  100 MB
```

即使内容完全一致，普通复制之后也会产生两份独立的数据。

磁盘占用约 200 MB。

---

## 2.2 Hard Link 硬链接

```bash
ln model.bin model2.bin
```

这时 Linux 内部结构变成：

```text
model.bin  ──────┐
                 │
                 ├──▶ inode 1024 ──▶ Data A  100 MB
                 │
model2.bin ──────┘
```

两个文件名指向同一个 inode。

磁盘只占用 100 MB。

而且由于 inode 相同，Linux Page Cache 也能共享。

### 那为什么还需要 ComposeFS？

因为硬链接存在一个限制。

假设我们执行：

```bash
chmod 777 model2.bin
```

此时 `model.bin` 的权限也会变成 777。

原因是两个文件共用了同一个 inode，权限信息保存在 inode 中。

对于沙箱模板而言，可能存在以下情况。

| 属性 | 模板 A | 模板 B |
|---|---|---|
| 文件内容 | 完全相同 | 完全相同 |
| 文件路径 | `/usr/lib/model.bin` | `/opt/model.bin` |
| 文件权限 | 0644 | 0400 |
| 文件属主 | root | user |
| 修改时间 | 12 月 1 日 | 12 月 20 日 |

普通硬链接无法同时满足这些要求。

**我们希望文件属性相互独立，同时共享真实数据。**

---

## 2.3 Reflink 写时复制

XFS、Btrfs 等文件系统支持 Reflink。

```bash
cp --reflink=always model.bin model2.bin
```

内部结构如下。

```text
model.bin  ──▶ inode 1024 ─────┐
                               │
                               ├──▶ Data A  100 MB
                               │
model2.bin ──▶ inode 2048 ─────┘
```

这已经解决了硬链接的权限问题。

当其中一个文件发生修改时，文件系统可以只复制受影响的数据范围。

```text
                   原始数据块

             Block 1   Block 2   Block 3
                ▲         ▲         ▲
                │         │         │
文件 A ─────────┴─────────┴─────────┘

文件 B ─────────┬─────────┬─────────┐
                │         │         │
                ▼         ▼         ▼
             Block 1   Block 2'  Block 3
                          ↑
                      新写入的数据
```

但是还有一个问题。

**Reflink 共享磁盘数据块，通常无法自动共享两个独立 inode 的 Page Cache。**

这就涉及 Linux 的内存管理机制了。

---

# 三、Linux 的 Page Cache 到底怎么工作？

这一部分和我们沙箱的内存密度关系非常大。

假设有一个 Python 程序。

```python
with open("model.bin", "rb") as f:
    data = f.read(4096)
```

Linux 处理这次读取时，普通缓冲 I/O 大致经过以下链路。

```text
用户空间
┌──────────────────────────┐
│ Python                   │
│ read(fd, buffer, 4096)   │
└────────────┬─────────────┘
             │ 系统调用
═════════════╪════════════════════
             ▼
内核空间
┌──────────────────────────┐
│ VFS 虚拟文件系统          │
└────────────┬─────────────┘
             ▼
┌──────────────────────────┐
│ Page Cache               │
│                          │
│ 是否已经缓存该数据页？     │
└───────┬───────────┬──────┘
        │           │
       命中        未命中
        │           │
        │           ▼
        │      文件系统驱动
        │           │
        │           ▼
        │         磁盘
        │           │
        │           ▼
        │       放入缓存
        │           │
        └─────┬─────┘
              ▼
        返回用户空间
```

第一次读取需要访问存储设备。

后续读取如果命中缓存，就可以直接使用内存中的数据。

## 3.1 Page Cache 怎么判断是不是同一份数据？

这是最关键的细节。

Linux 内核中，每个普通文件的 inode 通常关联一个 `address_space` 结构。

简化理解如下。

```c
struct inode {
    ...
    struct address_space *i_mapping;
};
```

其中包含管理文件缓存页的数据结构。

```c
struct address_space {
    ...
    struct xarray i_pages;
};
```

可以将缓存查找逻辑简单理解成：

```text
缓存标识 = 文件的 address_space + 文件页索引
```

例如：

```text
inode 1024
    └── address_space
          ├── Page 0 → 物理内存 A
          ├── Page 1 → 物理内存 B
          ├── Page 2 → 物理内存 C
          └── Page 3 → 物理内存 D
```

即使两个文件内容完全一样，如果它们是两个普通的独立 inode，Linux 通常也会分别管理缓存。

```text
inode 1024                  inode 2048
    │                           │
    ▼                           ▼
address_space A             address_space B
    │                           │
    ▼                           ▼
Page Cache 100 MB           Page Cache 100 MB
```

这就是为什么磁盘已经做了去重，物理内存仍然可能重复占用。

参考 [Linux Page Cache 内核文档](https://docs.kernel.org/mm/page_cache.html)、[Linux VFS 内核文档](https://docs.kernel.org/filesystems/vfs.html)。

---

# 四、EROFS 底层是怎么实现的？

现在我们再回到 EROFS。

EROFS 的全称是 Enhanced Read-Only File System。

它从设计之初就针对不可变文件系统镜像进行了优化。

## 4.1 EROFS 镜像内部结构

假设执行：

```bash
mkfs.erofs rootfs.erofs ./rootfs/
```

生成的 `rootfs.erofs` 是一个二进制文件，其内部已经包含完整的文件系统结构。

```text
rootfs.erofs

低地址
┌────────────────────────────────────┐
│ Superblock                         │
│ 文件系统版本、块大小、根目录位置       │
├────────────────────────────────────┤
│ Inode Metadata                     │
│                                    │
│ inode 1   /                        │
│ inode 2   /usr                     │
│ inode 3   /usr/lib                 │
│ inode 4   /usr/lib/model.bin       │
├────────────────────────────────────┤
│ Extended Attributes                │
│ 文件扩展属性                         │
├────────────────────────────────────┤
│ Directory Data                     │
│ 文件名与 inode 的映射                │
├────────────────────────────────────┤
│ File Data                          │
│                                    │
│ model.bin 的数据块                   │
│ python3 的数据块                     │
│ libc.so 的数据块                     │
└────────────────────────────────────┘
高地址
```

这是简化后的逻辑布局，实际物理排列还可以使用内联数据、压缩数据和分块索引等形式。

由于它是只读文件系统，可以在构建阶段就安排好文件数据的位置。

运行时无需维护普通可写文件系统的空间分配、事务日志等机制。

## 4.2 Linux 如何挂载一个普通镜像文件？

```bash
mount -t erofs -o loop,ro rootfs.erofs /mnt/rootfs
```

这里有一个关键的 Linux 技术，叫 **Loop Device**。

它可以将普通文件映射为虚拟块设备。

```text
宿主机 ext4 文件系统

/var/cache/rootfs.erofs
          │
          │ Loop Device
          ▼
      /dev/loop0
          │
          │ EROFS 文件系统驱动
          ▼
      /mnt/rootfs
          │
          ├── bin
          ├── usr
          ├── lib
          └── etc
```

Linux 访问 `/mnt/rootfs/usr/lib/model.bin` 时，EROFS 驱动负责将文件读取请求转换成对镜像文件对应位置的读取。

较新的 Linux 内核也支持 EROFS 直接使用文件作为后端。

## 4.3 举一个具体的读取过程

假设一个未压缩、连续存储的 EROFS 文件布局如下。

```text
model.bin 起始数据块 = 1000
文件系统块大小        = 4096 字节
```

应用需要从文件偏移量 8192 字节开始读取。

EROFS 可以计算出镜像内对应的位置。

```text
镜像偏移量
= 1000 × 4096 + 8192
= 4104192 字节
```

直接访问这个位置即可。

整个镜像即使有 20 GB，也不需要把所有数据提前解包。

## 4.4 如果启用了压缩呢？

```bash
mkfs.erofs -zlz4 rootfs.erofs ./rootfs/
```

EROFS 会维护逻辑文件数据与物理压缩数据之间的映射关系。

```text
逻辑文件数据                       压缩后的镜像数据

┌─────────────┐
│ 逻辑块 0     │──────┐
├─────────────┤      ├────▶ 压缩簇 A
│ 逻辑块 1     │──────┘
├─────────────┤
│ 逻辑块 2     │──────┐
├─────────────┤      ├────▶ 压缩簇 B
│ 逻辑块 3     │──────┘
└─────────────┘
```

访问逻辑块 2 时，只需要读取对应的压缩簇 B 并完成必要的解压。

这就是 EROFS 能够同时支持压缩存储和随机读取的原因。

[Linux EROFS 官方文档](https://docs.kernel.org/filesystems/erofs.html) · [EROFS 数据读取源码](https://github.com/torvalds/linux/blob/master/fs/erofs/data.c)

---

# 五、如果自己做文件去重，怎么把两份 Python 存成一份？

假设我们要给同一台 Worker 上的两个沙箱准备根文件系统。为了把问题说清楚，先把无关的文件都藏起来。

```text
沙箱 A                       沙箱 B
├── bin                      ├── opt
│   └── python3  50 MB       │   └── python3  50 MB
└── app-a         1 MB       └── app-b         1 MB
```

两份 `python3` 的内容逐字节相同。A 要把它放在 `/bin` 里，属主是 root，权限是 `0755`。B 要把它放在 `/opt` 里，属主的 UID 是 1000，权限是 `0555`。

我希望两边都能按自己的方式安装 Python，但宿主机只为它存一份数据。

前面讲过硬链接。两个名字指向同一个 inode，确实可以省下 50 MB。可要是我在 B 里把权限改成 `0555`，A 里看到的权限也会跟着变。这个办法行不通。

换个思路。**如果只把文件里的字节拿出来共享，把路径、属主和权限留给各自的模板呢？**

## 5.1 第一步，把相同的文件内容抽出来

我们可以写个小程序，依次遍历 A 和 B 的目录。每遇到一个普通文件，就对它的内容计算摘要，用摘要给这份数据起个名字。

先处理 A。我们把 `python3` 保存为 `hash001`，把 `app-a` 保存为 `hash002`。轮到 B 时，它的 `python3` 算出来也是 `hash001`。共享目录里已经有这份数据了，直接复用，只需要再写入 `app-b`。

```text
/var/lib/sandbox/objects/
├── hash001    50 MB    Python 的真实内容
├── hash002     1 MB    app-a 的真实内容
└── hash003     1 MB    app-b 的真实内容
```

只算最终产物里的文件内容，原来的 102 MB 变成了 52 MB。这里用 `hash001` 这样的短名字代替实际的摘要路径，不计输入目录、压缩、元数据和块对齐开销。

现在把这个目录交给沙箱 A 试试。它要打开的是 `/bin/python3`，目录里却只有三个哈希名。连 `bin` 目录都没有，它怎么知道该读哪一个？

## 5.2 第二步，给每个模板留一份目录和文件属性

如果是我自己写，最容易想到的办法是给每个模板存一份 JSON。

**模板 A**

```json
{
  "/bin/python3": {
    "uid": 0,
    "mode": "0755",
    "content": "hash001"
  },
  "/app-a": { "content": "hash002" }
}
```

**模板 B**

```json
{
  "/opt/python3": {
    "uid": 1000,
    "mode": "0555",
    "content": "hash001"
  },
  "/app-b": { "content": "hash003" }
}
```

把两份 JSON 并排看，只有 Python 的 `content` 必须相同。路径和权限都可以各写各的。

这个设计已经足够让我们自己写的程序找到 Python。可是沙箱里的程序只会调用 `open("/bin/python3", ...)`。Linux 没法直接把我们刚定义的 JSON 挂载成目录树。难道还要写一个文件系统，专门把这些路径翻译成对象名？

这时就用到了上一章的 **EROFS**。它本来就能保存目录、inode、属主、权限和扩展属性，Linux 也有现成的驱动可以挂载它。

我们把刚才两份 JSON 要表达的信息，分别写进两个 EROFS 镜像。用目录树把它们展开，大致是这样。

```text
A.erofs                        B.erofs
├── bin/                       ├── opt/
│   └── python3                │   └── python3
│       ├── uid = 0            │       ├── uid = 1000
│       ├── mode = 0755        │       ├── mode = 0555
│       ├── metacopy           │       ├── metacopy
│       └── redirect=/hash001  │       └── redirect=/hash001
└── app-a                      └── app-b
    └── redirect=/hash002          └── redirect=/hash003
```

这里省略了部分属性。先把 `redirect` 理解成前面 JSON 里的 `content`。至于谁认识这个标记、怎么找到它指向的数据，我们等到挂载时再看。

## 5.3 到这里，磁盘上到底有哪些文件？

把两个镜像和共享目录放在一起，构建结果就是下面这样。

```text
/var/lib/sandbox/
├── A.erofs          A 的目录、属性和内容引用
├── B.erofs          B 的目录、属性和内容引用
└── objects/
    ├── hash001      50 MB
    ├── hash002       1 MB
    └── hash003       1 MB
```

上一章用 EROFS 制作完整镜像时，Python 的字节可以直接放在镜像里。这一次，我们特意把大文件的内容放到了镜像外面。**同样是 EROFS，里面放什么，取决于构建工具怎么组织数据。**

刚才设想的遍历、计算摘要、复用内容和生成元数据镜像，经典 ComposeFS 工具链中的 [`mkcomposefs`](https://manpages.debian.org/unstable/composefs/mkcomposefs.1.en.html) 已经实现了。假设两棵输入目录是 `rootfs-a` 和 `rootfs-b`，可以这样构建。

```bash
cd /var/lib/sandbox
mkdir -p objects
mkcomposefs --digest-store="$PWD/objects" rootfs-a A.erofs
mkcomposefs --digest-store="$PWD/objects" rootfs-b B.erofs
```

最值得看的是两条命令用了**同一个 `objects` 目录**。外置对象按 fs-verity 摘要组织，小文件也可以直接放在元数据镜像里。前面的 JSON 只是帮助理解映射关系，实际构建不用生成它。

现在，即使一个沙箱都还没启动，那 50 MB 也已经省下来了。接下来要解决的是，怎样让沙箱像读普通文件一样读到它？

---

# 六、从两份 EROFS 镜像到两个能用的根目录

## 6.1 第三步，先只挂载 A.erofs

不妨先做个拆解实验。在支持 EROFS 和 loop 设备的 Linux 上，单独挂载刚生成的元数据镜像，看看会得到什么。

```bash
sudo mkdir -p /mnt/meta-a
sudo mount -t erofs -o loop,ro /var/lib/sandbox/A.erofs /mnt/meta-a
ls -l /mnt/meta-a/bin/python3
```

现在已经能找到这条路径了。

```text
/mnt/meta-a/
├── bin/
│   └── python3
└── app-a
```

但请回头看那条挂载命令。我们只给了 Linux 一个 `A.erofs`，从来没告诉它 `objects` 目录在哪里。哪怕它读到了 `/hash001` 这个值，又该去哪个目录里找？

**能列出文件名，和能读到 Python 的程序字节，是两件事。** 单独挂载这份元数据镜像还不够。观察完可以用 `sudo umount /mnt/meta-a` 卸载它。

## 6.2 第四步，告诉 OverlayFS 去哪里取数据

如果你用过 Docker，可能熟悉 OverlayFS 的另一种用法。下层放只读镜像，上层放容器自己的改动，应用看到一个合并目录。

这里用到的是它更细的一项能力。**同一个文件的属性可以取自一层，内容可以取自另一层。** 这样，前面设计的两份材料终于能放到一起了。

```text
沙箱 A 打开 /bin/python3
              │
              ▼
          OverlayFS
              │
              ├── 查属性 → A.erofs 里的 /bin/python3
              │            uid=0，mode=0755
              │            redirect=/hash001
              │
              └── 读内容 → /var/lib/sandbox/objects/hash001
                           50 MB 的 Python 程序
```

这个过程需要两条信息。第一条写在文件上，告诉 OverlayFS **找哪个对象**。第二条在挂载时提供，告诉它**去哪个目录找**。

| 放在哪里 | 例子 | 作用 |
| --- | --- | --- |
| 元数据镜像中的扩展属性 | `trusted.overlay.metacopy` | 标记文件的内容需要从别处取得 |
| 元数据镜像中的扩展属性 | `trusted.overlay.redirect=/hash001` | 指出内容对象的路径 |
| 挂载配置 | `/var/lib/sandbox/objects` | 提供查找内容对象的目录 |

在支持[数据专用下层](https://docs.kernel.org/filesystems/overlayfs.html#data-only-lower-layers)的 Linux 上，假设元数据层挂在 `/mnt/meta-a`，上图的关系可以简写成下面这个 OverlayFS 选项。

```text
lowerdir=/mnt/meta-a::/var/lib/sandbox/objects
```

注意双冒号 `::`。右边这一层只提供数据。沙箱里能看到 `/bin/python3`，根目录里却不会因此多出 `hash001`、`hash002` 和 `hash003` 三个文件。

## 6.3 第五步，让 A 和 B 各自挂载

实际使用时，可以把刚才拆开的挂载步骤交给 [`mount.composefs`](https://manpages.debian.org/unstable/composefs/mount.composefs.8.en.html)。安装好这个挂载助手后，分别指定元数据镜像和共享内容目录。

```bash
cd /var/lib/sandbox
sudo mkdir -p /mnt/rootfs-a /mnt/rootfs-b
sudo mount -t composefs -o basedir="$PWD/objects" A.erofs /mnt/rootfs-a
sudo mount -t composefs -o basedir="$PWD/objects" B.erofs /mnt/rootfs-b
```

构建时，两次 `--digest-store` 指向同一个目录。现在，两次 `basedir` 又指向了它。这就是构建和挂载衔接的地方。

```text
     沙箱 A                     沙箱 B
   /bin/python3               /opt/python3
         │                          │
   OverlayFS A                OverlayFS B
         │                          │
   A.erofs 中的属性            B.erofs 中的属性
   uid=0, mode=0755           uid=1000, mode=0555
         │                          │
         └────────────┬─────────────┘
                      ▼
       /var/lib/sandbox/objects/hash001
                      │
               同一个底层 inode
                      │
              同一个 address_space
```

在宿主机上，可以分别检查两个视图里的属性，再比较它们读出来的内容。

```bash
stat -c '%u %a %n' /mnt/rootfs-a/bin/python3 /mnt/rootfs-b/opt/python3
cmp /mnt/rootfs-a/bin/python3 /mnt/rootfs-b/opt/python3
```

按这个例子，`stat` 应该分别显示 `0 755` 和 `1000 555`，`cmp` 应该成功且没有输出。它们能证明两个路径的属性不同、内容相同。要确认内容只保存了一份，还得检查两份镜像的引用和共享目录里的对象。仅凭 `cmp`，两份普通副本也能通过。

## 6.4 那 ComposeFS 到底在哪里？

如果只追踪一次 `read()`，很容易觉得整个过程只有 EROFS 和 OverlayFS。因为等到程序开始读文件时，ComposeFS 的两个用户态工具已经把活干完了。

| 阶段 | 自己实现要做什么 | 谁来完成 |
| --- | --- | --- |
| 构建 | 遍历目录、计算摘要、去重、写入内容引用 | `mkcomposefs` 生成 EROFS 元数据镜像和共享对象 |
| 挂载 | 选好元数据镜像，指定对象目录，配置各层关系 | `mount.composefs` 组织 EROFS 和 OverlayFS 挂载 |
| 读取 | 按路径取属性，按引用取数据 | Linux 内核中的 OverlayFS 和底层文件系统 |
| 完整性校验 | 检查读到的内容是否符合可信的预期摘要 | 按配置使用 fs-verity |

回到最初的 102 MB。如果我们先做两份各自包含完整 Python 的 EROFS 镜像，再用 OverlayFS 把它们叠起来，磁盘上仍然有两份 Python。**省掉那 50 MB 的决定，发生在构建 B 的时候。** 挂载时，OverlayFS 才让 B 通过自己的路径和权限，读到 A 已经在用的那份数据。

磁盘上的账算清楚了。接下来还有一笔内存账。A 刚读过 Python 文件里的一个字节，B 紧接着读同一个位置，Linux 怎么知道自己已经读过了？

---

# 七、完整追踪一次沙箱文件读取

沿用刚挂载的两个根目录。假设两个沙箱中的 Python 程序都要读取解释器文件偏移量为 8,200 的那个字节。这里继续用 `hash001` 表示实际的摘要路径。

假设沙箱 A 执行以下代码。

```python
with open("/bin/python3", "rb") as f:
    f.seek(8200)
    data = f.read(1)
```

为方便理解，下面先看对应的宿主机 Linux 文件系统读取链路，忽略 Python 缓冲、gVisor 转发和内核预读。

## 第一步，找到文件

Linux VFS 解析路径。

```text
/
└── bin
    └── python3
```

OverlayFS 在 EROFS 元数据层找到这个文件。

## 第二步，检查访问权限

读取文件元数据。

```text
uid  = 0
mode = 0755
```

内核检查访问者是否有读取权限。OverlayFS 还会按挂载凭据检查对底层文件的访问。

所以两个模板即使共用相同的数据文件，也仍然可以具有不同的访问权限。

## 第三步，找到真实文件

OverlayFS 发现：

```text
trusted.overlay.metacopy
trusted.overlay.redirect = /hash001
```

于是找到对应的底层数据文件。

```text
/var/lib/sandbox/objects/hash001
```

如果启用了相关 fs-verity 校验，还会检查底层文件是否符合预期摘要。

## 第四步，计算需要读取的页

假设内存页大小为 4096 字节。

```text
文件偏移量 = 8200

页索引     = 8200 ÷ 4096 向下取整
           = 2

页内偏移   = 8200 % 4096
           = 8
```

因此需要读取第 2 页的第 8 个偏移位置，页编号从 0 开始。

## 第五步，查找 Page Cache

```text
底层真实文件 inode
        │
        ▼
   address_space
        │
        ├── Page 0
        ├── Page 1
        ├── Page 2  ◀── 本次读取
        └── Page 3
```

如果 Page 2 尚未缓存，Linux 就从磁盘读取数据。

## 第六步，沙箱 B 再次读取

沙箱 B 虽然通过另一个路径访问：

```text
/opt/python3
```

但经过 OverlayFS 重定向，最终仍然访问：

```text
/var/lib/sandbox/objects/hash001
```

于是找到了同一个底层文件、同一个 address_space、同一个 Page 2。

**只要 A 读过的这一页仍然驻留在缓存中，B 就可以直接命中宿主机的 Page Cache。**

Linux 内核源码中可以直接看到这条链路。

| 内核函数 | 作用 |
|---|---|
| `ovl_open()` | 打开 OverlayFS 文件 |
| `ovl_verify_lowerdata()` | 查找并按配置验证底层数据 |
| `ovl_read_iter()` | 获取真实文件并转发读取 |
| `ovl_mmap()` | 将文件映射请求转发到底层文件 |

源码：[overlayfs/file.c](https://github.com/torvalds/linux/blob/master/fs/overlayfs/file.c) · [overlayfs/namei.c](https://github.com/torvalds/linux/blob/master/fs/overlayfs/namei.c)

---

# 八、只改了最后一个字节，为什么前面的页也要重新读？

接着上面的例子，沙箱 A 和 B 都读过偏移量为 8,200 的那个字节。现在我们修改模板 B 里的文件，只改最后一个字节，重新构建模板，再用新模板启动一个沙箱。

**如果再读偏移量 8,200，还能命中刚才的 Page Cache 吗？**

为了看清楚这个过程，我们把文件缩小到 16 KiB，按每页 4 KiB 分成四页，页号从 0 开始。我们读的是第 2 页，改的是第 3 页。改动没有碰到我们要读的那一页。

依次点击下面的按钮。蓝色表示已经缓存在内存里的页，星号标出发生修改的页。

<style>
.page-lab{margin:1.8em 0;padding:clamp(12px,3vw,26px);background:#f3f7ff;border:1px solid #d4e1fb;border-radius:14px;font:14px/1.65 'Inter Variable','PingFang SC',sans-serif;color:#243758}
.page-lab .pair{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.page-lab strong{display:block;color:#1743b0;font-weight:650}
.page-lab .row{display:grid;grid-template-columns:repeat(4,1fr);gap:5px;margin:12px auto 0;max-width:360px;text-align:center}
.page-lab .row span{border:1px solid #d3def4;background:white;border-radius:5px;padding:6px 1px;font-size:13px}
.page-lab .row .resident{background:#d7e5ff;color:#163caa;border-color:#4876ea;font-weight:bold}
</style><div id="page-lab" class="page-lab" role="group" aria-label="文件级共享交互演示">
<style>
.page-lab .controls{display:flex;flex-wrap:wrap;gap:8px;margin:17px 0}
.page-lab button{border:1px solid #a8b9dd;border-radius:7px;padding:7px 12px;background:white;cursor:pointer;font:inherit}
.page-lab button.next{background:#164ee5;color:white;border-color:#164ee5}
.page-lab button:disabled{opacity:.5;cursor:default}
.page-lab .object-row{display:flex;gap:12px;align-items:center;margin:12px 0}
.page-lab .object-row .row{margin:0;flex:1;max-width:none}
.page-lab [hidden]{display:none}
.page-lab output{display:block;min-height:3.4em}
.page-lab .summary{border-top:1px solid #ceddfb;margin-top:12px;padding-top:12px}
</style>
<div class="pair"><strong id="ref-a">模板 A → 对象 X</strong><strong id="ref-b">模板 B → 对象 X</strong></div>
<div class="object-row">对象 X<div class="row" id="pages-x"><span>页 0</span><span>页 1</span><span>页 2</span><span>页 3</span></div></div>
<div class="object-row" id="object-y" hidden>对象 Y<div class="row" id="pages-y"><span>页 0</span><span>页 1</span><span>页 2</span><span>页 3*</span></div></div>
<div class="summary" id="counts">内容 16 KiB · 驻留 0 KiB</div>
<div class="controls"><button type="button" class="next">A 读</button><button type="button" disabled>B 读</button><button type="button" disabled>B 改 1 字节并重建</button><button type="button" disabled>B 再读</button><button type="button">重置</button></div>
<output id="explain" aria-live="polite">两个模板都引用对象 X。点击「A 读」从冷缓存开始。</output>
<noscript>开启 JavaScript 可逐步操作。下文也给出了每一步的结果。</noscript>
<script>
(()=>{
  const lab=document.querySelector('#page-lab')
  const buttons=[...lab.querySelectorAll('button')]
  const notes=['两个模板都引用对象 X。点击「A 读」从冷缓存开始。','未命中。A 读偏移 8,200，X 的第 2 页进入缓存。','命中。B 虽然换了路径，仍读取 X 的第 2 页。驻留量没有增加。','B 的新版本改动了第 3 页（*），整个文件的摘要变了。A 仍然引用 X，B 改为引用 Y。','未命中。Y 的第 2 页与 X 的第 2 页内容相同，但它们对应不同的文件映射。']
  // 重建只切换 B 的内容引用，A 仍保留旧对象及其缓存页。
  function paint(step){
    const changed=step>=3
    lab.querySelector('#object-y').hidden=!changed
    lab.querySelector('#ref-b').textContent='模板 B → 对象 '+(changed?'Y':'X')
    lab.querySelector('#pages-x span:nth-child(3)').classList.toggle('resident',step>=1)
    lab.querySelector('#pages-y span:nth-child(3)').classList.toggle('resident',step===4)
    lab.querySelector('#counts').textContent='内容 '+(changed?32:16)+' KiB · 驻留 '+[0,4,4,4,8][step]+' KiB'
    lab.querySelector('output').textContent=notes[step]
    buttons.forEach((b,i)=>{b.disabled=i!==step&&i!==4;b.classList.toggle('next',i===step)})
    buttons[step].focus({preventScroll:true})
  }
  buttons.forEach((b,i)=>b.onclick=()=>paint((i+1)%5))
})()
</script>
</div>

先看前两次读取。A 读完，对象 X 的第 2 页进入缓存。B 换了一个路径读，底层仍然是 X，所以两次读取合起来只缓存了 4 KiB。

接下来，模板 B 重新构建。文件最后一个字节变了，整个文件的摘要也跟着变了。模板 B 现在引用新对象 Y，模板 A 还在使用 X。此时磁盘上已经有两份文件，内存里却仍然只缓存了 X 的第 2 页。

最后，B 再读一次。虽然 X 和 Y 的第 2 页逐字节相同，但 Linux 查找的是 **Y 的第 2 页**。之前缓存的是 **X 的第 2 页**。这次读取没有命中，缓存占用从 4 KiB 增加到 8 KiB。

这个模拟只统计读取端的文件内容和缓存页，假设在另一台机器上构建，忽略预读、缓存回收和底层块去重。

这就是文件级去重的边界。把一个 10 GB 的模型打包成单个文件，改动一个字节也可能需要保存一个新对象。如果模型本来就按多个独立文件分片，那么只要其余分片内容不变，它们就能继续复用。**文件怎么切分，也会影响下一次更新的成本。**

---

# 九、mmap 为什么对我们沙箱特别重要？

这里还有一层很容易被忽略的区别。

## 9.1 使用普通 read()

假设两个应用都读取完整的 1 GB 模型文件。

```python
with open("model.bin", "rb") as f:
    model = f.read()
```

即使底层 Page Cache 已经共享，也可能出现以下内存结构。

```text
            Linux Page Cache
                  1 GB
                /      \
              copy     copy
              /          \
             ▼            ▼
      Python Heap A   Python Heap B
           1 GB           1 GB
```

文件缓存只有一份，但数据被复制到了两个独立的 Python 进程内存中。

合计可能占用约 3 GB。

## 9.2 使用只读 mmap()

```python
import mmap

with open("model.bin", "rb") as f:
    model = mmap.mmap(
        f.fileno(),
        0,
        access=mmap.ACCESS_READ
    )

    print(model[0])
```

在原生 Linux 的普通文件映射场景下，内核可以将同一份文件缓存页映射到两个进程的虚拟地址空间。

```text
       进程 A                    进程 B
     虚拟地址空间                虚拟地址空间
    ┌───────────┐             ┌───────────┐
    │ 0x1000    │             │ 0x8000    │
    │ 0x2000    │             │ 0x9000    │
    │ 0x3000    │             │ 0xA000    │
    └─────┬─────┘             └─────┬─────┘
          │                         │
          └────────────┬────────────┘
                       ▼
              ┌─────────────────┐
              │ 同一份物理内存页  │
              │                 │
              │   Model 1 GB    │
              │                 │
              └─────────────────┘
```

每个进程都有自己的虚拟地址，但页表可以指向相同的物理内存页。

这也是我们之前在 OpenSandbox 中设计 `open_asset()` 时关注的方向。

不过，gVisor 自身还有一层用户态内核和文件系统访问路径，最终能有多少文件页实现这种共享，需要通过实际 Linux Worker 验证。

---

# 十、100 个沙箱模板，到底能省多少空间？

回到开头的问题。一台 Worker 上运行着 100 个沙箱。如果它们都来自同一个模板，已经共用一份只读 RootFS，那就没有 100 份 Python 环境等着我们去重。

我更关心的是另一种情况。100 个团队各自构建了一份镜像，有的把依赖装进系统目录，有的装进虚拟环境。最后得到 100 棵不同的目录树，里面却有大量一模一样的文件。

## 先算一笔磁盘账

假设每个模板的文件组成如下，前面三项在所有模板中完全相同，只有业务代码各不相同。

| 内容 | 每个模板 | 100 个模板独立解包 | 共享相同文件后 |
| --- | ---: | ---: | ---: |
| Ubuntu 基础文件 | 500 MB | 50 GB | 0.5 GB |
| Python 环境 | 300 MB | 30 GB | 0.3 GB |
| PyTorch 依赖 | 1,200 MB | 120 GB | 1.2 GB |
| 业务代码 | 20 MB | 2 GB | 2 GB |
| **合计** | **2,020 MB** | **202 GB** | **4 GB** |

第一份模板需要存下完整的 2,020 MB。从第二份开始，每增加一个模板，只需要再保存 20 MB 的业务代码。

```text
独立解包    100 × 2,020 MB          = 202 GB
文件级共享  2,020 MB + 99 × 20 MB   =   4 GB
```

两者相差 198 GB，理论上节省了 **98.02%**。省下来的正好是另外 99 份重复的公共文件。

这里按 1 GB 等于 1,000 MB 计算，只比较同一台 Worker 上允许共享的只读文件内容。假设独立解包时完全没有去重，忽略压缩、元数据、块对齐、OCI 缓存和各沙箱的可写工作盘。这是为了说明共享粒度的算例，不能当作 OpenSandbox 的实测节省率。

## 已经有了 OCI Layer，为什么还需要 ComposeFS？

回看第五章的例子。如果两个团队把相同的 `python3` 和各自的应用打进同一个 Layer，应用不同，整层的摘要就不同。按层缓存时，Worker 无法单独复用其中那 50 MB 的 Python 文件。按文件去重时，两份模板仍然可以引用同一个 `hash001`。

如果把两个应用各自放在独立的上层，Python 所在的基础层完全一致，OCI 本身就能复用这一层。**ComposeFS 最有价值的地方，是当镜像层已经不同，仍能找出其中相同的文件。**

## 磁盘省了 98%，内存也能省 98% 吗？

假设那 100 个沙箱都装了 PyTorch，只有两个真正执行了 `import torch`。磁盘账里算了 100 份依赖，内存账里却只能看这两个沙箱实际访问了哪些页。

如果它们通过同一台宿主机上的同一个底层文件映射，读取了相同的页，就有机会共用这部分文件缓存。如果它们把权重读进了各自的 Python 堆，或者加载后又做了格式转换，进程里仍然可能各有一份副本。

在 OpenSandbox 里，我会把这两笔账分开算。先在同一台 Worker 上逐个加入这 100 份模板，记下每次新增的磁盘占用。再用每份模板各启动一个沙箱，让它们依次加载同一个 1 GB 的模型文件 `model.bin`。前面的沙箱一直保留着加载好的模型。这样，每多开一个沙箱，就能看到宿主机的页缓存和匿名内存各涨了多少。

假设轮到第 100 个沙箱时，整个模型还在页缓存里。用第九章的只读 `mmap()`，它有机会直接复用这些页。如果执行的是 `model = f.read()`，即使不用再读磁盘，Python 也会把整个模型复制到自己的进程里。

**第 100 份模板只多占了 20 MB 磁盘，第 100 个沙箱却可能因为一次 `f.read()` 多占 1 GB 内存。**
