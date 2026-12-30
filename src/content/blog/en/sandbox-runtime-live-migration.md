---
title: "How live migration works for sandboxes: gVisor, Firecracker and the last dirty page"
description: "Python prints 3600 on one host. Can it print 3601 on another? Follow a file and a TCP connection across hosts, then vary the dirty page rate in a pre-copy experiment."
date: "2026-12-30"
---

Can we move a running sandbox from one physical server to another and have the program pick up where it left off? Could we do it quickly enough that the person using it never notices?

So far in this series, we've looked at three questions.

- [Sharing template images](/en/sandbox-storage-composefs/). How can 100 sandboxes share one copy of the same data on disk?
- [Sharing memory](/en/sandbox-memory-sharing/). How can they share the same physical memory pages?
- [Sandbox isolation](/en/sandbox-runtime-isolation/). With all that sharing, what keeps one sandbox from interfering with another?

We left one question open at the end of the last article. How does gVisor's Sentry pause every application thread and save a snapshot it can restore later?

That's a good place to start with **live migration**.

---

## 1. A Python program is running on Worker A

Suppose we have two physical servers.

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

Inside the sandbox, a Python program is counting.

```python
import time

count = 0

while True:
    count += 1
    print(count, flush=True)
    time.sleep(1)
```

About an hour later, the terminal looks like this.

```text
3598
3599
3600
```

Worker A now needs hardware maintenance. We'd like to move its sandbox to Worker B. Here's what we want the user to see.

```text
3598
3599
3600
3601    ← now running on Worker B
3602
3603
```

I have a fairly basic question.

**How does Worker B know that count has reached 3600?**

We never wrote `count` to a file. Give Worker B the same Python interpreter, the same source code and the same working directory. Start the script again and the first thing it'll print is `1`.

That `3600` lives in memory on Worker A.

Could we just copy the memory over?

## 2. What would a memory copy miss?

Let's change the program a little. We'll reuse `/workspace/hello.txt` from the last article. The file contains `Hello from A` with no trailing newline.

```python
with open("/workspace/hello.txt", "rb", buffering=0) as f:
    print(f.read(6))

    # Suppose the sandbox moves here.

    print(f.read())
```

The first read returns `b'Hello '`. The second read, on the new machine, should return `b'from A'`.

Who remembers that we've already read six bytes?

The kernel does. I disabled Python's read buffer so we can follow the offset of the underlying open file directly.

Now suppose Python also runs an HTTP server on port 8080 and has accepted a TCP connection from a client.

Who remembers the sequence numbers and the contents of the send and receive buffers?

The kernel again.

Even figuring out which machine instruction the Python thread should execute next requires state from the CPU registers.

| Resource | State we need to preserve or reconstruct |
|---|---|
| CPU | Registers, program counter, stack pointer |
| Memory | Python objects, heap, stack, memory mappings |
| Processes | PIDs, threads, signals, what each thread is waiting for |
| Files | File descriptors, offsets, access modes |
| Disks | Data written while the sandbox was running |
| Network | IP addresses, sockets, TCP connection state |
| Time | Timers and clock state |
| Devices | Virtual device state, queues, outstanding I/O |

This brings us back to the question we asked in the last article.

**Who owns all that state?**

That's where the migration paths for gVisor and Firecracker start to diverge.

## 3. What moves with a gVisor sandbox or a microVM?

Let's put the two architectures side by side. There are several ways to build a microVM. We'll stick with Firecracker for our example.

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

| Question | gVisor | Firecracker microVM |
|---|---|---|
| Which kernel does Python use? | Sentry | Guest Linux |
| Who understands application processes? | Sentry | Guest Linux |
| Who saves the state? | gVisor itself | Firecracker and KVM |
| What moves? | Application kernel objects and application memory | The state of the whole virtual machine |
| Does the runtime need to understand Python? | No | No |
| Does it need to understand Linux process structures? | Sentry implements its own | The VMM generally doesn't |

On the left, Sentry keeps track of that file offset of six. On the right, Linux inside the VM does.

Let's follow each path.

