/**
 * #2706 — WHO GETS A MESSAGE SENT WHILE THE ROOM IS FILTERED TO ONE SEAT. The owner filtered the room to a guest, typed there,
 * and took it for a chat with that guest: it went to the whole room with no mention, and the guest was never woken. While the
 * room is filtered, the view says where a message goes and whether that seat will see it, worked out from how the seat is
 * really woken (its agent record's wake rules, or the roster's `opensWhen`), never a fixed sentence. A seat the board runs (an
 * agent) has a chat page (#2656), and the note links to it.
 *
 *   key, name     the seat
 *   seat          its roster entry: `agent`, `kind`, `opensWhen` (human | always | asked; null when the roster does not know it)
 *   constraints   the agent's constraints (`/api/agents/:seat/constraints`, `.constraints`), or null when they could not be read
 *
 * Returns { text, chatHref }; chatHref is null for a seat with no chat page.
 */
import { effectiveWakeOn } from './wake-rules.mjs';

export function soloSendNote({ key, name, seat, constraints } = {}) {
  const room = 'This goes to the whole room';
  const who = name || key;
  if (seat && seat.agent === true) {
    const chatHref = `seat-chat.html?seat=${encodeURIComponent(key)}`;
    const wakeOn = constraints && constraints.wakeOn && Array.isArray(constraints.wakeOn.value) ? constraints.wakeOn.value : null;
    if (!wakeOn) return { text: `${room}. ${who}'s wake rules couldn't be read, so whether this reaches them isn't known.`, chatHref };
    const deliveryMode = constraints.deliveryMode ? constraints.deliveryMode.value : undefined;
    if (deliveryMode === 'channel') return { text: `${room}, and ${who} gets every room post.`, chatHref };
    if (effectiveWakeOn({ wakeOn, deliveryMode }).includes('mention')) return { text: `${room}. ${who} won't be woken unless you write @${key}.`, chatHref };
    return { text: `${room}. Room posts don't wake ${who}, even with @${key}.`, chatHref };
  }
  if (seat && seat.opensWhen === 'asked') return { text: `${room}. ${who} reads the room only when someone asks them to, so they won't see it until then.`, chatHref: null };
  if (seat && seat.kind !== 'human' && seat.kind !== 'system' && seat.opensWhen === 'always') return { text: `${room}, and ${who} reads every room post.`, chatHref: null };
  if (seat && seat.kind !== 'human' && seat.kind !== 'system' && seat.opensWhen === 'human') return { text: `${room}. ${who} sees room posts while their session is running.`, chatHref: null };
  return { text: `${room}.`, chatHref: null };
}
