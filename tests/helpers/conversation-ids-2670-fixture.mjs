export const AGENT = { seatKey: 'pip', name: 'pip', residency: 'resident', toolGrants: ['card_get', 'reaction_add'], deskCard: 9 };
const t = (m) => `2026-12-26T02:${String(m).padStart(2, '0')}:00.000Z`;
export const CHANNEL = { kind: 'channel', id: 'channel:x', messageIds: ['a1111111-0000-4000-8000-000000000001', 'a1111111-0000-4000-8000-000000000002'], createdAt: t(5),
  posts: [{ id: 'a1111111-0000-4000-8000-000000000001', author: 'ada', body: 'first delivered', createdAt: t(1) }, { id: 'a1111111-0000-4000-8000-000000000002', author: 'bea', body: 'second delivered', createdAt: t(2) }] };
export const MENTION = { kind: 'mention', id: 'a1111111-0000-4000-8000-000000000003', author: 'ada', body: '@pip a mention', createdAt: t(3) };
export const CHANGES = [
  { at: t(1), kind: 'conversation', op: 'create', id: 'a1111111-0000-4000-8000-000000000001', by: 'ada' },
  { at: t(2), kind: 'conversation', op: 'create', id: 'a1111111-0000-4000-8000-000000000002', by: 'bea' },
  { at: t(3), kind: 'conversation', op: 'create', id: 'b2222222-0000-4000-8000-000000000009', by: 'pip' },
  { at: t(4), kind: 'card', op: 'update', shortId: 12, title: 'a card', by: 'ada' },
];
