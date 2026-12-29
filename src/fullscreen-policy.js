export const FULLSCREEN_ELEMENT = 'element';
export const FULLSCREEN_VIDEO = 'video';
export const FULLSCREEN_UNSUPPORTED = 'unsupported';

export function pickFullscreenMode({ elementFullscreen = false, videoFullscreen = false } = {}) {
  if (elementFullscreen) return FULLSCREEN_ELEMENT;
  if (videoFullscreen) return FULLSCREEN_VIDEO;
  return FULLSCREEN_UNSUPPORTED;
}
