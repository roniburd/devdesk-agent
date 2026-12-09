// The answer sheet: an open question or dialog as choices to tap, in the dock instead of the dialog keys. Built from the
// tool call Claude waits on (core/web/answerSheet.ts): AskUserQuestion's questions in tabs with radio or checkbox rows
// and a row for your own answer; a plan's choices with a field for what to change (the plan itself shows in the
// content area); a permission prompt's rows with the tool call it asks about. One question with one choice, a permission
// prompt and any other one-choice dialog answer with one tap (no undo: the row says "Sending…", the others are off), but
// a choice that grants more than this once (auto mode, "don't ask again") asks for a second tap first; a
// plan, several questions and a multi-select only pick, and nothing goes to Claude until Approve, Next or Submit. Each is
// one request, which the daemon turns into Claude Code's keys, step by step.

import { relativePaths } from '../../core/web/progress';
import type { AnswerRequest, AnswerSheet, SheetOption, SheetQuestion, WebKey } from '../../core/web/types';
import { growRows, keepFocus } from './composerKit';
import { h } from './dom';
import { renderMarkdown } from './markdown';

export interface SheetHandlers {
  /** Sends the answer; resolves once it is done (true), refused (false), or answered first elsewhere (`answered`). */
  answer(req: AnswerRequest): Promise<boolean | 'answered'>;
  /** Presses a key (Esc, to skip or cancel). */
  key(k: WebKey): void;
}

export interface SheetView {
  el: HTMLElement;
  /** A plan's text as Markdown, for the content area. */
  plan?: HTMLElement;
}

/** Rows the own-answer field grows to. */
const OWN_ROWS = { min: 1, max: 4 };
/** How long after the keyboard opens the focused field is scrolled into view (the visible area settles first). */
const FIELD_SCROLL_MS = 350;

let ids = 0;

/** A row of the sheet: a radio or checkbox with its label and description; `extra` under them (the own-answer field). */
function row(type: 'radio' | 'checkbox', name: string, o: SheetOption, checked: boolean, change: (on: boolean) => void, extra?: HTMLElement): HTMLElement {
  const input = h('input', { class: 'sheet-input', attrs: { type, name } });
  input.checked = checked;
  input.addEventListener('change', () => change(input.checked));
  const label = h(
    'label',
    { class: `sheet-row${checked ? ' sel' : ''}` },
    input,
    h('span', { class: `sheet-mark sheet-${type}`, attrs: { 'aria-hidden': 'true' } }),
    h('span', { class: 'sheet-text' }, h('b', { class: 'sheet-label', text: o.label }), o.description ? h('small', { class: 'sheet-desc', text: o.description }) : null),
  );
  if (!extra) return label;
  return h('div', { class: `sheet-row-wrap${checked ? ' sel' : ''}` }, label, extra);
}

/** A row that answers at once when tapped (one choice, no undo): a button with its label and description. */
function tapRow(o: SheetOption, tap: () => void): HTMLButtonElement {
  const b = h(
    'button',
    { class: 'sheet-row sheet-tap', attrs: { type: 'button' }, on: { click: tap } },
    h('span', { class: 'sheet-mark sheet-go', attrs: { 'aria-hidden': 'true' } }),
    h('span', { class: 'sheet-text' }, h('b', { class: 'sheet-label', text: o.label }), o.description ? h('small', { class: 'sheet-desc', text: o.description }) : null),
  );
  keepFocus(b);
  return b;
}

/** How long a risky row waits for its second tap (as ^C in the Keys tray does). */
export const CONFIRM_MS = 3000;

/**
 * A tap on a one-tap row `b`: sends `req` at once, unless the choice is risky (`o.confirm`: auto mode, "don't ask
 * again"): then the first tap only says "Tap again to confirm", and a second one within CONFIRM_MS sends it. The other
 * rows stay tappable meanwhile (a tap there sends its own choice and drops this one's).
 */
