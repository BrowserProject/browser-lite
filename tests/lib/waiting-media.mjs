/**
 * Makes the media elements of the host page load like those of Safari on iOS, which the browsers of
 * the tests cannot be set to, after WebKit's source (HTMLMediaElement::seekWithTolerance,
 * MediaElementSession::effectivePreloadForElement, MediaPlayerPrivateAVFoundation::seekToTarget):
 * a file stops at its metadata until play() or a seek with a preload below auto. A seek with preload
 * auto finds no player item: it never ends, and all later ones wait for it. For a context or page.
 */
export const withWaitingMedia = (target) =>
  target.addInitScript(() => {
    const media = HTMLMediaElement.prototype;
    const states = new WeakMap();
    const own = (name) => Object.getOwnPropertyDescriptor(media, name);
    const [ready, network, time, seeking] = [
      'readyState',
      'networkState',
      'currentTime',
      'seeking',
    ].map(own);
    const { load, play } = media;
    const stateOf = (element) => {
      let state = states.get(element);
      if (!state) {
        state = { loads: false, stuck: false, held: [] };
        states.set(element, state);
      }
      return state;
    };
    // Media Source has its data from the page
    const waits = (element) => !stateOf(element).loads && !element.currentSrc.startsWith('blob:');
    const start = (element) => {
      const state = stateOf(element);
      state.loads = true;
      for (const type of state.held.splice(0)) element.dispatchEvent(new Event(type));
    };
    const later = ['loadeddata', 'canplay', 'canplaythrough'];
    const watch = (element) => {
      if (!(element instanceof HTMLMediaElement) || states.has(element)) return;
      const state = stateOf(element);
      for (const type of later)
        element.addEventListener(
          type,
          (event) => {
            if (!event.isTrusted || !waits(element)) return;
            event.stopImmediatePropagation();
            state.held.push(type);
            element.dispatchEvent(new Event('suspend'));
          },
          { capture: true },
        );
    };
    const { createElement } = Document.prototype;
    Document.prototype.createElement = function (...args) {
      const element = createElement.apply(this, args);
      watch(element);
      return element;
    };
    Object.defineProperty(media, 'readyState', {
      get() {
        const state = ready.get.call(this);
        return waits(this) ? Math.min(state, 1) : state;
      },
    });
    Object.defineProperty(media, 'networkState', {
      get() {
        const state = network.get.call(this);
        return waits(this) && ready.get.call(this) > 0 ? 1 : state;
      },
    });
    Object.defineProperty(media, 'seeking', {
      get() {
        return stateOf(this).stuck || seeking.get.call(this);
      },
    });
    Object.defineProperty(media, 'currentTime', {
      get() {
        return time.get.call(this);
      },
      set(value) {
        const state = stateOf(this);
        if (this.readyState === 1 && waits(this)) {
          if (this.preload === 'auto') state.stuck = true;
          else start(this);
        }
        if (!state.stuck) time.set.call(this, value);
        else this.dispatchEvent(new Event('seeking'));
      },
    });
    media.load = function () {
      Object.assign(stateOf(this), { loads: false, stuck: false, held: [] });
      return load.call(this);
    };
    media.play = function () {
      const played = play.call(this);
      if (this.currentSrc) start(this);
      return played;
    };
  });
