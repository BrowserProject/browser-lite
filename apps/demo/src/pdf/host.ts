import type { PdfViewer } from '@browser-lite/core';
import library from 'pdfjs-dist/legacy/build/pdf.min.mjs?raw';
import worker from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?raw';
import styles from 'pdfjs-dist/legacy/web/pdf_viewer.css?raw';
import viewer from 'pdfjs-dist/legacy/web/pdf_viewer.mjs?raw';
import { renderIcons } from '../icons.js';
import boot from './boot.js?raw';
import theme from './reader.css?raw';
import html from './reader.html?raw';
import reader from './reader.ts?source';

// Only files in the build, never a URL or a path from the document.
const assets = new Map(
  Object.entries(
    import.meta.glob<string>(
      '../../../../node_modules/pdfjs-dist/{standard_fonts/*.{ttf,pfb},cmaps/*.bcmap,wasm/{openjpeg,jbig2}.wasm}',
      { eager: true, query: '?url&no-inline', import: 'default' },
    ),
  ).map(([path, url]) => [path.split('/').pop(), url]),
);

async function asset(name: string, port: MessagePort, signal: AbortSignal): Promise<void> {
  try {
    const url = assets.get(name);
    if (!url) throw new Error();
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error();
    const bytes = await response.arrayBuffer();
    port.postMessage(bytes, [bytes]);
  } catch {
    port.postMessage(null);
  } finally {
    port.close();
  }
}

/** Load the viewer only into a sandbox with an opaque origin and no network access. */
export function mount(
  request: Parameters<PdfViewer>[0],
  port: MessagePort,
  peer: MessagePort,
): void {
  const { container, view, signal, file, save, found } = request;
  const frame = document.createElement('iframe');
  frame.title = 'PDF viewer';
  frame.sandbox.add('allow-scripts', 'allow-modals');
  frame.style.cssText = 'display:block;width:100%;height:100%;border:0';
  const template = document.createElement('template');
  template.innerHTML = html.slice(html.indexOf('<body>') + 6, html.indexOf('</body>'));
  renderIcons(template.content);
  const policy = html
    .slice(0, html.indexOf('<body>'))
    .replace('HASH', "'sha256-QJrJHtRHBE51/gVzYArm6biNzE7GQqh8Y2ay/GR9BLY='");
  frame.srcdoc = `${policy}<body>${template.innerHTML}<script>${boot}</script></body></html>`;
  const fail = () => {
    container.textContent = 'Cannot open this PDF. ';
    const button = document.createElement('button');
    button.textContent = 'Download';
    button.onclick = save;
    container.append(button);
  };
  const timeout = setTimeout(fail, 30000);
  signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
  port.onmessage = ({ data, ports }) => {
    if (signal.aborted || !data) return;
    if (data.type === 'ready') {
      clearTimeout(timeout);
      void file.then((value) => port.postMessage({ type: 'file', file: value, url: request.url }));
    } else if (data.type === 'failed') {
      clearTimeout(timeout);
      fail();
    } else if (data.type === 'asset' && ports[0]) void asset(data.name, ports[0], signal);
    else if (data.type === 'found' && typeof data.text === 'string')
      found({
        text: data.text,
        index: Number(data.index) || 0,
        matches: Number(data.matches) || 0,
        more: false,
      });
    else if (document.activeElement === frame && navigator.userActivation.isActive) {
      if (data.type === 'save') save();
      if (
        data.type === 'link' &&
        typeof data.url === 'string' &&
        /^https?:\/\//i.test(data.url) &&
        URL.canParse(data.url)
      )
        view.load(new URL(data.url).href);
    }
  };
  frame.addEventListener(
    'load',
    () => {
      frame.contentWindow?.postMessage(
        { library, viewer, reader, worker, css: styles + '\n' + theme },
        '*',
        [peer],
      );
    },
    { once: true },
  );
  container.replaceChildren(frame);
}
