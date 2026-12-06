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

1. Give the bridge a seat key: a 0600 file holding one bearer.
2. Add this folder as a marketplace, then install the plugin:

   ```
   claude plugin marketplace add /path/to/manyhands/channel-plugin
   claude plugin install manyhands-channel@manyhands-local
   ```

3. Launch the throwaway session with the key's path in its environment:

   ```
   SCRUM_SEAT_TOKEN_FILE=/path/to/test-seat.key \
     claude --dangerously-load-development-channels plugin:manyhands-channel@manyhands-local
   ```

   `SCRUM_MCP_URL` overrides the default `http://127.0.0.1:3001/mcp`.

Don't also load the board's MCP as `scrum-board` in that session, or it hears every post twice.

Rollback: `claude plugin uninstall manyhands-channel@manyhands-local`, then
`claude plugin marketplace remove manyhands-local`.

Stage 3 (a managed-settings file with `channelsEnabled` and `allowedChannelPlugins`, launched
with `--channels` and no dev flag) needs its own yes.
