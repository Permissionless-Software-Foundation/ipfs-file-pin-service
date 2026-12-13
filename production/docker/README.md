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

The check runs only when TCMalloc's per-CPU caches are active, and it judges the
kernel with this rule ([`src/mongo/db/startup_check_rseq.cpp`](https://github.com/mongodb/mongo/blob/r8.0.40/src/mongo/db/startup_check_rseq.cpp), verified identical in 8.0.37, 8.0.40, 8.3.18 and 9.0.8):

- `uname -r` does not start with `7.0` -> use it as-is.
- `uname -r` starts with `7.0` **and** `uname -v` contains `Ubuntu` -> read
  `/proc/version_signature` (format `Ubuntu {KERNEL} {UPSTREAM}`) and use the
  upstream field, because Ubuntu pins the release string at `X.Y.0`.
- anything else -> use `uname -r` as-is. The patch level is only truncated for
  kernels that keep the `X.Y.0` convention, so a `7.0.11-76070011-generic`
  reads as 7.0.11 and a `7.0.14-...` reads as 7.0.14.

Start with these three commands, because the fix depends on which of them you
are in:

```bash
uname -r
uname -v
cat /proc/version_signature 2>/dev/null || echo "no version_signature"
```

**Case 1 -- Ubuntu kernel, stale image (most common).** `uname -v` contains
`Ubuntu` and the last field above is 7.0.14 or later: your kernel is fine, and
the only problem is that `docker-compose up -d` never re-pulls a tag the host
already has. 8.0.37 and later read the real upstream version (SERVER-131779);
images before that do not.

```bash
docker-compose pull mongo-file-service
docker-compose up -d --force-recreate mongo-file-service
```

**Case 2 -- the version really is in 6.19.0-7.0.13, and `mongod` is right.**
Distributions that put the real patch level in `uname -r` (Debian, Pop!_OS,
upstream and many hand-built kernels) are read correctly, so `mongod` refusing
to start means the kernel genuinely is affected. Update the kernel to 7.0.14 or
later, or to 7.1+. With a `7.0.14-...` release string the check passes and no
compose change is needed.

Until the kernel update lands, MongoDB can be told to leave rseq to glibc.
TCMalloc then falls back to per-thread caches -- the behaviour it had before
kernel 6.19 existed, and the per-CPU caches are what the bug broke:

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

Expect `mongod startup complete` and `false`. Remove the variable once the host
kernel is 7.0.14+. MongoDB classifies the affected range as unsafe rather than
unlucky, so treat this as getting a node back up, not as the end state.

**Case 3 -- a fixed kernel read as `X.Y.0` (false positive).** A kernel that
keeps the Ubuntu `X.Y.0` convention without a parseable
`/proc/version_signature` -- the file is missing, or does not start with the
`Ubuntu` prefix (some derivatives and re-spins) -- is judged on `7.0.0` however recent
it really is. Every release from 8.0.37 through 9.x reads it the same way, so no
image tag helps; the `GLIBC_TUNABLES` setting above is the whole fix, and it
costs nothing but the per-CPU caches.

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