## 4. How gVisor saves and restores a sandbox

### 4.1 Sentry already owns the kernel objects

As we saw in the last article, gVisor implements an application kernel in Go. It runs in user space and goes by the name Sentry.

Suppose Python calls `f = open("/workspace/hello.txt")` and reads the first six bytes. Here's a simplified picture of the objects Sentry might have at that point, assuming we're using gVisor's own network stack.

```text
Sentry
│
├── Task (Python process)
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

Much of the kernel state lives in Go objects that Sentry created and manages.

Could Sentry walk those objects, serialize them and rebuild them later?

Yes. That's the basis of gVisor's checkpoint and restore mechanism.

### 4.2 First, pause the application threads

What could go wrong if we let Python run while we're saving it?

```text
Save the page containing count = 3600
                 │
                 ▼
    Python executes count += 1
                 │
                 ▼
 Save the registers and instruction pointer
```

On restore, the instruction pointer tells us the addition has already happened. The saved page still has the old value. Python might print `3600` a second time.

We need the different parts of the snapshot to agree on where the program stopped.

I looked up `Kernel.Pause()` in gVisor. With the locking left out, the key operations are easy to follow.

```go
k.tasks.BeginExternalStop()

k.tasks.runningGoroutines.Wait()
k.tasks.aioGoroutines.Wait()
```

1. Ask every application task to stop.
2. Wait for the running tasks to stop.
3. Wait for the relevant asynchronous I/O operations to finish.

See [kernel.go](https://github.com/gvisor/gvisor/blob/master/pkg/sentry/kernel/kernel.go#L1856-L1869) and [state.go](https://github.com/gvisor/gvisor/blob/master/pkg/sentry/state/state.go).

### 4.3 Save Sentry's state

Suppose `runsc` is already running a container called `sandbox01` on Worker A. This command saves it to a fresh directory. By default, the processes in the source container stop once the checkpoint succeeds.

```bash
runsc checkpoint \
  --image-path=/snapshots/sandbox01 \
  sandbox01
```

With uncompressed, split snapshots, the directory might look like this.

```text
/snapshots/sandbox01/
│
├── checkpoint.img
├── pages_meta.img
├── pages.img
└── fs/                  optional filesystem snapshot
```

| File | Contents |
|---|---|
| `checkpoint.img` | Kernel objects, process state, file descriptors and other state that Sentry manages |
| `pages_meta.img` | A map of where the memory pages belong |
| `pages.img` | The application memory that needs to be saved |
| `fs/` | Filesystem contents saved separately if configured, with a configurable path |

Remember `memfd` and `shmem` from the article on sharing memory? A file descriptor on the original host only makes sense on that host. On a different machine, Sentry needs to know where each range of memory belongs and which bytes go there.

Keeping the map separate from the bytes lets us read individual ranges later. In November 2026, the gVisor team published [a detailed account of how the snapshot format evolved](https://gvisor.dev/blog/2026/11/12/checkpoint-restore/).

### 4.4 Restore on another machine

Now copy the snapshot to Worker B, or put it on storage both machines can read.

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

Assume the CPU features and runtime versions are compatible. Worker B needs the matching OCI configuration, root filesystem and external mounts. From the target OCI bundle directory, use a fresh container ID and supply any global `runsc` flags required by the original configuration. These examples assume the defaults.

```bash
runsc create sandbox01-b
runsc restore \
  --image-path=/snapshots/sandbox01 \
  sandbox01-b
```

The new Sentry reconstructs its kernel objects, restores the application's address space, threads and file descriptors, and reconnects to the host resources it needs.

Python continues.

```text
3601
3602
3603
```

The script never went back to line one. The platform can keep calling it `Sandbox 01` even though a new Sentry is running on Worker B.

The [gVisor checkpoint and restore guide](https://gvisor.dev/docs/user_guide/checkpoint_restore/) covers the configuration requirements.

### 4.5 Does this count as live migration?

Suppose we have 16 GiB of memory to transfer and 1 GiB/s of effective bandwidth.

Moving the bytes alone takes 16 seconds. Creating the snapshot, writing it out, loading it and restoring resources can add more time.

```text
Worker A   ──running──┤ stop ├────────────────────────
                          │
                     Save snapshot
                     Copy snapshot
                     Load snapshot
                          │
