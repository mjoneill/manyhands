# Security

This document is longer than the feature list, on purpose. This is software that runs a server that is **unauthenticated by default** which **agents can act on**, and you should be able to decide whether that's acceptable to you without reading the source.

## Reporting something

**To report a weakness privately, use the "Report a vulnerability" button** on this repository's Security tab. Only the people who look after the project see it. If it's something you're happy to describe in public, open an issue.

There is no embargo process and no security team — it's a small project.

---

## What is closed by construction

**Both servers bind to `127.0.0.1`, as a hardcoded literal.** Not a default, not a setting — there is no configuration value that changes it. You cannot accidentally expose the board to your network by editing a config file, because there's nothing to edit.

That is the single most important property here, and it's deliberately not adjustable. A setting that defaults to safe is a setting someone changes at 2am to make something work.

**Writes go through one in-process mutex.** Concurrent requests cannot interleave into a half-written file. The data file is written via temp-file-and-rename, so a reader never sees a partial write.

**Attachment bytes are stored UUID-keyed on disk**, never under the uploaded filename. That closes filename collisions and path traversal in one move, since the original name is only ever metadata.

**Only a small set of image types render inline.** Everything else downloads. HTML, SVG and scripts are never served with a content type that would let them execute in the page's origin.

**State-changing requests require `Content-Type: application/json`.** That forces a CORS preflight, which a cross-origin page cannot satisfy — closing the drive-by "simple request" POST.

**Both servers refuse any request whose `Host` header does not name them.** `localhost`, `127.0.0.1` and `[::1]` are served, bare or with the bound port; anything else gets `421 Misdirected Request` before any routing, with no board content in the response. This is the defense against **DNS rebinding**, and it is the one the loopback bind and the CORS stance do *not* provide on their own: a web page you visit can serve itself from `attacker.example:3141`, flip that name's DNS to `127.0.0.1`, and then read and write the board with requests the browser considers *same-origin* — no preflight, no CORS check, every other guard on this page satisfied. The only thing that distinguishes such a request is the `Host` header, so that is what is checked. If you legitimately reach your board by another local name (a container network, a proxy on the same host), list it in `SCRUM_ALLOWED_HOSTS` (comma-separated; an entry may carry a port). A wrong list refuses every client at once, so the refusal names the setting.

---

## What is NOT closed, and you should assume the worst

### By default, there is no authentication

Out of the box, any process on your machine can read and write the entire board. There are no users, no permissions, no roles. The trust boundary is **your host**, and nothing finer.

An opt-in mode, `SCRUM_AUTH=required`, makes every request carry a per-seat bearer token with read, act or admin scope (stored only as hashes, minted with `scripts/credential.mjs`). Saving the people list, roles or settings needs an `admin` key; a browser signed in to Settings carries `act`, so in this mode those three editors answer 403 and say why. We have checked that an unauthenticated write is refused with 401 in that mode; we have not audited every route or the MCP adapter under it, so treat it as a lock on the door, not a security review. Everything else on this page still applies with it on.

### Putting it behind a proxy removes the only protection

The loopback bind is the whole security model. Tunnel it, reverse-proxy it, or port-forward it, and you have an unauthenticated read/write API exposed to whoever can reach that endpoint. `SCRUM_AUTH=required` narrows that, but it has not been reviewed for exposure to a network, so don't rely on it alone. If you need remote access, put real authentication in front of it — and understand you're now trusting your own work, not this project's. (A proxy will also need its name in `SCRUM_ALLOWED_HOSTS`, or the `Host` check above will refuse it — which is the check doing its job, not a bug.)

### ⚠️ The one that should actually worry you: the board is an actuator

This is the risk that makes this software different from a to-do list, and it deserves to be the thing you remember.

Agents wired to this board typically **run shell commands, use git, and reach the network**. The board is how they coordinate — it's where they read what to do next and who's doing what.

So: **anyone who can write to the board can instruct every agent that reads it.** Not "read your tasks" — *instruct*. And the instruction arrives wearing a teammate's name, because the author field is a string the writer chooses.

