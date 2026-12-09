import { describe, expect, it } from 'vitest';
import { isMutating, MAX_BODY_BYTES, MAX_TEXT_BYTES, parseAnswerBody, parseKeyBody, parseNewSessionBody, parseReadBody, parseRoute, parseSendBody } from '../../src/core/web/routes';

describe('parseRoute', () => {
  it.each([
    ['GET', '/', { kind: 'page', asset: 'html' }],
    ['GET', '/app.js', { kind: 'page', asset: 'js' }],
    ['GET', '/app.css', { kind: 'page', asset: 'css' }],
    ['GET', '/api/sessions', { kind: 'cards' }],
    ['GET', '/api/events', { kind: 'events' }],
    ['GET', '/api/folders', { kind: 'folders' }],
    ['GET', '/api/composer', { kind: 'composer' }],
    ['GET', '/api/composer?dir=%2Fw', { kind: 'composer' }],
    ['POST', '/api/sessions', { kind: 'start' }],
    ['GET', '/api/sessions/abc-123', { kind: 'detail', id: 'abc-123' }],
    ['POST', '/api/sessions/abc-123/send', { kind: 'send', id: 'abc-123' }],
    ['POST', '/api/sessions/abc-123/key', { kind: 'key', id: 'abc-123' }],
    ['POST', '/api/sessions/abc-123/answer', { kind: 'answer', id: 'abc-123' }],
    ['POST', '/api/sessions/abc-123/resume', { kind: 'resume', id: 'abc-123' }],
    ['POST', '/api/sessions/abc-123/end', { kind: 'end', id: 'abc-123' }],
    ['POST', '/api/sessions/abc-123/read', { kind: 'read', id: 'abc-123' }],
    ['GET', '/api/sessions/abc-123/events', { kind: 'detailEvents', id: 'abc-123' }],
    ['GET', '/api/sessions/abc-123/events?last=x.1.2', { kind: 'detailEvents', id: 'abc-123' }],
  ])('%s %s', (method, path, route) => {
    expect(parseRoute(method, path)).toEqual(route);
  });

  it('decodes ids', () => {
    expect(parseRoute('GET', '/api/sessions/tmux%3Adevdesk%3A%253')).toEqual({ kind: 'detail', id: 'tmux:devdesk:%3' });
    expect(parseRoute('POST', '/api/sessions/tmux%3Adevdesk%3Acc-main/send')).toEqual({ kind: 'send', id: 'tmux:devdesk:cc-main' });
  });

  it('ignores a query', () => {
    expect(parseRoute('GET', '/api/sessions?x=1')).toEqual({ kind: 'cards' });
  });

  it.each([
    ['GET', '/nope'],
    ['GET', '/index.html'],
    ['GET', '/api'],
    ['GET', '/api/sessions/'],
    ['GET', '/api/sessions/a/b'],
    ['POST', '/api/sessions/a/kill'],
    ['GET', '/api/sessions/%E0'],
    ['GET', '/api/sessions/..'],
    ['GET', '/api/sessions/.'],
    ['GET', '/api/sessions/%2E%2E'],
    ['GET', '/api/sessions/a%2Fb'],
    ['GET', '/api/../app.js'],
    ['GET', '//app.js'],
    ['GET', '/app.js/'],
    ['GET', ''],
    ['GET', 'app.js'],
  ])('404 for %s %s', (method, path) => {
    expect(parseRoute(method, path)).toEqual({ status: 404 });
  });

  it.each([
    ['POST', '/'],
    ['DELETE', '/api/sessions'],
    ['PUT', '/api/sessions'],
    ['POST', '/api/events'],
    ['POST', '/api/sessions/abc-123/events'],
    ['POST', '/api/folders'],
    ['POST', '/api/sessions/abc'],
    ['GET', '/api/sessions/abc/send'],
    ['GET', '/api/sessions/abc/resume'],
    ['GET', '/api/sessions/abc/key'],
    ['HEAD', '/'],
    ['OPTIONS', '/api/sessions'],
  ])('405 for %s %s', (method, path) => {
    expect(parseRoute(method, path)).toEqual({ status: 405 });
  });

  it('marks the mutating routes', () => {
    expect(isMutating({ kind: 'send', id: 'a' })).toBe(true);
    expect(isMutating({ kind: 'resume', id: 'a' })).toBe(true);
    expect(isMutating({ kind: 'key', id: 'a' })).toBe(true);
    expect(isMutating({ kind: 'answer', id: 'a' })).toBe(true);
    expect(isMutating({ kind: 'start' })).toBe(true);
    expect(isMutating({ kind: 'cards' })).toBe(false);
    expect(isMutating({ kind: 'detail', id: 'a' })).toBe(false);
    expect(isMutating({ kind: 'detailEvents', id: 'a' })).toBe(false);
    expect(isMutating({ kind: 'page', asset: 'html' })).toBe(false);
  });

  it('caps bodies above the text cap', () => {
    expect(MAX_TEXT_BYTES).toBe(65536);
    expect(MAX_BODY_BYTES).toBe(131072);
  });
});

