// Bottom sheets over the page: the new-task composer, a session's actions and the End session confirmation. A sheet
// sits at the bottom of what shows of the page (sized to the visible area, --vvh and --vvt, so it stays above the
// keyboard), over a backdrop that closes it when tapped, as Escape and its Cancel do. Nothing in it animates.
import { h } from './dom';

export interface Layer {
  el: HTMLElement;
  /** The sheet's box: what it shows goes in here. */
  sheet: HTMLElement;
  open(): void;
  close(): void;
  readonly isOpen: boolean;
}

/** A sheet named `label`, closed until `open()`; `closed` runs after each close (a tap outside, Escape, `close()`). */
export function layer(label: string, closed: () => void = () => {}, extraClass = ''): Layer {
  const sheet = h('div', { class: `bsheet${extraClass ? ` ${extraClass}` : ''}`, attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': label } });
  const backdrop = h('div', { class: 'layer-backdrop', attrs: { 'aria-hidden': 'true' } });
  const el = h('div', { class: 'layer' }, backdrop, sheet);
  el.hidden = true;
  let isOpen = false;
  let back: Element | null = null;
  // A tap on the backdrop closes the sheet; the click it makes must not reach what is under it.
  backdrop.addEventListener('click', (e) => {
    e.preventDefault();
    close();
  });
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && isOpen) {
      e.preventDefault();
      close();
    }
  };
  function open(): void {
    if (isOpen) return;
    isOpen = true;
    back = document.activeElement;
    el.hidden = false;
    document.documentElement.classList.add('layer-open');
    document.addEventListener('keydown', onKey);
  }
  function close(): void {
    if (!isOpen) return;
    isOpen = false;
    el.hidden = true;
    if (!document.querySelector('.layer:not([hidden])')) document.documentElement.classList.remove('layer-open');
    document.removeEventListener('keydown', onKey);
    if (back instanceof HTMLElement && back.isConnected && document.activeElement && el.contains(document.activeElement)) back.focus({ preventScroll: true });
    closed();
  }
  return {
    el,
    sheet,
    open,
    close,
    get isOpen() {
      return isOpen;
    },
  };
}

/** A sheet's button: a full-width row (`danger` in red), a tap target of its own. */
export function sheetButton(text: string, onTap: () => void, kind: 'plain' | 'primary' | 'danger' | 'cancel' = 'plain'): HTMLButtonElement {
  return h('button', { class: `button bsheet-button bsheet-${kind}`, text, attrs: { type: 'button' }, on: { click: () => onTap() } });
}
