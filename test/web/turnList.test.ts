// @vitest-environment jsdom
// The Transcript tab's incremental list (src/web/page/turns.ts) on its own: the cap, selections, state marks, the gap.
import { describe, expect, it } from 'vitest';
import type { Turn } from '../../src/core/web/types';
import { KEEP_BLOCKS, SELECTION_HOLD_MS, TurnList } from '../../src/web/page/turns';

const say = (id: string, text = `text ${id}`): Turn => ({ id, kind: 'assistant', text });
const many = (from: number, n: number) => Array.from({ length: n }, (_, i) => say(`m${from + i}`));
const texts = (list: TurnList) => list.elements.map((el) => el.textContent);

function select(el: Element): void {
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
}

describe('TurnList', () => {
  it('keeps the oldest turns past the cap while they may not go, and lets them go later', () => {
    const list = new TurnList(document.createElement('ol'));
    // Windows of 40 sliding by 40 at a time, each overlapping the last at its first turn.
    let from = 0;
    list.update(many(0, 40));
    while (list.elements.length < KEEP_BLOCKS) {
      from += 39;
      list.update(many(from, 40));
    }
    const count = list.elements.length;
    const oldest = texts(list)[0];
    from += 39;
    list.update(many(from, 40), undefined, { trimmable: () => false });
    expect(list.elements.length).toBe(count + 39);
    expect(texts(list)[0]).toBe(oldest);
    list.update(many(from, 40), undefined, { trimmable: () => true });
    expect(list.elements.length).toBe(KEEP_BLOCKS);
    expect(texts(list)[0]).not.toBe(oldest);
  });

  it('holds a turn with text selected in it only while it shows and for SELECTION_HOLD_MS', () => {
    const ol = document.createElement('ol');
    document.body.append(ol);
    const list = new TurnList(ol);
    list.update([say('a', 'one')]);
    const first = list.elements[0];
    select(first);
    list.update([say('a', 'two')], undefined, { now: 1000 });
    expect(list.elements[0]).toBe(first);
    list.update([say('a', 'two')], undefined, { now: 1000 + SELECTION_HOLD_MS - 1 });
    expect(list.elements[0]).toBe(first);
    list.update([say('a', 'two')], undefined, { now: 1000 + SELECTION_HOLD_MS });
    expect(list.elements[0].textContent).toBe('⏺two');
    // Off screen, a selection holds nothing.
    select(list.elements[0]);
    list.update([say('a', 'three')], undefined, { shown: () => false });
    expect(list.elements[0].textContent).toBe('⏺three');
    window.getSelection()!.removeAllRanges();
  });

  it("marks a call's state in place, even under a selection", () => {
    const ol = document.createElement('ol');
    document.body.append(ol);
    const list = new TurnList(ol);
    const call = (state: Turn['state']): Turn => ({ id: 't', kind: 'tool', text: '- Bash sleep 5', state });
    list.update([call('running')]);
    const el = list.elements[0];
    select(el);
    list.update([call('done')], undefined, { now: 0 });
    expect(list.elements[0]).toBe(el);
    expect(el.querySelector('.tool-mark')).toBeNull();
    list.update([call('error')], undefined, { now: 0 });
    expect(el.querySelector('.tool-error .tool-mark')!.textContent).toBe('✗');
    window.getSelection()!.removeAllRanges();
  });

  it('shows a compacted conversation as a note with its summary folded', () => {
    const list = new TurnList(document.createElement('ol'));
    list.update([{ id: 'c', kind: 'system', text: 'Conversation compacted', detail: 'This session is being continued…' }]);
    const el = list.elements[0];
    expect(el.dataset.kind).toBe('system');
    expect(el.querySelector('summary')!.textContent).toBe('Conversation compacted');
    expect((el.querySelector('details') as HTMLDetailsElement).open).toBe(false);
    expect(el.querySelector('.system-detail')!.textContent).toBe('This session is being continued…');
  });
});