function tapOrConfirm(el: HTMLElement, b: HTMLElement, o: SheetOption, req: AnswerRequest, hd: SheetHandlers): void {
  const armedNow = b.classList.contains('armed');
  for (const other of el.querySelectorAll<HTMLElement>('.sheet-tap.armed')) disarmRow(other);
  if (!o.confirm) return void sendTapped(el, b, req, hd);
  if (armedNow) return void sendTapped(el, b, { ...req, confirmed: true }, hd);
  b.classList.add('armed');
  b.querySelector('.sheet-text')?.append(h('small', { class: 'sheet-confirm', text: 'Tap again to confirm', attrs: { role: 'status' } }));
  b.dataset.armTimer = String(window.setTimeout(() => disarmRow(b), CONFIRM_MS));
}

function disarmRow(b: HTMLElement): void {
  b.classList.remove('armed');
  window.clearTimeout(Number(b.dataset.armTimer));
  delete b.dataset.armTimer;
  b.querySelector('.sheet-confirm')?.remove();
}

/** How long a tapped row stays "Sending…" after its answer went, should the sheet not have been replaced by then. */
const SENT_HOLD_MS = 5000;

/**
 * Sends `req` for tapped row `b`: it says "Sending…" and every other control is off until the answer is refused (then
 * they come back) or the sheet is replaced (an answer that went closes the dialog). Answered first elsewhere, the row
 * says so and the controls stay off.
 */
async function sendTapped(el: HTMLElement, b: HTMLElement, req: AnswerRequest, hd: SheetHandlers): Promise<void> {
  if (el.classList.contains('sheet-busy')) return;
  el.classList.add('sheet-busy');
  const controls = [...el.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLTextAreaElement>('button, input, textarea')];
  const was = controls.map((c) => c.disabled);
  for (const c of controls) c.disabled = true;
  b.classList.add('sending');
  b.setAttribute('aria-busy', 'true');
  const note = h('small', { class: 'sheet-sending', text: 'Sending…', attrs: { role: 'status' } });
  b.querySelector('.sheet-text')?.append(note);
  const restore = () => {
    if (!el.isConnected) return;
    el.classList.remove('sheet-busy');
    controls.forEach((c, i) => (c.disabled = was[i]));
    b.classList.remove('sending');
    b.removeAttribute('aria-busy');
    note.remove();
  };
  const ok = await hd.answer(req);
  if (ok === 'answered') {
    note.textContent = 'Answered elsewhere';
    b.classList.remove('sending');
    b.removeAttribute('aria-busy');
  } else if (ok) window.setTimeout(restore, SENT_HOLD_MS);
  else restore();
}

/** The own-answer (or what-to-change) field: typing in it picks its row. */
function field(placeholder: string, value: string, input: (v: string) => void): HTMLTextAreaElement {
  const box = h('textarea', {
    class: 'sheet-own',
    attrs: { rows: String(OWN_ROWS.min), placeholder, 'aria-label': placeholder, autocomplete: 'off', autocapitalize: 'sentences' },
  });
  box.value = value;
  box.addEventListener('input', () => {
    growRows(box, OWN_ROWS.min, OWN_ROWS.max);
    input(box.value);
  });
  // With the keyboard up the sheet scrolls, its buttons stay: the field is brought into view once the visible area settled.
  box.addEventListener('focus', () => window.setTimeout(() => box.scrollIntoView?.({ block: 'nearest' }), FIELD_SCROLL_MS));
  return box;
}

function actions(...buttons: HTMLElement[]): HTMLElement {
  return h('div', { class: 'sheet-actions' }, ...buttons);
}

function button(text: string, cls: string, click: () => void, label?: string): HTMLButtonElement {
  const b = h('button', { class: `button ${cls}`, text, attrs: { type: 'button', ...(label ? { 'aria-label': label } : {}) }, on: { click } });
  keepFocus(b);
  return b;
}

/** While an answer is sent: the sheet's controls are off, the main button says so. */
function sending(el: HTMLElement, primary: HTMLButtonElement, on: boolean, idle: string): void {
  el.classList.toggle('sheet-busy', on);
  for (const c of el.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLTextAreaElement>('button, input, textarea')) c.disabled = on || c.dataset.off === '1';
  primary.textContent = on ? 'Answering…' : idle;
}

