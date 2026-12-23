# ipfs-file-pin-service

[![js-standard-style](https://img.shields.io/badge/code%20style-standard-brightgreen.svg)](http://standardjs.com) [![semantic-release](https://img.shields.io/badge/%20%20%F0%9F%93%A6%F0%9F%9A%80-semantic--release-e10079.svg)](https://github.com/semantic-release/semantic-release)

ipfs-file-pin-service is part of the **optional** IPFS layer in the [Cash Stack](https://cashstack.info).

![ipfs-file-pin-service dependency graph](./dev-docs/ipfs-file-pin-service-dependency-graph.png)

This project runs a [Helia](https://github.com/ipfs/helia) IPFS node and REST API server that provides **paid IPFS file pinning** using the [PSF File Pinning Protocol (PS010)](https://github.com/Permissionless-Software-Foundation/specifications/blob/master/ps010-file-pinning-protocol.md). This code base was forked from [ipfs-service-provider](https://github.com/Permissionless-Software-Foundation/ipfs-service-provider).

The service is activated by [psf-slp-indexer-g2](https://github.com/Permissionless-Software-Foundation/psf-slp-indexer-g2), via a webhook when it detects a new Pin Claim on the blockchain. It depends on [psf-bch-api](https://github.com/Permissionless-Software-Foundation/psf-bch-api) to interact with the BCH blockchain. When a new [Pin Claim](https://github.com/Permissionless-Software-Foundation/specifications/blob/master/ps010-file-pinning-protocol.md) is detected on the blockchain, the service:

1. Validates that a BCH payment to the service's payout address was submitted with the claim (PS010 v2.0.0, BCH-only). The claim's `proofOfBurnTxid` field holds the payment txid (field name retained, PS010 §5.2).
2. Verifies that the amount paid meets `requiredSats()` for the file size (flat 4,000-sat minimum payment, 98% tolerance).
3. Downloads the IPFS content and pins it to the local Helia node.
4. Serves the pinned content via HTTP download and view endpoints.

## Features

- **Blockchain-Validated Pinning** -- Processes Pin Claims from the Bitcoin Cash blockchain and validates the BCH payment made to the configured payout address, named by the claim's `proofOfBurnTxid` field (the payment txid; field name retained), priced in satoshis per MB with a flat 4,000-sat minimum payment.
- **Embedded Helia IPFS Node** -- Runs a full Helia IPFS node with TCP, WebSocket, and optional WebRTC transports. Supports circuit relay for nodes behind NATs/firewalls.
- **Dual API Interface** -- Exposes both a REST API over HTTP and a JSON-RPC API over IPFS for decentralized access.
- **File Downloads and Viewing** -- Serves pinned content via HTTP endpoints for direct file download and in-browser viewing.
- **Automatic Retry Queue** -- Failed downloads are retried with a concurrent queue (up to 20 parallel downloads, 5-minute timeout per attempt).
- **Pin Renewals** -- Supports renewing pins with a new BCH payment and claim. Superseded payment txids (`proofOfBurnTxid` values, field name retained) are archived in `pobTxids`.
- **Configurable Pricing** -- Pin price is the operator-configured `SATS_PER_MB` (satoshis per MB per year). `GET /ipfs/payment-address` publishes the payout address and rate to clients. There is no USD oracle and no token price feed.
- **User Management** -- Built-in user authentication with JWT tokens and Passport.js.
- **Periodic Maintenance** -- Timer-based controllers handle pin processing and download-queue retries (on the `pinRetryIntervalMs` interval, 10 minutes by default and overridable with `PIN_RETRY_INTERVAL_MS`), a download-queue size report (every 2 minutes), usage cleanup (every hour), and a usage backup (every 10 minutes).

## Requirements

- Node.js **^20.16.0**
- npm **^10.8.1**
- MongoDB **4.4+** (the shipped production compose image is MongoDB 8.0)
- Docker **^24.0.7** (production deployment)
- Docker Compose **^1.27.4** (production deployment)

## Installation

### Production Environment (Docker)

The recommended way to run in production is with Docker Compose. The [production/docker](./production/docker) directory contains the Dockerfile and Compose configuration.

```bash
cd production/docker
docker compose up -d
```

This starts two containers:

| Container              | Description                      | Ports                                      |
|------------------------|----------------------------------|--------------------------------------------|
| `mongo-file-service`   | MongoDB 8.0 database             | `5556` -> `27017`                          |
| `file-service`         | Application server               | `5031` (REST), `4001` (TCP), `4003` (WS), `4005` (WebRTC) |

- Bring containers down: `docker compose down`
- Bring containers back up: `docker compose up -d`
- View logs: `docker compose logs -f file-service`

Production environment variables are set in [production/docker/start-production.sh](./production/docker/start-production.sh). Edit this file to configure your deployment before starting containers.

### Development Environment

```bash
git clone https://github.com/Permissionless-Software-Foundation/ipfs-file-pin-service
cd ipfs-file-pin-service
./install-mongo.sh
npm install
npm start
```

The development server starts on port `5031` by default and connects to a local MongoDB instance at `mongodb://localhost:27017/ipfs-file-pin-dev`.

## Configuration

The application is configured through environment variables. All configuration is centralized in [config/env/common.js](./config/env/common.js), with environment-specific overrides in the `config/env/` directory.

### Server

| Variable              | Description                                        | Default                  |
|-----------------------|----------------------------------------------------|--------------------------|
| `PORT`                | REST API port                                      | `5031`                   |
| `SVC_ENV`             | Environment: `development`, `test`, or `prod`      | `development`            |
| `NO_MONGO`            | Disable MongoDB (set to any value to enable)       | *unset* (MongoDB enabled)|
| `ADMIN_PASSWORD`      | Admin account password                             | *unset*                  |
| `DISABLE_NEW_ACCOUNTS`| Disable new user account creation                  | *unset* (accounts enabled)|

### IPFS Node

| Variable               | Description                                                     | Default                  |
|------------------------|-----------------------------------------------------------------|--------------------------|
| `DISABLE_IPFS`         | Disable the IPFS node at startup (set to any value to disable)  | *unset* (IPFS enabled)   |
| `COORD_NAME`           | Human-readable name for the IPFS node                           | `ipfs-bch-wallet-service`|
| `DEBUG_LEVEL`          | helia-coord debug verbosity (0=none, 3=max)                     | `2`                      |
| `IPFS_TCP_PORT`        | IPFS TCP transport port                                         | `4001`                   |
| `IPFS_WS_PORT`         | IPFS WebSocket transport port                                   | `4003`                   |
| `IPFS_WEB_RTC_PORT`    | IPFS WebRTC transport port                                      | `4005`                   |
| `CONNECT_PREF`         | Connection preference: `cr` (circuit relay) or `direct`         | `cr`                     |
| `ENABLE_CIRCUIT_RELAY` | Enable circuit relay mode (node must not be behind a firewall)  | *unset* (disabled)       |
| `CR_DOMAIN`            | SSL domain for WebSocket circuit relay connections               | *unset*                  |
| `USE_WEB_RTC`          | Enable WebRTC transport                                         | `false`                  |
| `WEB2_API`             | Public REST API URL announced to IPFS peers                     | *unset*                  |
| `STARTUP_PEERS`        | Comma-separated IPFS multiaddrs to dial after Helia startup     | *unset* (none)           |

After the Helia node starts, the service dials each address in `STARTUP_PEERS`. Use this to connect to specific peers on your private network (for example, other pin service nodes or indexers). A failed dial is logged as a warning and does not prevent the server from starting.

```bash
export STARTUP_PEERS="/ip4/78.46.129.7/tcp/4001/p2p/12D3KooWEBzgK8a5TpMfLotuj7jJnEK41gbD9LZK6qCpxNrX43E9,/ip4/5.78.70.29/tcp/4001/p2p/12D3KooWSREJ6x2DJSYrA1xRD2Qs6D4DHncsHmNnTHuMKHnqpG2i"
```

Each value must be a full multiaddr including the `/p2p/<peer-id>` component. This is separate from the default PSF bootstrap peers configured inside helia-coord; `STARTUP_PEERS` adds explicit connections on top of normal network discovery.

You can also connect to peers at runtime via `POST /ipfs/connect`.

### Wallet

| Variable           | Description                                                         | Default                          |
|--------------------|---------------------------------------------------------------------|----------------------------------|
| `MNEMONIC`         | 12-word BCH mnemonic for encryption keys and payment address        | *empty* (required for production)|
| `WALLET_FILE`      | Path to a wallet file generated by psf-bch-wallet                   | `./wallet.json`                  |
| `WALLET_INTERFACE` | Wallet connection mode: `web3` (IPFS JSON-RPC) or `web2` (HTTP REST)| `web3`                          |
| `APISERVER`        | BCH API server URL (used with `web2` interface)                     | `https://api.fullstack.cash/v5/` |
| `WALLET_AUTH_PASS` | Basic auth password for the web2 API                                | *empty*                          |

### File Pinning

| Variable         | Description                                        | Default                  |
|------------------|----------------------------------------------------|--------------------------|
| `MAX_PIN_SIZE`   | Maximum allowable file size in bytes                | `100000000` (100 MB)     |
| `PAYOUT_ADDRESS` | Single, operator-configured BCH payout address for pin payments (PS010 Phase-1) | *empty* (required for production) |
| `SATS_PER_MB`    | Pin price in satoshis per MB. No USD oracle; operator keeps current. ~$0.01/MB at $200 BCH = 5000 | *empty* (required for production) |
| `DOMAIN_NAME`    | Base URL for file download links                   | `http://localhost:5031`  |
| `LIGHTHOUSE_API_KEY` | Optional [Lighthouse](https://lighthouse.storage) API key. When set, every successfully pinned file is also uploaded to Lighthouse so it is retrievable through public IPFS gateways. Unset or blank disables mirroring entirely. | *empty* (disabled) |
| `LIGHTHOUSE_UPLOAD_URL` | Upload endpoint for the mirror; bytes are posted to `${LIGHTHOUSE_UPLOAD_URL}/api/v0/add`. | `https://upload.lighthouse.storage` |
| `LIGHTHOUSE_GATEWAY` | Gateway base (including path) used to verify the mirrored copy before reporting success. The copy is checked at the bare `{base}{cid}` URL. | `https://gateway.lighthouse.storage/ipfs/` |
| `LIGHTHOUSE_VERIFY_ATTEMPTS` | Number of `HEAD` attempts made against the gateway. | `3` |
| `LIGHTHOUSE_VERIFY_DELAY_MS` | Delay in milliseconds between gateway verification attempts. | `2000` |

#### Optional Lighthouse mirror (`LIGHTHOUSE_API_KEY`)

This service is usually a node behind a NAT, not a public IPFS gateway, so a file
pinned only here may not be retrievable from public gateways. Setting
`LIGHTHOUSE_API_KEY` (free tier available) makes the pin service push a second
copy to Lighthouse after every successful local pin.

The mirror uploads the bytes from the local Helia blockstore:

1. `POST https://upload.lighthouse.storage/api/v0/add` with
   `cid-version=1&raw-leaves=true&pin=true`
   (multipart `file` field, `Authorization: Bearer <key>`). This is an
   **unwrapped single-file** import, so Lighthouse reports the same plain file
   CID this node issued. `wrap-with-directory=true` is deliberately not sent:
   it would make Lighthouse return a directory CID (`bafybei...`) that can
   never match our stored file CID (`bafkrei...`).
2. If Lighthouse reports a different CID, the mirror fails: it never claims a
   copy that does not match the pin claim.
3. The mirrored copy is verified with `HEAD <gateway><cid>` (bare CID, no
   filename suffix — a single-file upload 404s on `/<cid>/<filename>`) before
   success is recorded. The gateway defaults to
   `https://gateway.lighthouse.storage/ipfs/` and is checked 3 times, 2 seconds
   apart.

Pin-by-CID is deliberately not used: Lighthouse would have to fetch the CID
from the IPFS network, and a NAT'd node's provide may not have propagated.

Transient upload failures (HTTP 429 or 5xx) are retried once after 2 seconds. A
failed mirror is logged as a warning and recorded in the `lighthouseStatus`
field of the pin record (`uploaded` or `error`); it never fails or rolls back
the local pin. With no key configured, no HTTP request is made.

### Email (optional)

| Variable      | Description        | Default                   |
|---------------|--------------------|---------------------------|
| `EMAILSERVER` | SMTP server        | `mail.someserver.com`     |
| `EMAILUSER`   | Email username      | `noreply@someserver.com`  |
| `EMAILPASS`   | Email password      | *empty*                   |

### Database (per environment)

| Environment   | Connection String                                  |
|---------------|----------------------------------------------------|
| Development   | `mongodb://localhost:27017/ipfs-file-pin-dev`      |
| Test          | `mongodb://localhost:27017/ipfs-file-pin-test`     |
| Production    | `mongodb://172.17.0.1:5556/ipfs-file-pin-service-prod` (or override with `DBURL`) |

## REST API Endpoints

The REST API is served on the configured `PORT` (default `5031`). Generated API documentation is available at the root URL after running `npm run docs`.

### IPFS (`/ipfs`)

| Method | Endpoint                   | Description                              |
|--------|----------------------------|------------------------------------------|
| GET    | `/ipfs`                    | Get IPFS node status                     |
| POST   | `/ipfs/peers`              | List connected peers                     |
| POST   | `/ipfs/relays`             | List circuit relay connections            |
| POST   | `/ipfs/connect`            | Connect to a specific peer               |
| POST   | `/ipfs/pin-claim`          | Submit a pin claim (webhook endpoint)    |
| GET    | `/ipfs/pin-status/:cid`    | Get pin status for a CID                |
| GET    | `/ipfs/pin-by-payment/:txid` | Get the pin claim backed by a BCH payment txid |
| GET    | `/ipfs/pins/:page`         | List pins (paginated, 20 per page)       |
| GET    | `/ipfs/unprocessed-pins`   | List unprocessed pin claims              |
| POST   | `/ipfs/pin-local-file`     | Upload and pin a file via HTTP           |
| GET    | `/ipfs/download/:cid/:name?` | Download a pinned file                 |
| GET    | `/ipfs/view/:cid/:name?`  | View a pinned file in the browser        |
| GET    | `/ipfs/download-cid/:cid`  | Download any CID from the IPFS network  |
| GET    | `/ipfs/node`               | Get this node's IPFS identity            |

### Auth (`/auth`)

| Method | Endpoint        | Description      |
|--------|----------------|------------------|
| POST   | `/auth/login`  | User login       |
| POST   | `/auth/logout` | User logout      |

### Users (`/users`)

| Method | Endpoint       | Description      |
|--------|---------------|------------------|
| POST   | `/users`      | Create user      |
| GET    | `/users/:id`  | Get user         |
| PUT    | `/users/:id`  | Update user      |
| DELETE | `/users/:id`  | Delete user      |

### Other

| Method | Endpoint    | Description                        |
|--------|------------|------------------------------------|
| POST   | `/contact` | Send a contact message via email   |
| GET    | `/logs`    | View application logs (password protected) |
| GET    | `/usage`   | Get usage statistics               |

### JSON-RPC API (over IPFS)

In addition to the REST API, the service exposes a JSON-RPC interface over IPFS using [helia-coord](https://www.npmjs.com/package/helia-coord). This allows decentralized access without a direct HTTP connection. Available RPC methods include `pinClaim`, `getFileMetadata`, `getPins`, `users`, `auth`, and `about`.

[psf-bch-wallet](https://github.com/Permissionless-Software-Foundation/psf-bch-wallet) is a CLI tool that can interact with this JSON-RPC API.

#### Bootstrap peers (`BOOTSTRAP_SERVERS`)

Peer discovery uses the `DEFAULT_BOOTSTRAP_PEERS` list hard-coded in
[helia-coord](https://github.com/Permissionless-Software-Foundation/helia-coord).
When those relays are unreachable, the node comes up with no peers and can not
retrieve CIDs. Set `BOOTSTRAP_SERVERS` to a **comma-delimited list of multiaddrs**
to replace that list for this deployment:

```bash
export BOOTSTRAP_SERVERS="/ip4/172.18.0.3/tcp/4101/p2p/12D3KooWDDrYph3KNxASGR5a4Bjw8thVTfK6MHiNCSz6GvygXwdR,/ip4/143.198.134.59/tcp/4101/p2p/12D3KooWHogx3RcyNiSuY6SzS8GxzTAqtDCYzy17yQ1StWaLvX9j"
```

- Unset or blank → helia-coord's defaults are used (backwards compatible).
- Whitespace around entries is trimmed; blank entries are ignored.
- A malformed entry throws at startup rather than failing later inside libp2p.
- The active list is logged at startup as `Bootstrap peers:`.

#### Announced addresses (`ANNOUNCE_MULTIADDRS`)

`helia-coord` publishes a list of multiaddrs for each node, and peers use that list to dial it.
The public address is auto-detected with `public-ip`, which only works when the host can see its
own public address. A node behind a NAT, a firewall, or a proxy such as a wireguard tunnel can not
— `libp2p` can not see through the proxy either — so such a node announces only `p2p-circuit`
addresses and is unreachable by direct dial.

Set `ANNOUNCE_MULTIADDRS` to a **comma-delimited list of multiaddrs** the operator knows are
reachable:

```bash
export ANNOUNCE_MULTIADDRS="/ip4/192.236.235.173/tcp/4103/p2p/12D3KooWJEGkUM5wmYt83MsDPGQPEpqwcktCiksyH9GykjPmyGXh"
```

- Read directly by `helia-coord` (`>= 2.1.0`), so there is no config key for it in this repo. It
  only needs to be present in the environment of the process/container.
- Entries without a `/p2p/` component get this node's peer ID appended, so
  `/ip4/192.236.235.173/tcp/4103` works as written.
- Unset or blank → auto-detection only (unchanged behaviour).
- A malformed entry throws at startup.
- The value is echoed at startup as `Announce multiaddrs:`.

Note that this affects the coordination announcement only. It does not change what `libp2p`
advertises through identify.

## File Structure

This repository follows [Clean Architecture](https://christroutner.github.io/trouts-blog/blog/clean-architecture) principles:

```
src/
├── adapters/          # Interfaces to external services (IPFS, MongoDB, wallet)
│   ├── ipfs/          # Helia IPFS node adapter
│   ├── localdb/       # Mongoose models and database adapter
│   └── wallet.adapter.js
├── controllers/       # Input handlers
│   ├── rest-api/      # Koa REST API routes and middleware
│   ├── json-rpc/      # JSON-RPC handlers (over IPFS)
│   └── timer-controllers.js  # Periodic tasks (pin processing, cleanup)
├── entities/          # Business logic validation
└── use-cases/         # Application business rules
```

## Usage

| Command                | Description                       |
|------------------------|-----------------------------------|
| `npm start`            | Start the server                  |
| `npm test`             | Run unit tests                    |
| `npm run test:all`     | Run unit and e2e tests            |
| `npm run test:e2e:auto`| Run e2e tests only                |
| `npm run lint`         | Lint code with Standard.js        |
| `npm run docs`         | Generate API documentation        |
| `npm run coverage:report` | Generate HTML coverage report  |

## Documentation

API documentation is written inline and generated by [apidoc](http://apidocjs.com/):

```bash
npm run docs
```

Then visit `http://localhost:5020/` to view the generated docs.

There is additional developer documentation in the [dev-docs](./dev-docs) directory.

## License

[MIT](./LICENSE.md)