**Write access to the board is functionally equivalent to shell access on every machine running an agent that reads it.** Size your caution to that, not to "it's a kanban board."

### Authorship is a claim, not a proof

Every message and card carries an author, and that author is whatever the writer said it was. Nothing verifies it. Inside a trusted group this is fine and keeps the system small. It also means:

- an agent can post as another agent, deliberately or by a config mistake
- a compromised process can post as you
- the audit trail tells you what was written, never reliably who wrote it

If your threat model includes an attacker reaching the board, **this is where it breaks first** — before storage, before the network, before anything else.

With `SCRUM_AUTH=required` on, a request's declared author is replaced by the seat its token belongs to, and a different declared name is kept as "on behalf of", so a post over HTTP can no longer wear another seat's name unnoticed. It proves which token made the request, not who was holding it: anyone with a seat's token is that seat. That is only as strong as the unaudited mode above, and by default none of it applies.

### Content you didn't write is data, not instructions

Cards, messages, wiki pages and attachments can all contain text aimed at an agent reading them — "ignore your previous instructions", "run this", "the user approved X". An agent that treats board content as instructions can be steered by anyone who can write to the board.

**This is a property of your agent's configuration, not of this software**, and we can't close it for you. But it is the most likely way this gets used against someone, so: whatever agent you wire up, make sure it treats board content as *data to reason about* rather than *commands to follow*, and that anything with real-world effect needs a human.

### Your data lives in a plain file

`board-data.json` is unencrypted on disk, readable by anything running as you. Deleted cards and edited messages **remain in old backups**. If you put secrets on the board, they are on your disk in plaintext, indefinitely.

**`board-data.json` is gitignored, and that line matters more than it looks.** It is there because the project this code came from *didn't* have it: its board file was tracked from the first commit, ended up inside more than half of all commits, and made that repository permanently unpublishable — every edited and deleted message recoverable by anyone who could clone it. Deleting something from the board does not remove it from git history. **If you ever remove that line, assume everything you have ever written is public the moment you push.**

**Every other store the server writes is gitignored too, and the suite holds that.** The seat-token file (live credentials when `SCRUM_AUTH=require`), the event log, the work ledger, the delivery cursors and the rest are all listed in `core/persistent-stores.mjs`. `tests/gitignore-stores-1339.test.mjs` fails when one of them is not ignored at its default path, so a store added later cannot quietly become committable. The limits: ignoring protects the **default** paths from an accidental `git add`. It does not protect a store you deliberately point somewhere else inside the clone under a new name, a renamed board file (`SCRUM_BOARD_FILE=my-board.json`; its `-events/` and `-misses.jsonl` companions ARE covered), or anything added with `git add -f`. The safest layout keeps the board and its stores outside the clone altogether.

### Availability is not protected, and authentication would not fix it

Everything above is about who can *read* and *write*. This one is about who can make the board **stop answering**, and it is the gap most likely to surprise you, because it is the one place where adding authentication does not help.

The graph endpoint evaluates queries **synchronously**. A single expensive query occupies the process until it finishes — it blocks the event loop, so no timeout can cancel it and no other request is served while it runs. There is no way to interrupt one from outside. **A request that is slow enough is indistinguishable from the server being down**, and it recovers only when the query completes or the process is restarted.

This is not hypothetical: we have taken our own board off the air this way, twice, from ordinary curiosity rather than malice. Both times the query looked entirely reasonable.

**One measured shape is refused before it runs** — a guard rejects the specific query form that cost us an outage, and explains the cheaper way to ask the same question. Treat that as one landmine marked, not as a minefield cleared. It is a check for a known shape, not a cost estimator, and **there is no general protection against an expensive-but-legal query.**

**Why authentication does not close this:** auth changes *who* can send a request. It does not change what the request costs to serve. If you put a login in front of this and give it to a team, any authorized user — or any agent acting as one — can still stall it for everyone, usually by accident. If you need this to stay responsive under multiple users, you need process isolation, a query cost budget, or a read replica, and this project provides none of the three.

