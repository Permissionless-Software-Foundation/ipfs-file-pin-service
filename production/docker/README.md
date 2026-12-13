# Docker Containers

The 'production' environment is assumed to be a set of Docker containers orchestrated with Docker Compose. The files in this directory will stand up two Docker containers:

1 An instance of MongoDB.
2 The JavaScript software in this repository.

The software in this repository depends on the MongoDB container, so if it isn't running correctly, the application won't run correctly either.

There is no IPFS container: the IPFS node is embedded in this application. It is created at startup by the `helia-coord` library (see `src/adapters/ipfs/ipfs.js`), and its datastore is kept in the `../data/ipfsdata` volume. Nothing needs to be installed or administered separately.

## MongoDB

The MongoDB image is pinned to a specific patch release (`mongo:8.0.40` in `docker-compose.yml`) rather than a floating tag, because of a startup check described below. When you bump it, `docker-compose pull` before `docker-compose up -d`: `up -d` reuses whatever image is already on the host, so a stale image silently survives a compose-file change.

### The kernel 6.19 - 7.0.13 startup check

MongoDB releases from 8.0.21 onward refuse to start when they think the host kernel is in a range where a change to restartable sequences (rseq) broke TCMalloc, its memory allocator ([SERVER-121912](https://jira.mongodb.org/browse/SERVER-121912)). It looks like this in `docker logs mongo-file-service`:

```text
{"t":{...},"s":"F","c":"CONTROL","id":12257600,"ctx":"main","msg":"MongoDB cannot start: Linux kernel versions 6.19.0 through 7.0.13 have a known incompatibility with this version of MongoDB. See https://jira.mongodb.org/browse/SERVER-121912 for more information."}
```

With `restart: always`, this becomes an endless restart loop and the application container has no database to talk to.

The check happens before `mongod` reads its configuration or opens the data directory, so a failing start does not touch your data. It is not a data-corruption event.

The check runs only when TCMalloc's per-CPU caches are active, and it decides
whether the kernel is safe using this rule ([`src/mongo/db/startup_check_rseq.cpp`](https://github.com/mongodb/mongo/blob/r8.0.40/src/mongo/db/startup_check_rseq.cpp), verified identical in 8.0.37, 8.0.40, 8.3.18 and 9.0.8):

- `uname -r` does not start with `7.0` -> use it as-is.
- `uname -r` starts with `7.0` **and** `uname -v` contains `Ubuntu` -> read
  `/proc/version_signature` (format `Ubuntu {KERNEL} {UPSTREAM}`) and use the
  upstream field.
- anything else -> use `uname -r` literally, so `7.0.0-44-generic` reads as
  `7.0.0` and lands inside the blocked range.

Start with these three commands, because the fix differs by case:

```bash
uname -r
uname -v
cat /proc/version_signature 2>/dev/null || echo "no version_signature"
```

**Case 1 -- Ubuntu kernel, stale image (the common one).** Ubuntu keeps the
release string at `X.Y.0`, so every 7.0 kernel reports `7.0.0-...`; 8.0.37 and
later read the real upstream version from `/proc/version_signature` instead
(SERVER-131779). If your `uname -v` contains `Ubuntu` and the last field above is
7.0.14 or later, your kernel is fine and the only problem is that
`docker-compose up -d` never re-pulls a tag the host already has:

```bash
docker-compose pull mongo-file-service
docker-compose up -d --force-recreate mongo-file-service
```

**Case 2 -- a 7.0 kernel that is not recognised as Ubuntu (Pop!_OS, a hand-built
kernel, some Debian derivatives).** `uname -v` will not contain the word
`Ubuntu`, so no MongoDB release can read the real upstream version: 8.0.40,
8.3.x and 9.0.x all misjudge it. There is no image tag to move to. Tell the
image to leave rseq to glibc instead -- TCMalloc then falls back to per-thread
caches and the check no longer applies:

```yaml
services:
  mongo-file-service:
    environment:
      GLIBC_TUNABLES: glibc.pthread.rseq=1
```

```bash
docker-compose up -d --force-recreate mongo-file-service
docker-compose exec mongo-file-service \
  mongosh --quiet --eval 'db.serverStatus().tcmalloc.usingPerCPUCaches'
```

Expect `mongod startup complete` in the logs and `false` from `mongosh`. You
give up TCMalloc's per-CPU caches -- the allocator behaves as it did before
kernel 6.19 existed -- which is the safe direction for this service, but it is
a workaround, not a repair: if `uname -r` reports a kernel whose *real* upstream
version is in 6.19.0-7.0.13, update the kernel.

**Case 3 -- genuinely unfixed kernel.** Ubuntu 7.0 with a
`/proc/version_signature` upstream field of 7.0.13 or lower (or 7.1+ with the
rseq bug). Update the host kernel. `GLIBC_TUNABLES=glibc.pthread.rseq=1` will
start MongoDB here too, but MongoDB classifies that kernel range as unsafe
rather than merely unlucky, so fix the kernel and use the variable only to get
a node back up in the meantime.

## IPFS

The embedded node's ports are set with environment variables in the `start-production.sh` shell script. By default the container uses the following ports:

- 4001 for TCP connections, exposed publicly. Set with `IPFS_TCP_PORT`.
- 4003 for WebSocket connections, exposed publicly. Set with `IPFS_WS_PORT`.
- 4005 for WebRTC connections, exposed publicly. Set with `IPFS_WEB_RTC_PORT`, and disabled unless `USE_WEB_RTC` is also set.

If you already have an IPFS node running on the computer, you will need to change these ports to avoid a conflict. Update the `IPFS_*` environment variables in the `start-production.sh` shell script, and the matching entries under `ports:` for the application service in `docker-compose.yml`. Then rebuild and restart the containers:

- `docker-compose build`
- `docker-compose up -d`

Note that the port changes also need to be announced to other peers if this node has a publicly accessible IP address; see the `CONNECT_PREF` setting in `start-production.sh`.

For PS010 Phase-1 BCH pin payments, uncomment and set `PAYOUT_ADDRESS` and `SATS_PER_MB` at the top of `start-production.sh` — without them the service refuses to serve `GET /ipfs/payment-address` (fails closed). `STARTUP_PEERS` can be used to dial companion nodes on a private network (for example an `ipfs-file-stager` instance).

> **Important:** `npm start` must remain the **last** statement in `start-production.sh`. The server blocks at that line until shutdown, so any environment variables exported below it are ignored.
