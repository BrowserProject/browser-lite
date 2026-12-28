import type { PdfViewer } from '@browser-lite/core';
import { setStatus } from '../toolbar.js';

/** Each visible PDF gets a sandbox and a private channel until navigation or detach. */
export const pdfViewer: PdfViewer = (request) => {
  const { container, signal, save } = request;
  const { port1, port2 } = new MessageChannel();
  const fail = () => {
    if (signal.aborted) return;
    container.textContent = 'Could not load the PDF viewer. ';
    const button = document.createElement('button');
    button.textContent = 'Download';
    button.onclick = save;
    container.append(button);
  };
  container.textContent = 'Opening PDF...';
  // A page can have many embedded documents below the fold.
  const observer = new IntersectionObserver((entries) => {
    if (!entries.some((entry) => entry.isIntersecting) || signal.aborted) return;
    observer.disconnect();
    void import('./host.js')
      .then(({ mount }) => {
        if (!signal.aborted) mount(request, port1, port2, fail);
      })
      .catch(fail);
  });
  observer.observe(container);
  signal.addEventListener(
    'abort',
    () => {
      observer.disconnect();
      port1.close();
      port2.close();
    },
    { once: true },
  );
  if (request.main && request.view.zoom !== 1)
    port1.postMessage({ type: 'zoom', factor: request.view.zoom });
  return {
    find: (text, options) => port1.postMessage({ type: 'find', text, ...options }),
    print: () => {
      setStatus('');
      port1.postMessage({ type: 'print' });
    },
    zoom: (factor) => port1.postMessage({ type: 'zoom', factor }),
  };
};
