import assert from 'node:assert/strict';
import test from 'node:test';
import { menuMedia } from '../dist/menu-media.js';

const data = { type: 'video', player: 7, url: 'blob:https://v.example/1' };
const video = () => ({ readyState: 2, videoWidth: 320, videoHeight: 240, currentTime: 1 });

test('Copy video frame requires a readable host video with a current picture', () => {
  const action = (item, element) => menuMedia(item, () => element, assert.fail).copyVideoFrame;
  assert.equal(action({ ...data, type: 'audio' }, video()), null);
  assert.equal(action({ ...data, player: 0 }, video()), null);
  assert.equal(action(data, undefined), null);
  for (const changes of [
    { readyState: 1 },
    { videoWidth: 0 },
    { videoHeight: 0 },
    { error: {} },
    { mediaKeys: {} },
  ]) {
    assert.equal(action(data, { ...video(), ...changes }), null);
    const element = video();
    const copy = action(data, element);
    Object.assign(element, changes);
    copy();
  }
});

test('a closed menu or a replaced player cannot copy another video', () => {
  let current = video();
  const media = menuMedia(data, () => current, assert.fail);
  assert.equal('player' in media, false);
  current = video();
  media.copyVideoFrame();
  current = undefined;
  media.copyVideoFrame();
});

test('Copy video frame starts the write during the click and respects canvas origin checks', async (t) => {
  t.after(() => {
    delete globalThis.document;
  });
  const element = video();
  let drawn;
  let encode;
  let denied = false;
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, 'canvas');
      return {
        getContext: () => ({
          drawImage: (source, x, y) => {
            drawn = [source, source.currentTime, x, y];
          },
        }),
        toBlob(done, type) {
          if (denied) throw new DOMException('Tainted canvas', 'SecurityError');
          assert.equal(type, 'image/png');
          assert.equal(this.width, 640);
          assert.equal(this.height, 360);
          encode = done;
        },
      };
    },
  };
  const writes = [];
  const media = menuMedia(
    data,
    (id) => (id === 7 ? element : undefined),
    (png) => writes.push(png),
  );
  assert.deepEqual(writes, []);
  Object.assign(element, { currentTime: 3, videoWidth: 640, videoHeight: 360 });
  media.copyVideoFrame();
  assert.deepEqual(drawn, [element, 3, 0, 0]);
  assert.equal(writes.length, 1);
  const png = new Blob(['frame'], { type: 'image/png' });
  encode(png);
  assert.equal(await writes[0], png);

  media.copyVideoFrame();
  encode(null);
  await assert.rejects(writes[1], /encode/);
  denied = true;
  media.copyVideoFrame();
  await assert.rejects(writes[2], { name: 'SecurityError' });
});
