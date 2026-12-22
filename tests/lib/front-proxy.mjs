// A proxy in front of the page server of startStack: tests count the requests for the engine files
// there, give them other cache headers and delay them.
import http from 'node:http';

/**
 * Forwards to the server on `target` (port). Resolves with its own port and the paths of the
 * requests for engine files with their count. `cacheControl` replaces the header of the engine
 * files, `latency` (ms) delays every request.
 */
export async function frontProxy(target, { cacheControl, latency = 0 }) {
  const requests = new Map();
  const server = http.createServer((req, res) => {
    const [path] = req.url.split('?');
    const engineFile = path.startsWith('/engine/');
    if (engineFile) requests.set(path, (requests.get(path) ?? 0) + 1);
    const { url, method, headers } = req;
    const forward = http.request({ port: target, path: url, method, headers }, (answer) => {
      if (engineFile) answer.headers['cache-control'] = cacheControl;
      res.writeHead(answer.statusCode, answer.headers);
      answer.pipe(res);
    });
    forward.on('error', () => res.destroy());
    setTimeout(() => req.pipe(forward), latency);
  });
  await new Promise((resolve) => server.listen(0, resolve));
  return { port: server.address().port, requests };
}
