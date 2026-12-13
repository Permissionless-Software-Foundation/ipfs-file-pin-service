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

Two separate things cause it:

1. **A stale image.** Ubuntu keeps the kernel release string at `X.Y.0`, so every 7.0 kernel reports `uname -r` as `7.0.0-...` and looks like it is inside the blocked range regardless of what it contains. MongoDB 8.0.37 and later (tracked as SERVER-131779) read the real upstream version from the last field of `/proc/version_signature` instead. `mongo:8.0` has been 8.0.40 since late 2026, so simply pulling a fresh image fixes it on Ubuntu 26.04 / Pop!_OS 26.04:

   ```bash
   docker-compose pull mongo-file-service
   docker-compose up -d --force-recreate mongo-file-service
   ```

   Check what you are actually running with `docker image inspect mongo:8.0 --format '{{index .Config.Labels "version"}}'` or `docker run --rm mongo:8.0 mongod --version`.

2. **A genuinely unfixed kernel.** Confirm with `cat /proc/version_signature`. If the last field is 7.0.14 or later (or the kernel is 7.1+), the kernel is fixed and option 1 is all you need. Otherwise update the host kernel. If you cannot, the image can be told to leave rseq to glibc, which makes TCMalloc fall back to per-thread caches and passes the check on any kernel:

   ```yaml
   services:
     mongo-file-service:
       environment:
         GLIBC_TUNABLES: glibc.pthread.rseq=1
   ```

   This turns off TCMalloc's per-CPU caches (`db.serverStatus().tcmalloc.usingPerCPUCaches` goes from `true` to `false`), so treat it as a workaround and measure before using it in production. Fix the kernel if you can — MongoDB marks the affected kernel range as unsafe, not just unlucky.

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
