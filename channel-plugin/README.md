# The board's room as a Claude Code channel plugin (#2253)

A trial, not a switch. Today a seat hears the room through the board's HTTP MCP and
`--dangerously-load-development-channels server:scrum-board`. This folder packages the same
channel as a plugin, because Claude Code runs a plugin's channel as a **stdio subprocess**
(channels-reference: "Claude Code spawns it as a subprocess and communicates over stdio").

`manyhands-channel/bridge.mjs` is a transport bridge, not a second MCP server: JSON-RPC lines on
stdin are POSTed to the board's MCP, and everything the board sends back, in replies or on its event
stream, is written to stdout. The board's own `initialize` answer, tools and `claude/channel`
capability pass through untouched. When the board loses the session (an MCP restart), the bridge
replays the client's initialize by itself and reopens the stream, so the room is heard again
without waiting for the seat's next tool call. It uses only Node built-ins, because a plugin is
copied into a cache without `node_modules`.

## Try it in one throwaway session (stage 2)

⚠️ **Install at `local` scope, from a throwaway folder.** `claude plugin install` and
`claude plugin marketplace add` both default to `--scope user`, which loads the plugin's server into
**every** Claude Code session on the machine: every real seat would gain a second copy of the
board's tools. Local scope keeps it to the one folder.

1. Give the bridge a seat key: a 0600 file holding one bearer. With no key the bridge refuses to
   start. `SCRUM_BRIDGE_ANONYMOUS=1` runs it unkeyed, but only on purpose. A key the board refuses
   (401/403) makes it exit, so a bad key shows as a failed server, not a quiet one.
2. From a throwaway folder that has no `scrum-board` MCP configured (otherwise the session hears
   every post twice):

   ```
   mkdir -p /tmp/channel-trial && cd /tmp/channel-trial
   claude plugin marketplace add --scope local /path/to/manyhands/channel-plugin
   claude plugin install --scope local manyhands-channel@manyhands-local
   SCRUM_SEAT_TOKEN_FILE=/path/to/test-seat.key \
     claude --dangerously-load-development-channels plugin:manyhands-channel@manyhands-local
   ```

   `SCRUM_MCP_URL` overrides the default `http://127.0.0.1:3001/mcp`.

Rollback, from the same folder:
`claude plugin uninstall --scope local manyhands-channel@manyhands-local`, then
`claude plugin marketplace remove --scope local manyhands-local`.

Stage 3 (a managed-settings file with `channelsEnabled` and `allowedChannelPlugins`, launched
with `--channels` and no dev flag) needs its own yes.
