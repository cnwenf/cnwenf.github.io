---
title: "How sandbox isolation works: From Linux namespaces to gVisor and Firecracker"
description: "Run two Python sandboxes on port 8080 with Bubblewrap, then trace a file read through a Linux container, gVisor and a Firecracker microVM."
date: "2026-12-30"
---

In the last two articles, I kept trying to make 100 sandboxes share as much as possible. We found ways to reuse the [same Python files across images](/en/sandbox-storage-composefs/) and even [the same physical pages in memory](/en/sandbox-memory-sharing/).

Then I tried turning the question around.

**If two sandboxes can share physical memory, what stops one from reading a file the other just wrote?**

Suppose sandbox A runs this code first.

```python
with open("/workspace/hello.txt", "w") as f:
    f.write("Hello from A")
```

Once A closes the file, B runs this.

```python
with open("/workspace/hello.txt", "w") as f:
    f.write("Hello from B")
```

Now A opens `/workspace/hello.txt` again. Does it read `Hello from A` or `Hello from B`?

Before you answer, what if I mount the same writable volume at `/workspace` in both sandboxes?

Let's give both processes one more job. Each must listen on port 8080. If they can see each other's files, will their ports collide too?

We can answer these questions with a small Python experiment. First we'll see how one Linux process gets two PIDs. Then we'll build two sandboxes and follow a single `open()` call through a regular container, gVisor and Firecracker.

---

## 1. What if we just start a process?

Imagine a Linux server with these resources.

```text
CPU       64 Core
Memory    256 GiB
Disk      2 TiB
```

We're building a service that takes a Python program, runs it and returns the output. The first version might look like this.

```python
import subprocess

result = subprocess.run(
    ["python3", "main.py"],
    capture_output=True,
    text=True
)

print(result.stdout)
```

Three users submit jobs at once.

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

Each Python process already has a private virtual address space. As we saw in the previous article, separate page tables can map the same virtual address to different physical pages.

How much isolation does that give us?

| Resource | What the three processes have |
|---|---|
| Virtual address space | A separate one each |
| Filesystem | A common view |
| Network stack | Shared |
| Ports | Shared |
| PID number space | Shared |
| User identity | Possibly the same account |
| CPU time | No per-job quota |
| Physical memory | No per-job limit |
| Linux kernel | Shared |

If all three jobs run as the same user in the same directory, A may be able to read B's files. When A saturates the CPUs, B may slow down. If A keeps allocating memory, the host and other jobs can come under pressure.

And if two programs try to listen on the same address and TCP port with ordinary socket options, the second one typically gets this error.

```text
Address already in use
```

**A private address space is a starting point.** What determines which files, ports and other processes a job can see?

---

## 2. Does Linux have a sandbox object?

When I first thought about this, I pictured a kernel data structure a bit like this pseudocode.

```c
struct sandbox {
    int sandbox_id;
    filesystem_t filesystem;
    network_t network;
    memory_t memory;
    process_t processes;
};
```

Perhaps Linux assigned a `sandbox_id` at creation time and looked up that ID on each operation.

Linux containers actually put several independent mechanisms together.

| Mechanism | Question it answers |
|---|---|
| Virtual memory | Which memory can this process address? |
| Namespaces | Which instances of system resources does it see? |
| Cgroups | How much can a group of tasks consume? |
| Capabilities | Which privileged operations can it perform? |
| Seccomp | Which system calls can it attempt? |
| AppArmor / SELinux | What may it do to particular objects? |
| OverlayFS | How can a private writable layer sit over a shared image? |

Docker, containerd and low-level runtimes such as runc cooperate to set these up. This is why you can still see a regular Linux container's processes from the host.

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

