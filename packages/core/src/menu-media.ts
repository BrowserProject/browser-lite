import type { ContextMenuMedia } from './types.js';

const PICTURE_IN_PICTURE = ['unsupported', 'unavailable', 'available', 'active'] as const;

/** `media` of the engine's 'context-menu' event as {@link ContextMenuMedia}, null without one. */
export function menuMedia(
  value: unknown,
  videoFor: (id: number) => HTMLVideoElement | undefined,
  write: (image: Promise<Blob>) => void,
): ContextMenuMedia | null {
  if (!value || typeof value !== 'object') return null;
  const data = value as Record<string, unknown>;
  const pip = PICTURE_IN_PICTURE.find((state) => state === data.pictureInPicture);
  const id = Number(data.player);
  const video = data.type === 'video' && id > 0 ? videoFor(id) : undefined;
  return {
    type: data.type === 'audio' ? 'audio' : 'video',
    url: String(data.url ?? ''),
    canSave: !!data.canSave,
    copyVideoFrame:
      video && hasFrame(video)
        ? () => {
            if (videoFor(id) !== video || !hasFrame(video)) return;
            const image = framePNG(video);
            // A host without image clipboard support may leave the promise unread.
            image.catch(() => {});
            write(image);
          }
        : null,
    loop: !!data.loop,
    canLoop: !!data.canLoop,
    controls: !!data.controls,
    canToggleControls: !!data.canToggleControls,
    pictureInPicture: pip ?? 'unsupported',
  };
}

function hasFrame(video: HTMLVideoElement): boolean {
  return (
    video.readyState >= 2 &&
    video.videoWidth > 0 &&
    video.videoHeight > 0 &&
    !video.error &&
    !video.mediaKeys
  );
}

// Snapshot in the click. The host canvas enforces its origin check on encoding.
function framePNG(video: HTMLVideoElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('No canvas for the video frame');
    context.drawImage(video, 0, 0);
    canvas.toBlob((png) => {
      if (png) resolve(png);
      else reject(new Error('Could not encode the video frame'));
    }, 'image/png');
  });
}
