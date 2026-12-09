globalThis.loaded = (tabId) => new Promise((resolve) => {
  const check = async () => {
    const t = await browser.tabs.get(tabId);
    if (t.status === 'complete' && t.url !== 'about:blank') resolve(t); else setTimeout(check, 50);
  };
  check();
});

globalThis.probe = async (dataUrl, points = []) => {
  const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const g = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d');
  g.drawImage(bmp, 0, 0);
  return { w: bmp.width, h: bmp.height, px: points.map(([x, y]) => [...g.getImageData(x, y, 1, 1).data.slice(0, 3)]) };
};