Worker B   ──────────────────────────────┤ running ├──
```

This approach is called **stop-and-copy**. We've moved the running state across machines. We still have work to do if we want to bring the pause down to tens of milliseconds.

One flag that can be misleading here is `runsc checkpoint --leave-running`.

It allows the sandbox to continue after the checkpoint completes. The save still involves a pause, and changes made after the checkpoint don't automatically flow to the destination.

Suppose the checkpoint captured `count` at 3600. By the time it reaches Worker B, the original program has printed 3616. Restoring the checkpoint on B would start the output at 3601 again. We'd print the same 16 numbers twice.

That's why we need to know **when the source made its last write**.

## 5. How a microVM moves

We'll use Firecracker again.

### 5.1 Does Firecracker need to know Python's PID?

Does it need a list of the files Python has open?

Does it need to find `count` in the Python heap?

**It can get by without any of those details.** Firecracker manages a virtual computer.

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

Both Python's memory and the data structures maintained by the guest Linux kernel are already in guest physical memory.

That gives Firecracker a way to capture the running environment one layer down.

### 5.2 What does Firecracker have to save?

There are three parts to account for.

```text
microVM
│
├── memory
│   └── Guest physical RAM
│
├── vmstate
│   ├── vCPU state
│   ├── KVM state
│   ├── Virtual device state
│   └── Interrupt controller state, etc.
│
└── disk
    ├── rootfs
    └── writable disk
```

Firecracker's snapshot mechanism handles the first two. The sandbox platform has to manage the backing disks separately.

I looked up the Rust definition of the state file in Firecracker.

```rust
pub struct MicrovmState {
    pub vm_info: VmInfo,
    pub kvm_state: KvmState,
    pub vm_state: VmState,
    pub vcpu_states: Vec<VcpuState>,
    pub device_states: DevicesState,
}
```

See [Firecracker's persist.rs](https://github.com/firecracker-microvm/firecracker/blob/main/src/vmm/src/persist.rs#L90-L101).

There's no mention of Python, processes or file descriptors in that structure.

Think back to `hello.txt`. Guest Linux is already keeping that offset of `6` in its kernel data structures. The offset moves with RAM. The remaining bytes of the file might still be on disk, so the restored machine needs access to the matching disk contents too.

### 5.3 How do CPU registers move?

We saw KVM in the previous article. A virtual CPU on x86-64 has quite a few registers.

```text
RAX   General-purpose register
RBX   General-purpose register
RSP   Stack pointer
RIP   Instruction pointer
CR3   Page table information
```

KVM exposes interfaces to read and restore the corresponding parts of a virtual CPU's state.

```text
KVM_GET_REGS           KVM_SET_REGS
KVM_GET_SREGS          KVM_SET_SREGS
KVM_GET_MSRS           KVM_SET_MSRS
```

Suppose `RIP = 0x401028` when Worker A pauses the virtual CPU.

Worker B creates a compatible virtual CPU and restores memory, registers and the relevant device state. The next time the virtual CPU runs, it can continue at the saved instruction address.

Even Linux inside the VM can keep running without a reboot.

See the [Linux KVM API documentation](https://docs.kernel.org/virt/kvm/api.html).

### 5.4 What if physical memory lives at a different address on Worker B?

This is where EPT and NPT from the last article come back into the picture.

Assume Worker A has this mapping.

```text
Guest Virtual Address     0x1000
             │
             ▼
Guest Physical Address    0x3000
             │
             ▼
Host Physical Address     0x8000
```

On Worker B it might look like this.

```text
Guest Virtual Address     0x1000
             │
             ▼
Guest Physical Address    0x3000
             │
             ▼
