#include "config.h"
#include "WebGLFrames.h"

#include "Compositor.h"
#include "Engine.h"
#include "EngineConfig.h"
#include <WebCore/WebGLFrameWay.h>
#include <emscripten/emscripten.h>

EM_JS(int, bl_webgl_can_send, (), {
    // WebKit copies the bitmap of a WebGL canvas late, a newer frame may be in it by then
    // (blTakeFrame in engine-pre.js)
    return !blWebKitHost && Module.blFrames && Module.blFrames.canSend() ? 1 : 0;
});

EM_JS(int, bl_webgl_last_sent, (), {
    return Module.blFrames ? Module.blFrames.lastSent() : 0;
});

EM_JS(int, bl_webgl_frame_arrived, (int frame), {
    return Module.blFrames && Module.blFrames.arrived(frame) ? 1 : 0;
});

EM_JS(void, bl_webgl_forget_frame, (int frame), {
    Module.blFrames.drop(frame);
});

namespace BrowserLite::WebGLFrames {

int lastSent()
{
    return bl_webgl_last_sent();
}

bool arrived(int frame)
{
    return !frame || bl_webgl_frame_arrived(frame);
}

} // namespace BrowserLite::WebGLFrames

using namespace BrowserLite;

WebGLFrameWay bl_webgl_frame_way()
{
    switch (engineConfig().webglFrames) {
    case EngineConfig::WebGLFrames::Auto:
        return WebGLFrameWay::Measured;
    case EngineConfig::WebGLFrames::Read:
        return WebGLFrameWay::ReadPixels;
    case EngineConfig::WebGLFrames::Bitmap:
        return WebGLFrameWay::Bitmap;
    }
    return WebGLFrameWay::Measured;
}

bool bl_webgl_frames_can_be_sent()
{
    if (!isEngineThread() || !Compositor::composites())
        return false;
    static bool opened;
    if (!std::exchange(opened, true)) {
        MAIN_THREAD_ASYNC_EM_ASM({
            Module.blOpenFrameChannel();
        });
    }
    return bl_webgl_can_send();
}

void bl_webgl_drop_frame(int frame)
{
    if (!Compositor::isRunning())
        return;
    if (Compositor::isCompositorThread())
        bl_webgl_forget_frame(frame);
    else {
        Compositor::dispatch([frame] {
            bl_webgl_forget_frame(frame);
        });
    }
}
