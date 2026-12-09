const W = window.wrappedJSObject;

const centre = (el) => {
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
};

function fire(el, Ctor, type, props) {
  const init = new W.Object();
  Object.assign(init, { bubbles: true, cancelable: true, composed: true }, props);
  if (props.dataTransfer) init.dataTransfer = props.dataTransfer;
  const ev = new W[Ctor](type, init);
  el.dispatchEvent(ev);
  return ev;
}

const mouse = (p, extra = {}) => ({
  clientX: p.x, clientY: p.y, screenX: p.x + window.mozInnerScreenX, screenY: p.y + window.mozInnerScreenY,
  button: 0, buttons: 0, ctrlKey: false, ...extra,
});
const ptr = (p, extra = {}) => ({ ...mouse(p, extra), pointerId: 1, pointerType: 'mouse', isPrimary: true });

function hoverAt(el, p) {
  fire(el, 'PointerEvent', 'pointerover', ptr(p));
  fire(el, 'PointerEvent', 'pointerenter', { ...ptr(p), bubbles: false });
  fire(el, 'MouseEvent', 'mouseover', mouse(p));
  fire(el, 'MouseEvent', 'mouseenter', { ...mouse(p), bubbles: false });
  fire(el, 'PointerEvent', 'pointermove', ptr(p));
  fire(el, 'MouseEvent', 'mousemove', mouse(p));
}

const ops = {
  ready: () => browser.runtime.sendMessage({ ready: true }),

  navigate(url) {
    browser.runtime.sendMessage({ navigate: url });
    return true;
  },

  click(sel, { ctrlKey = false } = {}) {
    const el = document.querySelector(sel);
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    const p = centre(el);
    hoverAt(el, p);
    fire(el, 'PointerEvent', 'pointerdown', ptr(p, { ctrlKey, buttons: 1 }));
    const md = fire(el, 'MouseEvent', 'mousedown', mouse(p, { ctrlKey, buttons: 1, detail: 1 }));
    if (!md.defaultPrevented && typeof el.focus === 'function') el.focus({ preventScroll: true });
    fire(el, 'PointerEvent', 'pointerup', ptr(p, { ctrlKey }));
    fire(el, 'MouseEvent', 'mouseup', mouse(p, { ctrlKey, detail: 1 }));
    fire(el, 'MouseEvent', 'click', mouse(p, { ctrlKey, detail: 1 }));
    return true;
  },

  hover(sel) {
    const el = document.querySelector(sel);
    hoverAt(el, centre(el));
    return true;
  },

  type(sel, text) {
    const el = document.querySelector(sel);
    el.focus();
    if ('setSelectionRange' in el) el.setSelectionRange(el.value.length, el.value.length);
    else {
      window.getSelection().selectAllChildren(el);
      window.getSelection().collapseToEnd();
    }
    const exec = [];
    for (const ch of text) {
      fire(el, 'KeyboardEvent', 'keydown', { key: ch });
      fire(el, 'KeyboardEvent', 'keypress', { key: ch, charCode: ch.charCodeAt(0) });
      exec.push(document.execCommand('insertText', false, ch));
      fire(el, 'KeyboardEvent', 'keyup', { key: ch });
    }
    return { exec };
  },

  setValue(sel, value, mode) {
    const el = document.querySelector(sel);
    if (mode === 'xray') el.value = value;
    else if (mode === 'page') el.wrappedJSObject.value = value;
    else Object.getOwnPropertyDescriptor(W.HTMLInputElement.prototype, 'value').set.call(el.wrappedJSObject, value);
    fire(el, 'Event', 'input', {});
    fire(el, 'Event', 'change', {});
    return true;
  },

  beforeinput(sel, data) {
    const el = document.querySelector(sel);
    el.focus();
    const ev = fire(el, 'InputEvent', 'beforeinput', { inputType: 'insertText', data });
    return { defaultPrevented: ev.defaultPrevented };
  },

  drag(srcSel, dstSel) {
    const src = document.querySelector(srcSel);
    const dst = document.querySelector(dstSel);
    const a = centre(src);
    const b = centre(dst);
    const html5 = src.draggable;
    const dt = html5 ? new W.DataTransfer() : null;
    fire(src, 'PointerEvent', 'pointerdown', ptr(a, { buttons: 1 }));
    fire(src, 'MouseEvent', 'mousedown', mouse(a, { buttons: 1 }));
    if (html5) fire(src, 'DragEvent', 'dragstart', { ...mouse(a), dataTransfer: dt });
    let over = src;
    for (let i = 1; i <= 5; i++) {
      const p = { x: a.x + ((b.x - a.x) * i) / 5, y: a.y + ((b.y - a.y) * i) / 5 };
      const t = document.elementFromPoint(p.x, p.y) ?? document.body;
      fire(t, 'PointerEvent', 'pointermove', ptr(p, { buttons: 1 }));
      fire(t, 'MouseEvent', 'mousemove', mouse(p, { buttons: 1 }));
      if (html5) {
        if (t !== over) fire(t, 'DragEvent', 'dragenter', { ...mouse(p), dataTransfer: dt });
        fire(t, 'DragEvent', 'dragover', { ...mouse(p), dataTransfer: dt });
      }
      over = t;
    }
    if (html5) {
      fire(over, 'DragEvent', 'drop', { ...mouse(b), dataTransfer: dt });
      fire(src, 'DragEvent', 'dragend', { ...mouse(b), dataTransfer: dt });
    }
    fire(over, 'PointerEvent', 'pointerup', ptr(b));
    fire(over, 'MouseEvent', 'mouseup', mouse(b));
    return true;
  },
};

window.addEventListener('message', async (e) => {
  if (e.source !== window || typeof e.data !== 'string') return;
  let msg;
  try { msg = JSON.parse(e.data); } catch { return; }
  if (msg.spike !== 'cmd') return;
  let reply;
  try { reply = { ok: await ops[msg.op](...msg.args) }; } catch (err) { reply = { error: String(err) }; }
  window.postMessage(JSON.stringify({ spike: 'reply', id: msg.id, ...reply }), '*');
});
