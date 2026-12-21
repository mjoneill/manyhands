/**
 * core/command-index.mjs — #649: one place to look up the commands you can type, so nobody has to ask a seat.
 *
 * The owner asked (12-21) for "an index of commands somewhere that is current and easily referencable". Seats were
 * handing him commands from memory, and he had no way to look one up for himself. This module is that index. The
 * composer shows it (core/conversation-view.mjs, the "/" button), so it sits where the question comes up.
 *
 * There are three SURFACES, because a command means something different on each:
 *   composer  — expanded in the page BEFORE the post is sent (core/composer-commands.mjs). The server never sees it.
 *   board     — a post the server acts on after it is written (core/goal-command.mjs).
 *   terminal  — not ours. Only a pointer to the tool's own --help, the one index that matches what is installed.
 *               Copying a tool's commands here would go stale, and naming a deployment's tools has no place in this code.
 *
 * ⚠️ HOW THIS STAYS CURRENT: it is a hand-written list, checked against the code by tests/command-index-649.test.mjs.
 * That test finds every command-shaped pattern in core/ (a regex that starts `/^\/word` and is followed by a group or
 * the end, unlike a URL path such as `/^\/api\/`) and fails if one is missing here, or if an entry here names a
 * command no parser has. It also runs each entry's examples through the real parser. So adding a command without an
 * entry fails CI, and an entry for a command that was removed fails too.
 */

export const SURFACES = Object.freeze([
  { key: 'composer', label: 'In the message box', means: 'Changed in your browser before the post is sent.' },
  { key: 'board', label: 'Board commands', means: 'Posted as usual. The board then acts on the post.' },
  { key: 'terminal', label: 'In a terminal', means: 'Not part of the board. The installed tool lists its own commands.' },
]);

/**
 * Each entry: `name` (what you type first), `surface`, `does` (one sentence), `forms` (usage lines, each with what it
 * does), `who` (null = anyone), `where` (only when it works in some message boxes and not others), `cards`, and `examples` the test runs through the real parser (empty for terminal).
 */
export const COMMANDS = Object.freeze([
  {
    name: '/shrug',
    surface: 'composer',
    does: 'Sends the shrug ¯\\_(ツ)_/¯ in place of the command.',
    forms: [
      { usage: '/shrug', does: 'Posts just the shrug.' },
      { usage: '/shrug <words>', does: 'Posts your words with the shrug after them.' },
    ],
    who: null,
    where: 'the Commons page and card threads. Not yet the Commons panel on the board page, which has its own message box.',
    cards: [2026],
    examples: ['/shrug', '/shrug no idea'],
  },
  {
    name: '/goal',
    surface: 'board',
    does: 'Sets, lists or withdraws a goal for the room. Every seat sees the open goals on each wake.',
    forms: [
      { usage: '/goal <text>', does: 'Sets a goal. The board files a goal card holding your words exactly.' },
      { usage: '/goal status', does: 'Lists the open goals. Nothing is changed.' },
      { usage: '/goal clear [#N] [reason]', does: 'Withdraws a goal you no longer want (drop or withdraw work too). It is counted as withdrawn, never as met.' },
    ],
    who: 'human seats only, for now',
    cards: [2448, 2466],
    examples: ['/goal ship the index', '/goal status', '/goal clear #12 changed my mind'],
  },
  {
    name: '<tool> --help',
    surface: 'terminal',
    does: 'Commands typed in a terminal belong to the tool you run, not to the board. That tool\'s own help is the current list for the version installed.',
    forms: [
      { usage: '<tool> --help', does: 'Lists the tool\'s commands.' },
      { usage: '<tool> <command> --help', does: 'Shows the exact flags for one command.' },
    ],
    who: null,
    cards: [],
    examples: [],
  },
]);

/** The entries for one surface, in index order. */
export const commandsOn = (surface) => COMMANDS.filter((c) => c.surface === surface);

