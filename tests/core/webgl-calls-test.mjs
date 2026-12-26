// The short way of WebGL calls (docs/architecture.md, WebGL): a page calls uniforms, binds and draws with
// arguments of every kind, repeats what is set already, deletes what is bound and changes between two
// contexts that share one of the host. Errors, exceptions, state and pixels are those of the browser
// itself, which runs the same page. Left out: offsets of drawElements below 0 or from 2^32, which the
// engine cuts to 32 bits (another error, or a draw from the start).
//
//   node tests/core/webgl-calls-test.mjs [engine-dir]
import {
  BROWSER,
  SWIFTSHADER,
  check,
  collect,
  finish,
  launch,
  openHost,
  serve,
  startStack,
  timeLimit,
  workersHaveWebGL,
} from '../lib/index.mjs';

timeLimit();

const PAGE = `<!doctype html><title>WebGL calls</title><body><script>
const version = Number(location.search.slice(1));
const results = {};
function context() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 8;
  document.body.append(canvas);
  return canvas.getContext(version === 2 ? 'webgl2' : 'webgl', { antialias: false, preserveDrawingBuffer: true });
}
// Every uniform and attribute counts, else a compiler removes it, but too little for a pixel
function program(gl) {
  const p = gl.createProgram();
  for (const [type, source] of [
    [gl.VERTEX_SHADER, 'attribute vec4 p; attribute vec4 q; uniform mat4 m; uniform vec4 v4; uniform vec2 v2; void main() { gl_Position = m * p + v4 + vec4(v2, 0.0, 0.0) + q * 1e-20; }'],
    [gl.FRAGMENT_SHADER, 'precision highp float; uniform float f; uniform vec3 v3; uniform vec3 a[3]; uniform int i; uniform ivec3 iv; uniform sampler2D s; uniform mat3 m3;' +
      'void main() { gl_FragColor = vec4(v3 + f * 1e-20 + a[1] * 1e-20 + float(i + iv.y) * 1e-20 + m3[1], 1.0) + texture2D(s, vec2(0.5)); }'],
  ]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(p, shader);
  }
  gl.bindAttribLocation(p, 0, 'p');
  gl.bindAttribLocation(p, 1, 'q');
  gl.linkProgram(p);
  return p;
}
const plain = (value) => (value && value.length !== undefined && typeof value !== 'string' ? Array.from(value, String) : String(value));
const gl = context();
const p = program(gl);
gl.useProgram(p);
const at = (name) => gl.getUniformLocation(p, name);
const L = Object.fromEntries(['f', 'v2', 'v3', 'v4', 'm', 'm3', 'a', 'a[1]', 'i', 'iv', 's'].map((name) => [name, at(name)]));
// The exception or error of a call, and what it set
function call(name, run, read) {
  let outcome = '';
  try {
    outcome = String(run());
  } catch (error) {
    outcome = error.name;
  }
  results[name] = [outcome, gl.getError(), read ? plain(read()) : ''];
}
const uniform = (name) => () => gl.getUniform(p, L[name]);

const detached = new Float32Array([7, 8, 9]);
structuredClone(detached.buffer, { transfer: [detached.buffer] });
const growing = new Float32Array(new ArrayBuffer(12, { maxByteLength: 24 }));
growing.set([4, 5, 6]);
let order = '';
const object = (name, value) => ({ valueOf() { order += name; return value; } });
for (const [name, value] of Object.entries({ int: 3, double: 1.5, string: '2.5', yes: true, nothing: null, missing: undefined, nan: NaN, infinite: -Infinity,
  large: 1e300, below: -1e300, roundsUp: 3.4028235677973366e38, tiny: 1e-60, zero: -0, object: object('f', 6), text: 'x' }))
  call('uniform1f ' + name, () => gl.uniform1f(L.f, value), uniform('f'));
call('uniform1f symbol', () => gl.uniform1f(L.f, Symbol('x')), uniform('f'));
call('uniform1f without a location', () => gl.uniform1f(null, 1));
call('uniform1f with an undefined location', () => gl.uniform1f(undefined, 1));
call('uniform1f of an object', () => gl.uniform1f({}, 1));
call('uniform1f with one argument', () => gl.uniform1f(L.f));
call('uniform1f with a third argument', () => gl.uniform1f(L.f, 4, 5), uniform('f'));
call('uniform1f of a vector', () => gl.uniform1f(L.v3, 4));
call('uniform1f of an integer', () => gl.uniform1f(L.i, 4));
call('uniform1f on an object', () => gl.uniform1f.call({}, L.f, 4));
call('uniform2f', () => gl.uniform2f(L.v2, 0.25, 0), uniform('v2'));
call('uniform3f', () => gl.uniform3f(L.v3, 1, 2, 3.5), uniform('v3'));
call('uniform4f', () => gl.uniform4f(L.v4, 1, 2, 3, 4), uniform('v4'));
call('uniform4f in order', () => gl.uniform4f(L.v4, object('a', 1), object('b', 2), 3, object('c', 4)) + order, uniform('v4'));
for (const [name, value] of Object.entries({ array: new Float32Array([1, 2, 3]), part: new Float32Array([9, 1, 2, 3, 9]).subarray(1, 4), list: [4, '5', 6.5], short: new Float32Array(2),
  long: new Float32Array([1, 2, 3, 4, 5, 6]), odd: new Float32Array(4), empty: new Float32Array(0), detached, growing, doubles: new Float64Array([3, 2, 1]), nothing: null, number: 3 })) {
  call('uniform3fv ' + name, () => gl.uniform3fv(L.v3, value), uniform('v3'));
  call('uniform3fv of an array, ' + name, () => gl.uniform3fv(L.a, value), uniform('a[1]'));
}
call('uniform1fv', () => gl.uniform1fv(L.f, new Float32Array([8])), uniform('f'));
call('uniform2fv', () => gl.uniform2fv(L.v2, new Float32Array([0.5, 0.25])), uniform('v2'));
call('uniform4fv', () => gl.uniform4fv(L.v4, new Float32Array([5, 6, 7, 8])), uniform('v4'));
call('uniform1iv', () => gl.uniform1iv(L.i, new Int32Array([-8])), uniform('i'));
call('uniform3iv', () => gl.uniform3iv(L.iv, new Int32Array([1, -2, 3])), uniform('iv'));
call('uniform3iv of a list', () => gl.uniform3iv(L.iv, [1.9, '2', -3]), uniform('iv'));
for (const [name, value] of Object.entries({ int: 2, double: 2.9, negative: -1, string: '3', large: 4294967297 }))
  call('uniform1i ' + name, () => gl.uniform1i(L.i, value), uniform('i'));
call('uniform1i of a sampler beyond the units', () => gl.uniform1i(L.s, 100000));
const matrix = Float32Array.from({ length: 16 }, (_, i) => i + 0.5);
for (const [name, transpose] of Object.entries({ no: false, yes: true, zero: 0, one: 1 }))
  call('uniformMatrix4fv transpose ' + name, () => gl.uniformMatrix4fv(L.m, transpose, matrix), uniform('m'));
call('uniformMatrix4fv of 9', () => gl.uniformMatrix4fv(L.m, false, matrix.subarray(0, 9)));
call('uniformMatrix4fv of 32', () => gl.uniformMatrix4fv(L.m, false, new Float32Array(32)));
call('uniformMatrix3fv', () => gl.uniformMatrix3fv(L.m3, false, matrix.subarray(0, 9)), uniform('m3'));
if (version === 2) {
  call('uniform3fv from an offset', () => gl.uniform3fv(L.v3, matrix, 2, 3), uniform('v3'));
  call('uniform3fv from a large offset', () => gl.uniform3fv(L.v3, matrix, 20), uniform('v3'));
  call('uniformMatrix3fv from an offset', () => gl.uniformMatrix3fv(L.m3, true, matrix, 4, 9), uniform('m3'));
}
const other = program(gl);
const foreign = gl.getUniformLocation(other, 'f');
call('uniform of another program', () => gl.uniform1f(foreign, 1));
gl.useProgram(other);
gl.linkProgram(other);
call('uniform of a program linked again', () => gl.uniform1f(foreign, 1));
call('useProgram twice', () => { gl.useProgram(p); gl.useProgram(p); }, () => gl.getParameter(gl.CURRENT_PROGRAM) === p);
call('useProgram not linked', () => gl.useProgram(gl.createProgram()), () => gl.getParameter(gl.CURRENT_PROGRAM) === p);

// State set twice, deleted while bound, bound again
const texture = (color) => {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(color));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  return t;
};
const bound = () => [gl.TEXTURE_BINDING_2D, gl.TEXTURE_BINDING_CUBE_MAP].map((name) => { const t = gl.getParameter(name); return t === red ? 'red' : t === green ? 'green' : t; });
const red = texture([255, 0, 0, 0]);
const green = texture([0, 255, 0, 0]);
call('bindTexture twice', () => { gl.bindTexture(gl.TEXTURE_2D, red); gl.bindTexture(gl.TEXTURE_2D, red); }, bound);
call('bindTexture of another target', () => gl.bindTexture(gl.TEXTURE_CUBE_MAP, red), bound);
call('bindTexture on two units', () => { gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, green); gl.activeTexture(gl.TEXTURE1); gl.activeTexture(gl.TEXTURE0); }, bound);
call('activeTexture beyond the units', () => gl.activeTexture(gl.TEXTURE0 + 10000), () => gl.getParameter(gl.ACTIVE_TEXTURE));
// Firefox gives INVALID_VALUE instead of INVALID_ENUM
results['activeTexture beyond the units'][1] = results['activeTexture beyond the units'][1] !== 0;
call('activeTexture of a string', () => gl.activeTexture(String(gl.TEXTURE1)), bound);
call('a deleted texture leaves its units', () => { gl.deleteTexture(green); }, bound);
call('a deleted texture cannot come back', () => gl.bindTexture(gl.TEXTURE_2D, green), bound);
call('another one after it', () => { gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, null); gl.bindTexture(gl.TEXTURE_2D, red); }, bound);
call('enable twice', () => { gl.enable(gl.BLEND); gl.enable(gl.BLEND); gl.disable(gl.BLEND); gl.enable(gl.BLEND); }, () => gl.isEnabled(gl.BLEND));
call('disable twice', () => { gl.disable(gl.BLEND); gl.disable(gl.BLEND); }, () => gl.isEnabled(gl.BLEND));
call('enable of what is not there', () => gl.enable(1), () => gl.isEnabled(gl.BLEND));
const enabled = () => [0, 1, 2].map((i) => gl.getVertexAttrib(i, gl.VERTEX_ATTRIB_ARRAY_ENABLED));
call('enableVertexAttribArray twice', () => { gl.enableVertexAttribArray(0); gl.enableVertexAttribArray(0); gl.enableVertexAttribArray(2); }, enabled);
call('disableVertexAttribArray', () => { gl.disableVertexAttribArray(2); gl.disableVertexAttribArray(2); gl.disableVertexAttribArray(1); }, enabled);
call('enableVertexAttribArray beyond', () => gl.enableVertexAttribArray(1000), enabled);
const vertices = gl.createBuffer(), gone = gl.createBuffer();
call('bindBuffer', () => { gl.bindBuffer(gl.ARRAY_BUFFER, gone); gl.deleteBuffer(gone); }, () => gl.getParameter(gl.ARRAY_BUFFER_BINDING));
call('bindBuffer of a deleted one', () => gl.bindBuffer(gl.ARRAY_BUFFER, gone), () => gl.getParameter(gl.ARRAY_BUFFER_BINDING));
call('bindBuffer of another object', () => gl.bindBuffer(gl.ARRAY_BUFFER, red));
gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
const indices = gl.createBuffer();
gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2]), gl.STATIC_DRAW);
call('vertexAttribPointer of a wrong size', () => gl.vertexAttribPointer(0, 5, gl.FLOAT, false, 0, 0));
call('vertexAttribPointer below 0', () => gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, -4));

function prepare() {
  gl.uniformMatrix4fv(L.m, false, new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]));
  gl.uniform4f(L.v4, 0, 0, 0, 0);
  gl.uniform2f(L.v2, 0, 0);
  gl.uniform1i(L.s, 0);
  gl.uniform3f(L.v3, 0, 0, 1);
  gl.uniformMatrix3fv(L.m3, false, new Float32Array(9));
}
const pixel = () => { const data = new Uint8Array(4); gl.readPixels(4, 4, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, data); return data; };
const clear = () => { gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); };
prepare();
for (const [name, draw] of Object.entries({
  drawArrays: () => gl.drawArrays(gl.TRIANGLES, 0, 3),
  'drawArrays of a string': () => gl.drawArrays(gl.TRIANGLES, 0, '3'),
  'drawArrays below 0': () => gl.drawArrays(gl.TRIANGLES, -1, 3),
  'drawArrays beyond': () => gl.drawArrays(gl.TRIANGLES, 0, 30),
  'drawArrays of what is not there': () => gl.drawArrays(100, 0, 3),
  drawElements: () => gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_SHORT, 0),
  'drawElements at an odd offset': () => gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_SHORT, 1),
})) {
  clear();
  call(name, draw, pixel);
}

// Vertex arrays keep their own enabled attributes
const extension = version === 1 && gl.getExtension('OES_vertex_array_object');
const arrays = version === 2 ? { create: () => gl.createVertexArray(), bind: (a) => gl.bindVertexArray(a), remove: (a) => gl.deleteVertexArray(a) }
  : { create: () => extension.createVertexArrayOES(), bind: (a) => extension.bindVertexArrayOES(a), remove: (a) => extension.deleteVertexArrayOES(a) };
const array = arrays.create();
call('a new vertex array has nothing enabled', () => { arrays.bind(array); arrays.bind(array); gl.enableVertexAttribArray(1); }, enabled);
call('the default one again', () => { arrays.bind(null); arrays.bind(null); }, enabled);
call('a deleted one leaves the default', () => { arrays.bind(array); arrays.remove(array); }, enabled);
clear();
call('draws with the default one', () => gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_SHORT, 0), pixel);

// A second context on the same context of the host: the first one's state is as it was
const second = context();
second.activeTexture(second.TEXTURE1);
second.bindTexture(second.TEXTURE_2D, second.createTexture());
second.enable(second.BLEND);
second.enableVertexAttribArray(1);
call('after calls of another context', () => { gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, red); gl.disable(gl.BLEND); gl.enableVertexAttribArray(0); }, () => [...bound(), ...enabled(), gl.isEnabled(gl.BLEND)]);
clear();
call('draws after another context', () => gl.drawArrays(gl.TRIANGLES, 0, 3), pixel);
results['the other context'] = [second.getError(), second.isEnabled(second.BLEND), second.getParameter(second.ACTIVE_TEXTURE) - second.TEXTURE0, second.getVertexAttrib(1, second.VERTEX_ATTRIB_ARRAY_ENABLED)];
gl.getExtension('WEBGL_lose_context').loseContext();
call('after a loss', () => { gl.uniform1f(L.f, 1); gl.drawArrays(gl.TRIANGLES, 0, 3); gl.bindTexture(gl.TEXTURE_2D, red); });
console.log('RESULT done=' + encodeURIComponent(JSON.stringify(results)));
</script>`;