Host Physical Address     0xD000
```

Both addresses the guest sees, virtual and physical, have stayed the same. Only the host physical address at the bottom has changed.

KVM on Worker B can rebuild the second stage of the address translation. Pointers inside Python objects still lead to the right data.

**Even the physical memory a VM sees is an abstraction.**

## 6. How do we copy memory while the sandbox keeps running?

At this point we know how to save a sandbox and restore it. Here's the part of live migration I find most interesting.

Let's go back to that 16 GiB sandbox. Nobody wants to wait more than 16 seconds every time a machine needs maintenance.

Could we start copying memory while Python is still running?

We can. The technique is called **pre-copy live migration**.

We'll look at the classic VM migration algorithm first. In section 9 we'll check which parts gVisor and Firecracker expose today.

### 6.1 First round, copy memory while Python runs

To keep things simple, imagine a sandbox with just eight pages of memory.

```text
Worker A

[P1][P2][P3][P4][P5][P6][P7][P8]
 │   │   │   │   │   │   │   │
 ▼   ▼   ▼   ▼   ▼   ▼   ▼   ▼
[P1][P2][P3][P4][P5][P6][P7][P8]

Worker B
```

Python continues to run during the copy. Suppose it modifies P2 and P5 after each of those pages has been copied.

```text
Worker A

[P1][P2'][P3][P4][P5'][P6][P7][P8]
      ↑            ↑
    dirty        dirty

Worker B

[P1][P2 ][P3][P4][P5 ][P6][P7][P8]
```

Worker B's copies of P2 and P5 are now out of date.

We have a name for pages that have been written to like this. We call them **dirty pages**.

### 6.2 How do we find out which pages changed?

KVM supports dirty page tracking for regions of guest memory. The simplest way to picture the record it keeps is a bitmap.

```text
Page      P1 P2 P3 P4 P5 P6 P7 P8

Dirty      0  1  0  0  1  0  0  0
```

Tracking starts before the first copy. While the VM runs, KVM uses hardware and memory management mechanisms to track writes. The VMM can retrieve the result through interfaces such as [`KVM_GET_DIRTY_LOG`](https://docs.kernel.org/virt/kvm/api.html#kvm-get-dirty-log).

Suppose Python writes to P2 a thousand times in one round. Its bit in the bitmap is still just 1. We only have to send that page once in the next round.

So when we ask whether pre-copy can keep up, we care about how many **distinct pages** the workload dirties per round. Just counting the bytes the application writes can give a very different answer.

An implementation also has to account for writes that race with copying or clearing the dirty log, including writes made by virtual devices.

### 6.3 Second round, send just the pages that changed

```text
Worker A

[P1][P2'][P3][P4][P5'][P6][P7][P8]
      │            │
      ▼            ▼
[P1][P2'][P3][P4][P5'][P6][P7][P8]

Worker B
```

This time we only need to copy two pages. If Python modifies P7 while we do that, the third round only needs P7.

```text
Round 1    Copy 8 pages    A keeps running
Round 2    Copy 2 pages    A keeps running
Round 3    Copy 1 page     A is paused
```

Once there are few enough dirty pages left, we can switch hosts.

### 6.4 Pause briefly for the final round

```text
Time ─────────────────────────────────────────────►

Worker A
████████████████████████████│ pause │

       Full copy
       ─────────────►
                      Delta
                      ─────►
                             Final state
                             ───────►

Worker B
                                     │████████████
                                       Running
