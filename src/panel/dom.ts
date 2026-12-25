const lastHtml = new WeakMap<Element, string>();

/**
 * Sets innerHTML only when it changed. Parts of the panel redraw every second
 * and replacing a button mid click loses the click. True if it changed.
 */
export function setHtml(el: Element, html: string): boolean {
  if (lastHtml.get(el) === html) return false;
  el.innerHTML = html;
  lastHtml.set(el, html);
  return true;
}
