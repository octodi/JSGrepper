# JS Grepper

An open-source pipeline for capturing and analysing the JavaScript a web application ships to the browser. Browse a site through Burp Suite and, seconds later, VS Code lists the API routes, secrets, GraphQL documents, crypto material and DOM sinks pulled out of every script that loaded — each one clickable straight to the line it came from.

Three cooperating components:

1. **JS Saver** — a Burp Suite extension that intercepts JavaScript responses and streams them to the server.
2. **Analysis Server** — a Node.js service that beautifies, stores and analyses every script, and keeps the results in a per-project SQLite database.
3. **JS Grepper** — a VS Code extension that browses the captured code and the findings.

---

## How it works

```mermaid
graph LR
    A[Browser] -->|proxied| B(Burp: JS Saver)
    B -->|raw JS over HTTP| C{{Analysis Server}}
    C -->|beautified sources| D[(Capture folder)]
    C -->|findings| E[(Project database)]
    C -->|REST + SSE| F(VS Code: JS Grepper)
    D --> F
```

Burp sends the **raw** response body. The server owns beautification and is the single writer of the canonical file, so the line and column numbers attached to every finding address exactly the file VS Code opens — a minified one-line bundle becomes navigable source with working jump-to-location.

Scripts are deduplicated by a hash of their content rather than by URL, so cache-busted filenames do not produce duplicates, and one bundle shared across several hosts is analysed once.

---

## What it finds

The analysis engine parses each script with Babel, walks it once to collect string literals, calls, member accesses and object literals, then runs a set of extractors over those buckets.

Matching against string *literals* rather than raw file text is what makes it usable: the same patterns run over a minified bundle's bytes drown in identifier noise.

| Category | Examples |
|---|---|
| `secret` | AWS, GCP, GitHub, Slack, Stripe, SendGrid, Twilio, npm keys; verified JWTs; credential-shaped names bound to high-entropy values |
| `crypto` | RSA/EC/OpenSSH private keys, certificates, CSRs, PGP blocks |
| `api-route` | API paths, versioned routes (`/rest/v1/...`), GraphQL endpoints |
| `graphql` | Named and anonymous queries, mutations, subscriptions, fragments |
| `call` | `fetch`, `axios`, `$.ajax`, `xhr.open`, WebSocket, EventSource, beacons; `eval`, `innerHTML`, `document.write` and other DOM sinks |
| `schema` | fetch/jQuery request-options objects, route tables, hardcoded `Authorization` headers |
| `client-behavior` | localStorage/sessionStorage keys, cookies, `postMessage` (including wildcard targets), message listeners |
| `framework` | AngularJS controllers, services, factories, directives, components |
| `path` | Absolute paths, query strings, and references to `.sql`, `.yaml`, `.env`, `.bak` and similar |

### String resolution

Minifiers split every interesting string apart, so extractors would otherwise see fragments. A bounded static resolver reassembles them before analysis:

```js
"/api/" + "v2" + "/users"              →  /api/v2/users
["", "rest", "v1", "admin"].join("/")  →  /rest/v1/admin
`${API_BASE}/v3/search?q=1`            →  /api/v3/search?q=1   (folds const bindings)
atob("aHR0cHM6Ly8...")                 →  https://...
```

Templates that cannot be fully resolved keep their placeholders — `` `/api/v2/users/${id}/roles` `` is still reported as a route.

### When things go wrong

A file that will not parse is not dropped. It falls back to a degraded text scan that still reports credentials and key material, and the script is marked accordingly in the UI.

---

## Build

**Prerequisites:** JDK 11+, Node.js 22.5+, Burp Suite, VS Code.

```bash
chmod +x build.sh && ./build.sh
```

This produces `JsSaver.jar`, `server/dist/`, and `vscode-extension/js-grepper-*.vsix`.

The server uses Node's built-in `node:sqlite`, so there is no native module to compile.

### Standalone binaries

To hand someone the server without asking them to install Node or npm:

```bash
cd server
npm run package          # all platforms  → server/build/bin/
npm run package:host     # just this machine
```

Produces self-contained executables for macOS (arm64/x64), Linux (x64/arm64) and Windows (x64) — around 65–90 MB each, since every one embeds a Node runtime. Cross-compilation works from any host; the first run downloads a base binary per platform.

`npm run bundle` alone produces `server/build/jsgrepper-server.cjs`, a single 1 MB file that runs on any Node ≥22.5 — useful if the target already has Node and you would rather not ship 65 MB.

The binaries take exactly the same arguments as `node server/dist/cli.js`:

```bash
./jsgrepper-server-linux-x64 -d engagement.jsg
./jsgrepper-server-linux-x64 scan --force
```

## Install and run

**1. Start the server** — either the binary above, or from source:

```bash
node server/dist/cli.js
```

| Flag | Default | Purpose |
|---|---|---|
| `-p, --port` | `7788` | Port to listen on |
| `-d, --db` | `default.jsg` | Project database — use one per engagement |
| `-t, --threads` | half the cores | Concurrent analysis workers |
| `-w, --workspace` | `~/js-grepper` | Where beautified sources are written |

It binds to loopback only, refuses requests carrying a browser `Origin`, and rejects non-loopback `Host` headers, so a page in your browser cannot reach the corpus it holds.

### Analysing JavaScript already on disk

`scan` walks a directory instead of waiting for Burp, then exits:

```bash
node server/dist/cli.js scan                 # the capture folder, ~/js-grepper
node server/dist/cli.js scan ./some-app      # any directory of JavaScript
node server/dist/cli.js scan --force         # re-analyse everything already stored
```

Use `--force` after changing the extractors — scripts are deduplicated by content hash, so an unforced re-scan correctly does nothing.

Files the server wrote are already beautified and are analysed **in place**, so scanning the capture folder neither reformats nor duplicates it. Files that are actually minified get a readable copy written under `<workspace>/_normalized/` first, because line numbers on a single-line bundle are useless. Results group by the first directory below the scan root, which for the capture folder is the page host. `node_modules`, build output and dot-directories are skipped; symlinks are not followed.

**2. Load the Burp extension.** `Extensions → Installed → Add → Java`, select `JsSaver.jar`. In the **JS Saver** tab, enable **Enable** and **Send to Server**; the indicator next to the URL turns green when it reaches the server.

**3. Install the VS Code extension.** Drag `vscode-extension/js-grepper-0.3.0.vsix` into VS Code. It connects automatically and shows an offline status bar item if the server is not running.

**4. Browse.** Scripts appear under **Captured Scripts** and findings under **Findings**, grouped host → category → type. Click any finding to jump to it. Use the toolbar to search or filter by severity.

The capture folder is mounted into your workspace, so plain search and AI extensions can read the whole corpus.

---

## Development

```bash
cd server
npm test          # 132 tests
npm run dev       # tsc --watch
```

The test suite covers each extractor against a planted fixture, asserts findings land on the correct line of the file the server *wrote* (the contract jump-to-location depends on), and keeps a real minified bundle near-silent as a false-positive regression.

Adding an extractor is one module in `server/src/analysis/extractors/` exporting `{ name, category, run(ctx) }`, plus one line in that directory's `index.ts`.

---

## Scope

This covers jswzl's analysis and results phases. Its pre-analysis phase (fetching and applying source maps, sandboxed discovery of webpack chunks, unpacking bundles into a file tree) and the interpreter-backed reference resolution in its optimization phase are not implemented; the pipeline stages are ordered so both can slot in ahead of collection.

## License

MIT.