```

A few things need to happen in that final window.

1. Stop CPU execution on the source.
2. Settle outstanding I/O so devices can't keep changing memory behind our backs.
3. Copy the last dirty pages.
4. Synchronize CPU and device state.
5. Hand over disk write access and switch the network.
6. Resume execution on the destination.

We sent 11 pages across the network even though the sandbox only had eight. The user waited for the last page and the rest of the handoff.

That's the idea behind pre-copy VM migration. See [how QEMU handles iterative migration](https://www.qemu.org/docs/master/devel/migration/main.html).

## 7. Can a 1 GiB sandbox get the pause down to 16 milliseconds?

Let's try an experiment with one adjustable parameter.

- The sandbox has 1 GiB of memory to send.
- Effective bandwidth is 1 GiB/s.
- The application dirties 128 MiB of distinct pages per second.
- We run two pre-copy rounds, then pause for the final transfer.

Let's do the arithmetic once. Sending the first 1024 MiB takes one second. In that second, Python dirties 128 MiB.

The second round only needs to send 128 MiB. That takes 0.125 seconds, long enough to dirty another `128 × 0.125 = 16 MiB`.

If we pause Python now, how long does it take to transfer those 16 MiB?

```text
16 MiB ÷ 1024 MiB/s = 0.015625 s ≈ 15.6 ms
```

Move the slider to see how much memory each round has to send. Each square represents 16 MiB of data. Its position has no connection to any particular physical address.

<div id="precopy-lab" class="page-lab" data-pagefind-ignore hidden></div>
<script src="/precopy-lab.js" defer></script>

Try moving the slider all the way to the right.

We send 1 GiB in the first round and dirty another 1 GiB in the meantime. The second round takes another full GiB. By the end we're right back where we started.

**In this model, if each round dirties as much memory as it transfers, the amount left to send never shrinks.**

This is the convergence problem in live migration. A migration system can limit the number of rounds, slow down the workload's writes, accept a longer pause or switch to another approach.

Now move the slider all the way to the left. The last memory transfer takes 0 ms. We still need to hand over the CPU, devices, storage and network.

All the numbers in this experiment come from an idealized model. **The 15.6 ms only covers memory transferred during the pause.** To find out how long a user waits between the last response from A and the first response from B, we'd have to measure the whole operation end to end.

## 8. Could we resume first and copy the memory later?

That's the idea behind **post-copy live migration**.

### 8.1 Why wait for all of memory to arrive?

Suppose Python occupies 16 GiB of memory, but over the next 100 milliseconds it'll only touch 20 MiB.

Why wait for all 16 GiB before we let it run?

We can pause the source, transfer the state needed to resume the CPU and devices, and hand execution over to Worker B.

```text
Worker A                    Worker B

[P1][P2][P3][P4]            [  ][  ][  ][  ]
[P5][P6][P7][P8]            [  ][  ][  ][  ]

Still holding the pages     CPU running again
```

Suppose Python needs P3 next. Worker B doesn't have it yet.

Remember the page faults from our second article?

This time, guest Linux might believe the page was present all along. The missing physical page is in the layer that backs the VM's memory on Worker B.

### 8.2 Linux userfaultfd comes in handy again

Linux has a mechanism called `userfaultfd`, or UFFD. It lets a user-space program handle page faults in selected memory regions.

```text
Worker B

         Python reads P3
                │
                ▼
            Page fault
                │
                ▼
           userfaultfd
                │
                ▼
      User-space fault handler
                │
                │  Request P3
                ├──────────────────► Worker A
                │                       │
                │  Receive P3           │
                ◄───────────────────────┘
                │
                ▼
       Populate the local page
                │
                ▼
           Python resumes
```

Here `userfaultfd` delivers the event to the handler. The handler has to know where to find P3 and how to bring it over the network.

Meanwhile, a background thread can keep fetching the remaining memory. Once Worker B has every page it needs to keep, Worker A can release its copy.

See the [Linux userfaultfd documentation](https://docs.kernel.org/admin-guide/mm/userfaultfd.html) and [QEMU's design for post-copy migration](https://www.qemu.org/docs/master/devel/migration/postcopy.html).

### 8.3 How do pre-copy and post-copy compare?

| Question | Pre-copy | Post-copy |
|---|---|---|
| When does most of the memory move? | Before the handoff | After the handoff |
| When does the source stop executing the application? | At the end of pre-copy | Before the destination starts running |
| Can the same page travel twice? | Yes | Usually avoidable |
| What happens with a write-heavy workload? | Migration may struggle to converge | Avoids that convergence problem |
| Do remote page faults slow the destination down? | Usually no | They can |
| How difficult is failure recovery? | Often easier before the handoff | More complicated |

Post-copy carries a serious risk.

Suppose Worker B is already running and 8 GiB of its memory still exists only on Worker A. If A crashes now, B may never get the pages it needs.

There's a second problem. B has already modified its own memory. Even if A is alive, simply resuming the old process there would lose changes made since the handoff.

Some systems combine the two approaches. They run a few rounds of pre-copy, then use post-copy for the remaining pages.

## 9. How much of this do gVisor and Firecracker implement?

Let's compare the algorithm with what the open source projects actually expose. This section reflects upstream source and documentation available in December 2026. Check the release you're deploying.

### 9.1 gVisor can load memory in the background

Return to section 4. Once the new container has been created on the destination, we can pass `--background` to the restore command.

```bash
runsc restore \
  --background \
  --image-path=/snapshots/sandbox01 \
  sandbox01-b