function questionSheet(s: Extract<AnswerSheet, { kind: 'question' }>, hd: SheetHandlers): SheetView {
  const qs = s.questions;
  const picks = qs.map(() => new Set<number>());
  const own = qs.map(() => false);
  const texts = qs.map(() => '');
  let at = 0;
  let busy = false;
  // One question with one choice: a tap on a choice answers it (your own answer still takes Send).
  const oneTap = qs.length === 1 && !qs[0].multiSelect;
  const name = `sheet-q${++ids}`;
  const answered = (i: number) => picks[i].size > 0 || (own[i] && !!texts[i].trim());
  // Plain buttons (pressed: the question shown), not tabs: the page's own tabs (Transcript, Screen) are a tablist.
  const tabs = h('div', { class: 'sheet-tabs', attrs: { role: 'group', 'aria-label': 'Questions' } });
  const qid = `sheet-q${ids + 1}-title`;
  // The question stays in sight over the rows (one line), also while the keyboard is up.
  const title = h('h2', { class: 'sheet-question', attrs: { id: qid } });
  const hint = h('p', { class: 'sheet-hint', text: 'Pick any.' });
  tabs.hidden = qs.length < 2;
  const body = h('div', { class: 'sheet-body' });
  const primary = button('', 'primary sheet-primary', () => void go());
  const chat = button('Chat about it', 'ghost sheet-chat', () => void send({ kind: 'chat', tool: s.tool, sheet: s.key }));
  // Claude Code 2.1.339 and later offer no "Chat about this".
  chat.hidden = !!s.noChat;
  const skip = button('Skip', 'ghost sheet-skip', () => hd.key('Escape'), 'Skip the questions (Esc)');
  const el = h('div', { class: 'sheet', attrs: { role: 'group', 'aria-label': 'Answer Claude' } }, h('div', { class: 'sheet-grab', attrs: { 'aria-hidden': 'true' } }), tabs, title, hint, body, actions(chat, skip, primary));

  /** The next question after `i` with no answer (going round), or -1. */
  const nextOpen = (i: number) => {
    for (let k = 1; k < qs.length; k++) if (!answered((i + k) % qs.length)) return (i + k) % qs.length;
    return -1;
  };

  function draw(focusOwn = false): void {
    const q: SheetQuestion = qs[at];
    tabs.replaceChildren(
      ...qs.map((x, i) =>
        h(
          'button',
          {
            class: 'sheet-tab',
            attrs: { type: 'button', 'aria-pressed': String(i === at) },
            on: {
              click: () => {
                at = i;
                draw();
              },
            },
          },
          `${i + 1} ${x.header}`,
          answered(i) ? h('span', { class: 'sheet-done', text: ' ✓', attrs: { 'aria-label': 'answered' } }) : null,
        ),
      ),
    );
    const type = q.multiSelect ? 'checkbox' : 'radio';
    const i = at;
    const pick = (k: number, on: boolean) => {
      if (q.multiSelect) {
        if (on) picks[i].add(k);
        else picks[i].delete(k);
      } else {
        picks[i] = new Set(on ? [k] : []);
        if (on) own[i] = false;
      }
      draw();
    };
    const ownField = field('Type an answer…', texts[i], (v) => {
      texts[i] = v;
      if (v.trim() && !own[i]) {
        own[i] = true;
        if (!q.multiSelect) picks[i].clear();
        syncRows();
      }
      update();
    });
    const rows = h(
      'div',
      { class: 'sheet-rows', attrs: { role: q.multiSelect || oneTap ? 'group' : 'radiogroup', 'aria-labelledby': qid } },
      ...q.options.map((o, k) => {
        if (!oneTap) return row(type, `${name}-${i}`, o, picks[i].has(k), (on) => pick(k, on));
        const b: HTMLButtonElement = tapRow(o, () => tapOrConfirm(el, b, o, { kind: 'question', tool: s.tool, sheet: s.key, answers: [{ choices: [k] }] }, hd));
        return b;
      }),
      row(
        type,
        `${name}-${i}`,
        { label: 'Your own answer' },
        own[i],
        (on) => {
          own[i] = on;
          if (on && !q.multiSelect) picks[i].clear();
          draw(on);
        },
        ownField,
      ),
    );
    title.textContent = q.question;
    title.title = q.question;
    hint.hidden = !q.multiSelect;
    body.replaceChildren(rows);
    body.scrollTop = 0;
    growRows(ownField, OWN_ROWS.min, OWN_ROWS.max);
    if (focusOwn) ownField.focus();
    update();

    /** The rows' checked state as picked, without drawing them again (the field keeps the focus and the keyboard). */
    function syncRows(): void {
      rows.querySelectorAll<HTMLInputElement>('.sheet-input').forEach((inp, k) => {
        // One tap: the choices are buttons, the only input is your own answer's.
        const on = oneTap || k >= q.options.length ? own[i] : picks[i].has(k);
        inp.checked = on;
        (inp.closest('.sheet-row-wrap') ?? inp.closest('.sheet-row'))?.classList.toggle('sel', on);
        inp.closest('.sheet-row')?.classList.toggle('sel', on);
      });
    }
  }

  /** The main button: Next to the next unanswered question, or Submit once all are answered. */
  function update(): void {
    const next = nextOpen(at);
    const ready = answered(at);
    const label = oneTap ? 'Send' : next >= 0 ? `Next: ${qs[next].header}` : 'Submit';
    // One tap answers a choice: the main button is only for your own answer.
    primary.hidden = oneTap && !own[0];
    primary.disabled = busy || !ready;
    primary.dataset.off = ready ? '0' : '1';
    if (!busy) primary.textContent = label;
    tabs.querySelectorAll('.sheet-tab').forEach((t, i) => {
      const done = t.querySelector('.sheet-done');
      if (answered(i) && !done) t.append(h('span', { class: 'sheet-done', text: ' ✓', attrs: { 'aria-label': 'answered' } }));
      else if (!answered(i)) done?.remove();
    });
  }

  async function send(req: AnswerRequest): Promise<void> {
    if (busy) return;
    busy = true;
    const idle = primary.textContent ?? '';
    sending(el, primary, true, idle);
    await hd.answer(req);
    busy = false;
    sending(el, primary, false, idle);
    update();
  }

  async function go(): Promise<void> {
    if (busy || !answered(at)) return;
    const next = nextOpen(at);
    if (next >= 0) {
      at = next;
      draw();
      return;
    }
    await send({
      kind: 'question',
      tool: s.tool,
      sheet: s.key,
      answers: qs.map((_, i) => ({ choices: [...picks[i]].sort((a, b) => a - b), ...(own[i] && texts[i].trim() ? { text: texts[i] } : {}) })),
    });
  }

  draw();
  return { el };
}