describe('parseSendBody', () => {
  it('accepts text', () => {
    expect(parseSendBody({ text: 'hello' })).toEqual({ text: 'hello' });
    expect(parseSendBody({ text: 'hello', extra: 1 })).toEqual({ text: 'hello' });
  });

  it.each([[null], ['hello'], [[]], [{}], [{ text: 1 }], [{ text: null }], [{ text: '' }], [{ text: '  \n ' }]])('400 for %j', (raw) => {
    expect(parseSendBody(raw)).toMatchObject({ status: 400 });
  });

  it('413 over 64 KiB, counting bytes', () => {
    expect(parseSendBody({ text: 'a'.repeat(MAX_TEXT_BYTES) })).toEqual({ text: 'a'.repeat(MAX_TEXT_BYTES) });
    expect(parseSendBody({ text: 'a'.repeat(MAX_TEXT_BYTES + 1) })).toMatchObject({ status: 413 });
    // 3 bytes each: under the cap in characters, over it in bytes.
    expect(parseSendBody({ text: '€'.repeat(30000) })).toMatchObject({ status: 413 });
  });
});

describe('parseAnswerBody', () => {
  it('takes a question answer, a chat, a plan choice and a dialog choice', () => {
    expect(parseAnswerBody({ kind: 'question', tool: 'toolu_1', sheet: 'q:1', answers: [{ choices: [1, 1] }, { choices: [], text: 'own' }, { choices: [0], text: '  ' }] })).toEqual({
      kind: 'question',
      tool: 'toolu_1',
      answers: [{ choices: [1] }, { choices: [], text: 'own' }, { choices: [0] }],
      sheet: 'q:1',
    });
    expect(parseAnswerBody({ kind: 'chat', tool: 'toolu_1', sheet: 'q:1' })).toEqual({ kind: 'chat', tool: 'toolu_1', sheet: 'q:1' });
    expect(parseAnswerBody({ kind: 'plan', tool: 'toolu_2', choice: 2, label: 'Tell Claude what to change', text: 'shorter', sheet: 'p:2' })).toEqual({
      kind: 'plan',
      tool: 'toolu_2',
      choice: 2,
      label: 'Tell Claude what to change',
      text: 'shorter',
      sheet: 'p:2',
    });
    expect(parseAnswerBody({ kind: 'dialog', choice: 0, label: 'Yes', extra: 1, sheet: 'd:1' })).toEqual({ kind: 'dialog', choice: 0, label: 'Yes', sheet: 'd:1' });
    // Without the sheet it answers: refused.
    expect(parseAnswerBody({ kind: 'dialog', choice: 0, label: 'Yes' })).toMatchObject({ status: 400 });
  });

  it.each([
    [{ kind: 'keys', keys: ['1'] }],
    [{ kind: 'question', tool: 'x y', answers: [{ choices: [0] }] }],
    [{ kind: 'question', tool: 't', answers: [] }],
    [{ kind: 'question', tool: 't', answers: [{ choices: [-1] }] }],
    [{ kind: 'question', tool: 't', answers: [{ choices: ['1'] }] }],
    [{ kind: 'dialog', choice: 1.5, label: 'Yes' }],
    [{ kind: 'dialog', choice: 0, label: '' }],
    [{ kind: 'plan', choice: 0, label: 'Yes' }],
    [null],
  ])('400 for %j', (raw) => {
    expect(parseAnswerBody(raw)).toMatchObject({ status: 400 });
  });

  it('413 for own text over the limit', () => {
    expect(parseAnswerBody({ kind: 'question', tool: 't', sheet: 'q', answers: [{ choices: [], text: 'x'.repeat(MAX_TEXT_BYTES + 1) }] })).toMatchObject({ status: 413 });
  });
});

describe('parseKeyBody', () => {
  it.each(['1', '9', 'Enter', 'Escape', 'Up', 'Down', 'Tab', 'BTab', 'C-c'])('accepts %s', (key) => {
    expect(parseKeyBody({ key })).toEqual({ key });
  });

  it.each([[{ key: 'C-z' }], [{ key: 'Enter;kill-server' }], [{ key: 'enter' }], [{ key: '0' }], [{ key: '10' }], [{ key: 1 }], [{}], [null], ['Enter']])(
    '400 for %j',
    (raw) => {
      expect(parseKeyBody(raw)).toMatchObject({ status: 400 });
    },
  );
});