```

With a supported uncompressed snapshot, the application can start running once its kernel objects are ready. Memory keeps loading in the background.

If the application touches a page that hasn't arrived, gVisor gives that page priority.

```text
Load Sentry objects    ████████
Run the application            ███████████████████►
Load memory pages      █████████████████████
```

That sounds a lot like post-copy. One distinction matters for migration. Here, gVisor can read pages on demand from a snapshot that's already been created. Live post-copy across hosts also needs a source for the remaining pages, a transfer protocol and a way to hand execution over.

The gVisor team ran an experiment with a Python application holding 2 GiB of random data. They checkpointed, deleted and restored it on the same machine with the same `runsc` binary. They timed the restore until the application's first output.

With background loading, it took 939 ms from a disk that delivered about 450 MB/s. With the snapshot already in the host's page cache, it took 71 ms.

How could a disk that takes four or five seconds to read 2 GiB let Python print a line in under a second?

Python only had to touch a fraction of that memory to produce the first line. The other pages were still loading.

Those measurements cover a local restore. A cross-host migration would also have to account for creating the snapshot, transferring it and switching hosts. The team listed incremental checkpoints and shorter pauses during save as areas for future work in [the same article](https://gvisor.dev/blog/2026/11/12/checkpoint-restore/).

### 9.2 What Firecracker provides

Firecracker offers several pieces of the puzzle.

- Full snapshots.
- Differential snapshots, still subject to developer preview limitations.
- KVM dirty page tracking.
- Demand paging from a file using `mmap`.
- A custom page fault handler using `userfaultfd`.

The standard Firecracker `CreateSnapshot` API still requires a paused microVM.

Dirty page tracking helps Firecracker decide which pages to include in a differential snapshot. Reading, sending and tracking those pages continuously while the VM runs takes additional machinery.

Likewise, `mmap` lets the host read a memory file on demand. Fetching P3 over the network still needs the path we drew in section 8.

See [Firecracker snapshot support](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md) and [handling page faults on snapshot resume](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/handling-page-faults-on-snapshot-resume.md).

There's a recent addition to Firecracker that's particularly interesting here.

The **SharedMemfd** memory backend is in developer preview.

```text
          Firecracker
               │
               ▼
        ┌─────────────┐
        │    memfd    │
        │  Guest RAM  │
        └──────┬──────┘
               │
               ▼
     External memory backend
               │
               ▼
     Custom migration service
```

It lets a trusted process on the same host access a running guest's memory directly. That process can read and write the entire VM's memory, so it needs the same protection as the VMM.

What the external process gets is a local file descriptor. A migration service still has to move the bytes across hosts, keep track of changes and hand execution over.

Firecracker explicitly names pre-copy and post-copy migration as intended uses in the [SharedMemfd design document](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/shared-memfd.md).

### 9.3 Which lightweight VMM already has live migration commands?

One example is **Cloud Hypervisor**, another virtual machine monitor built with Rust and KVM.

The destination prepares with `receive-migration`. The source initiates the move with `send-migration`.

It supports cross-host migration, pre-copy, a configurable downtime target and experimental post-copy. The platform still has to prepare the necessary storage and networking on both hosts.

See [Cloud Hypervisor's live migration guide](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/main/docs/live_migration.md).

| Capability | gVisor | Firecracker | Cloud Hypervisor |
|---|---|---|---|
| Snapshot of running state | Yes | Yes | Yes |
| Restore on another host | Compatibility requirements | Compatibility requirements | Compatibility requirements |
| On-demand memory loading | Yes | Yes | Yes |
| KVM guest dirty page tracking | Doesn't directly apply | Yes | Yes |
| Built-in cross-host pre-copy migration | No complete interface | No complete interface | Yes |
| Built-in cross-host post-copy migration | No complete interface | Some building blocks | Experimental |

**A microVM is a kind of virtual machine. Its live migration capabilities depend on which VMM you choose.**

## 10. What about the disks?

Remember the shared template images from the first article? Here's another reason they come in handy.

Suppose our sandbox uses three kinds of storage.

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
│   └── Temporary files
│
└── Persistent Volume   100 GB
    └── User workspace
```