/** The radio rows of a plan or dialog, one picked at a time; `extra` goes under row `extraAt`. */
function choiceRows(options: readonly SheetOption[], picked: () => number, pick: (k: number) => void, label: { id?: string; text?: string }, extraAt?: number, extra?: HTMLElement): HTMLElement {
  const name = `sheet-c${++ids}`;
  return h(
    'div',
    { class: 'sheet-rows', attrs: { role: 'radiogroup', ...(label.id ? { 'aria-labelledby': label.id } : { 'aria-label': label.text ?? 'Choices' }) } },
    ...options.map((o, k) => row('radio', name, o, picked() === k, (on) => on && pick(k), k === extraAt ? extra : undefined)),
  );
}

function planSheet(s: Extract<AnswerSheet, { kind: 'plan' }>, hd: SheetHandlers): SheetView {
  let picked = -1;
  let text = '';
  let busy = false;
  const fb = s.feedback;
  const box = h('div', { class: 'sheet-body' });
  const primary = button('Approve plan', 'primary sheet-primary', () => void go());
  // Esc rejects the plan and Claude stops to wait for you (to keep planning, tell Claude what to change).
  const keep = button('Reject plan', 'ghost sheet-skip', () => hd.key('Escape'), 'Reject the plan (Esc)');
  const el = h('div', { class: 'sheet sheet-plan', attrs: { role: 'group', 'aria-label': 'Approve the plan' } }, box, actions(keep, primary));
  const own = fb === undefined ? undefined : field('Tell Claude what to change…', '', (v) => {
    text = v;
    if (v.trim() && picked !== fb) {
      picked = fb;
      sync();
    }
    update();
  });
  const rows = choiceRows(
    s.options,
    () => picked,
    (k) => {
      picked = k;
      sync();
      update();
      if (k === fb) own?.focus();
    },
    { text: 'Approve the plan' },
    fb,
    own,
  );
  box.append(rows);
  function sync(): void {
    rows.querySelectorAll<HTMLInputElement>('.sheet-input').forEach((inp, k) => {
      inp.checked = k === picked;
      inp.closest('.sheet-row')?.classList.toggle('sel', k === picked);
      inp.closest('.sheet-row-wrap')?.classList.toggle('sel', k === picked);
    });
  }
  const label = () => (picked === fb ? 'Send to Claude' : 'Approve plan');
  function update(): void {
    const ready = picked >= 0 && (picked !== fb || !!text.trim());
    primary.disabled = busy || !ready;
    primary.dataset.off = ready ? '0' : '1';
    if (!busy) primary.textContent = label();
  }
  async function go(): Promise<void> {
    if (busy || primary.disabled) return;
    busy = true;
    sending(el, primary, true, label());
    await hd.answer({ kind: 'plan', tool: s.tool, sheet: s.key, choice: picked, label: s.options[picked].label, ...(picked === fb && text.trim() ? { text } : {}) });
    busy = false;
    sending(el, primary, false, label());
    update();
  }
  update();
  const plan = h('article', { class: 'sheet-plan-text', attrs: { 'aria-label': "Claude's plan" } }, ...renderMarkdown(s.plan));
  return { el, plan };
}

