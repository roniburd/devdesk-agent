import { describe, expect, it } from 'vitest';
import type { SessionCard } from '../../src/core/sessions';
import { cardSignature, SEEN_LIMIT } from '../../src/core/sessionsView';
import { pageUnread, parseWebRead, ReadMarksFile, readOnPage, WebReadStore, webReadJson, withRead } from '../../src/core/web/webRead';

const card = (id: string, over: Partial<SessionCard> = {}): SessionCard => ({ id, state: 'done', detail: `${id} done`, attached: false, ...over });

describe('read.json', () => {
  it('keeps each user’s marks, and reads back what it wrote', () => {
    const marks = new Map([
      ['ana@example.com', new Map([['a', 'sig-a']])],
      ['', new Map([['b', 'sig-b']])],
    ]);
    expect(parseWebRead(webReadJson(marks))).toEqual(marks);
  });

  it('is undefined when it is not read.json', () => {
    expect(parseWebRead('')).toBeUndefined();
    expect(parseWebRead('{"version":2,"users":{}}')).toBeUndefined();
    expect(parseWebRead('{"version":1,"users":[]}')).toBeUndefined();
    expect(parseWebRead('{"version":1,"users":{"u":[["a",1],["b","x"]]}}')).toEqual(new Map([['u', new Map([['b', 'x']])]]));
  });
});

describe('pageUnread', () => {
  const a = card('a');
  const b = card('b');

  it('counts a session read when the Claude view saw it as it shows now, or this user opened it as it shows now', () => {
    const seen = new Map([['a', cardSignature(a)]]);
    expect(pageUnread(seen, undefined, [a, b])).toEqual(new Set(['b']));
    expect(pageUnread(seen, new Map([['b', cardSignature(b)]]), [a, b])).toEqual(new Set());
    expect(pageUnread(undefined, new Map([['b', cardSignature(b)]]), [a, b])).toEqual(new Set(['a']));
  });

  it('is unread again once the session shows something new', () => {
    const own = withRead(undefined, [a]);
    expect(pageUnread(undefined, own, [{ ...a, detail: 'a new reply' }])).toEqual(new Set(['a']));
  });

  it('counts nothing unread with no marks at all', () => {
    expect(pageUnread(undefined, undefined, [a, b])).toEqual(new Set());
  });
});

describe('withRead', () => {
  it('keeps the newest SEEN_LIMIT marks, the latest read last', () => {
    const many = Array.from({ length: SEEN_LIMIT + 5 }, (_, i) => card(`s${i}`));
    const marks = withRead(undefined, many);
    expect(marks.size).toBe(SEEN_LIMIT);
    expect(marks.has('s0')).toBe(false);
    expect([...withRead(marks, [card('s10')]).keys()].pop()).toBe('s10');
  });
});

describe('WebReadStore', () => {
  const store = (text?: string) => {
    const writes: string[] = [];
    const s = new WebReadStore({ read: async () => text ?? writes.at(-1), write: async (t) => void writes.push(t) });
    return { s, writes };
  };

  it("seeds a user's first visit with nothing to go by: what is listed then counts as read", async () => {
    const { s, writes } = store();
    expect(await s.unread('ana', undefined, [card('a')])).toEqual(new Set());
    expect(writes).toHaveLength(1);
    // A session that finishes later is news.
    expect(await s.unread('ana', undefined, [card('a'), card('b')])).toEqual(new Set(['b']));
    // Another user has their own marks.
    expect(await s.unread('bo', undefined, [card('a'), card('b')])).toEqual(new Set());
  });

  it("goes by the Claude view's marks when there are some, and marks what the user opens", async () => {
    const { s, writes } = store();
    const seen = new Map<string, string>();
    expect(await s.unread('ana', seen, [card('a'), card('b')])).toEqual(new Set(['a', 'b']));
    expect(writes).toHaveLength(0);
    await s.markRead('ana', card('a'));
    expect(await s.unread('ana', seen, [card('a'), card('b')])).toEqual(new Set(['b']));
    expect(parseWebRead(writes.at(-1)!)!.get('ana')!.get('a')).toBe(cardSignature(card('a')));
    // Marking it again as it is writes nothing.
    await s.markRead('ana', card('a'));
    expect(writes).toHaveLength(1);
  });

  it('reads the marks it saved before', async () => {
    const saved = webReadJson(new Map([['ana', new Map([['a', cardSignature(card('a'))]])]]));
    const { s } = store(saved);
    expect(await s.unread('ana', new Map(), [card('a'), card('b')])).toEqual(new Set(['b']));
  });
});

describe('readOnPage (the Claude view)', () => {
  it('finds the sessions any user opened on the page as they show now', () => {
    const a = card('a');
    const b = card('b');
    const marks = new Map([
      ['ana', new Map([['a', cardSignature(a)]])],
      ['', new Map([['b', cardSignature({ ...b, detail: 'before' })]])],
    ]);
    expect(readOnPage(marks, [a, b])).toEqual(new Set(['a']));
    expect(readOnPage(undefined, [a, b])).toEqual(new Set());
  });
});

describe('ReadMarksFile', () => {
  it('reads read.json again only when it changed, and has no marks when it is missing or corrupt', async () => {
    let file: { text: string; mtimeMs: number } | undefined;
    let reads = 0;
    const f = new ReadMarksFile(() => '/state/web-v2/read.json', {
      stat: async () => {
        if (!file) throw new Error('ENOENT');
        return { size: file.text.length, mtimeMs: file.mtimeMs };
      },
      read: async () => {
        reads++;
        return file!.text;
      },
    });
    expect(await f.reload()).toBe(false);
    expect(f.marks).toBeUndefined();
    file = { text: webReadJson(new Map([['ana', new Map([['a', 'sig']])]])), mtimeMs: 1 };
    expect(await f.reload()).toBe(true);
    expect(f.marks?.get('ana')?.get('a')).toBe('sig');
    expect(await f.reload()).toBe(false);
    expect(reads).toBe(1);
    file = { text: '{broken', mtimeMs: 2 };
    expect(await f.reload()).toBe(true);
    expect(f.marks).toBeUndefined();
    file = undefined;
    expect(await f.reload()).toBe(false);
  });
});