Do we have to transfer all 112 GB?

It depends on where the bytes live.

### 10.1 Template image

If both workers have already cached the same read-only template, they can reuse it. Checking the image digest tells us whether the two copies really match.

### 10.2 Private writable layer

If packages installed at runtime and generated files live in a local writable layer, we can synchronize most of the data ahead of time and send the remaining changes during the final pause.

Another option is to put that layer on remote storage.

### 10.3 Persistent volume

Suppose the data already lives on shared storage.

```text
       Worker A                  Worker B
          │                         │
          │                         │
          └────────────┬────────────┘
                       │
                       ▼
              ┌─────────────────┐
              │Persistent volume│
              │     100 GB      │
              └─────────────────┘
```

We can remount the volume or transfer access to it without copying all the data.

The memory snapshot and the disk contents have to agree. And if a disk has a single writer, the platform has to keep both workers from writing to it at once.

Think back to `hello.txt`. If Worker B restores the file offset of six but mounts an older version of the file, the next read could return something completely different.

That's why it helps to think about template images, private writable layers and persistent volumes separately when designing a sandbox platform.

## 11. What happens to an open network connection?

Suppose a user has an interactive terminal open inside the sandbox over a WebSocket.

```text
Client
   │
   │ WebSocket
   ▼
Worker A
   │
   ▼
Sandbox
```

Now the sandbox moves to Worker B.

```text
Client
   │
   │ WebSocket
   ▼
Worker A                 Worker B
   │                        │
   ×                        ▼
                         Sandbox
```

Even with memory and CPU state fully restored, the user's packets may still be heading for Worker A.

What can we do?

### 11.1 Keep the sandbox's network identity

A virtual network can keep the sandbox's IP address stable across hosts and update the forwarding rules.

```text
              Sandbox IP
              10.0.0.10
                  │
          ┌───────┴───────┐
          │               │
        Before          After
          │               │
       Worker A        Worker B
```

The original TCP connection has a chance of surviving if the runtime restores its state, routing and NAT still work for the same flow, and the peer doesn't time out during the pause.

There's a simple way to check. Establish a long-lived connection before the move. Afterward, send and receive data over **that same connection**. Making a fresh request to port 8080 only tells you that the server can accept a new connection.

### 11.2 Put a gateway outside the sandbox

For sandboxes used by agents, I'd also look closely at this design.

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
     Before the move     After the move
```

The user stays connected to the gateway. The gateway maintains the session and knows which worker currently hosts the sandbox.

During the move, it can buffer input. Once the destination is ready, a protocol that supports session resumption can attach it to the terminal again. Both sides need to agree on which input has already been processed and which output has reached the user. Pressing Enter once should never run the same command twice.

This helps with connections that pass through the gateway. A database connection or a long-lived HTTP connection opened by the sandbox still needs its own handling.

The runtimes also have limitations of their own.

- With gVisor host networking, applications have to reconnect established sockets after restore. With the built-in network stack, check whether the connection and link support restoration. See [gVisor's networking notes](https://gvisor.dev/docs/user_guide/checkpoint_restore/#networking) and [the TCP endpoint save logic](https://github.com/gvisor/gvisor/blob/master/pkg/tcpip/transport/tcp/endpoint_state.go).
- Firecracker documents that network connections may be lost during snapshot restore. Existing connected vsock sockets are closed. See [Firecracker's snapshot limitations](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md).

**A process continuing to run, an existing connection surviving and a user noticing no interruption are three separate things to test.**

## 12. How would we build this into a sandbox platform?

Putting together the storage, memory and isolation mechanisms we've studied, here's how I'd organize migration.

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

The control plane coordinates the move.

```text
RUNNING
   │
   ▼
