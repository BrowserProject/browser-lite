// The only inline script allowed by the demo's CSP. Only the opaque viewer
// frame can run it and only its parent can supply the trusted modules.
if (self.origin === 'null' && parent !== self) {
  addEventListener('message', async function boot(event) {
    if (event.source !== parent) return;
    removeEventListener('message', boot);
    const [port] = event.ports;
    const load = (source) => {
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      return import(url).finally(() => URL.revokeObjectURL(url));
    };
    try {
      const { library, viewer, reader, worker, css } = event.data;
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      document.adoptedStyleSheets = [sheet];
      await load(library);
      await load(viewer);
      (await load(reader)).open(port, worker);
    } catch {
      port.postMessage({ type: 'failed' });
    }
  });
}
