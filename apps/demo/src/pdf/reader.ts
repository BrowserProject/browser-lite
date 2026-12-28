// Loaded as a module in the opaque frame after the two PDF.js modules.
import type { PDFDocumentProxy } from 'pdfjs-dist';

declare const pdfjsLib: typeof import('pdfjs-dist');
declare const pdfjsViewer: typeof import('pdfjs-dist/legacy/web/pdf_viewer.mjs');

const element = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const status = element('status');
const scroll = element<HTMLDivElement>('scroll');
const page = element<HTMLInputElement>('page');
const query = element<HTMLInputElement>('query');
const dialog = document.querySelector('dialog') as HTMLDialogElement;
const password = element<HTMLInputElement>('password');

function message(text: string): void {
  status.textContent = text;
  status.hidden = !text;
}

function ask(unlock: (value: string | Error) => void, reason: number): void {
  element('prompt').textContent =
    reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD
      ? 'Incorrect password. Try again.'
      : 'Password required';
  password.value = '';
  const submit = () => {
    dialog.close();
    unlock(password.value);
    password.value = '';
  };
  element('unlock').onclick = submit;
  password.onkeydown = (event) => {
    if (event.key === 'Enter') submit();
  };
  dialog.oncancel = () => unlock(new Error('Cancelled'));
  dialog.showModal();
  password.focus();
}

// Print from the same document, including password protected and POST results.
// Release each canvas before starting the next page.
async function printPages(pdf: PDFDocumentProxy): Promise<void> {
  const paper = element('paper');
  if (paper.hasChildNodes()) return;
  const clear = () => {
    for (const image of paper.querySelectorAll('img')) URL.revokeObjectURL(image.src);
    paper.replaceChildren();
  };
  try {
    for (let index = 1; index <= pdf.numPages; index++) {
      message(`Preparing page ${index} of ${pdf.numPages}...`);
      const item = await pdf.getPage(index);
      const size = item.getViewport({ scale: 1 });
      const viewport = item.getViewport({
        scale: Math.min(2, 2048 / Math.max(size.width, size.height)),
      });
      const canvas = document.createElement('canvas');
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      await item.render({ canvas, viewport, intent: 'print' }).promise;
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve));
      canvas.width = canvas.height = 0;
      if (!blob) throw new Error();
      const image = new Image();
      image.src = URL.createObjectURL(blob);
      paper.append(image);
      await image.decode();
    }
    message('');
    window.addEventListener('afterprint', clear, { once: true });
    window.print();
  } catch {
    clear();
    message('Cannot print this file. Download it to print.');
  }
}