PREPARING       Prepare the target, images, storage and network
   │
   ▼
COPYING         Pre-copy writable data and memory where supported
   │
   ▼
FREEZING        Pause the source and send the last changes
   │
   ▼
RESTORING       Rebuild the target state with execution held
   │
   ▼
SWITCHING       Hand over disk writes, execution and routing
   │
   ▼
RUNNING         Resume the application on the target
   │
   ▼
CLEANUP         Release the remaining resources on the source
```

These are logical steps. If a runtime starts the application as part of restore, the source has to lose the right to execute before we invoke restore. With post-copy, cleanup also has to wait until the target no longer depends on the source for memory.

There's one rule I'd insist on here.

**At any given time, at most one instance of a sandbox can have the right to execute.**

Otherwise an agent deploying code, sending email or calling an external API could perform the same action on two machines.

What if the control plane loses contact with Worker A halfway through the switch?

A missed heartbeat alone can't tell us whether A has stopped running the program. The platform needs a way to prevent the old instance from making further writes. For example, storage can reject credentials from an earlier generation. For requests already sent to external services, we still need idempotency keys or a record of the operation to establish what happened.

If I were building this for our own sandbox platform, I'd break it into three stages.

| Stage | What to build | What we get |
|---|---|---|
| 1 | Full checkpoints and cross-host restore | Move a sandbox with its processes and memory intact |
| 2 | On-demand loading, background restore and session resumption at the gateway | Reduce the time users spend waiting |
| 3 | Incremental memory transfer, pre-copy and post-copy | Move running workloads with shorter pauses |

This is a proposed design. The interactive experiment uses a mathematical model. We haven't measured end-to-end migration on our own cluster here.

## 13. Back to the Python program that printed 3600

Here's how the four questions in this series fit together.

| Technique | Question |
|---|---|
| Sharing template images | How do we avoid storing the same data repeatedly? |
| Sharing memory | How do we avoid keeping redundant copies in physical memory? |
| Sandbox isolation | How do we keep sandboxes from interfering with one another? |
| Live migration | How do we let a running sandbox leave its original physical server? |

Quite a few mechanisms from earlier in the series showed up again.

```text
Copy-on-write       Private copies on modification
Dirty pages         Tracking writes
Page faults         Detecting missing pages
userfaultfd         Handling faults in user space
memfd               Memory-backed files
EPT / NPT           Second-stage address translation
Checkpoint          Saving a running environment
Restore             Reconstructing that environment
```

Here's how I think about the difference between gVisor and Firecracker.

**gVisor moves a Linux application environment by saving and rebuilding the kernel state it manages, along with the application's memory.**

**Firecracker moves the whole operating system and its applications by saving and restoring virtual hardware state and guest physical memory.**

To shorten the pause, we try to do as much of the expensive work as possible while the sandbox is still running. That leaves less work for the moment when it has to stop.

If I were checking a migration, I'd go back to the beginning of this article and watch three things.

- Worker A printed 3600. Was the next line on Worker B 3601? How much time passed between them?
- After reading six bytes of `hello.txt`, did the next read return `b'from A'`?
- Did the client that was already connected to port 8080 have to open a new connection?

Once we have those answers, we know what actually survived the move.

---

### Could one snapshot start 100 sandboxes?

If gVisor can save a running Python program, could we initialize Python, NumPy and Pandas just once, then restore 100 independent sandboxes on 100 machines at almost the same time?

Now put several of those sandboxes on the same host. If they all restore from the same memory snapshot, could they share the underlying physical pages too?

That brings us back to the connection between live migration, suspending and resuming a sandbox, millisecond cold starts and the memory sharing we studied earlier.
