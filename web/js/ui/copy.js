// "Copy res:// path" buttons for the files an export writes, so they can be pasted into Godot's
// resource pickers. The clipboard API needs a click (user activation) and a secure page, which
// 127.0.0.1 is; when it still fails the path text is selected for Ctrl+C instead.

import { ICONS } from '../icons.js';
import { h } from './dom.js';

export const GODOT_PASTE_HINT = 'In Godot: AnimatedSprite2D → Sprite Frames → Quick Load / Load, paste the path.';

// Selects the text of el, as a fallback for the clipboard API.
function selectText(el) {
  const sel = window.getSelection();
  if (!el || !sel) return false;
  const range = document.createRange();
  range.selectNodeContents(el);
  sel.removeAllRanges();
  sel.addRange(range);
  return true;
}

// Copies text; resolves to 'copied', 'selected' (the clipboard refused: the text is selected for
// Ctrl+C) or 'failed'. status(text, kind) reports it (e.g. editor.status).
export async function copyText(text, { fallback = null, status = null } = {}) {
  try {
    await navigator.clipboard.writeText(text);
    status?.(`Copied ${text}`);
    return 'copied';
  } catch { /* no permission or an insecure page: fall back to a selection */ }
  if (selectText(fallback)) {
    let copied = false;
    try { copied = document.execCommand('copy'); } catch { /* not supported */ }
    status?.(copied ? `Copied ${text}` : `Press Ctrl+C to copy ${text} (it is selected)`, copied ? 'info' : 'warn');
    return copied ? 'copied' : 'selected';
  }
  status?.(`Could not copy ${text}`, 'warn');
  return 'failed';
}

// A small button that copies text. target: the element showing the text (selected when the
// clipboard refuses). The button says "Copied" for a moment afterwards.
export function copyButton(text, { target = null, status = null, label = '' } = {}) {
  const title = `Copy ${text}`;
  const btn = h('button', {
    type: 'button', class: 'copy-btn ghost', title, 'aria-label': title, html: ICONS.dup,
    dataset: { copy: text },
  }, label ? h('span', { class: 'copy-label' }, label) : null);
  let timer = 0;
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const result = await copyText(text, { fallback: target, status });
    if (result !== 'copied') return;
    clearTimeout(timer);
    btn.classList.add('copied');
    btn.innerHTML = ICONS.check;
    if (label) btn.append(h('span', { class: 'copy-label' }, 'Copied'));
    timer = setTimeout(() => {
      btn.classList.remove('copied');
      btn.innerHTML = ICONS.dup;
      if (label) btn.append(h('span', { class: 'copy-label' }, label));
    }, 1400);
  });
  return btn;
}