function dialogSheet(s: Extract<AnswerSheet, { kind: 'dialog' }>, hd: SheetHandlers, dir?: string): SheetView {
  const cancel = button('Esc', 'ghost sheet-skip', () => hd.key('Escape'), 'Cancel (Esc)');
  const c = s.call;
  const promptId = `sheet-d${++ids}-prompt`;
  const call = c
    ? h(
        'div',
        { class: 'sheet-call' },
        h('div', { class: 'sheet-call-head' }, h('b', { class: 'sheet-call-name', text: c.name }), c.note ? h('span', { class: 'sheet-call-note', text: c.note }) : null),
        c.arg ? h('pre', { class: 'sheet-call-arg', text: relativePaths(c.arg, dir) }) : null,
        c.diff?.length
          ? h('pre', { class: 'sheet-diff' }, ...c.diff.map((l) => h('span', { class: `diff-line${l[0] === '-' ? ' diff-del' : l[0] === '+' ? ' diff-add' : ''}`, text: `${l}\n` })))
          : null,
      )
    : null;
  // One choice, one tap: the row answers the dialog at once.
  const rows = h(
    'div',
    { class: 'sheet-rows', attrs: { role: 'group', 'aria-labelledby': promptId } },
    ...s.options.map((o, k) => {
      const b: HTMLButtonElement = tapRow(o, () => tapOrConfirm(el, b, o, { kind: 'dialog', sheet: s.key, choice: k, label: o.label }, hd));
      return b;
    }),
  );
  const body = h(
    'div',
    { class: 'sheet-body' },
    h('h2', { class: 'sheet-title', text: s.title, attrs: s.prompt ? {} : { id: promptId } }),
    call,
    ...s.body.map((l) => h('p', { class: 'sheet-line', text: l })),
    s.prompt ? h('p', { class: 'sheet-prompt', text: s.prompt, attrs: { id: promptId } }) : null,
    rows,
  );
  const el = h('div', { class: 'sheet sheet-dialog', attrs: { role: 'group', 'aria-label': 'Answer the dialog' } }, h('div', { class: 'sheet-grab', attrs: { 'aria-hidden': 'true' } }), body, actions(cancel));
  return { el };
}

/** The sheet for `s`; `dir` is the session's folder (paths in a tool call show relative to it). */
export function buildSheet(s: AnswerSheet, hd: SheetHandlers, dir?: string): SheetView {
  if (s.kind === 'wait') {
    return { el: h('div', { class: 'sheet sheet-wait', attrs: { role: 'status' } }, h('span', { class: 'glyph spin', attrs: { 'aria-hidden': 'true' } }), h('span', { text: "Reading Claude's question…" })) };
  }
  if (s.kind === 'question') return questionSheet(s, hd);
  if (s.kind === 'plan') return planSheet(s, hd);
  return dialogSheet(s, hd, dir);
}