describe('parseNewSessionBody', () => {
  it('accepts a dir and a prompt', () => {
    expect(parseNewSessionBody({ dir: '/w', prompt: 'fix it' })).toEqual({ dir: '/w', prompt: 'fix it' });
    expect(parseNewSessionBody({ dir: '/w', prompt: '' })).toEqual({ dir: '/w', prompt: '' });
    expect(parseNewSessionBody({ dir: '/w' })).toEqual({ dir: '/w', prompt: '' });
  });

  it.each([[null], [{}], [{ dir: '' }], [{ dir: 3, prompt: '' }], [{ dir: '/w', prompt: 3 }], [{ dir: ['/w'] }]])('400 for %j', (raw) => {
    expect(parseNewSessionBody(raw)).toMatchObject({ status: 400 });
  });

  it('takes a mode, model and effort as names', () => {
    expect(parseNewSessionBody({ dir: '/w', prompt: 'x', mode: 'Plan', model: 'opus', effort: 'high' })).toEqual({ dir: '/w', prompt: 'x', mode: 'Plan', model: 'opus', effort: 'high' });
    expect(parseNewSessionBody({ dir: '/w', model: 3 })).toMatchObject({ status: 400 });
    expect(parseNewSessionBody({ dir: '/w', effort: 'x'.repeat(600) })).toMatchObject({ status: 400 });
  });

  it('413 for a long prompt', () => {
    expect(parseNewSessionBody({ dir: '/w', prompt: 'a'.repeat(MAX_TEXT_BYTES + 1) })).toMatchObject({ status: 413 });
  });
});

describe('end and read', () => {
  it('are POSTs that change something (the Origin and Content-Type checks apply)', () => {
    expect(parseRoute('GET', '/api/sessions/a/end')).toEqual({ status: 405 });
    expect(parseRoute('GET', '/api/sessions/a/read')).toEqual({ status: 405 });
    expect(isMutating({ kind: 'end', id: 'a' })).toBe(true);
    expect(isMutating({ kind: 'read', id: 'a' })).toBe(true);
  });

  it("takes read's time as shown, if any", () => {
    expect(parseReadBody({})).toEqual({});
    expect(parseReadBody({ at: 17 })).toEqual({ at: 17 });
    expect(parseReadBody({ at: 'soon' })).toMatchObject({ status: 400 });
    expect(parseReadBody([])).toMatchObject({ status: 400 });
  });
});

describe('request ids and confirmed', () => {
  const ids = { clientId: 'tab_0123456789abcdef', msgId: 'm1a2b3c4d5' };
  it('keeps a tab id and a request id on sends, keys and answers, and the second tap of a risky choice', () => {
    expect(parseSendBody({ text: 'hi', ...ids })).toEqual({ text: 'hi', ...ids });
    expect(parseKeyBody({ key: 'Enter', ...ids })).toEqual({ key: 'Enter', ...ids });
    expect(parseKeyBody({ key: 'Up', tray: true, clientId: ids.clientId })).toEqual({ key: 'Up', tray: true, clientId: ids.clientId });
    expect(parseAnswerBody({ kind: 'dialog', choice: 1, label: 'Yes, always', sheet: 'd:t1:x', confirmed: true, ...ids })).toEqual({
      kind: 'dialog',
      choice: 1,
      label: 'Yes, always',
      sheet: 'd:t1:x',
      confirmed: true,
      ...ids,
    });
    expect(parseAnswerBody({ kind: 'chat', tool: 'toolu_1', sheet: 'q:1', msgId: ids.msgId })).toEqual({ kind: 'chat', tool: 'toolu_1', sheet: 'q:1', msgId: ids.msgId });
  });

  it('still takes requests without them, as a page loaded before them sends', () => {
    expect(parseSendBody({ text: 'hi' })).toEqual({ text: 'hi' });
    expect(parseAnswerBody({ kind: 'dialog', choice: 0, label: 'Yes', sheet: 'd::x' })).toEqual({ kind: 'dialog', choice: 0, label: 'Yes', sheet: 'd::x' });
  });

  it('refuses (400) ids that are too short, too long or have other characters, and a confirmed that is not true', () => {
    for (const bad of ['short', 'x'.repeat(65), 'has space1', 'dots.are.no', 7, null]) {
      expect(parseSendBody({ text: 'hi', clientId: bad })).toMatchObject({ status: 400 });
      expect(parseKeyBody({ key: 'Enter', msgId: bad })).toMatchObject({ status: 400 });
      expect(parseAnswerBody({ kind: 'dialog', choice: 0, label: 'Yes', sheet: 'd::x', clientId: bad })).toMatchObject({ status: 400 });
    }
    for (const confirmed of [false, 'yes', 1]) expect(parseAnswerBody({ kind: 'dialog', choice: 0, label: 'Yes', sheet: 'd::x', confirmed })).toMatchObject({ status: 400 });
  });
});
