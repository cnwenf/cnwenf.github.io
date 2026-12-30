---
title: "How AI sandboxes share memory: From Linux virtual memory to copy-on-write"
description: "Do 100 AI sandboxes running the same Python model need 100 copies in RAM? Follow one byte through Linux page tables, mmap, copy-on-write and memory snapshots."
date: "2026-12-30"
---

In [the previous article](/en/sandbox-storage-composefs/), we looked at how AI sandboxes can share files across template images.

With ComposeFS, EROFS and OverlayFS, even 100 different templates can share one copy of identical Python and PyTorch files on disk. They can also reuse the same pages in the host's file cache.

That left me with a question.

Suppose we start 100 AI sandboxes on one physical server. They all run the same Python code. Here, `load_model()` stands for the application's own model loader.

```python
import numpy
import pandas
import torch

model = load_model("model.bin")
```

Once initialization finishes, each Python process uses 1 GB of memory.

- Do those 100 sandboxes actually need 100 GB of physical RAM?
- Can they share the Python interpreter and its dynamic libraries?
- What about the memory Python allocated as it initialized?
- If two sandboxes share physical memory and one writes to it, what does the other one see?
- Can two sandboxes share memory if we started them independently, with no parent-child relationship?
- Could we initialize Python once and then spin up 100 copies almost instantly?

