// Finished frames of the pages' WebGL canvases as bitmaps of the host browser, on their way from the
// engine thread to the compositor (engine/js/webgl-frames.js). The layer of the canvas carries only
// the frame's number (CoordinatedPlatformLayerBufferWebGL, patch 0280). Number and bitmap come on
// different ways, so a rendering update waits in the compositor until its bitmaps are there, like for
// its tiles.
#pragma once

namespace BrowserLite::WebGLFrames {

// Engine thread: number of the last frame sent, 0 for none
int lastSent();

// Compositor thread: whether this frame and all before it are there
bool arrived(int frame);

} // namespace BrowserLite::WebGLFrames