const { url: siteURL } = await serve((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE);
});
const stack = await startStack({ token: 'webgl-calls-token-0123456789' });
const browser = await launch({ args: SWIFTSHADER });
if (!(await workersHaveWebGL(browser))) {
  console.log(`skip webgl-calls (no WebGL in the workers of ${BROWSER})`);
  await browser.close();
  finish();
}
const outcomes = async (page) => {
  const text = await collect(page).wait('done');
  return text ? JSON.parse(decodeURIComponent(text)) : null;
};
for (const version of [1, 2]) {
  const page = await browser.newPage();
  const native = outcomes(page);
  await page.goto(`${siteURL}?${version}`);
  const expected = await native;
  await page.close();
  const host = await browser.newPage();
  const engine = outcomes(host);
  await openHost(host, stack.app({ url: `${siteURL}?${version}` }));
  const actual = await engine;
  check(`WebGL ${version}: the page ran`, !!expected && !!actual, `${!!expected} ${!!actual}`);
  const names = Object.keys(expected ?? {});
  const wrong = names.filter(
    (name) => JSON.stringify(actual?.[name]) !== JSON.stringify(expected[name]),
  );
  check(
    `WebGL ${version}: ${names.length} calls like the browser's own`,
    names.length > 90 && !wrong.length,
    wrong
      .map(
        (name) => `${name}: ${JSON.stringify(actual?.[name])}, ${JSON.stringify(expected[name])}`,
      )
      .join('; '),
  );
  await host.close();
}
await browser.close();
finish();
