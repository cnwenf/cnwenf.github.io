---
title: "How AI sandboxes share files across template images with Linux, EROFS and ComposeFS"
description: "Follow a one-byte read through OverlayFS and the Linux page cache to see when AI sandboxes can share files on disk and pages in RAM."
date: "2026-12-29"
---

How many AI sandboxes can I fit on one physical server? While building [OpenSandbox](https://github.com/OpenSandbox-Labs/OpenSandbox), I kept coming back to a particular case. Imagine 100 different sandbox templates. Each ships the same Ubuntu files, Python runtime and PyTorch dependencies. Only a few dozen megabytes of application code vary from one template to the next.

- Do I need to store 100 copies of those dependencies on disk?
- If all 100 sandboxes load PyTorch at once, do I need 100 copies in physical memory?
- Can two files share their contents even when their paths, owners and permissions differ?
- Docker already shares image layers. What does ComposeFS add?

To answer those questions, I went back to how Linux stores files and manages memory. We'll start with inodes, hard links, reflinks and the page cache. Then we'll build two root filesystems with EROFS, OverlayFS and ComposeFS and trace a read through both.

The goal is to work out **which bytes we can share on disk and in memory while keeping the sandboxes isolated from one another.**

---

# 1. How Linux stores a file

Suppose you run this command on a Linux machine.

```bash
cat /usr/lib/python3.12/model.bin
```

The file is 100 MB. On ext4, it helps to think of it in three parts.

```text
                  ext4 filesystem

  Directory entry       Inode           Data blocks
  Name and number       Metadata        File contents

  ┌─────────────┐     ┌────────────┐
  │ model.bin   │     │ inode 1024 │
  │             │────▶│ size 100MB │
  │ inode 1024  │     │ uid 1000   │
  └─────────────┘     │ mode 0644  │
                      │ mtime ...  │
                      │            │
                      │ block map  │─────┐
                      └────────────┘     │
                                         ▼
                  ┌──────┬──────┬──────┬──────┐
                  │ 4 KB │ 4 KB │ 4 KB │ ...  │
                  └──────┴──────┴──────┴──────┘
                              100 MB
```

## 1.1 Directory entries

A directory maps filenames to inode numbers. Here's what a few entries in the Python directory might look like.

```text
/usr/lib/python3.12/

Filename            Inode number
--------------------------------
model.bin           1024
numpy.so            1025
torch.so            1026
```

Looking up `model.bin` in this directory takes Linux to inode 1024.

## 1.2 Inodes

The inode holds the file's attributes and the information the filesystem needs to locate its contents.

```text
inode 1024
├── Size              100 MB
├── Mode              0644
├── Owner UID         1000
├── Group GID         1000
├── Modification time
├── Hard link count
└── Block map
```

You can inspect the inode number and attributes yourself.

```bash
stat model.bin
ls -li model.bin
```

Modern ext4 usually records a contiguous range of blocks as a single *extent*. That keeps the block map small.

## 1.3 Data blocks

Data blocks hold the actual bytes. For a fully allocated 100 MiB file on a filesystem with 4 KiB blocks, the arithmetic works out to

```text
100 × 1024 × 1024 ÷ 4096 = 25,600 data blocks
```

Each of the three parts answers a different question.

| Part | What does it tell us? |
|---|---|
| Directory entry | What is the file called in this directory? |
| Inode | What attributes does the file have, and where can I find its data? |
| Data blocks | What bytes does the file contain? |

**Keep that distinction in mind when we build the ComposeFS images.**

---

# 2. Copies, hard links and reflinks

## 2.1 An ordinary copy with cp

Let's try three ways to give `model.bin` a second name. Start each example with just the original 100 MB file.

```bash
cp --reflink=never model.bin model2.bin
```

```text
model.bin  ──▶ inode 1024 ──▶ Data A  100 MB

model2.bin ──▶ inode 2048 ──▶ Data B  100 MB
```

An ordinary copy writes a second set of data blocks even though the bytes are identical. The two files take about 200 MB on disk.

---

## 2.2 A hard link

```bash
ln model.bin model2.bin
```

Now both names point to the same inode.

```text
model.bin  ──────┐
                 │
                 ├──▶ inode 1024 ──▶ Data A  100 MB
                 │
model2.bin ──────┘
```

The data takes up just 100 MB. Because both names resolve to the same inode, reads through either name can also share the same pages in the Linux page cache.

### Why do we still need ComposeFS?

Try changing the permissions on the second name in a test directory.

```bash
chmod 777 model2.bin
```

Check `model.bin` and you'll see mode `0777` there too. The mode belongs to the inode, and the two names refer to the same one.

Suppose two sandbox templates need the following views of the model.

| Attribute | Template A | Template B |
|---|---|---|
| Contents | Identical bytes | Identical bytes |
| Path | `/usr/lib/model.bin` | `/opt/model.bin` |
| Mode | `0644` | `0400` |
| Owner | root | user |
| Last modified | December 1 | December 20 |

A hard link lets the paths differ, but a single inode can hold only one set of attributes.

**We want to share the bytes and let each template keep its own metadata.**

---

## 2.3 A copy-on-write reflink

Filesystems such as XFS and Btrfs support reflinks. On a filesystem with reflinks enabled, try this command.

```bash
cp --reflink=always model.bin model2.bin
```

```text
model.bin  ──▶ inode 1024 ─────┐
                               │
                               ├──▶ Data A  100 MB
                               │
model2.bin ──▶ inode 2048 ─────┘
```

Two inodes give us independent permissions. Both files initially share the same disk blocks. When we write to one file, the filesystem can copy just the affected range.

```text
                  Original blocks

             Block 1   Block 2   Block 3
                ▲         ▲         ▲
                │         │         │
File A ─────────┴─────────┴─────────┘

File B ─────────┬─────────┬─────────┐
                │         │         │
                ▼         ▼         ▼
             Block 1   Block 2'  Block 3
                          ↑
                    Newly written data
```

There's still a catch for a machine running many sandboxes. **A reflink shares disk blocks. Linux usually gives each of those two inodes its own page cache entries.**

To see why, we need to look at how Linux finds a page in memory.

---

# 3. How the Linux page cache works

The way Linux handles this small Python read can have a big effect on how many sandboxes fit in RAM.

```python
with open("model.bin", "rb") as f:
    data = f.read(4096)
```

Here's a simplified view of the path for ordinary buffered I/O.

```text
User space
┌──────────────────────────┐
│ Python                   │
│ read(fd, buffer, 4096)   │
└────────────┬─────────────┘
             │ System call
═════════════╪════════════════════
             ▼
Kernel space
┌──────────────────────────┐
│ Virtual filesystem (VFS) │
└────────────┬─────────────┘
             ▼
┌──────────────────────────┐
│ Page cache               │
│                          │
│ Is the page in memory?   │
└───────┬───────────┬──────┘
        │           │
       Hit         Miss
        │           │
        │           ▼
        │    Filesystem driver
        │           │
        │           ▼
        │          Disk
        │           │
        │           ▼
        │     Cache the page
        │           │
        └─────┬─────┘
              ▼
      Return to user space
```

With a cold cache, the first read has to fetch data from storage. Subsequent reads can use the bytes already in memory as long as the page stays resident.

## 3.1 How does Linux recognize the same page?

For a regular file, the kernel usually associates an `address_space` with the inode. Here's the field we care about, with the rest of the structure left out.

```c
struct inode {
    ...
    struct address_space *i_mapping;
};
```

The mapping in turn maintains an index of cached pages.

```c
struct address_space {
    ...
    struct xarray i_pages;
};
```

A useful mental model for the lookup is

```text
Page cache key = file's address_space + page index within the file
```

For example, four pages of our original file might be in memory.

```text
inode 1024
    └── address_space
          ├── Page 0 → physical page A
          ├── Page 1 → physical page B
          ├── Page 2 → physical page C
          └── Page 3 → physical page D
```

Two ordinary files with separate inodes usually have separate mappings. Even if their contents match byte for byte, the kernel can cache both copies.

```text
inode 1024                  inode 2048
    │                           │
    ▼                           ▼
address_space A             address_space B
    │                           │
    ▼                           ▼
Page cache 100 MB           Page cache 100 MB
```

That's how you can deduplicate a file on disk and still pay for it twice in RAM.

The Linux kernel documentation covers both the [page cache](https://docs.kernel.org/mm/page_cache.html) and the [virtual filesystem](https://docs.kernel.org/filesystems/vfs.html).

---

# 4. How EROFS reads a filesystem image

EROFS stands for Enhanced Read-Only File System. It was designed for immutable filesystem images.

## 4.1 What's inside an EROFS image?

Let's build one from a directory.

```bash
mkfs.erofs rootfs.erofs ./rootfs/
```

The result, `rootfs.erofs`, is a binary file containing an entire filesystem.

```text
rootfs.erofs

Low offsets
┌────────────────────────────────────┐
│ Superblock                         │
│ Version, block size, root location │
├────────────────────────────────────┤
│ Inode metadata                     │
│                                    │
│ inode 1   /                        │
│ inode 2   /usr                     │
│ inode 3   /usr/lib                 │
│ inode 4   /usr/lib/model.bin       │
├────────────────────────────────────┤
│ Extended attributes                │
│ Per-file xattrs                    │
├────────────────────────────────────┤
│ Directory data                     │
│ Filenames mapped to inode numbers  │
├────────────────────────────────────┤
│ File data                          │
│                                    │
│ Blocks for model.bin               │
│ Blocks for python3                 │
│ Blocks for libc.so                 │
└────────────────────────────────────┘
High offsets
```

This is a simplified logical layout. The physical image can also contain inline data, compressed data and chunk indexes.

Since the filesystem is read-only, the builder can decide where the bytes go ahead of time. At runtime, EROFS can dispense with the free-space allocation and transaction logging that a writable filesystem might need.

## 4.2 How does Linux mount a regular file?

```bash
mount -t erofs -o loop,ro rootfs.erofs /mnt/rootfs
```

The `loop` option asks Linux to use a **loop device**, which presents a regular file as a virtual block device.

```text
Host ext4 filesystem

/var/cache/rootfs.erofs
          │
          │ Loop device
          ▼
      /dev/loop0
          │
          │ EROFS driver
          ▼
      /mnt/rootfs
          │
          ├── bin
          ├── usr
          ├── lib
          └── etc
```

When a process reads `/mnt/rootfs/usr/lib/model.bin`, the EROFS driver translates the read into a request for the corresponding bytes in the image.

Newer Linux kernels also support using a file directly as the backing store for EROFS.

## 4.3 Finding a byte in the image

Suppose `model.bin` occupies a contiguous, uncompressed range in the image.

```text
First data block of model.bin = 1000
Filesystem block size        = 4096 bytes
```

The application wants to start reading at byte offset 8192 in the file. EROFS can calculate the corresponding offset in the image.

```text
Image offset
= 1000 × 4096 + 8192
= 4,104,192 bytes
```

It can read directly from that location. Even if the image is 20 GB, there's no need to unpack the whole thing first.

## 4.4 What changes with compression?

```bash
mkfs.erofs -zlz4 rootfs.erofs ./rootfs/
```

EROFS keeps a mapping between logical file offsets and compressed data in the image.

```text
Logical file data          Compressed image data

┌─────────────┐
│ Block 0     │──────┐
├─────────────┤      ├────▶ Compressed cluster A
│ Block 1     │──────┘
├─────────────┤
│ Block 2     │──────┐
├─────────────┤      ├────▶ Compressed cluster B
│ Block 3     │──────┘
└─────────────┘
```

In this example, a read of logical block 2 only needs cluster B. EROFS can fetch it and decompress the data it needs without working through cluster A first. That's how compressed images still support random reads.

[Kernel documentation for EROFS](https://docs.kernel.org/filesystems/erofs.html) · [EROFS read path in the kernel](https://github.com/torvalds/linux/blob/master/fs/erofs/data.c)

---

# 5. How can two templates share one copy of Python?

Let's build root filesystems for two sandboxes on the same worker. I'll leave out every file except the ones we need for this example.

```text
Sandbox A                    Sandbox B
├── bin                      ├── opt
│   └── python3  50 MB       │   └── python3  50 MB
└── app-a         1 MB       └── app-b         1 MB
```

The two copies of `python3` are byte-for-byte identical. A wants Python in `/bin`, owned by root with mode `0755`. B wants it in `/opt`, owned by UID 1000 with mode `0555`.

I'd like both sandboxes to see Python exactly where they expect it, while the host stores those 50 MB just once.

A hard link would save the 50 MB. But if I changed the mode to `0555` in B, A would see the change too.

**What if we shared just the bytes and let each template supply its own path, owner and mode?**

## 5.1 Step 1. Extract the common file contents

Imagine writing a small program that walks the directory trees for A and B. Every time it encounters a regular file, it computes a digest of the contents and uses that digest as the object's name.

Start with A. We store `python3` as `hash001` and `app-a` as `hash002`. When we get to B, its copy of `python3` also hashes to `hash001`. We already have that object, so the only new file we need to write is `app-b`.

```text
/var/lib/sandbox/objects/
├── hash001    50 MB    contents of python3
├── hash002     1 MB    contents of app-a
└── hash003     1 MB    contents of app-b
```

We've gone from 102 MB to 52 MB of file contents in the output. I'm using short names like `hash001` in place of real digest paths and leaving out the input directories, compression, metadata and block alignment.

Now try handing that directory to sandbox A. It wants to open `/bin/python3`. All it can see are three hashes. There isn't even a `bin` directory. How would it know which object to read?

## 5.2 Step 2. Keep a directory tree and attributes for each template

If I were writing this from scratch, I'd probably start with a JSON file for each template.

**Template A**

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

**Template B**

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

Compare the two descriptions of Python. Only the `content` values need to match. Each template is free to choose its own path and permissions.

My program could now locate Python. But a program inside the sandbox just calls `open("/bin/python3", ...)`. Linux can't mount the JSON format I just invented. Do I have to write a filesystem to translate those paths into object names?

This is where **EROFS** comes in. It can already store directories, inodes, ownership, permissions and extended attributes. Linux already has a driver to mount it.

Let's put the information from the two JSON files into two EROFS images. Here's a simplified view of their directory trees.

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

I've omitted some attributes. For now, think of `redirect` as the `content` field in our JSON. We'll see who interprets it and where the data comes from when we mount the images.

## 5.3 What have we actually written to disk?

Put the two images next to the shared object directory and we have the complete build output.

```text
/var/lib/sandbox/
├── A.erofs          A's directory tree, attributes and object references
├── B.erofs          B's directory tree, attributes and object references
└── objects/
    ├── hash001      50 MB
    ├── hash002       1 MB
    └── hash003       1 MB
```

In the previous section, the complete EROFS image could hold the Python executable itself. This time we've deliberately put the contents of large files outside the image. **The image format is the same. The builder decides which bytes go inside it.**

The classic ComposeFS toolchain already includes a program that walks directories, computes digests, reuses objects and writes metadata images. It's called [`mkcomposefs`](https://manpages.debian.org/unstable/composefs/mkcomposefs.1.en.html). Given two input directories named `rootfs-a` and `rootfs-b`, we can build both images with these commands.

```bash
cd /var/lib/sandbox
mkdir -p objects
mkcomposefs --digest-store="$PWD/objects" rootfs-a A.erofs
mkcomposefs --digest-store="$PWD/objects" rootfs-b B.erofs
```

Both invocations use **the same `objects` directory**. The tool organizes external objects by their fs-verity digests and can store small files inline in the metadata image. We used JSON to illustrate the mapping. You can run the build without generating any JSON.

We've saved 50 MB before starting a single sandbox. How do we let each one read those bytes as an ordinary file?

---

# 6. Mounting two root filesystems

## 6.1 Step 3. Mount A.erofs on its own

On a Linux host with EROFS and loop devices available, try mounting just the metadata image we built for A.

```bash
sudo mkdir -p /mnt/meta-a
sudo mount -t erofs -o loop,ro /var/lib/sandbox/A.erofs /mnt/meta-a
ls -l /mnt/meta-a/bin/python3
```

The path is there.

```text
/mnt/meta-a/
├── bin/
│   └── python3
└── app-a
```

Look back at the mount command. We gave Linux `A.erofs`. We never told it where to find the `objects` directory. Even if it read the value `/hash001`, where would it look?

**Listing the filename and reading the executable's bytes are two different operations.** For this external object, the metadata image alone only gets us through the first one. When you're done inspecting it, run `sudo umount /mnt/meta-a`.

## 6.2 Step 4. Tell OverlayFS where to find the bytes

If you've used Docker, you may have seen OverlayFS combine read-only image layers with a writable layer holding a container's changes. Applications see one merged directory tree.

Here we need a more specific feature. **OverlayFS can take a file's metadata from one layer and its data from another.** That gives us a way to bring the two products of our build together.

```text
Sandbox A opens /bin/python3
              │
              ▼
          OverlayFS
              │
              ├── Attributes → /bin/python3 in A.erofs
              │                uid=0, mode=0755
              │                redirect=/hash001
              │
              └── Contents ──▶ /var/lib/sandbox/objects/hash001
                               50 MB Python executable
```

OverlayFS needs two pieces of information. Attributes on the file tell it **which object to look up**. The mount configuration tells it **which directory to search**.

| Where it lives | Example | What it does |
| --- | --- | --- |
| Extended attribute in the metadata image | `trusted.overlay.metacopy` | Indicates that the data comes from elsewhere |
| Extended attribute in the metadata image | `trusted.overlay.redirect=/hash001` | Gives the path to the content object |
| Mount configuration | `/var/lib/sandbox/objects` | Supplies the directory containing the objects |

On Linux kernels that support [data-only lower layers](https://docs.kernel.org/filesystems/overlayfs.html#data-only-lower-layers), we can express that relationship with the following OverlayFS mount option, assuming the metadata layer is mounted at `/mnt/meta-a`.

```text
lowerdir=/mnt/meta-a::/var/lib/sandbox/objects
```

Notice the double colon `::`. The layer to its right supplies data only. The sandbox sees `/bin/python3`, while `hash001`, `hash002` and `hash003` stay out of its root directory.

## 6.3 Step 5. Mount A and B separately

In practice, the [`mount.composefs` helper](https://manpages.debian.org/unstable/composefs/mount.composefs.8.en.html) handles the mount steps we just took apart. Once it's installed, give it a metadata image and the shared object directory for each mount.

```bash
cd /var/lib/sandbox
sudo mkdir -p /mnt/rootfs-a /mnt/rootfs-b
sudo mount -t composefs -o basedir="$PWD/objects" A.erofs /mnt/rootfs-a
sudo mount -t composefs -o basedir="$PWD/objects" B.erofs /mnt/rootfs-b
```

Both `--digest-store` arguments pointed to the same directory during the build. Both `basedir` options now point back to that directory. That's how the mounts find the objects the builder wrote.

```text
     Sandbox A                   Sandbox B
   /bin/python3                /opt/python3
         │                           │
   OverlayFS A                 OverlayFS B
         │                           │
   A.erofs metadata            B.erofs metadata
   uid=0, mode=0755            uid=1000, mode=0555
         │                           │
         └─────────────┬─────────────┘
                       ▼
        /var/lib/sandbox/objects/hash001
                       │
              Same backing inode
                       │
              Same address_space
```

On the host, inspect the attributes in the two views and compare the bytes they return.

```bash
stat -c '%u %a %n' /mnt/rootfs-a/bin/python3 /mnt/rootfs-b/opt/python3
cmp /mnt/rootfs-a/bin/python3 /mnt/rootfs-b/opt/python3
```

For this example, `stat` should print `0 755` and `1000 555` before the respective paths. `cmp` should exit successfully with no output. That establishes that the attributes differ and the bytes match. To verify that there's only one stored copy, check the references in both images and the files in the shared object directory. Two ordinary copies would pass `cmp` too.

## 6.4 Where does ComposeFS come in?

Trace a single `read()` and you might wonder where ComposeFS went. By the time the application reads the file, both ComposeFS userspace tools have finished their work.

| Stage | Work to do | What handles it |
| --- | --- | --- |
| Build | Walk the trees, compute digests, deduplicate files and write object references | `mkcomposefs` builds EROFS metadata images and shared objects |
| Mount | Select the metadata image and object directory and connect the layers | `mount.composefs` sets up the EROFS and OverlayFS mounts |
| Read | Resolve attributes by path and data by object reference | OverlayFS and the underlying filesystems in the Linux kernel |
| Verify integrity | Check the file against a trusted digest | fs-verity, when configured |

Think back to the original 102 MB. If we built two full EROFS images, each containing Python, and stacked them with OverlayFS, we'd still have two copies on disk. **We saved those 50 MB when we built B.** At mount time, OverlayFS lets B use its own path and permissions to read the data A already uses.

That accounts for disk space. What about memory? If A reads a byte of the Python executable and B immediately reads the same offset, how does Linux know it already has the data?

---

# 7. Tracing a one-byte read through the sandbox

Keep the two root filesystems we just mounted. Suppose a Python program in each sandbox reads the byte at offset 8,200 in its interpreter's executable. I'll keep using `hash001` for the real digest path.

Here's the code in A.

```python
with open("/bin/python3", "rb") as f:
    f.seek(8200)
    data = f.read(1)
```

We'll follow the host Linux filesystem path first. To keep the example focused, we'll set aside Python's buffering, gVisor's forwarding path and kernel readahead.

## Step 1. Resolve the path

The Linux VFS walks the directory tree.

```text
/
└── bin
    └── python3
```

OverlayFS finds the entry in the EROFS metadata layer.

## Step 2. Check permissions

The entry has these attributes.

```text
uid  = 0
mode = 0755
```

The kernel checks whether the caller can read the file. OverlayFS also checks access to the underlying files using the credentials associated with the mount.

That lets the two templates enforce different permissions while sharing a single data file.

## Step 3. Locate the backing file

OverlayFS finds two extended attributes.

```text
trusted.overlay.metacopy
trusted.overlay.redirect = /hash001
```

The redirect and the mount configuration lead it to the backing file.

```text
/var/lib/sandbox/objects/hash001
```

With the relevant fs-verity checks enabled, OverlayFS also checks the backing file against the expected digest.

## Step 4. Calculate the page index

Assume a page size of 4,096 bytes.

```text
File offset        = 8200

Page index         = floor(8200 ÷ 4096)
                   = 2

Offset within page = 8200 % 4096
                   = 8
```

Page numbers start at zero. We want the byte at offset 8 within page 2.

## Step 5. Look in the page cache

```text
Backing file's inode
        │
        ▼
   address_space
        │
        ├── Page 0
        ├── Page 1
        ├── Page 2  ◀── Our read
        └── Page 3
```

If page 2 isn't in the cache yet, Linux reads it from disk.

## Step 6. Read the same byte in B

Sandbox B opens the interpreter through a different path.

```text
/opt/python3
```

OverlayFS follows the redirect and ends up at the same backing file.

```text
/var/lib/sandbox/objects/hash001
```

We now have the same file, the same `address_space` and the same page index, 2.

**As long as the page A read is still resident, B can get a hit in the host's page cache.**

You can follow the read through these functions in the Linux kernel.

| Kernel function | Role |
|---|---|
| `ovl_open()` | Opens the OverlayFS file |
| `ovl_verify_lowerdata()` | Resolves the lower data file and verifies it as configured |
| `ovl_read_iter()` | Gets the backing file and forwards the read |
| `ovl_mmap()` | Forwards a mapping request to the backing file |

[overlayfs/file.c](https://github.com/torvalds/linux/blob/master/fs/overlayfs/file.c) · [overlayfs/namei.c](https://github.com/torvalds/linux/blob/master/fs/overlayfs/namei.c)

---

# 8. Why can changing the last byte invalidate a read near the start?

A and B have both read the byte at offset 8,200. Now change just the last byte of the file in template B, rebuild the template and launch a fresh sandbox from it.

**If B reads offset 8,200 again, can it still use the page A brought into the cache?**

Let's shrink the file to 16 KiB so we can see all four of its 4 KiB pages. Counting from zero, we read page 2 and changed page 3. Every byte on the page we're about to read is unchanged.

Try the buttons in order. Blue marks a page that's resident in memory. The asterisk marks the page that changed.

<style>
.page-lab{margin:1.8em 0;padding:clamp(12px,3vw,26px);background:#f3f7ff;border:1px solid #d4e1fb;border-radius:14px;font:14px/1.65 'Inter Variable','PingFang SC',sans-serif;color:#243758}
.page-lab .pair{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.page-lab strong{display:block;color:#1743b0;font-weight:650}
.page-lab .row{display:grid;grid-template-columns:repeat(4,1fr);gap:5px;margin:12px auto 0;max-width:360px;text-align:center}
.page-lab .row span{border:1px solid #d3def4;background:white;border-radius:5px;padding:6px 1px;font-size:13px}
.page-lab .row .resident{background:#d7e5ff;color:#163caa;border-color:#4876ea;font-weight:bold}
</style><div id="page-lab" class="page-lab" role="group" aria-label="Interactive demo of file sharing and the page cache">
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
<div class="pair"><strong id="ref-a">Template A → Object X</strong><strong id="ref-b">Template B → Object X</strong></div>
<div class="object-row">Object X<div class="row" id="pages-x"><span>Page 0</span><span>Page 1</span><span>Page 2</span><span>Page 3</span></div></div>
<div class="object-row" id="object-y" hidden>Object Y<div class="row" id="pages-y"><span>Page 0</span><span>Page 1</span><span>Page 2</span><span>Page 3*</span></div></div>
<div class="summary" id="counts">On disk 16 KiB · Cached 0 KiB</div>
<div class="controls"><button type="button" class="next">Read in A</button><button type="button" disabled>Read in B</button><button type="button" disabled>Change one byte and rebuild B</button><button type="button" disabled>Read in B again</button><button type="button">Reset</button></div>
<output id="explain" aria-live="polite">Both templates point to object X. Select “Read in A” to start with a cold cache.</output>
<noscript>Enable JavaScript to step through the demo. You can also follow the results below.</noscript>
<script>
(()=>{
  const lab=document.querySelector('#page-lab')
  const buttons=[...lab.querySelectorAll('button')]
  const notes=['Both templates point to object X. Select “Read in A” to start with a cold cache.','Cache miss. A reads offset 8,200 and brings page 2 of X into the cache.','Cache hit. B takes a different path to page 2 of X. The cache still holds just 4 KiB.','Changing one byte on page 3 (*) changes the digest of the whole file. A still points to X. The rebuilt B now points to Y.','Cache miss. Page 2 of Y has the same bytes as page 2 of X, but each object has its own file mapping.']
  // 重建只切换 B 的内容引用，A 仍保留旧对象及其缓存页。
  function paint(step){
    const changed=step>=3
    lab.querySelector('#object-y').hidden=!changed
    lab.querySelector('#ref-b').textContent='Template B → Object '+(changed?'Y':'X')
    lab.querySelector('#pages-x span:nth-child(3)').classList.toggle('resident',step>=1)
    lab.querySelector('#pages-y span:nth-child(3)').classList.toggle('resident',step===4)
    lab.querySelector('#counts').textContent='On disk '+(changed?32:16)+' KiB · Cached '+[0,4,4,4,8][step]+' KiB'
    lab.querySelector('output').textContent=notes[step]
    buttons.forEach((b,i)=>{b.disabled=i!==step&&i!==4;b.classList.toggle('next',i===step)})
    buttons[step].focus({preventScroll:true})
  }
  buttons.forEach((b,i)=>b.onclick=()=>paint((i+1)%5))
})()
</script>
</div>

Watch the first two reads. A brings page 2 of object X into the cache. B uses a different path, but the backing object is still X. Together, the two reads use just 4 KiB of cache.

Now rebuild B. Changing the last byte changes the digest of the entire file. B points to a new object, Y, while A still uses X. There are now two files on disk, but the only page in the cache is still page 2 of X.

Finally, read in B again. Page 2 of X and page 2 of Y match byte for byte. Linux is looking for **page 2 of Y**. What it has in memory is **page 2 of X**. The lookup misses, and cache usage grows from 4 KiB to 8 KiB.

This simulation counts only the file contents and cached pages on the machine doing the reads. It assumes we build on another machine and leaves out readahead, page reclamation and block-level deduplication.

That's the limit of file-level deduplication. Package a 10 GB model as a single file and a one-byte change can require a whole new object. Split it into separate shard files and you can reuse every shard whose contents stayed the same. **How you divide the model into files affects the cost of the next update.**

---

# 9. Why mmap matters for sandboxes

Even when the second read hits the page cache, the next line of application code can change how much memory the host needs.

## 9.1 Reading the entire file with read()

Suppose two applications each read a complete 1 GB model file.

```python
with open("model.bin", "rb") as f:
    model = f.read()
```

Even with a shared page cache, the memory layout can look like this.

```text
            Linux page cache
                  1 GB
                /      \
              copy     copy
              /          \
             ▼            ▼
      Python heap A   Python heap B
           1 GB           1 GB
```

The file cache holds one copy. Each Python process also holds its own copy of the bytes, bringing the total to roughly 3 GB if all three copies stay resident.

## 9.2 Using a read-only mmap()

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

For ordinary file mappings on native Linux, the kernel can map the same cached file pages into the virtual address spaces of both processes.

```text
       Process A                 Process B
   Virtual addresses         Virtual addresses
    ┌───────────┐             ┌───────────┐
    │ 0x1000    │             │ 0x8000    │
    │ 0x2000    │             │ 0x9000    │
    │ 0x3000    │             │ 0xA000    │
    └─────┬─────┘             └─────┬─────┘
          │                         │
          └────────────┬────────────┘
                       ▼
             ┌─────────────────────┐
             │ Same physical pages │
             │                     │
             │     1 GB model      │
             └─────────────────────┘
```

Each process has its own virtual addresses, but its page tables can point to the same physical pages. Reading `model[0]` only needs a small part of the mapping.

That potential for sharing is what we had in mind when we designed `open_asset()` in OpenSandbox. gVisor adds a userspace kernel and its own filesystem access path. To find out how many pages the sandboxes actually share, we need to measure them on a real Linux worker.

---

# 10. How much space can 100 templates save?

Back to the question we started with. If all 100 sandboxes on a worker use one template and already share its read-only root filesystem, we don't have 100 copies of Python to deduplicate.

I'm more interested in what happens when 100 teams build their own images. Some install dependencies in system directories. Others use virtual environments. We end up with 100 different directory trees containing many identical files.

## Counting the bytes on disk

Suppose every template contains the files below. The first three rows are identical across all 100 templates. Only the application code varies.

| Contents | Per template | 100 templates unpacked separately | With file sharing |
| --- | ---: | ---: | ---: |
| Ubuntu base files | 500 MB | 50 GB | 0.5 GB |
| Python environment | 300 MB | 30 GB | 0.3 GB |
| PyTorch dependencies | 1,200 MB | 120 GB | 1.2 GB |
| Application code | 20 MB | 2 GB | 2 GB |
| **Total** | **2,020 MB** | **202 GB** | **4 GB** |

The first template costs the full 2,020 MB. Each additional template adds only 20 MB of application code.

```text
Separate copies    100 × 2,020 MB          = 202 GB
File sharing       2,020 MB + 99 × 20 MB   =   4 GB
```

The difference is 198 GB, a theoretical saving of **98.02%**. That's the space the other 99 copies of the common files would have taken.

I'm using decimal units (1 GB = 1,000 MB) and counting only read-only file contents that the sandboxes are allowed to share on one worker. The baseline assumes no deduplication when unpacking templates separately. Both totals exclude compression, metadata, block alignment, OCI caches and writable workspace disks. This example illustrates the effect of sharing files. Measuring actual savings in OpenSandbox requires a workload and a host.

## Why use ComposeFS if OCI layers already support reuse?

Think back to the two copies of `python3` in section 5. Suppose each team puts the interpreter and its own application in the same layer. Different applications give those layers different digests. A worker that caches whole layers has no way to reuse just the 50 MB Python executable inside them. With file-level deduplication, both templates can still point to `hash001`.

If the teams put their applications in separate upper layers and use exactly the same base layer for Python, OCI can already reuse that base layer. **ComposeFS is particularly useful when the layers differ but individual files inside them still match.**

## Does saving 98% on disk save 98% in RAM?

Suppose all 100 sandboxes have PyTorch installed, but only two run `import torch`. Our count of independent disk copies included all 100 installations. For memory, we need to look at which pages the two processes actually touched.

If both read the same pages through the same backing file mapping on one host, they can share those cache pages. If each loads the weights into its Python heap or converts them into another format, each process may still hold a private copy.

I'd measure the two costs separately in OpenSandbox. First, I'd add the 100 templates to a single worker one at a time, recording the extra disk space each one uses. Then I'd start one sandbox per template and have them load the same 1 GB `model.bin` in turn. I'd keep each model loaded as the next sandbox starts and track how much the host's page cache and anonymous memory grow at each step.

Suppose the entire model is still in the page cache when the 100th sandbox opens it. A read-only `mmap()` like the one in section 9 may let it reuse those pages directly. With `model = f.read()`, Python copies the entire model into its own process, even if the disk never sees a read.

**The 100th template added just 20 MB on disk. A single call to `f.read()` in the 100th sandbox could still cost another 1 GB of RAM.**
