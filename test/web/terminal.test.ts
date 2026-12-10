import { describe, expect, it } from 'vitest';
import { boxOps, opCommands, parseInputBody, parseOutput, parseSizeBody, seedBytes, sizeCommand, termSize, unescapeOutput } from '../../src/core/web/terminal';

const hexOf = (s: string) => [...Buffer.from(s, 'utf8')].map((b) => b.toString(16).padStart(2, '0')).join(' ');

describe('terminal output', () => {
  it("turns tmux's octal escapes back into bytes and keeps every other byte as it came", () => {
    expect(unescapeOutput('a\\033[1mb\\134c')).toEqual(Buffer.from('a\x1b[1mb\\c', 'latin1'));
    // UTF-8 reaches the control client as raw bytes, read as latin1: they go on unchanged.
    expect(unescapeOutput('h\xc3\xa9')).toEqual(Buffer.from('hé', 'utf8'));
    expect(unescapeOutput('\\03')).toEqual(Buffer.from('\\03', 'latin1'));
  });

  it('reads an %output line, and nothing else', () => {
    expect(parseOutput('%output %3 hi\\015\\012')).toEqual({ pane: '%3', bytes: Buffer.from('hi\r\n') });
    expect(parseOutput('%output %3 ')).toEqual({ pane: '%3', bytes: Buffer.alloc(0) });
    expect(parseOutput('%begin 1 2 0')).toBeUndefined();
    expect(parseOutput('%output %3')).toBeUndefined();
  });

  it('seeds the terminal with the capture, then puts the cursor where the pane has it', () => {
    expect(seedBytes(Buffer.from('one\ntwo\n'), { x: 3, y: 1 })).toEqual(Buffer.from('\x1b[H\x1b[2Jone\r\ntwo\x1b[2;4H'));
    expect(seedBytes(Buffer.from('h\xc3\xa9', 'latin1'), { x: 0, y: 0 })).toEqual(Buffer.from('\x1b[H\x1b[2Jhé\x1b[1;1H'));
  });
});

describe('terminal input', () => {
  it('sends text as hex bytes, without control characters, in chunks that never split a character', () => {
    expect(opCommands('%3', { text: 'hé\x07' })).toEqual([`send-keys -t %3 -H ${hexOf('hé')}`]);
    expect(opCommands('%3', { text: '\x1b[A\r\n' })).toEqual([`send-keys -t %3 -H ${hexOf('[A')}`]);
    expect(opCommands('%3', { text: '\x1b\x03' })).toEqual([]);
    const long = 'é'.repeat(300);
    const cmds = opCommands('%3', { text: long });
    expect(cmds.length).toBe(2);
    const bytes = cmds.map((c) => c.split(' -H ')[1].split(' '));
    for (const b of bytes) expect(b.length).toBeLessThanOrEqual(512);
    expect(Buffer.from(bytes.flat().map((x) => parseInt(x, 16))).toString('utf8')).toBe(long);
    expect(Buffer.from(bytes[0].map((x) => parseInt(x, 16))).toString('utf8')).not.toContain('�');
  });

  it('sends keys by name, repeated with -N', () => {
    expect(opCommands('%3', { key: 'Enter' })).toEqual(['send-keys -t %3 Enter']);
    expect(opCommands('%3', { key: 'Left', count: 3 })).toEqual(['send-keys -t %3 -N 3 Left']);
    expect(opCommands('%3', { key: 'C-c', count: 1 })).toEqual(['send-keys -t %3 C-c']);
  });

  it('sends a paste as one bracketed paste, its line breaks as Enter would type them', () => {
    expect(opCommands('%3', { paste: 'a\nb\r\nc\x1b' })).toEqual([`send-keys -t %3 -H ${hexOf('\x1b[200~a\rb\rc\x1b[201~')}`]);
    expect(opCommands('%3', { paste: 'x\ty' })).toEqual([`send-keys -t %3 -H ${hexOf('\x1b[200~x\ty\x1b[201~')}`]);
  });

  it('refuses a target that is not a pane id', () => {
    expect(() => opCommands('%3;kill-server', { key: 'Enter' })).toThrow();
    expect(() => opCommands('cc-main', { text: 'x' })).toThrow();
  });

  it('sizes the client within bounds', () => {
    expect(termSize(80, 24)).toEqual({ cols: 80, rows: 24 });
    expect(termSize(5, 1000)).toEqual({ cols: 20, rows: 300 });
    expect(termSize('80', 24)).toBeUndefined();
    expect(termSize(80.5, 24)).toBeUndefined();
    expect(sizeCommand({ cols: 80, rows: 24 })).toBe('refresh-client -C 80x24');
  });
});