The kernel schedules ordinary Linux tasks. Each has a set of resource views, credentials and limits. You can see how the [OCI runtime specification for Linux](https://github.com/opencontainers/runtime-spec/blob/main/config-linux.md) describes these pieces.

Let's start with a number we usually take for granted.

---

## 3. How can both sandboxes have PID 1?

Run the following command in two containers with separate PID namespaces.

```bash
ps -ef
```

Here's a possible result in A.

```text
UID     PID   PPID   CMD
root      1      0   python3 main.py
root     12      1   ps -ef
```

Here's B.

```text
UID     PID   PPID   CMD
root      1      0   python3 server.py
root      8      1   ps -ef
```

Both Python processes are PID 1. How could a single kernel tell them apart?

Look again from the host.

```text
UID     PID     PPID    CMD
root      1        0    /sbin/init
root   8301     8200    python3 main.py
root   9401     9300    python3 server.py
```

The host sees 8301 and 9401.

### 3.1 PID namespaces

A PID has meaning within a PID namespace. A process can have a different number at each level of the namespace hierarchy.

```text
                  Host PID namespace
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

Suppose A and B are sibling namespaces, each with a matching `/proc` mount.

| Process | Host PID | Seen by A | Seen by B |
|---|---:|---:|---:|
| Python A | 8301 | 1 | Hidden |
| Python B | 9401 | Hidden | 1 |
| Host systemd | 1 | Hidden | Hidden |

What does Python A see when it asks for its own ID?

```python
import os

print(os.getpid())
```

Linux returns the number in that process's own PID namespace.

```text
1
```

One process, two perfectly valid answers. See the [Linux PID namespaces manual](https://man7.org/linux/man-pages/man7/pid_namespaces.7.html).

### 3.2 How many kinds of namespace are there?

Linux exposes eight namespace types.

| Namespace | What it separates | Example |
|---|---|---|
| PID | Process IDs and visibility | Two instances of PID 1 |
| Mount | Mount points | Two views of `/workspace` |
| Network | Devices, stacks and ports | Two listeners on port 8080 |
| User | IDs, groups and scoped privileges | Root inside can map to an ordinary user outside |
| UTS | Hostname and NIS domain | Each sandbox can have a name |
| IPC | System V IPC and POSIX message queues | Separate queues |
| Cgroup | View of the cgroup hierarchy | A sandbox can see its own group as the root |
| Time | Monotonic and boot-time clock offsets | Different apparent uptimes |

The cgroup namespace controls what the hierarchy looks like. Cgroup controllers enforce the limits. The [namespace overview](https://man7.org/linux/man-pages/man7/namespaces.7.html) lists all eight types.

It's hard to picture a table turning into two running Python environments. Let's write one small program at a time.

---

## 4. Build a Linux sandbox with Python and Bubblewrap

How far is an ordinary process from a sandbox with a private hostname, a private filesystem and its own ports?

Suppose `code` holds the same Python program for both jobs. I'd like to start them like this.

```python
sandbox_a = Sandbox("sandbox-a")
sandbox_b = Sandbox("sandbox-b")

a = sandbox_a.start(code)
b = sandbox_b.start(code)
```

Here's the environment we want to create.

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

> Run the first four steps as separate exercises on a Linux test machine with Python 3.12 or later and unprivileged user namespaces enabled. Steps 6 and 7 form a single two-sandbox experiment. Use the example workload here.

### 4.1 Start an ordinary process

First let's make a child process.

```python
import os

pid = os.fork()

if pid == 0:
    print("Child PID", os.getpid())
else:
    print("Parent PID", os.getpid())
    os.waitpid(pid, 0)
```

One possible output is shown below.

```text
Parent PID 1001
Child PID 1002
```

We've seen this in the article on memory sharing.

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

After `fork()`, parent and child can share much of their initial memory through copy-on-write. They also belong to the same namespaces.

How can the child get a different view?

| System call | Purpose |
|---|---|
| `clone()` | Create a task, optionally in new namespaces |
| `unshare()` | Stop sharing selected parts of the caller's execution context |
| `setns()` | Join an existing namespace, subject to permissions |

Python 3.12 added [`os.unshare()`](https://docs.python.org/3.12/library/os.html#os.unshare) to the standard library. We'll start there.

### 4.2 Give the child its own hostname

The UTS namespace gives us a change we can observe immediately.

```python
import os
import socket

print("Host name", socket.gethostname(), flush=True)

pid = os.fork()

if pid == 0:
    # Use a new user namespace and UTS namespace
    os.unshare(
        os.CLONE_NEWUSER |
        os.CLONE_NEWUTS
    )

    socket.sethostname(b"sandbox-a")

    print("Sandbox name", socket.gethostname(), flush=True)

    os._exit(0)

os.waitpid(pid, 0)

print("Host name", socket.gethostname())
```

On a host named `worker-01`, the program should print this.

```text
Host name worker-01
Sandbox name sandbox-a
Host name worker-01
```

How did the child change its hostname without changing the parent's?

```python
os.unshare(os.CLONE_NEWUSER | os.CLONE_NEWUTS)
```

Before that line, both processes shared a UTS namespace.

```text
        Parent         Child
           │              │
           └──────┬───────┘
                  ▼
            UTS Namespace
            hostname:
            worker-01
```

After it, the child has a separate one.

```text
        Parent                  Child
           │                       │
           ▼                       ▼
    UTS Namespace A          UTS Namespace B

       worker-01                sandbox-a
```

Creating a user namespace at the same time gives an ordinary user the scoped privilege needed to set the hostname in the new UTS namespace. We haven't launched a container runtime yet.

### 4.3 Give the sandbox its own PID 1

Let's try a PID namespace.

```python
import os

print("Parent PID", os.getpid(), flush=True)

os.unshare(
    os.CLONE_NEWUSER |
    os.CLONE_NEWPID
)

pid = os.fork()

if pid == 0:
    print("PID inside", os.getpid(), flush=True)
    os._exit(0)

print("PID outside", pid, flush=True)

os.waitpid(pid, 0)
```

Suppose the program prints the following lines. The scheduler can reverse the last two.

```text
Parent PID 1001
PID outside 1002
PID inside 1
```

The child is PID 1002 outside and PID 1 inside.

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

Why did we need another `fork()` here? We changed the hostname immediately after `unshare()`.

```python
os.unshare(os.CLONE_NEWPID)
```

Linux prepares a new PID namespace for **subsequent children**. The calling process keeps its own PID namespace. The first child born in the new namespace becomes PID 1.

For tools such as `ps` to show the same view, we also need a suitable mount namespace and a fresh `/proc` mount. See [unshare(2)](https://man7.org/linux/man-pages/man2/unshare.2.html).

### 4.4 Create several namespaces at once

The flags can be combined.

```python
import os

flags = (
    os.CLONE_NEWUSER  |  # User and group IDs
    os.CLONE_NEWPID   |  # Process IDs
    os.CLONE_NEWNS    |  # Mounts
    os.CLONE_NEWNET   |  # Network stack
    os.CLONE_NEWUTS   |  # Hostname
    os.CLONE_NEWIPC      # IPC objects
)

os.unshare(flags)
```

One call requests all six.

```python
os.unshare(flags)
```

Here's what the kernel is preparing, with the PID exception we just discussed.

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

Have we built a complete sandbox yet?

```python
with open("/etc/hostname") as f:
    print(f.read())
```

That may still read the host's file. A newly created mount namespace starts with a copy of the previous mount list.

**A private mount list can still point to the very same files.** We have to decide what the process should find under its root.

### 4.5 Build a filesystem for Python

For this experiment, a small tree will do.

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

Let's decide where each directory comes from.

| Directory | Source | Access |
|---|---|---|
| `/usr` | Host software | Shared, read-only |
| `/lib` | Host libraries | Shared, read-only |
| `/lib64` | Host libraries, if present | Shared, read-only |
| `/proc` | Sandbox process view | Separate mount |
| `/dev` | Minimal devices | Limited |
| `/tmp` | New tmpfs | Writable |
| `/workspace` | New tmpfs | Writable |

This should look familiar from our work on template images.

```text
                 Host Filesystem
                  /usr  /lib
                       │
                   Read-only mounts
                       │
           ┌───────────┴───────────┐
           ▼                       ▼
        Sandbox A               Sandbox B
           │                       │
       /workspace              /workspace
        tmpfs A                 tmpfs B
```

Both processes can use the same installation of Python and its libraries. Each gets a separate filesystem for its work.

Building all of this by hand would involve ID mappings, mount propagation, `mount()`, switching the root directory and dropping privileges. We'll use **Bubblewrap**, a small command-line utility called `bwrap`, for the setup. It needs neither a Docker daemon nor a virtual machine.

### 4.6 Implement the Sandbox class

We'll use a typical Debian filesystem layout with `/usr/bin/python3`. The system needs to allow ordinary users to create user namespaces and support the Bubblewrap options below.

Install Bubblewrap if necessary.

```bash
sudo apt install bubblewrap
```

Start a file called `sandbox_demo.py` with this class.

```python
import subprocess

class Sandbox:

    def __init__(self, name):
        self.name = name

    def start(self, code):
        command = [
            "bwrap",

            # Give each sandbox its own namespaces
            "--unshare-user",
            "--unshare-pid",
            "--unshare-net",
            "--unshare-uts",
            "--unshare-ipc",

            # Set the hostname inside the new UTS namespace
            "--hostname", self.name,

            # Share the Python installation read-only
            "--ro-bind", "/usr", "/usr",
            "--ro-bind", "/lib", "/lib",
            "--ro-bind-try", "/lib64", "/lib64",

            # Expose the sandbox process view and minimal devices
            "--proc", "/proc",
            "--dev", "/dev",

            # Keep writes in per-sandbox filesystems
            "--tmpfs", "/tmp",
            "--tmpfs", "/workspace",

            "--chdir", "/workspace",

            # Discard inherited environment variables and privileges
            "--clearenv",
            "--cap-drop", "ALL",
            "--new-session",
            "--die-with-parent",

            # Run the example program
            "/usr/bin/python3", "-I", "-u", "-c", code,
        ]

        return subprocess.Popen(
            command,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
```

Bubblewrap creates a mount namespace by default and starts with an empty root. That's why there's no separate `--unshare-mount` flag. See the [Bubblewrap manual](https://manpages.debian.org/trixie/bubblewrap/bwrap.1.en.html).

Each call to `start()` builds a fresh mount tree, including a new `/workspace`.

### 4.7 Run both sandboxes at once

Append the next two blocks to the same `sandbox_demo.py` file. The first block defines the program that runs inside each sandbox.

```python
code = """
import os
import socket

name = socket.gethostname()

# Write to the same path in both sandboxes
with open("/workspace/hello.txt", "w") as f:
    f.write(name)

# Bind the same port
server = socket.socket()
server.bind(("0.0.0.0", 8080))
server.listen()

print("READY")

# Wait for both sandboxes to finish writing and bind their sockets
input()

# Open the file again
with open("/workspace/hello.txt") as f:
    content = f.read()

print("Hostname:", name)
print("PID:", os.getpid())
print("Workspace:", os.getcwd())
print("File:", content)
print("Port:", server.getsockname()[1])
"""
```

The second runs on the host. It waits for both programs to report that they're ready before letting either read the file again.

```python
sandbox_a = Sandbox("sandbox-a")
sandbox_b = Sandbox("sandbox-b")

with sandbox_a.start(code) as a, sandbox_b.start(code) as b:

    # Both listeners must be alive at the same time
    for process in (a, b):
        if process.stdout.readline().strip() != "READY":
            raise RuntimeError("Sandbox startup failed")

    # Read only after both writes have finished
    for process in (a, b):
        output, _ = process.communicate("\n", timeout=5)
        print(output)
```

Run `python3 sandbox_demo.py` as an ordinary user on the Linux test machine. Here is the expected output.

#### Sandbox A

```text
Hostname: sandbox-a
PID: 2
Workspace: /workspace
File: sandbox-a
Port: 8080
```

#### Sandbox B

```text
Hostname: sandbox-b
PID: 2
Workspace: /workspace
File: sandbox-b
Port: 8080
```

Why PID 2? Bubblewrap normally runs a small init process as PID 1 to reap exited children.

| Check | Sandbox A | Sandbox B | Observation |
|---|---|---|---|
| Hostname | sandbox-a | sandbox-b | Separate |
| Python PID | 2 | 2 | Same number |
| Working directory | `/workspace` | `/workspace` | Same path |
| Filename | hello.txt | hello.txt | Same name |
| File contents | sandbox-a | sandbox-b | Independent |
| Listening port | 8080 | 8080 | No conflict |
| Interpreter | `/usr/bin/python3` | `/usr/bin/python3` | Same read-only file |

The most important line for this experiment might be the shortest.

```python
input()
```

Why make both programs wait?

If A exits before B starts, two successful calls to `bind()` tell us very little. The first socket could have closed before B tried to use the port.

Files have a similar trap. If A reads immediately after writing, it could see its own data even on a shared volume. Waiting for both `READY` messages makes sure both writes have finished before either reader reopens the file.

These are predicted results. Linux distributions and container environments differ in how they restrict unprivileged user namespaces.

### 4.8 If we share the workspace, will the ports collide?

Change one thing at a time. In this browser simulation, A writes and listens first, then B tries both operations. To keep the file result visible, the simulation proceeds to the read even if B fails to bind.

<div id="isolation-lab" class="page-lab" data-pagefind-ignore hidden></div>
<script src="/isolation-lab.js" defer></script>

Select **Share workspace** alone. Both processes read B's value, yet both sockets work. Now separate the workspaces and share only the network namespace. The outcome flips.

Here is how the Python example connects the two processes to separate tmpfs mounts and network namespaces.

```text
                    Python Sandbox Manager
                              │
                 ┌────────────┴────────────┐
                 ▼                         ▼
              bwrap A                   bwrap B
                 │                         │
          New namespaces             New namespaces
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

### 4.9 What would a production service still need?

We have a working design for several forms of isolation. Which of them would protect a service that runs arbitrary code submitted over the internet?

| Capability | Example | Mechanism |
|---|---|---|
| Process visibility | Configured | PID namespace |
| Hostname | Configured | UTS namespace |
| Network stack | Configured | No external connection set up |
| Mount view | Configured | Mount namespace |
| Private writes | Configured | Temporary filesystems |
| User privileges | Basic | More complete identity and access policies needed |
| CPU budget | Missing | Cgroups |
| Memory budget | Missing | Cgroups |
| Task count | Missing | Cgroups |
| Workspace capacity | Missing | Quotas or size limits |
| System call filtering | Missing | Seccomp |
| Persistent data | Missing | Dedicated storage |
| Job deadline and forced cleanup | Missing | Lifecycle management |
| Separate application kernel | Missing | gVisor or a guest kernel in a VM |

Even the read-only `/usr` mount exposes a broad set of host files. A production service would need a carefully selected runtime image. Keep this experiment for learning with trusted sample code.

Now consider a familiar Docker command.

```bash
docker run --rm \
    --memory=2g \
    --cpus=1 \
    --network=none \
    python:3.12 \
    python -c "print('hello')"
```

A typical Linux container runtime has to coordinate work along these lines.

```text
Prepare image layers
        │
        ▼
Add a private writable layer
        │
        ▼
New namespaces
        │
        ▼
Configure cgroups
        │
        ▼
Set up the root and mounts
        │
        ▼
Restrict capabilities
        │
        ▼
Load seccomp filters
        │
        ▼
Run the workload
        │
        ▼
Reap tasks and free resources
```

One kernel served both processes. How did it know where to write the file, and which program should receive a connection?

---

## 5. How can two sandboxes use exactly the same path?

Both sandboxes just wrote their hostnames to `/workspace/hello.txt`. Now suppose they write identical bytes.

```python
with open("/workspace/hello.txt", "w") as f:
    f.write("Hello")
```

If the contents give us no clues, how can we tell where the writes landed?

### 5.1 How Linux looks up a file

Take this absolute pathname.

```text
/workspace/hello.txt
```

Linux starts at the calling process's root directory and walks one component at a time.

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
    File data
```

Along the way it handles mount points, symbolic links and permission checks.

The important phrase here is **the calling process's root directory**. We can give different processes different roots and different mount trees. See [how Linux resolves paths](https://man7.org/linux/man-pages/man7/path_resolution.7.html).

### 5.2 What does a mount namespace change?

Imagine preparing these two directories on the host.

```text
/data/sandboxes/A/rootfs/
/data/sandboxes/B/rootfs/
```

The runtime creates a separate mount namespace for each sandbox, sets up its filesystem and switches the root each process uses.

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

Here is A's view.

```text
/
├── usr
├── etc
└── workspace
```

B sees an identical layout.

```text
/
├── usr
├── etc
└── workspace
```

Yet the same pathname can lead to two files. Here's the lookup in A.

```text
Sandbox A

/workspace/hello.txt
        │
        ▼
/data/sandboxes/A/rootfs/workspace/hello.txt
```

And here's B's lookup.

```text
Sandbox B

/workspace/hello.txt
        │
        ▼
/data/sandboxes/B/rootfs/workspace/hello.txt
```

These host paths illustrate the relationship. Overlay filesystems, block devices and remote storage can organize the backing data differently.

The namespace isolates the list of mounts. The runtime still has to choose a root, decide what to mount and control how mount events propagate. See the [mount namespace manual](https://man7.org/linux/man-pages/man7/mount_namespaces.7.html).

### 5.3 Where does the shared image fit?

Making a complete copy of a 5 GB Python environment for each instance would cost us dearly.

```text
100 sandboxes × 5 GB = 500 GB
```

This is where OverlayFS from the first article comes back in.

```text
                 Read-only template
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
       Private upper                     Private upper
           │                           │
           ▼                           ▼
    Mount Namespace A           Mount Namespace B
           │                           │
           ▼                           ▼
       Sandbox A                   Sandbox B
```

Here's what happens when the two instances use independent upper layers.

| Operation | Sandbox A | Sandbox B | Backing data |
|---|---|---|---|
| Read Python | Reads | Reads | The image can supply both |
| Read NumPy | Reads | Reads | The files and cached pages can be shared |
| Create `hello.txt` | Writes A's file | Writes B's file | Each write goes to its own upper layer |
| Edit an image file | Changes it | Sees original | A copies data up as needed |
| Delete an image file | Removes it | Still sees it | A records the removal in its upper layer |

The mount namespace determines which tree a process sees. OverlayFS combines a lower layer with a private writable upper layer. ComposeFS can further reduce duplication across images.

The [OverlayFS documentation](https://docs.kernel.org/filesystems/overlayfs.html) explains how copying up and hiding deleted files work.

### 5.4 What if both sandboxes mount the same volume?

Let's make one change.

```text
                  Shared Volume
                 /data/project
                       │
            ┌──────────┴──────────┐
            ▼                     ▼
       Sandbox A              Sandbox B
       /workspace             /workspace
```

Can B see a file modified by A? Yes, provided the storage system makes the update visible and permissions allow the read. Their mount namespaces can still be completely separate.

**Two different views can point to the same data.** The platform decides what to expose and who can write to it.

| Storage | Purpose | Usual sharing policy |
|---|---|---|
| Template image | Initial software environment | Shared, read-only |
| Sandbox work disk | Changes made during a run | Private to the instance |
| Persistent volume | Data that survives an instance | Private or shared by explicit grant |

A persistent volume can be one sandbox's private workspace or a collaboration space for several authorized sandboxes. See [Docker volumes](https://docs.docker.com/engine/storage/volumes/).

---

## 6. How can both programs listen on port 8080?

Two coding agents start a development server with the same Python code.

```python
from http.server import HTTPServer
from http.server import SimpleHTTPRequestHandler

server = HTTPServer(
    ("0.0.0.0", 8080),
    SimpleHTTPRequestHandler
)

server.serve_forever()
```

In a common network namespace, the first server would normally win. Why can both succeed in our experiment?

### 6.1 Network namespaces

Each namespace has its own devices, addresses, routes, ports and protocol stack. Here's one way to connect two such environments using a Linux bridge and virtual Ethernet pairs.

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

A binds port 8080 in one stack. B binds it in another. Even the following URL takes the two sandboxes to different servers.

```text
http://127.0.0.1:8080
```

Each has its own loopback interface. See the [Linux network namespace manual](https://man7.org/linux/man-pages/man7/network_namespaces.7.html).

### 6.2 Can they still talk to each other?

The experiment in chapter 4 didn't connect either sandbox to an external network. Let's attach virtual interfaces and assign addresses.

```text
Sandbox A    10.0.0.11
Sandbox B    10.0.0.12
```

If the route exists and access controls permit it, A can reach B at B's IP address.

```text
Sandbox A
    │
    │ http://10.0.0.12:8080
    │
    ▼
Sandbox B
```

Which network resources a process owns and which destinations it can reach are separate questions. For a multi-tenant sandbox service, I'd start with the following policy.

| Destination | Default policy |
|---|---|
| The sandbox's own localhost | Allow |
| Another tenant's sandbox | Deny |
| Host management services | Deny |
| Cloud instance metadata | Deny |
| Internal production databases | Deny |
| Public internet | Grant according to workload policy |
| Designated package mirrors | Allow as needed |
| Services authorized by the user | Grant only the required access |

A network plugin, NetworkPolicy, eBPF, a host firewall or an egress proxy can enforce different parts of this policy. In Kubernetes, absent other controls, traffic is normally allowed if no applicable policies exist. [NetworkPolicy](https://kubernetes.io/docs/concepts/services-networking/network-policies/) needs a network implementation that enforces it.

There's a detail here that matters a great deal to sandbox design. **Containers in one Kubernetes Pod normally share a network namespace.** They can use localhost to reach each other and compete for the same port.

When someone promises isolation, ask what gets its own boundary. Is it a process, a container, a Pod or a VM? See [Pod networking](https://kubernetes.io/docs/concepts/workloads/pods/).

---

## 7. Is root inside the sandbox also root on the host?

Run a simple command inside a sandbox.

```bash
whoami
```

You might see this.

```text
root
```

Let's check the numeric IDs.

```bash
id
```

```text
uid=0(root) gid=0(root)
```

What exactly did we just learn?

### 7.1 User namespaces

Linux represents users and groups with UIDs and GIDs. Root conventionally has UID 0. Separate user namespaces can map IDs differently.

Consider these example mappings for A.

```text
     Sandbox A                    Host

       UID 0    ──────────────► UID 100000
       UID 1    ──────────────► UID 100001
       UID 2    ──────────────► UID 100002
```

B gets a different range.

```text
     Sandbox B                    Host

       UID 0    ──────────────► UID 200000
       UID 1    ──────────────► UID 200001
       UID 2    ──────────────► UID 200002
```

Both users see UID 0 inside. The host sees ordinary, distinct IDs.

| Identity | UID inside | Host UID |
|---|---:|---:|
| A's root | 0 | 100000 |
| B's root | 0 | 200000 |
| Host root | — | 0 |

The runtime has to enable user namespaces and configure the mappings. You can't infer that it did so from the output of `whoami`. See [user namespaces](https://man7.org/linux/man-pages/man7/user_namespaces.7.html).

### 7.2 Can Linux split up root's privileges?

An agent may need to install Python packages, edit its workspace, run a web server and start child processes. Why give it control over host networking or kernel modules?

Linux splits many traditional root privileges into **capabilities**.

| Capability | Example of a privileged operation |
|---|---|
| `CAP_CHOWN` | Change file ownership |
| `CAP_SETUID` | Change process user IDs |
| `CAP_NET_BIND_SERVICE` | Bind a privileged low port |
| `CAP_NET_ADMIN` | Administer network configuration |
| `CAP_SYS_PTRACE` | Perform certain tracing operations |
| `CAP_SYS_MODULE` | Manage kernel modules |
| `CAP_SYS_ADMIN` | Perform a broad range of administrative operations |

A runtime can discard capabilities the application doesn't need.

```text
                  Linux Privileges
                         │
       ┌─────────────────┼─────────────────┐
       ▼                 ▼                 ▼
     Files       Network       System
       │                 │                 │
    As needed           Drop           Drop
```

Scope matters. A process may hold a capability in one user namespace without having the corresponding power over a resource owned by the host's initial namespace. See [capabilities(7)](https://man7.org/linux/man-pages/man7/capabilities.7.html).

Now our jobs can have distinct files, identities and ports. What if one of them consumes all the RAM?

---

## 8. How do we keep one job from exhausting the host?

Suppose we're selling 100 sandboxes with these specifications.

```text
CPU       1 Core
Memory    2 GiB
Disk      10 GiB
```

A Python program starts leaking memory. How does Linux know which processes share that 2 GiB budget?

### 8.1 Control groups

Cgroups organize tasks into a hierarchy so the kernel can account for and limit their combined resource usage.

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

A coding agent might start a shell, invoke Git, launch a Node server and run Python tests.

```text
Sandbox A
    │
    └── bash
         ├── python3
         ├── git
         ├── node
         └── pytest
```

We want one budget for that whole tree. An allowance per process would let the job consume more resources simply by starting more processes.

### 8.2 CPU time

In cgroup v2, `cpu.max` specifies a quota and period in microseconds.

```text
cpu.max

100000 100000
```

Here the group can use 100 milliseconds of CPU time during each 100-millisecond period for tasks subject to the ordinary bandwidth controller. That's roughly one CPU on average.

What if we cut the quota in half?

```text
50000 100000
```

A continuously busy thread might look like this.

```text
         100 ms period

0 ms                 50 ms              100 ms
  │                    │                    │
  ├────────────────────┼────────────────────┤
  │      Running        │      Throttled       │
  └────────────────────┴────────────────────┘
```

Several threads running on different physical cores can exhaust the same aggregate quota sooner. Buying one vCPU of time doesn't guarantee a dedicated physical core.

### 8.3 Memory

Here's a 2 GiB limit expressed in bytes.

```text
memory.max

2147483648
```

At the limit, the kernel can try to reclaim memory. If it can't satisfy the allocation, the group may encounter an out-of-memory condition.

```text
          Sandbox A
        Memory 2 GiB
              │
         Request more RAM
              │
              ▼
        Try reclaim
              │
         Enough space?
          /         \
        Yes          No
         │             │
      Continue      Cgroup OOM
```

This reduces the risk from a single job. The platform still needs headroom for the kernel, runtimes and system services, and a plan for host-wide memory pressure.

### 8.4 Task count

Suppose we set a limit of 512.

```text
pids.max

512
```

The controller counts tasks, including threads. Linux also provides I/O controls.

| Control | What it governs |
|---|---|
| `cpu.max` | CPU time budget |
| `cpu.weight` | Relative CPU share under contention |
| `memory.max` | Memory limit |
| `memory.high` | Threshold for memory reclaim pressure and throttling |
| `pids.max` | Task creation limit |
| `io.max` | Block-device bandwidth and IOPS |

Limiting disk capacity usually requires filesystem quotas, a separately sized block device or an equivalent storage feature. See the [cgroup v2 documentation](https://docs.kernel.org/admin-guide/cgroup-v2.html).

Here's the distinction I keep in mind.

**Namespaces shape what a process sees. Cgroups budget what a group of processes can consume.**

What do all these processes still have in common?

---

## 9. Why add another boundary around a regular container?

Even a container with a private filesystem, network, user mapping and resource budget still shares the host kernel.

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

Why does that matter for untrusted code?

### 9.1 What happens during a system call?

Take a simple read.

```python
with open("/workspace/hello.txt", "r") as f:
    data = f.read()
```

On a typical Linux system the operation might involve these calls.

```text
openat()
read()
close()
```

Here's the path, simplified.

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
                  User space
                  Kernel space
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

Most application instructions run in user mode. A system call lets the program ask the kernel to perform an operation. On x86-64 Linux the transition commonly uses the `syscall` instruction.

The kernel checks the request and accesses the relevant resource. The data may already be in cache, so the request needn't reach a disk.

### 9.2 Who handles a container's system calls?

Imagine three workloads asking for different services.

```text
Sandbox A    openat()
Sandbox B    mmap()
Sandbox C    socket()
```

All three calls reach the same kernel.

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

The kernel checks each request using the process's credentials, namespaces and policies. That single kernel also contains complex filesystem, networking, memory and device code. Defects in reachable code matter when a service runs programs from strangers.

Can we reduce the set of kernel interfaces these programs can reach?

---

## 10. Can we restrict the system calls a sandbox uses?

Consider a Python data analysis job. It might need a few familiar operations.

```text
Read files
Write results
Allocate memory
Create threads
Read the clock
```

It probably doesn't need to load a kernel module or reboot a system. Linux gives us **seccomp**, short for secure computing mode.

### 10.1 How seccomp works

A runtime can install a filter before starting the workload. The filter evaluates a system call as the thread makes it.

```text
              Python Application
                       │
                 System Call
                       │
                       ▼
                 Seccomp Filter
                       │
               Allow the call?
                 /           \
                Yes          No
                │             │
                ▼             ▼
           Continue       e.g. return an error
```

A simplified policy might make the following decisions.

| System call | Example decision |
|---|---|
| `read` | Allow |
| `write` | Allow |
| `openat` | Allow |
| `mmap` | Allow |
| `close` | Allow |
| `mount` | Deny |
| `init_module` | Deny |
| `reboot` | Deny |

A real policy needs to account for architecture, arguments, the runtime and application compatibility.

### 10.2 Can seccomp allow just one directory?

Suppose I want Python to read this file.

```text
/workspace/data.csv
```

Could a classic seccomp BPF filter enforce this hypothetical rule?

```text
openat("/workspace/*")    Allow

openat("any other path")         Deny
```

Consider the signature of `openat()`.

```c
int openat(
    int dirfd,
    const char *pathname,
    int flags,
    ...
);
```

`pathname` is a pointer. The filter sees the syscall number and raw argument values. It cannot dereference the pointer to read the string from application memory.

File access also depends on permissions, the mount tree and security policies. Linux offers several ways to express those policies.

| Mechanism | What it can restrict |
|---|---|
| AppArmor | Operations using information such as paths |
| SELinux | Access based on security labels and policy |
| Landlock | Access a process can give up for itself and descendants |

See the kernel guides to [seccomp](https://docs.kernel.org/userspace-api/seccomp_filter.html), [Linux Security Modules](https://docs.kernel.org/admin-guide/LSM/index.html) and [Landlock](https://docs.kernel.org/userspace-api/landlock.html).

Here's a sketch of how the pieces fit together. The kernel performs the checks at different points in its implementation.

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
       Visibility                Usage limits
            │                       │
            └───────────┬───────────┘
                        ▼
                  Linux Kernel
                        │
                     Hardware
```

Can we take another step and keep the application from directly choosing host system calls and their arguments?

That's the question that drew me to gVisor.

---

## 11. What does gVisor do?

When I first heard gVisor described as a user-space kernel, I found the phrase puzzling. Isn't a kernel supposed to run in kernel mode?

### 11.1 Imagine implementing a Linux interface

Ask Python for its PID again.

```python
import os

print(os.getpid())
```

Here is the familiar path.

```text
Python
   │
getpid()
   │
   ▼
Linux Kernel
   │
   ▼
Return PID
```

Now imagine adding a component between Python and the host. It keeps a process table of its own. It can answer `getpid()` from that table.

```text
Python
   │
getpid()
   │
   ▼
Application kernel
   │
   ▼
Return sandbox PID
```

There may be no reason for the host to perform a corresponding `getpid()` at all.

How far could we take that idea?

```text
openat()
read()
write()
mmap()
socket()
fork()
execve()
```

Implement enough Linux behavior and you can run ordinary Linux programs against that interface.

### 11.2 The Sentry

gVisor's **Sentry** is an application kernel written in Go. It implements process and memory management, filesystems, networking, signals and much of the system call interface an application expects.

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
                Limited host API
                       │
                       ▼
                 Host Linux
                       │
                    Hardware
```

From Python's perspective, the Sentry provides operating system services. From the host's perspective, the Sentry is user-space software, itself constrained by namespaces, seccomp and other protections.

That's what the phrase “user-space kernel” means here. See [gVisor's security model](https://gvisor.dev/docs/architecture_guide/security/).

### 11.3 How does the Sentry gain control?

On x86-64, Python can ultimately execute the CPU's `syscall` instruction. If the processor normally enters the kernel, how does another user-space program get to handle the request?

gVisor has used several execution platforms.

| Platform | Mechanism |
|---|---|
| ptrace | An early approach based on Linux process tracing |
| systrap | Uses seccomp traps and signals to intercept system calls |
| KVM | Uses hardware virtualization to manage execution and address-space switching |

Systrap replaced ptrace as the default platform in 2023. Here's a simplified path through systrap.

```text
             Python Application
                      │
               syscall instruction
                      │
                      ▼
              Host Linux Kernel
                      │
                Seccomp Trap
                      │
                   SIGSYS
                      │
                      ▼
             gVisor platform
                      │
                      ▼
                 Sentry
                      │
              Implement the call
                      │
                      ▼
              Return to application
```

The CPU still enters the host kernel to deliver the trap. The important point is what happens next. The Sentry implements the requested operation using its own state and a restricted set of host interfaces. The host doesn't simply execute the original request with arguments supplied by the application.

See the [gVisor platform guide](https://gvisor.dev/docs/architecture_guide/platforms/).

### 11.4 What happens when Python reads a file?

Let's return to the same file.

```python
with open("/workspace/hello.txt", "r") as f:
    data = f.read()
```

In a regular container, the host virtual filesystem, or VFS, resolves the path.

```text
Python
   │
   ▼
Host Linux VFS
   │
   ▼
Host Filesystem
```

With gVisor, the Sentry has a VFS of its own.

```text
Python
   │
   ▼
Sentry VFS
   │
   ▼
Authorized host access
   │
   ▼
Host Filesystem
```

The **Gofer** is a separate process that supplies access to filesystems. In the traditional proxy model the Sentry can request operations over RPC.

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

A round trip to another process for every metadata operation can add up quickly. Consider importing a Python library with many small files.

With **Directfs**, the Gofer can instead supply file descriptors for authorized mount points. The Sentry uses descriptor-relative operations such as `openat()` within the trees it received.

```text
                 Gofer
                   │
            Mount directory FDs
                   │
                   ▼
Python ────────► Sentry
                   │
              openat / read
                   │
                   ▼
            Exposed filesystems
```

In the default `runsc` configuration, Directfs is enabled. That choice trades some additional host filesystem operations in the Sentry for fewer trips to the Gofer. See [gVisor's filesystem guide](https://gvisor.dev/docs/user_guide/filesystem/).

### 11.5 Can two sandboxes still share real memory?

Suppose two Sentries need to read the same Node.js executable.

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

When the backing file and mapping support it, the host can map the same physical pages into both environments. Each Sentry maintains its own process model and address spaces.

That's how our [earlier work on shared memory](/en/sandbox-memory-sharing/) fits with gVisor's [resource model](https://gvisor.dev/docs/architecture_guide/resources/).

### 11.6 Why not use gVisor for every workload?

Consider a loop dominated by computation.

```python
result = 0

for i in range(10_000_000):
    result += i
```

Much of that work takes place in user space. A workload that spends little time making system calls may see relatively little overhead from their interception.

Now consider an application that frequently does the following.

```text
Open files
Check file metadata
Spawn processes
Send requests
Make many system calls
```

Here the cost of interception, transitions and implementation details can matter. Compatibility matters too. An application might rely on behavior the Sentry doesn't implement in the same way as Linux.

What if we want sandboxed code to have a complete Linux kernel of its own?

---

## 12. Why give each sandbox a virtual machine?

A conventional KVM and QEMU setup can put a Linux kernel inside each VM.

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

When Python A calls `openat()`, guest kernel A handles the call. Python B enters guest kernel B. Even full root privileges inside one guest remain subject to an outer virtualization boundary.

That sounds attractive for untrusted code. It also means running guest kernels, booting operating systems, managing virtual hardware and paying for device models and their supporting software.

What would we keep if we wanted hundreds of these machines on one server?

### 12.1 What is Firecracker?

Firecracker is a **virtual machine monitor**, or VMM. In the Linux setup we'll examine, it runs in user space and uses KVM to create lightweight VMs known as **microVMs**.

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

A Python job generally doesn't need a virtual display, USB controller, sound card, keyboard or mouse. It needs CPU time, memory, storage, networking and a few ways to communicate with its surroundings.

A smaller set of virtual devices can reduce overhead and the number of interfaces the VMM must implement and protect. See the [Firecracker project](https://firecracker-microvm.github.io/).

### 12.2 What does KVM do?

KVM stands for Kernel-based Virtual Machine. It uses processor features such as Intel VT-x and AMD-V so that a guest can run its own operating system.

Imagine a Python program adding two numbers.

```python
a = 10
b = 20

print(a + b)
```

Ordinary instructions can run directly on a physical CPU. When certain events require virtualization software to intervene, the CPU leaves guest execution. KVM handles the event, sometimes with help from the user-space VMM.

```text
             Physical CPU
                  │
           Guest execution
                  │
          Execute CPU instructions
                  │
        Event requiring a VM exit
                  │
                  ▼
                VM Exit
                  │
                  ▼
             KVM / VMM
                  │
              Handle the event
                  │
                  ▼
                VM Entry
```

**An ordinary system call in a VM needn't cause a VM exit.** For example, Python can enter the guest kernel to obtain a PID and return to guest user space without leaving the guest.

### 12.3 Who limits a guest kernel's access to memory?

Recall this translation from our [article on virtual memory](/en/sandbox-memory-sharing/).

```text
Virtual Address
      │
      ▼
   Page Table
      │
      ▼
Physical Address
```

Linux controls a process's page tables. If I control an entire guest kernel, why can't I edit those page tables to address any physical page on the server?

There is one more translation to follow.

---

## 13. How EPT and NPT isolate guest memory

First let's name the addresses.

| Term | Full name | Who sees it? |
|---|---|---|
| GVA | Guest virtual address | The application inside the guest |
| GPA | Guest physical address | The guest kernel |
| HPA | Host physical address | The physical machine |

On an x86 machine using two-dimensional paging, the hardware effectively performs two translations.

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

The guest kernel controls the first set of page tables. The host virtualization layer controls the second set and the processor enforces the mappings.

Intel calls this second mechanism Extended Page Tables (EPT). AMD calls it Nested Page Tables (NPT).

### 13.1 Can two guests use the same physical address?

Yes. Imagine that both Python processes use this virtual address.

```text
0x70002008
```

Suppose both guest kernels even translate it to the same guest physical address.

```text
0x00064008
```

Now follow the entire translation.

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

| Address | microVM A | microVM B |
|---|---|---|
| Guest virtual | `0x70002008` | `0x70002008` |
| Guest physical | `0x00064008` | `0x00064008` |
| Host physical | `0x10064008` | `0x30064008` |

The two accesses end up at distinct locations in host RAM.

Even someone who controls guest A's kernel and its first-level page tables doesn't ordinarily control the second-level mappings. The hardware checks those too.

**What the guest calls physical memory is itself a mapped resource on the host.** See the [KVM x86 MMU documentation](https://docs.kernel.org/virt/kvm/x86/mmu.html).

### 13.2 Can microVMs share a physical page?

Turn the question around. Suppose both guests need a page containing identical Python interpreter code. Could we make both translations end at the same host page?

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

In principle, yes. A shared read-only backing object, a snapshot or a suitable copy-on-write implementation can make this possible. A write can then give one guest a private page.

Whether it happens in practice depends on the VMM, memory backend, restore process and security policy. Cross-tenant deduplication also raises side-channel concerns.

The key questions are who can reach the page, who can write to it and who controls those mappings.

---

## 14. How does a VM get to the real disk and network?

The guests have kernels, processes and page tables of their own. The physical SSD and network card still belong to the host.

### 14.1 Virtual block devices

Suppose the host holds two disk images.

```text
/data/vm-A/rootfs.ext4
/data/vm-B/rootfs.ext4
```

Firecracker can expose each image to the corresponding guest as a virtual block device.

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

The guest can put an ext4 filesystem on the device as it would on a physical disk. Now run the write from our original example.

```python
with open("/workspace/hello.txt", "w") as f:
    f.write("Hello")
```

Here's a simplified path when the data needs to reach storage.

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

Notice where the pathname disappears. With this block-device design, the guest kernel resolves `/workspace/hello.txt`. The VMM handles block requests. It usually has no need to interpret the path inside the guest.

### 14.2 What is Virtio?

Emulating every detail of a physical device can be expensive. Virtio gives virtual machines a device interface designed for virtualization.

The guest driver and the device implementation exchange requests through shared-memory queues called **virtqueues**.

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

Here we encounter shared memory again. The driver and virtual device communicate using designated buffers. Sharing those buffers doesn't give another guest access to the VM's other pages.

See [Virtio on Linux](https://docs.kernel.org/driver-api/virtio/virtio.html).

### 14.3 Networking in a microVM

A typical Firecracker network path might look like this.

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

Each guest can have a virtual interface, IP address, routing table and network stack of its own. The host still has to route packets and enforce access policies.

Hardware virtualization separates operating systems. The platform still decides which services the workload may reach.

---

## 15. Which isolation mechanisms do sandbox services use?

We've seen several kinds of environment that all go by the name “sandbox.” Let's put them side by side.

### 15.1 Linux containers, gVisor and microVMs

#### A regular Linux container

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

#### A gVisor sandbox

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

#### A Firecracker microVM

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

| Property | Linux container | gVisor | Firecracker microVM |
|---|---|---|---|
| Main mechanism | Linux kernel controls | User-space application kernel | Hardware virtualization |
| Separate Linux kernel per sandbox | No | Sentry reimplements Linux interfaces | Yes |
| Application system calls handled by | Host Linux | Sentry | Guest Linux |
| How the app reaches host services | Direct calls, subject to policy | Through the Sentry | Through guest services and virtual hardware |
| Network stack | Network namespace | Usually user-space Netstack | Guest Linux networking |
| Linux compatibility | High, subject to host and policy | Some interfaces differ | High, subject to guest configuration |
| Startup | Usually inexpensive | Usually inexpensive | Boot or restore a VM |
| Base memory cost | Usually low | Sentry and supporting processes | Guest kernel and VMM |
| Hardware virtualization | Unnecessary | Optional with systrap | Required for the KVM setup |
| Sharing host file cache | Straightforward for shared files | Possible for suitable mappings | Depends on storage and memory backends |
| Important security boundary | Host kernel | Sentry and restricted host interfaces | Virtual devices, VMM and virtualization layer around the guest |

Measure with your own workload. Small-file operations, network traffic and restoring a large working set stress very different parts of these systems.

### 15.2 Where do Kata Containers fit?

Kata runs containers inside a lightweight VM.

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

Kubernetes still manages Pods and containers. Kata places a VM boundary around the Pod. That explains why Kata and Firecracker appear at different levels of an architecture diagram.

| Project | Role |
|---|---|
| KVM | Hardware virtualization support in the Linux kernel |
| Firecracker | Lightweight VMM |
| QEMU | General-purpose VMM and device emulator |
| Cloud Hypervisor | VMM designed for cloud workloads |
| Kata Containers | Integrates VM isolation with the container runtime model |
| gVisor | Application kernel and sandbox runtime |
| runc | OCI runtime using native Linux isolation mechanisms |

See [Kata's virtualization architecture](https://github.com/kata-containers/kata-containers/blob/main/docs/design/virtualization.md).

### 15.3 What do products actually offer?

These are the boundaries described in the projects' and providers' own documentation.

| Product | Documented mechanism | Unit of isolation |
|---|---|---|
| [E2B](https://e2b.dev/resources/firecracker-vs-gvisor-for-ai-agent-sandboxes) | Firecracker microVM | Sandbox |
| [AWS Bedrock AgentCore Runtime](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-sessions.html) | Dedicated microVM | Runtime session |
| [Google GKE Sandbox](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/sandbox-pods) | gVisor or microVM | Pod |
| [Modal Sandbox](https://modal.com/docs/guide/runtime-and-platform) | gVisor or hardware-virtualized VM | Sandbox |
| [Kata Containers](https://github.com/kata-containers/kata-containers/blob/main/docs/design/virtualization.md) | Lightweight VM | Kubernetes Pod |

One service can offer more than one runtime. For example, Modal offers both gVisor and VM environments. A fixed Python analysis toolchain and a coding agent that starts databases, runs Docker and builds software may require very different degrees of kernel compatibility.

### 15.4 What else could we use?

WebAssembly takes a different approach.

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

A Wasm module uses bounded linear memory and reaches the outside world through interfaces the runtime supplies. Wasmtime's WASI filesystem implementation can grant access to specific directories.

This model works well for plugins, functions and computation adapted to the runtime. For agents that must run arbitrary native Linux binaries, shells and system tools, a container, gVisor or a VM is often easier to fit into the application.

See the [Wasmtime security model](https://docs.wasmtime.dev/security.html).

---

## 16. Is an agent safe once it has a microVM?

Imagine giving an agent a dedicated Firecracker microVM with a private kernel, memory, disk and network stack. Assume every virtualization boundary works as intended.

To let the agent do useful work, we also give it access to these resources.

```text
Git Repository Token
Database Credentials
Cloud Access Credentials
Object Storage Permissions
Internal Network Access
```

Now it downloads and runs code written by a stranger. Can that code use credentials already available to its own process?

It may well be able to. It never has to cross the VM boundary to do so.

**The platform needs to protect resources outside the sandbox and manage the authority it deliberately brings inside.**

### 16.1 Seven questions for a sandbox service

| Area | Question | Possible controls |
|---|---|---|
| Compute | Can one job starve another? | Scheduling, cgroups and quotas |
| Memory | Can one workload read another's pages? | MMU, page tables, EPT or NPT |
| Storage | Can it read or alter another user's files? | Mounts, private disks and storage permissions |
| Networking | Can it reach unauthorized services? | NetworkPolicy, firewalls and egress proxies |
| Kernel | Which interfaces does untrusted code reach? | Seccomp, gVisor or microVMs |
| Identity | Whose authority does the agent have? | Separate identities, short-lived credentials and least privilege |
| Lifecycle | Can one customer inherit another's data? | Teardown, cleanup and snapshot policy |

AWS discusses the distinction between session boundaries and the credentials available to code inside a session in its [AgentCore Runtime security guidance](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-security-best-practices.html).

### 16.2 What changes when we introduce a warm pool?

To cut startup time, we can prepare several environments in advance.

```text
                   Warm Pool
                       │
          ┌────────────┼────────────┐
          ▼            ▼            ▼
       Sandbox 1    Sandbox 2    Sandbox 3
       Python Ready Python Ready Python Ready
```

We give sandbox 1 to A. When A finishes, we want B to start just as quickly.

How can we prove that sandbox 1 has returned to its initial state?

| Resource | What A might leave behind |
|---|---|
| Filesystem | Uploads and generated code |
| Memory | Python variables, model inputs and business data |
| Processes | Background jobs and children |
| Network | Connections and listeners |
| Environment | Tokens and other credentials |
| Temporary directories | Caches and intermediate results |
| File descriptors | Open files and sockets |
| Shared memory | Data written by other processes |
| Identity | Grants and credentials that are still valid |

Deleting `/workspace` deals with only part of the first row. For untrusted workloads, one design that's easier to reason about uses clean prewarmed instances or reviewed initial snapshots.

```text
                  Clean Template
                        │
                 Clean Snapshot
                        │
              ┌─────────┴─────────┐
              ▼                   ▼
          Sandbox A           Sandbox B
              │                   │
          User A          User B
              │                   │
              ▼                   ▼
           Destroy             Destroy
```

Destroy private state at the end of a session or save it to the appropriate user's persistent storage. Start the next instance from a clean baseline and initialize its identity, random state, connections and credentials separately.

Any design for sharing initialized memory has to account for that boundary too.

---

## 17. How would we design isolation for OpenSandbox?

Let's return to [OpenSandbox](https://github.com/OpenSandbox-Labs/OpenSandbox), the project we studied in the previous articles. It's tempting to start with three questions.

```text
Docker?
gVisor?
Firecracker?
```

I'd first draw the layers and mark who owns each decision.

```text
                    Agent
                       │
                       ▼
               Sandbox Control Plane
               Identity, access, limits, lifecycle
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
    Images, disks, volumes        Policies, egress
          │                         │
          └────────────┬────────────┘
                       ▼
                   Host Linux
                       │
                    Hardware
```

For the gVisor approach we've been exploring, here's a design to evaluate.

| Capability | Possible implementation |
|---|---|
| Shared image data | ComposeFS and EROFS |
| Private writable layer | OverlayFS |
| Shared cached file pages | Linux page cache |
| Shared initialized memory | Snapshots, private mappings and COW, pending validation |
| Application kernel boundary | gVisor Sentry |
| Process isolation | gVisor process model and Linux namespaces |
| CPU and memory limits | Cgroups v2 |
| Network isolation | gVisor Netstack and external policies |
| File access | Sentry VFS, Gofer and Directfs |
| Host interfaces | Seccomp, capabilities and LSMs |
| Tenant identities | Separate workspaces, authorization and short-lived credentials |
| Recycling | Clean restore and disposal of private state |

This is a proposal. Each row needs to be checked against the actual runtime. The same control plane could also offer microVMs for tasks that need a dedicated kernel or a hardware virtualization boundary.

---

## 18. Who resolves the path in a single file read?

We've accumulated quite a vocabulary.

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

Let's put it aside and return to the Python program.

```python
with open("/workspace/hello.txt", "r") as f:
    print(f.read())
```

**Who handles that pathname?**

### In a regular container

```text
Python
   │
   ▼
Host Linux kernel
   │
   ▼
Process mounts and permissions
Resolve the file
```

### In gVisor

```text
Python
   │
   ▼
Sentry
   │
   ▼
Resolve the path inside the sandbox
   │
   ▼
Access the file via a limited host API
```

### In a Firecracker microVM with a virtual block device

```text
Python
   │
   ▼
Guest Linux kernel
   │
   ▼
Resolve the path inside the guest
   │
   ▼
Virtual block I/O if needed
   │
   ▼
Firecracker and host storage
```

| Runtime | Where the decision happens |
|---|---|
| Linux container | One host kernel applies each process's mount view and permissions |
| gVisor | A sandbox application kernel implements the call and controls access to the backing files |
| Firecracker | The guest Linux kernel handles the path and can issue block requests to a virtual device |

---

## 19. Back to those two files

In the first article we asked how a fleet could share software on disk.

```text
100 sandboxes
     │
     ▼
One read-only copy on disk
```

In the second we followed the files into physical memory.

```text
100 sandboxes
     │
     ▼
One set of read-only physical pages
```

This time we asked how the same fleet keeps each job's state separate.

```text
100 sandboxes
     │
     ▼
Separate views and permissions
```

Put those pictures together.

```text
                         Host
            ┌────────────────────────┐
            │     Shared inputs      │
            │  Python, NumPy, model  │
            │  File cache, snapshot  │
            └───────────┬────────────┘
                        │
          ┌─────────────┼─────────────┐
          ▼             ▼             ▼
      Sandbox A     Sandbox B     Sandbox C
      Processes     Processes     Processes
      Addresses     Addresses     Addresses
      Writes        Writes        Writes
      Network       Network       Network
      Identity      Identity      Identity
      Quotas        Quotas        Quotas
```

Now we can answer the opening question. A writes first, B writes second. With a separate tmpfs at each `/workspace`, A reopens the file and reads `Hello from A`. If both mounts refer to the same writable local directory, A reads `Hello from B`. The pathname hasn't changed by a single character.

Even when A reads B's file, both processes can still listen on port 8080 if they have separate network namespaces.

So the next time someone tells me two sandboxes are isolated, my follow-up question will be **which underlying resources do their files, network endpoints and credentials refer to?**

Sharing helps us control cost. Isolation tells us where trust ends. We can reuse a clean, authorized starting point while keeping a clear owner for each change, identity and connection.

### Next, follow runsc as it starts a sandbox

We've put a Sentry between Python and the host kernel. What actually starts on the host when we run this command?

```bash
docker run --rm --runtime=runsc python:3.12 python -c 'print("hello")'
```

- How does containerd invoke runsc?
- How many host processes does runsc create?
- Where do the Sentry and Gofer run?
- What represents the sandbox's Python process on the host?
- When Python creates a child, does the host create a process too?
- When Python allocates 1 GB, how does the Sentry manage it using `memfd`?
- Why did our earlier memory experiment show `shmem` on the host?
- How does the Sentry suspend application threads and capture a restorable snapshot?

Those questions take us back to the one I'd most like to answer.

**Could 100 independent gVisor sandboxes share a Python environment that we initialized just once?**
