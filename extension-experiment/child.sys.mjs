import { setTimeout } from "resource://gre/modules/Timer.sys.mjs";

// one EventUtils scope per window, as WebDriver's shared/webdriver/Event.sys.mjs keeps it
const scopes = new WeakMap();
const DRAG_STEP_MS = 16;

function eventUtils(win) {
  let eu = scopes.get(win);
  if (!eu) {
    eu = { window: win, parent: win, _EU_Ci: Ci, _EU_Cc: Cc };
    Services.scriptloader.loadSubScript("chrome://remote/content/external/EventUtils.js", eu);
    scopes.set(win, eu);
  }
  return eu;
}

function deepActive(doc) {
  let a = doc.activeElement;
  for (let s = a?.openOrClosedShadowRoot; s?.activeElement; s = a.openOrClosedShadowRoot) a = s.activeElement;
  return a;
}

// the same classes as ax/collect.js protectionClass: protected fields always go through L0 and its per-key approval check
function isProtected(el) {
  if (!el || el.nodeType !== 1) return false;
  const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
  return (el.getAttribute("type") || "").toLowerCase() === "password" || /current-password|new-password|one-time-code|\bcc-/.test(ac);
}

// checked right before every key in this process, so a page cannot move focus between the check and the key
function stopReason(doc) {
  const el = deepActive(doc);
  if (el?.localName === "iframe" || el?.localName === "frame") return "focus moved to another frame during the action; nothing more was typed";
  if (isProtected(el)) return "focus moved to a protected field during the action; nothing more was typed";
  return null;
}

const mods = (m) => ({ shiftKey: m.shift, ctrlKey: m.ctrl, altKey: m.alt, metaKey: m.meta });
const keyArg = (key) => ([...key].length === 1 ? key : `KEY_${key}`);

function inView(win, { x, y }) {
  if (!(x >= 0 && y >= 0 && x <= win.innerWidth && y <= win.innerHeight)) throw new Error(`refused: (${x}, ${y}) is outside the frame's viewport`);
}

export class FfaTrustedChild extends JSWindowActorChild {
  async receiveMessage({ name, data }) {
    if (name === "ping") return {};
    const win = this.contentWindow;
    const doc = this.document;
    const eu = eventUtils(win);
    const at = (type, p, extra = {}) => eu.synthesizeMouseAtPoint(p.x, p.y, { type, ...mods(data.modifiers), ...extra }, win);
    switch (name) {
      case "mouse": {
        inView(win, data);
        at("mousemove", data);
        if (data.type === "move") return {};
        let prevented = false;
        for (let n = 1; n <= data.clickCount; n++) {
          prevented = at("mousedown", data, { clickCount: n, buttons: 1 }) || prevented;
          at("mouseup", data, { clickCount: n });
        }
        return { prevented };
      }
      case "drag": {
        data.path.forEach((p) => inView(win, p));
        const [start, ...rest] = data.path;
        at("mousemove", start);
        const prevented = at("mousedown", start, { buttons: 1 });
        for (const p of rest) {
          await new Promise((r) => setTimeout(r, DRAG_STEP_MS));
          at("mousemove", p, { buttons: 1 });
        }
        at("mouseup", rest.at(-1));
        return { prevented };
      }
      case "key": {
        const stopped = stopReason(doc);
        if (stopped) return { sent: 0, stopped };
        eu.synthesizeKey(keyArg(data.key), mods(data.modifiers), win);
        return { sent: 1 };
      }
      case "text": {
        let sent = 0;
        for (const ch of data.text) {
          const stopped = stopReason(doc);
          if (stopped) return { sent, stopped };
          if (ch === "\n") eu.synthesizeKey("KEY_Enter", {}, win);
          else if (ch === "\t") eu.synthesizeKey("KEY_Tab", {}, win);
          else eu.sendChar(ch, win);
          sent++;
        }
        return { sent };
      }
    }
    throw new Error(`refused: unknown message ${name}`);
  }
}