Let's start with how Linux manages memory. Once we understand what happens to a single byte, we'll come back to [OpenSandbox](https://github.com/OpenSandbox-Labs/OpenSandbox).

---

# 1. What takes up memory in a Python process?

Let's run a small Python program.

```python
import numpy as np

data = np.ones(100_000_000, dtype=np.float32)

input()
```

This creates an array of 100 million floating-point numbers. Each one takes four bytes.

```text
100,000,000 × 4 = 400 MB
```

Once the entire array is resident in RAM, the process uses more than 400 MB. It also needs the Python interpreter, shared libraries, NumPy and Python's own runtime data structures.

Here is a simplified view of the process.

```text
       A Python process's virtual address space

High addresses
       ┌──────────────────────────────┐
       │ Stack                        │
       │ Calls and local variables    │
       ├──────────────────────────────┤
       │ Memory-mapped files          │
       │                              │
       │ libc.so                      │
       │ libpython.so                 │
       │ numpy.so                     │
       │ model.bin                    │
       ├──────────────────────────────┤
       │ Heap and anonymous mappings  │
       │                              │
       │ Python objects               │
       │ Dictionaries, lists, strings │
       │ NumPy array, 400 MB          │
       ├──────────────────────────────┤
       │ Data / BSS                   │
       │ Global and static variables  │
       ├──────────────────────────────┤
       │ Text                         │
       │ Python interpreter code      │
       └──────────────────────────────┘
Low addresses
```

The actual layout depends on the operating system, the loader and the memory allocator.

For memory sharing, two kinds of memory matter most.

| Kind | Where the data comes from | Examples |
|---|---|---|
| File-backed memory | A file mapped into the process | Executables, shared libraries, memory-mapped models |
| Anonymous memory | Memory allocated without an ordinary backing file | Python objects, the heap, the stack, arrays built at runtime |

The two follow very different rules for sharing.

The page cache we explored in the previous article mainly helps with the first kind. **What I want to understand next is how to share the second.**

First, though, we need to answer a more basic question.

---

# 2. How can two processes use the same physical memory?

Imagine a server with 128 GB of RAM. We start two Python processes.

```text
Python A        Python B
```

Both run this code.

```python
data = bytearray(4096)

print(hex(id(data)))
```

In CPython, `id()` gives us the virtual address of the object. For the moment, let's set aside the distinction between the address of the object and the address of its byte buffer.

Suppose we get these results.

```text
Python A    0x70000000
Python B    0x90000000
```

Where on the physical memory chips do those addresses point?

We can't tell yet. A modern operating system gives each process a separate **virtual address space**. Programs use virtual addresses, and the processor translates them into physical addresses.

## 2.1 Why do we need virtual memory?

Imagine that every application worked directly with physical addresses.

```text
128 GB of physical memory

┌────────────────────────────┐
│ Linux Kernel               │
├────────────────────────────┤
│ Python A                   │
├────────────────────────────┤
│ Python B                   │
├────────────────────────────┤
│ Redis                      │
├────────────────────────────┤
│ MySQL                      │
└────────────────────────────┘
```

Each application would have to know which part of RAM it could use and keep clear of other processes' memory. Growing a process, handling fragmentation and isolating applications would all get complicated.

Virtual memory gives each process an address space of its own.

```text
Python A, virtual         Python B, virtual

┌─────────────────┐       ┌─────────────────┐
│ 0x1000          │       │ 0x1000          │
│ 0x2000          │       │ 0x2000          │
│ 0x3000          │       │ 0x3000          │
│ ...             │       │ ...             │
└─────────────────┘       └─────────────────┘
          │                         │
          ▼                         ▼
     Translation               Translation
          │                         │
          └───────────┬─────────────┘
                      ▼
              Physical memory
```

Two processes can use exactly the same virtual address and still access different physical memory.

Where does the processor find the translation for each process?

In its **page tables**.

## 2.2 How does Linux organize physical memory?

Assume a base page size of 4 KiB. We can think of RAM as a collection of fixed-size slots called page frames.

```text
Physical memory

┌─────────────┐
│ PFN 0  4KiB │
├─────────────┤
│ PFN 1  4KiB │
├─────────────┤
│ PFN 2  4KiB │
├─────────────┤
│ PFN 3  4KiB │
├─────────────┤
│ ...         │
└─────────────┘
```

The kernel identifies a frame by its **page frame number**, or PFN.

How many frames could a server with 128 GiB of RAM hold?

```text
128 × 1024 × 1024 × 1024 ÷ 4096

= 33,554,432 page frames
```

That's about 33.5 million frames.

We can divide a process's virtual address space into pages of the same size. Page tables record which physical frame backs each mapped virtual page.

### Python A's page table

| Virtual address | Physical frame | Access |
|---|---|---|
| 0x1000 | PFN 100 | Read/write |
| 0x2000 | PFN 101 | Read/write |
| 0x3000 | PFN 102 | Read-only |

### Python B's page table

| Virtual address | Physical frame | Access |
|---|---|---|
| 0x1000 | PFN 200 | Read/write |
| 0x2000 | PFN 201 | Read/write |
| 0x3000 | PFN 102 | Read-only |

Look at the last row. Both page tables point to **PFN 102**.

```text
       Python A                  Python B
     Page table A              Page table B

       0x1000                    0x1000
          │                         │
          ▼                         ▼
       PFN 100                   PFN 200


       0x2000                    0x2000
          │                         │
          ▼                         ▼
       PFN 101                   PFN 201


       0x3000                    0x3000
          │                         │
          └───────────┬─────────────┘
                      ▼
                   PFN 102
               Shared physical page
```

This is what sharing looks like at the lowest level. Each process has its own address space and page tables. Some entries in those tables point to the very same physical frame.

**The kernel can allocate a page once and let multiple processes use it.**

Keep that picture in mind. We'll see it again in every sharing mechanism that follows.

See the [Linux kernel documentation on page tables](https://docs.kernel.org/mm/page_tables.html).

---

# 3. How does the CPU find one particular byte?

Let's go one level deeper. Take the 16 KiB file from the previous article and divide it into four pages.

```text
Byte offsets in the file

Page 0    0    ~ 4095
Page 1    4096 ~ 8191
Page 2    8192 ~ 12287
Page 3    12288~ 16383
```

Python A uses `mmap()` to map the file at virtual address `0x70000000`. It wants the byte at file offset 8,200.

```python
value = model[8200]
```

## Step 1. Calculate the virtual address

```text
Mapping base    0x70000000
File offset     8200 = 0x2008

Virtual address 0x70002008
```

## Step 2. Split the address into a page base and an offset

Each page contains 4,096 bytes. The first two pages account for 8,192 of them, leaving eight bytes to go.

```text
Virtual page base   0x70002000
Offset within page  8
```

## Step 3. Look up the page table entry

Suppose the page table contains these entries.

```text
0x70000000  → PFN 100
0x70001000  → PFN 101
0x70002000  → PFN 102
0x70003000  → PFN 103
```

Our address falls in the page backed by PFN 102.

## Step 4. Calculate the physical address

```text
Physical address
= PFN × page size + offset within page
= 102 × 4096 + 8
= 417800
```

Here is the full path for that byte.

```text
Python
model[8200]
     │
     ▼
Virtual address 0x70002008
     │
     ▼
MMU (memory management unit)
     │
     ├── Look up the translation in the TLB
     │
     └── On a miss, walk the page tables
                 │
                 ▼
              PFN 102
                 │
                 ▼
        Byte 8 within the frame
                 │
                 ▼
           Return the byte
```

The **memory management unit (MMU)** is the CPU hardware that translates addresses and checks permissions.

The **translation lookaside buffer (TLB)** caches recent address translations. A hit saves the processor a walk through multiple levels of page tables.

But we've made one important assumption.

**What if the page tables have no physical frame for this address yet?**

---

# 4. Why can you allocate 10 GB without using 10 GB of RAM right away?

Consider this C fragment on 64-bit Linux.

```c
#include <stddef.h>
#include <sys/mman.h>

unsigned char *data = mmap(
    NULL,
    10ULL * 1024 * 1024 * 1024,
    PROT_READ | PROT_WRITE,
    MAP_PRIVATE | MAP_ANONYMOUS,
    -1,
    0
);
```

It requests 10 GiB of anonymous memory. If the call succeeds, you might see something surprising when you inspect the process.

```text
Additional virtual memory    10 GiB
Additional physical memory   Very little
```

How can the two numbers be so different?

Linux supports **demand paging**.

## 4.1 What happens when we ask for memory?

In Linux, an `mm_struct` describes a user process's address space. It keeps track of the virtual memory areas, or VMAs, in that address space.

```text
task_struct
     │
     ▼
mm_struct
     │
     ├── VMA 1     Python code
     ├── VMA 2     A shared library
     ├── VMA 3     Heap
     └── VMA 4     New 10 GiB mapping
```

A VMA records a few important facts about a range of addresses.

- Where does the range start and end?
- Can the process read, write or execute it?
- Does a file back it?
- Is the mapping private or shared?

A VMA describes how a process may use a range. The page tables record the translations the kernel has established within it.

At this point, Linux may still have allocated no physical data pages for the new 10 GiB region.

```text
Virtual page            Physical frame

Page 0       ───────▶   Not allocated yet
Page 1       ───────▶   Not allocated yet
Page 2       ───────▶   Not allocated yet
...
Page N       ───────▶   Not allocated yet
```

## 4.2 What happens on the first write?

Now write one byte.

```c
data[8200] = 42;
```

The CPU attempts to access the address. It finds no valid translation and raises an exception called a **page fault**.

```text
CPU tries to store a byte
        │
        ▼
MMU checks the page tables
        │
        ▼
No valid translation
        │
        ▼
Page fault
        │
        ▼
Linux checks the VMA
        │
        ├── Is the address valid?
        ├── Are writes allowed?
        │
        ▼
Allocate a physical page
        │
        ▼
Install the page table entry
        │
        ▼
Retry the store instruction
```

Assume ordinary 4 KiB pages and set aside huge pages, page tables and other overhead. We need just one data page for that write.

```text
Virtual address space requested     10 GiB
Data written                         1 byte
New physical memory for the data     4 KiB
```

Linux has another interesting optimization. When programs read ordinary anonymous memory that nobody has written to yet, the kernel can map multiple addresses to the same read-only page of zeros. It can wait until a write to allocate a private page.

We've already found an example of memory sharing.

## 4.3 Why are page faults so important?

When we hear that a program raised an exception, we tend to suspect a bug. Linux also relies on page faults for everyday memory management.

| What happened | What the kernel might do |
|---|---|
| First write to anonymous memory | Allocate a physical page |
| First access to a mapped file | Look in the page cache |
| File page missing from the cache | Read it from storage |
| Access to a page that was swapped out | Bring it back from swap |
| Write to a page shared through copy-on-write | Create a private copy |
| Access to an invalid address | Deliver a signal to the process |

**Copy-on-write relies on this same fault-handling mechanism.**

See [how Linux handles page faults](https://docs.kernel.org/mm/page_tables.html).

---

# 5. Why is file-backed memory so easy to share?

Let's return to ComposeFS. Sandboxes A and B each have a model file, but at different paths.

```text
Sandbox A                 Sandbox B

/models/model.bin         /opt/model.bin
       │                         │
       ▼                         ▼
   OverlayFS A               OverlayFS B
       │                         │
       └────────────┬────────────┘
                    ▼
           Shared content object X
                    │
                    ▼
             Same backing inode
                    │
                    ▼
           Same address_space
```

The file is 1 GiB. Each sandbox runs this code from the directory containing its model.

```python
import mmap

with open("model.bin", "rb") as f:
    model = mmap.mmap(
        f.fileno(),
        0,
        access=mmap.ACCESS_READ
    )

    print(model[8200])
```

Assume both sandboxes can ultimately map the same backing file on the host.

## 5.1 Sandbox A reads the byte first

Linux looks up page 2 of shared object X. On a cache miss, it reads the data from disk into the page cache and maps the page into A's address space.

```text
Sandbox A

Virtual page 2
       │
       ▼
Physical frame 102
       │
       ▼
Page 2 of object X in the page cache
```

## 5.2 Sandbox B reads the same byte

B also needs page 2 of object X. The page is still resident, so Linux can map it directly into B's address space.

```text
Sandbox A                   Sandbox B

VA 0x70002000               VA 0x90002000
      │                           │
      ▼                           ▼
Page table A                Page table B
      │                           │
      └─────────────┬─────────────┘
                    ▼
                 PFN 102
                    │
                    ▼
            Page cache, page 2
                  4 KiB
```

Look closely at PFN 102.

**The physical page in the page cache can be the very page both processes access.** Linux can serve both mappings without making a copy for each process.

If 100 sandboxes read the entire 1 GiB model through those mappings and keep them open, one resident copy of the model data could serve them all.

Each process still needs its own page tables, runtime structures and other memory.

This is why we've paid so much attention to `mmap()` in OpenSandbox.

See the [Linux page cache documentation](https://docs.kernel.org/mm/page_cache.html) and the [mmap manual](https://man7.org/linux/man-pages/man2/mmap.2.html).

---

# 6. What happens when one sandbox needs to write?

Take our 16 KiB file again. It occupies four physical pages. Both A and B need to read it, and each wants to change what it sees.

We'd like three things to happen.

1. A and B share as much memory as possible before either one writes.
2. A keeps seeing its original data when B writes.
3. Changing one byte in B requires as little copying as possible.

Linux gives us **copy-on-write**, usually abbreviated COW.

## 6.1 Three ways to map a file

Python's `mmap` module makes the choice fairly explicit.

| Access mode | Read | Write | Where changes go |
|---|---|---|---|
| `ACCESS_READ` | Yes | No | The mapping is read-only |
| `ACCESS_WRITE` | Yes | Yes | Other shared mappings can see changes, which can reach the file |
| `ACCESS_COPY` | Yes | Yes | Changes stay in this private mapping |

Let's try the third mode.

```python
import mmap

with open("model.bin", "rb") as f:
    model = mmap.mmap(
        f.fileno(),
        0,
        access=mmap.ACCESS_COPY
    )

    model[8200] = 99
```

On Linux, this gives us a private copy-on-write mapping.

## 6.2 Before the write

Suppose both A and B have read all four pages.

```text
        Sandbox A                Sandbox B

         Page 0 ─────── P0 ─────── Page 0
         Page 1 ─────── P1 ─────── Page 1
         Page 2 ─────── P2 ─────── Page 2
         Page 3 ─────── P3 ─────── Page 3
```

Each sandbox can access 16 KiB. Only four physical data pages, 16 KiB in all, are resident.

## 6.3 Sandbox B changes one byte

```python
model[8200] = 99
```

Offset 8,200 falls in page 2. Linux creates a private copy of that page for B.

```text
        Sandbox A                Sandbox B

         Page 0 ─────── P0 ─────── Page 0
         Page 1 ─────── P1 ─────── Page 1

         Page 2 ─────── P2
                        │
                        │ Copy 4 KiB
                        ▼
                        P4 ─────── Page 2

         Page 3 ─────── P3 ─────── Page 3
```

We now have five physical pages.

```text
Before the write     16 KiB
After the write      20 KiB

Additional memory     4 KiB
```

A and B still share the other three pages.

Let's walk through it. Assume the byte at offset 8,200 starts at 42. Try the four steps in order and follow the arrows from the two virtual address spaces to the physical pages in the middle.

<div id="cow-lab" data-pagefind-ignore></div>
<script src="/cow-lab.js" defer></script>

The last step is the one I find most revealing.

Even if B writes 42 back to the same byte, ordinary COW leaves the two physical pages separate. Their contents now match byte for byte.

Could something bring them back together? We'll return to that question when we get to KSM.

---

# 7. How does copy-on-write work under the hood?

We've seen Linux create a private copy when a process changes memory. How does the kernel know when an application is about to write?

Does the program have to call the operating system every time it stores a byte? That would be expensive.

The CPU already checks memory permissions. Linux can use that hardware check to catch the first write.

## 7.1 Mark the shared page read-only

Suppose page 2 in both sandboxes points to PFN 102.

```text
Sandbox A

Virtual page 2  →  PFN 102  →  Read-only

Sandbox B

Virtual page 2  →  PFN 102  →  Read-only
```

Here, read-only describes the **hardware write permission in the current page table entry**. The application asked for a virtual memory area that allows private writes.

Those permissions live at different levels.

| Level | Permission |
|---|---|
| Virtual memory area (VMA) | Reads and writes allowed |
| Current page table entry (PTE) | Temporarily read-only |

Why set them up this way? So that the CPU hands control to Linux the first time the process tries to write.

## 7.2 The first write triggers a page fault

Sandbox B tries to store a byte.

```python
model[8200] = 99
```

Follow the write from the CPU into the kernel and back.

```text
CPU attempts a store
       │
       ▼
MMU checks the page table entry
       │
       ▼
The entry is read-only
       │
       ▼
Write-protection fault
       │
       ▼
Linux checks the VMA
       │
       ├── The VMA permits writes
       ├── The mapping is private
       └── This page needs a private copy
       │
       ▼
Allocate a new frame, PFN 200
       │
       ▼
Copy 4096 bytes from PFN 102
       │
       ▼
Update B's page table
       │
       ▼
Allow B to write to PFN 200 through the new mapping
       │
       ▼
Retry the store instruction
```

Here is how the two mappings look afterward.

```text
Sandbox A

Virtual page 2  →  PFN 102  →  Read-only
                              Value 42

Sandbox B

Virtual page 2  →  PFN 200  →  Read/write
                              Value 99
```

B can usually write to this private page again without another copy.

There are optimizations. If Linux can safely give one process exclusive use of an anonymous page, it may simply restore write permission. Here we're following the case where a shared page needs a copy.

## 7.3 How does this compare with file sharing in the previous article?

We can finally connect the two articles. Take a 1 GiB model file and change one byte.

| Operation | Possible extra storage or memory |
|---|---:|
| Rebuild the template with the changed file using ComposeFS | One new 1 GiB content object |
| Change a byte in a private memory mapping | One private 4 KiB page |
| Change another byte in that same private page | No additional data pages |

Assume ordinary 4 KiB pages and ignore compression, huge pages and block-level deduplication.

The unit of sharing explains the difference. **ComposeFS shares whole files. Linux can copy just one memory page on a write.**

---

# 8. Can two Python processes share their heaps?

So far, the pages we've shared have had a file behind them. Python also creates a lot of data as it runs.

Take another look at our array.

```python
import numpy as np

data = np.ones(
    100_000_000,
    dtype=np.float32
)
```

That array occupies 400 MB. The program created it at runtime, with no ordinary file on disk behind it. This kind of allocation typically uses anonymous memory.

Now imagine two independently started Python processes running the same code.

```text
Python A                     Python B

data = np.ones(...)          data = np.ones(...)
         │                            │
         ▼                            ▼
 Anonymous memory A           Anonymous memory B
       400 MB                       400 MB
         │                            │
         ▼                            ▼
 Physical memory A            Physical memory B
```

The arrays contain exactly the same bytes. By default, Linux still gives each one its own physical memory.

Why?

The processes have no common backing file for these arrays. Neither inherited an existing mapping of the array from the other. Comparing newly written data against every page on the host would cost far too much to do on every allocation.

What if we changed the order in which we started the processes?

---

# 9. How can Linux fork a process that uses 10 GB so quickly?

Let's start one Python process and initialize the data first. Assume a single-threaded process on Linux for this example.

```python
import os
import numpy as np

data = np.ones(
    100_000_000,
    dtype=np.float32
)

pid = os.fork()

if pid == 0:
    print("child")
else:
    print("parent")
```

By the time we call `fork()`, the program has already filled a 400 MB array.

Does Linux have to copy all 400 MB immediately?

Usually, it can wait.

## 9.1 Before fork

```text
            Python parent

             Page table A
                  │
                  ▼
         ┌─────────────────┐
         │ NumPy, 400 MB   │
         │ Filled with 1s  │
         └─────────────────┘
```

## 9.2 After fork

Linux creates a new process with its own address-space management structures. For regions that support copy-on-write, the parent's and child's page tables can initially point to the same physical pages.

```text
      Python parent          Python child

       Page table A          Page table B
             │                     │
             └──────────┬──────────┘
                        ▼
               ┌─────────────────┐
               │ NumPy, 400 MB   │
               │ Filled with 1s  │
               └─────────────────┘
```

Each process can access a 400 MB array. One physical copy of the data can serve both.

Much of the initial cost of `fork()` comes from creating the process and duplicating the relevant page tables. Linux can defer copying the data pages until someone writes to them.

See the [Linux fork manual](https://man7.org/linux/man-pages/man2/fork.2.html).

## 9.3 The child changes an element

```python
if pid == 0:
    data[0] = 999
```

This is the COW mechanism we just followed. With 4 KiB pages, changing one floating-point value may require copying only one page.

```text
Array seen by the parent    400 MB
Array seen by the child     400 MB

Physical memory for the array
≈ 400 MB + 4 KiB
```

This calculation leaves out other writes and runtime overhead.

Think about what we could do with that. We could finish expensive initialization once.

```python
import numpy
import pandas
import torch

model = load_model(...)
```

Then we could create a whole group of child processes.

```text
        Initialized Python parent
          1 GB of runtime data
                    │
                  fork()
                    │
        ┌───────────┼───────────┐
        ▼           ▼           ▼
     Worker A    Worker B    Worker C
        │           │           │
        └───────────┼───────────┘
                    ▼
        Shared initial memory
```

In principle, that saves both initialization time and physical memory.

Real Python programs update reference counts, allocate objects and run garbage collection. Over time, those writes can turn some shared pages into private pages. We'd have to measure how many under a real workload.

---

# 10. What if the sandboxes have no parent-child relationship?

This brings us back to one of the opening questions.

Imagine two gVisor sandboxes that we created independently.

```text
                 Linux host

          ┌──────────┴──────────┐
          ▼                     ▼
      gVisor A               gVisor B
          │                     │
      Python A               Python B
          │                     │
  Anonymous memory A    Anonymous memory B
```

Each Python process initializes itself. Neither inherited its initialized heap from a common Python parent. They miss out on the anonymous pages that children of a preloaded process could share through `fork()`.

What options do independently created sandboxes have?

## 10.1 Let KSM merge identical anonymous pages

**Kernel Samepage Merging (KSM)** is a memory deduplication feature in Linux.

Suppose the two processes allocated their pages independently.

```text
Python A                   Python B

Frame 100                 Frame 200

┌──────────────┐          ┌──────────────┐
│ 01 02 03 04  │          │ 01 02 03 04  │
│ 05 06 07 08  │          │ 05 06 07 08  │
│ ...          │          │ ...          │
└──────────────┘          └──────────────┘
```

The contents of the two physical pages match exactly.

Linux has a background thread called `ksmd`. It scans memory regions that have been marked as candidates for merging. When it finds two eligible pages with identical contents, it can replace them with a single write-protected page.

```text
Python A                   Python B
    │                          │
    └────────────┬─────────────┘
                 ▼
        Shared physical page

         ┌──────────────┐
         │ 01 02 03 04  │
         │ 05 06 07 08  │
         │ ...          │
         └──────────────┘
```

Linux can then release the redundant frame. The next write separates the pages through COW.

The attraction of KSM here is that the processes need no family relationship.

There are trade-offs.

- Scanning and comparing pages takes CPU time.
- Both processes still pay the initial cost of generating the data.
- Only eligible pages with identical contents can merge.
- Memory deduplication can introduce side channels between tenants.
- We would first have to check whether the host memory that backs a gVisor sandbox qualifies for merging.

Given those constraints, I wouldn't enable KSM globally on a multi-tenant production host.

See the [Linux KSM documentation](https://docs.kernel.org/admin-guide/mm/ksm.html).

## 10.2 Turn initialized memory into a template

This is the approach I'm most interested in for OpenSandbox.

We already have a disk image for each template.

```text
Disk image

Ubuntu
Python
PyTorch
Application code
Model files
```

Every new sandbox starts with this environment. What if we moved the starting point a little further along?

Start one sandbox ahead of time.

```python
import numpy
import pandas
import torch

model = load_model(...)
```

Wait until initialization finishes. Then save its running state.

```text
          Initialized sandbox

      ┌──────────────────────────┐
      │ Python interpreter       │
      │ Loaded libraries         │
      │ Initialized modules      │
      │ Loaded model             │
      │ Python heap              │
      │ Threads and registers    │
      └────────────┬─────────────┘
                   │
               Checkpoint
                   │
                   ▼
          Memory snapshot file
```

When we create more sandboxes, we could try mapping the same immutable memory snapshot into each one.

```text
    Sandbox A       Sandbox B       Sandbox C
        │               │               │
        ▼               ▼               ▼
   Private map     Private map     Private map
        │               │               │
        └───────────────┼───────────────┘
                        ▼
             Shared memory snapshot
                      1 GiB
```

If the runtime supports private mappings of the same backing snapshot, this gives us several useful properties.

- The runtime can load pages as each sandbox needs them.
- Sandboxes can share unmodified pages.
- Writes create private copies through COW.
- The sandboxes can start independently.

There's a working example of this design. When Firecracker, the open-source microVM monitor from AWS, restores memory from a file, it uses `MAP_PRIVATE` to support demand paging and sharing.

See [Firecracker's snapshot documentation](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md).

### Two ways to restore the same snapshot

Suppose we already have a 1 GiB memory snapshot. We can restore the same state in two ways, with very different consequences for physical memory.

**Option 1. Read the snapshot and copy its contents into each instance's memory.**

```text
             Snapshot 1 GiB
                 │
       ┌─────────┼─────────┐
       ▼         ▼         ▼
   Sandbox A Sandbox B Sandbox C
    1 GiB      1 GiB      1 GiB
```

**Option 2. Give each instance a private mapping of the same snapshot.**

```text
   Sandbox A Sandbox B Sandbox C
       │         │         │
       └─────────┼─────────┘
                 ▼
           Snapshot 1 GiB
```

Both approaches can save us from repeating initialization. Of these two, the second also lets the running instances share physical pages when the mappings have the same backing.

**Checkpoint and restore alone tell us nothing about how many copies of a page remain in RAM.**

That's a distinction we'll need to investigate when we look more closely at gVisor.

---

# 11. How can we tell whether two sandboxes really share physical pages?

Suppose we run this command on Linux.

```bash
top
```

We see two Python processes.

```text
PID       PROCESS        RES

1001      Python A       1 GB
1002      Python B       1 GB
```

How much physical memory do they use together?

It's tempting to answer 2 GB. Those two rows alone don't tell us. To see why, we need three memory metrics.

## 11.1 RSS

**Resident set size** counts the pages that a process has mapped and that are currently resident in physical memory. It includes shared pages.

## 11.2 PSS

**Proportional set size** divides the cost of a shared page among the mappings that use it.

Suppose four processes each map the same 4 KiB physical page once. Here's how that page contributes to each process's numbers.

```text
RSS per process    4 KiB
PSS per process    1 KiB
```

## 11.3 USS

**Unique set size** measures memory that belongs exclusively to a process. We can usually estimate it from the process's private resident pages.

Now suppose each of our two processes sees the same 800 MB of shared memory plus 200 MB of its own.

```text
Shared        800 MB
Private       200 MB
```

| Metric | Python A | Python B | Total |
|---|---:|---:|---:|
| RSS | 1000 MB | 1000 MB | 2000 MB |
| PSS | 600 MB | 600 MB | 1200 MB |
| USS | 200 MB | 200 MB | 400 MB |

Count the shared pages once and add both private allocations.

```text
800 MB + 200 MB + 200 MB

= 1200 MB
```

Linux exposes these statistics in `smaps_rollup`.

```bash
pid=1001  # Replace with the target process ID
cat "/proc/$pid/smaps_rollup"
```

To inspect a particular file mapping, look at its entry in `/proc/<PID>/smaps`.

See the [Linux documentation for /proc](https://docs.kernel.org/filesystems/proc.html).

### Back to OpenSandbox

We ran a particularly useful experiment during acceptance testing for OpenSandbox v2.0.

On one worker, two sandboxes created from different template images each mapped 16 MiB of `/usr/bin/node`. We compared the physical frames page by page. Here are the [original measurements](https://github.com/OpenSandbox-Labs/OpenSandbox/blob/b79283fea60abd2dae302625f31a3878bf23c9dd/docs/benchmarks/distribution-v2.0.0.json).

| Metric | Sandbox A | Sandbox B |
|---|---:|---:|
| RSS | 16 MiB | 16 MiB |
| PSS | 8 MiB | 8 MiB |
| Anonymous | 0 | 0 |
| Physical pages shared by both | 4,096 | 4,096 |

```text
4096 × 4096 bytes = 16 MiB
```

Each sandbox mapped 16 MiB. The two mappings together needed just one set of physical pages totaling 16 MiB.

We ran a second experiment with two instances of the same template and ten sandbox forks, for a total of 12 sandboxes.

Each read all 16 MiB of shared file data.

| Metric | Measured result |
|---|---:|
| Sum of RSS | 192 MiB |
| Sum of PSS | About 16 MiB |
| Physical memory saved for the target mappings | About 91.67% |
| Increase in aggregate cgroup memory when each Python process read the data into its own heap | 194.3 MiB |

[Read the experiment notes](https://github.com/OpenSandbox-Labs/OpenSandbox/blob/b79283fea60abd2dae302625f31a3878bf23c9dd/docs/benchmarks.md#L399-L421).

The last figure includes runtime overhead. These tests measured specific mappings. We can't apply that percentage to the memory footprint of an entire sandbox.

One detail matters when reading gVisor metrics. The Sentry manages memory itself, and a host `memfd` typically backs application memory. Memory that looks anonymous to an application can show up as `shmem` in the host's cgroup statistics. Looking only at `anon` can give a misleading picture.

See [gVisor's resource model](https://gvisor.dev/docs/architecture_guide/resources/).

---

# 12. How much memory could 100 sandboxes save?

Let's go back to the question we started with.

Suppose each of our 100 sandboxes uses 1,000 MB of memory after initialization. Here's a simplified breakdown.

| Contents | Per sandbox |
|---|---:|
| Python interpreter code | 30 MB |
| Shared libraries | 90 MB |
| Read-only model mapping | 380 MB |
| Initialized Python heap | 300 MB |
| Private application data | 200 MB |
| Total | 1000 MB |

All 100 sandboxes run on the same physical host.

## Scenario 1. Everything is private

```text
100 × 1000 MB = 100 GB
```

## Scenario 2. Share read-only file pages

All the sandboxes can reuse the same interpreter code, library pages and read-only model mapping.

```text
Shared
= 30 + 90 + 380
= 500 MB

Private per sandbox
= 300 + 200
= 500 MB

Total
= 500 MB + 100 × 500 MB
= 50.5 GB
```

The theoretical saving is **49.5%**.

## Scenario 3. Share the initialized heap as well

Suppose we can turn the 300 MB of initialized heap into a shared memory template. Assume those pages remain untouched by writes as the workloads run.

```text
Shared
= 500 + 300
= 800 MB

Private per sandbox
= 200 MB

Total
= 800 MB + 100 × 200 MB
= 20.8 GB
```

The theoretical saving rises to **79.2%**.

```text
Physical memory for 100 sandboxes

No sharing          ████████████████████  100.0 GB
Shared file pages   ██████████             50.5 GB
Shared initial heap ████                   20.8 GB
```

This is an idealized calculation using 1 GB = 1,000 MB. It leaves out page tables, runtime and kernel overhead, eviction and subsequent writes.

In a real workload, one question can change the answer dramatically.

**How many of the pages that started out shared will each sandbox write to?**

A 1 GiB model spans 262,144 pages of 4 KiB each.

If we change 256 KiB in one continuous span starting at a page boundary, COW needs to copy 64 pages.

What if we change just one byte in each of the 262,144 pages?

```text
Data changed

262144 × 1 byte = 256 KiB

Pages copied

262144 × 4 KiB = 1 GiB
```

We changed 256 KiB in both cases. Yet the second pattern can cost **4,096 times as much memory** in COW copies.

To understand how much sharing will survive, we have to study the way the application accesses memory.

---

# 13. What should we investigate next in OpenSandbox?

Here's how the mechanisms we've discussed fit together.

| What we share | Mechanism | Unit of reuse | OpenSandbox status |
|---|---|---|---|
| Template files | ComposeFS, EROFS | Identical read-only files | Implemented |
| File cache | Linux page cache | File pages already read | Verified |
| File mappings | mmap | Mapped physical file pages | Verified |
| Private writes to a file mapping | MAP_PRIVATE, COW | Pages that remain unchanged | Tested in a dedicated experiment |
| Initialized heap | fork, COW | Initialized anonymous pages | Open question across independent sandboxes |
| Identical anonymous pages | KSM | Eligible pages with identical contents | Applicability under evaluation |
| Memory snapshots | Snapshot, private mapping | An initialized runtime environment | Research direction |

Three questions stand out to me.

### First, how does gVisor manage memory?

A native Linux process has an `mm_struct`, VMAs and page tables. What does gVisor use?

- What role does the Sentry play?
- What is a `memfd`?
- When Python asks for 1 GB in a sandbox, what does the host allocate?
- Why can the host and the sandbox classify the same memory differently?

### Second, how does gVisor restore memory from a checkpoint?

- What does the memory snapshot file contain?
- Does the runtime copy the data into fresh memory or map the file directly?
- Can it load pages on demand as Firecracker does?
- If we restore multiple sandboxes from one snapshot, can they share physical pages?

### Third, could a sandbox have both a disk template and a memory template?

```text
                 Sandbox Template
                        │
            ┌───────────┴───────────┐
            ▼                       ▼

       Disk Image             Memory Image
            │                       │
       ComposeFS               Snapshot
       EROFS                   mmap
       OverlayFS               COW
            │                       │
            └───────────┬───────────┘
                        ▼
          Independent sandbox instances
```

A disk template prepares the software environment in advance. A memory template could take us one step further by preparing a runtime that has already finished initialization.

Each sandbox would keep its own writable storage, private memory and execution state. Only authorized initial data free of user secrets could be shared. Each instance would still need its own identity, random state, connections and credentials.

If we can make this work, we could improve three things together.

- **Time to start a sandbox**
- **Number of sandboxes per host**
- **Cost of running each sandbox**

In the previous article, we asked how 100 different sandbox templates could store just one copy of the same Python executable.

This time, I want to take that idea a step further.

**Could we start 100 independent sandboxes and pay the cost of initializing Python just once?**
