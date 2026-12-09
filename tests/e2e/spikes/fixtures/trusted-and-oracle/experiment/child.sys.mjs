export class FfaSpikeChild extends JSWindowActorChild {
  receiveMessage({ name, data }) {
    const win = this.contentWindow;
    const eu = { window: win, parent: win, _EU_Ci: Ci, _EU_Cc: Cc };
    Services.scriptloader.loadSubScript('chrome://remote/content/external/EventUtils.js', eu);
    if (name === 'mouse') eu.synthesizeMouseAtPoint(data.x, data.y, data.type === 'move' ? { type: 'mousemove' } : {}, win);
    else if (name === 'text') eu.sendString(data.text, win);
    return { visibility: win.document.visibilityState, hasFocus: win.document.hasFocus() };
  }
}