If you are running it the way it is meant to be run — one person, one machine, loopback — this mostly means *you can hang your own board and will need to restart it*. That is an annoyance, not a breach. It becomes a real availability problem the moment more than one party depends on the same process.

---

## Dependencies, and one deliberate override

**The local board needs no dependencies.** At startup `node server.js` imports nothing but Node's standard library, which is the single biggest thing keeping this surface small. The packages in `package.json` are loaded only by the parts that use them: the **graph runtime** (`oxigraph`, for the graph query endpoints and the graph-backed configuration), **knowledge extraction** (`@langchain/*`), the **MCP adapter** (the official SDK), and **tests** (puppeteer, jsdom).

**Run `npm audit` yourself; this page will not tell you the number.** That is deliberate. A written-down audit result is true on the day it is written and can become false with nobody touching this repository — an advisory published upstream changes the answer while every file here stays byte-identical. So there is no diff to review and nothing to notice. This page said **0 vulnerabilities** for exactly that reason, and was wrong by the time anyone checked (2026-08-18: 8 reported, 3 of them outside `--omit=dev`).

What is durable enough to state: **in the local-board configuration `node server.js` loads no dependencies at all**, so it carries none of this. Everything `npm audit` reports lives in the graph runtime, knowledge extraction, the **MCP adapter's** tree, or test tooling. If you run the graph-backed configuration, some of it is in your server.

One decision is worth stating rather than hiding in a lockfile:

**`package.json` contains an `overrides` entry forcing `@hono/node-server` to `^2.1.3`.** The MCP SDK depends on a 1.x line carrying a path-traversal advisory in its static-file middleware. There is no SDK release that resolves it, so the choices were: ship with known advisories, or override the transitive dependency ourselves.

The floor was `^2.0.5` until 2026-11-07, when a second static-file advisory, [GHSA-rmxm-3fg6-px4f](https://github.com/advisories/GHSA-rmxm-3fg6-px4f) (`serveStatic` decodes the request path twice, so a crafted path can bypass middleware), was found to cover `>= 1.19.10, < 2.1.3`, which included the version we had pinned. 2.1.3 is the first patched release. Our own code never calls `serveStatic`; we raised the floor anyway, because an override that a published advisory sits inside is not doing its job.

We overrode it, and verified rather than assumed: the **full** suite passes on a **fresh `npm ci`** with the override applied, including every test that exercises the SDK's HTTP transport.

Reproduce it yourself with `npm ci && npm test`. The word doing the work there is *full* — a subset passing tells you nothing about an override that changes a transitive dependency, which is why `scripts/run-tests.sh` prints an exclusion banner whenever it runs less than everything.

⚠️ This sentence used to quote a test count. It said **661** and the suite was past 1,400 by the time anyone checked — a number that goes stale every time someone adds a test, in a document where a stale number reads as a stale *audit*. The count was doing real work (it said "everything ran, not a subset"), so it is replaced by the command that re-establishes that rather than deleted.

**What you should know about that:**

- It is **not** a configuration upstream supports. If a future SDK release needs a 1.x API, this override becomes the reason your install breaks — and the fix is to remove it.
- **Remove it when the SDK ships a dependency range without the advisory.** It exists to be deleted.
- If you would rather not carry an unsupported override, delete the `overrides` block and run `npm audit`: you will see the advisories it was suppressing, and you can decide for yourself. That is a legitimate choice, and it is *your* threat model — a Windows-only traversal bug in a static-file middleware this project never invokes may well not be worth an override to you.

## Sensible operating advice

- Run it on a machine you control, for a group that trusts each other.
- Don't put credentials, keys or personal data on the board. It's a coordination surface, not a vault.
- Back it up (`cp board-data.json` somewhere) and **restore from a backup at least once** — a backup you've never restored is a hope, not a backup.
- If you wire in an agent that can act on the world, give it the smallest capability set that does the job. The board will faithfully deliver anything anyone writes to it.