/** Commands and resources arrive on a private port from the demo. */
export function open(port: MessagePort, worker: string): void {
  const { PDFViewer, PDFLinkService, PDFFindController, EventBus } = pdfjsViewer;
  const eventBus = new EventBus();
  const linkService = new PDFLinkService({ eventBus });
  // No anchor in a document can navigate the host or the viewer.
  linkService.addLinkAttributes = (link, url) => {
    if (!/^https?:\/\//i.test(url)) return;
    link.href = '#';
    link.title = url;
    link.onclick = (event) => {
      event.preventDefault();
      if (event.isTrusted) port.postMessage({ type: 'link', url });
    };
  };
  const findController = new PDFFindController({ eventBus, linkService });
  const viewer = new PDFViewer({
    container: scroll,
    eventBus,
    linkService,
    findController,
    annotationMode: pdfjsLib.AnnotationMode.ENABLE,
    annotationEditorMode: pdfjsLib.AnnotationEditorType.DISABLE,
    maxCanvasPixels: 4_194_304,
    maxCanvasDim: 4096,
    enableDetailCanvas: true,
  });
  linkService.setViewer(viewer);
  let pdf: PDFDocumentProxy | undefined;
  let printPending = false;
  let zoom = 1;
  let hash = '';
  const fit = () => {
    viewer.currentScaleValue = 'page-width';
  };
  eventBus.on('pagesinit', () => {
    viewer.currentScaleValue = 'auto';
    if (zoom !== 1) viewer.currentScale *= zoom;
    if (hash) linkService.setHash(hash);
    message('');
    if (printPending) element('print').click();
  });
  eventBus.on('pagechanging', () => {
    page.value = String(viewer.currentPageNumber);
  });
  eventBus.on('scalechanging', ({ scale }: { scale: number }) => {
    element('scale').textContent = `${Math.round(scale * 100)}%`;
  });
  new ResizeObserver(() => {
    // Fitting to a hidden frame would shrink the document and reset its scroll position.
    if (!scroll.clientWidth || !scroll.clientHeight) return;
    const scale = viewer.currentScaleValue;
    if (pdf && ['auto', 'page-width'].includes(scale)) viewer.currentScaleValue = scale;
    viewer.update();
  }).observe(scroll);
  page.onchange = () => {
    if (pdf)
      viewer.currentPageNumber = Math.max(
        1,
        Math.min(pdf.numPages, Number.parseInt(page.value, 10) || 1),
      );
    page.value = String(viewer.currentPageNumber);
    scroll.focus();
  };
  page.onkeydown = (event) => {
    if (event.key === 'Enter') page.blur();
  };
  element('scale').onclick = fit;
  element('in').onclick = () => viewer.increaseScale();
  element('out').onclick = () => viewer.decreaseScale();
  element('save').onclick = () => port.postMessage({ type: 'save' });
  element('print').onclick = () => {
    printPending = !pdf;
    if (pdf) void printPages(pdf);
  };
  // PDF.js rounds every scale to hundredths. Measure from the first span so
  // small moves accumulate, and refresh even long documents only once per frame.
  let scalePerPixel = 0;
  let target = 0;
  let origin: [number, number] = [0, 0];
  let pending: number | undefined;
  const applyPinch = () => {
    pending = undefined;
    viewer.updateScale({ scaleFactor: target / viewer.currentScale, drawingDelay: 250, origin });
  };
  scroll.addEventListener('touchstart', (event) => {
    const [a, b] = event.touches;
    if (!a || !b || event.touches.length !== 2) return;
    const span = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    scalePerPixel = span ? viewer.currentScale / span : 0;
  });
  scroll.addEventListener(
    'touchmove',
    (event) => {
      const [a, b] = event.touches;
      if (!a || !b || event.touches.length !== 2) return;
      event.preventDefault();
      const span = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      if (!span) return;
      if (!scalePerPixel) scalePerPixel = viewer.currentScale / span;
      target = scalePerPixel * span;
      origin = [(a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2];
      pending ??= requestAnimationFrame(applyPinch);
    },
    { passive: false },
  );
  const finishPinch = () => {
    scalePerPixel = 0;
    if (pending !== undefined) {
      cancelAnimationFrame(pending);
      applyPinch();
    }
  };
  scroll.addEventListener('touchend', finishPinch);
  scroll.addEventListener('touchcancel', finishPinch);
  scroll.addEventListener(
    'wheel',
    (event) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      viewer.updateScale({
        scaleFactor: Math.exp(-event.deltaY / 300),
        drawingDelay: 200,
        origin: [event.clientX, event.clientY],
      });
    },
    { passive: false },
  );

  const find = (text: string, backwards = false, again = false) => {
    query.value = text;
    if (!text) element('matches').textContent = '';
    eventBus.dispatch(text ? 'find' : 'findbarclose', {
      source: window,
      type: again ? 'again' : '',
      query: text,
      findPrevious: backwards,
      highlightAll: true,
    });
  };
  const report = ({
    matchesCount: { current, total },
  }: {
    matchesCount: { current: number; total: number };
  }) => {
    element('matches').textContent = query.value ? `${current} / ${total}` : '';
    port.postMessage({ type: 'found', text: query.value, index: current, matches: total });
  };
  eventBus.on('updatefindmatchescount', report);
  eventBus.on('updatefindcontrolstate', report);
  element('find').onclick = () => {
    element('search').hidden = false;
    query.select();
    query.focus();
  };
  element('close').onclick = () => {
    element('search').hidden = true;
    find('');
    scroll.focus();
  };
  element('next').onclick = () => find(query.value, false, true);
  element('prev').onclick = () => find(query.value, true, true);
  query.oninput = () => find(query.value);
  document.onkeydown = (event) => {
    if (event.key === 'Enter' && event.target === query) find(query.value, event.shiftKey, true);
    if (event.key === 'Escape' && !element('search').hidden) element('close').click();
    if (!event.ctrlKey && !event.metaKey) return;
    const action = new Map([
      ['f', 'find'],
      ['s', 'save'],
      ['p', 'print'],
      ['+', 'in'],
      ['=', 'in'],
      ['-', 'out'],
      ['0', 'scale'],
    ]).get(event.key);
    if (action) {
      event.preventDefault();
      element(action).click();
    }
  };

  class Assets {
    fetch({ filename }: { filename: string }): Promise<Uint8Array> {
      return new Promise((resolve, reject) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data }) => {
          port1.close();
          if (data) resolve(new Uint8Array(data));
          else reject(new Error('Missing PDF resource'));
        };
        port.postMessage({ type: 'asset', name: filename }, [port2]);
      });
    }
  }
  async function read(file: File | null, url: string): Promise<void> {
    if (!file) {
      message('PDF download failed.');
      return;
    }
    element('name').textContent = file.name;
    hash = url.split('#')[1] ?? '';
    const source = URL.createObjectURL(new Blob([worker], { type: 'text/javascript' }));
    // Let PDF.js fall back to its local worker if the host refuses a nested
    // module worker in an opaque frame.
    pdfjsLib.GlobalWorkerOptions.workerSrc = source;
    const task = pdfjsLib.getDocument({
      data: await file.arrayBuffer(),
      docBaseUrl: url,
      enableXfa: false,
      useWorkerFetch: false,
      BinaryDataFactory: Assets,
      useSystemFonts: false,
      disableWorkerRendering: true,
      canvasMaxAreaInBytes: 16_777_216,
    });
    task.onPassword = ask;
    pdf = await task.promise;
    URL.revokeObjectURL(source);
    element('pages').textContent = `/ ${pdf.numPages}`;
    linkService.setDocument(pdf);
    viewer.setDocument(pdf);
  }
  port.onmessage = ({ data }) => {
    if (data.type === 'file')
      void read(data.file, data.url).catch(() => message('Cannot open this PDF.'));
    if (data.type === 'print') element('print').click();
    if (data.type === 'find') find(data.text, data.backwards, data.again);
    if (data.type === 'zoom') {
      if (pdf) viewer.currentScale *= data.factor / zoom;
      zoom = data.factor;
    }
  };
  port.postMessage({ type: 'ready' });
}
