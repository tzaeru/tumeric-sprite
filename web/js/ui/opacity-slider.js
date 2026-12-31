// The slider for how opaque the tools paint (editor.paintAlpha), in steps of 5%. It is in the palette
// panel, beside the colors it goes with, and in the options of the Transparency tool. Picking a color
// from the canvas can set any other opacity; the slider then shows the nearest step.

import { percentOf, alphaOf } from '../pixels.js';
import { h } from './dom.js';

export function opacitySlider(editor, label = 'Opacity') {
  const input = h('input', { type: 'range', min: 5, max: 100, step: 5, 'aria-label': 'Opacity to paint with' });
  const value = h('button', { type: 'button', class: 'op-value', onclick: () => editor.setPaintAlpha(255) });
  input.addEventListener('input', () => editor.setPaintAlpha(alphaOf(Number(input.value))));
  input.addEventListener('change', () => input.blur());
  const el = h('div', { class: 'op-slider', title: 'How solid new pixels are. 100% covers everything; less lets the layers below show through.' },
    h('span', { class: 'op-label' }, label), input, value);
  const sync = () => {
    const percent = percentOf(editor.paintAlpha);
    input.value = percent;
    value.textContent = `${percent}%`;
    value.disabled = percent === 100;
    value.title = percent === 100 ? '' : 'Back to 100%';
    el.classList.toggle('on', percent < 100);
  };
  sync();
  return { el, sync };
}