describe('input bodies', () => {
  const ok = { stream: 'abcdefgh12', seq: 1, ops: [{ text: 'x' }, { key: 'Tab' }, { key: 'Left', count: 4 }, { paste: 'y' }] };

  it('takes a batch of ops', () => {
    expect(parseInputBody(ok)).toEqual(ok);
    expect(parseInputBody({ ...ok, seq: 0, ops: [] })).toEqual({ ...ok, seq: 0, ops: [] });
  });

  it.each([
    ['a key outside the list', { ...ok, ops: [{ key: 'C-z' }] }],
    ['a count of 0', { ...ok, ops: [{ key: 'Left', count: 0 }] }],
    ['a count over 500', { ...ok, ops: [{ key: 'Left', count: 501 }] }],
    ['a negative seq', { ...ok, seq: -1 }],
    ['a fractional seq', { ...ok, seq: 1.5 }],
    ['over 500 ops', { ...ok, ops: Array.from({ length: 501 }, () => ({ text: 'x' })) }],
    ['an op of two kinds', { ...ok, ops: [{ text: 'x', key: 'Enter' }] }],
    ['an op with an unknown field', { ...ok, ops: [{ text: 'x', extra: 1 }] }],
    ['text that is not a string', { ...ok, ops: [{ text: 3 }] }],
    ['no stream', { seq: 1, ops: [] }],
    ['a stream id with other characters', { ...ok, stream: 'abc/../x' }],
    ['not an object', 'hi'],
  ])('refuses %s', (_, body) => {
    expect(parseInputBody(body)).toMatchObject({ status: 400 });
  });

  it('takes a size, clamped, and refuses one that is not numbers', () => {
    expect(parseSizeBody({ stream: 'abcdefgh12', cols: 600, rows: 10 })).toEqual({ stream: 'abcdefgh12', cols: 500, rows: 10 });
    expect(parseSizeBody({ stream: 'abcdefgh12', cols: '60', rows: 10 })).toMatchObject({ status: 400 });
    expect(parseSizeBody({ cols: 60, rows: 10 })).toMatchObject({ status: 400 });
  });
});

describe('boxOps', () => {
  it('appends typing at the end', () => {
    expect(boxOps('', 'hello')).toEqual([{ text: 'hello' }]);
    expect(boxOps('/he', '/hel')).toEqual([{ text: 'l' }]);
  });

  it('deletes from the end', () => {
    expect(boxOps('hello', 'help')).toEqual([{ key: 'BSpace', count: 2 }, { text: 'p' }]);
    expect(boxOps('hello', '')).toEqual([{ key: 'BSpace', count: 5 }]);
  });

  it('edits in the middle by moving the cursor there and back', () => {
    expect(boxOps('teh cat', 'the cat')).toEqual([{ key: 'Left', count: 4 }, { key: 'BSpace', count: 2 }, { text: 'he' }, { key: 'Right', count: 4 }]);
    expect(boxOps('ac', 'abc')).toEqual([{ key: 'Left', count: 1 }, { text: 'b' }, { key: 'Right', count: 1 }]);
  });

  it('counts code points, not UTF-16 units', () => {
    expect(boxOps('a', 'a😀')).toEqual([{ text: '😀' }]);
    expect(boxOps('a😀', 'a')).toEqual([{ key: 'BSpace', count: 1 }]);
    expect(boxOps('😀b', '😀😀b')).toEqual([{ key: 'Left', count: 1 }, { text: '😀' }, { key: 'Right', count: 1 }]);
  });

  it('sends inserted line breaks as a paste', () => {
    expect(boxOps('', 'x\ny')).toEqual([{ paste: 'x\ny' }]);
  });

  it('sends nothing when nothing changed', () => {
    expect(boxOps('same', 'same')).toEqual([]);
  });

  it('repeats letters correctly (the suffix never overlaps the prefix)', () => {
    expect(boxOps('aa', 'aaa')).toEqual([{ text: 'a' }]);
    expect(boxOps('aaa', 'aa')).toEqual([{ key: 'BSpace', count: 1 }]);
  });
});
