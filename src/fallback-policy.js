export const P2P_CONNECT_TIMEOUT_MS = 20_000;
export const MEDIA_FIRST_FRAME_TIMEOUT_MS = 8_000;
export const MEDIA_DISCONNECT_GRACE_MS = 8_000;
export const CAMPUS_LOCAL_TIMEOUT_MS = 110_000;
export const CAMPUS_ANSWER_TIMEOUT_MS = 115_000;
export const CAMPUS_TOTAL_TIMEOUT_MS = 220_000;

export function watchPlayableFrame(video, ready, stream) {
  let disposed = false;
  const events = ['loadeddata', 'canplay', 'resize', 'playing'];
  const dispose = () => {
    disposed = true;
    for (const event of events) video.removeEventListener(event, check);
  };
  const check = () => {
    if (disposed || video.readyState < 2 || !video.videoWidth) return;
    if (!stream || (video.srcObject === stream && stream.getVideoTracks().length)) {
      dispose();
      ready();
    }
  };

  for (const event of events) video.addEventListener(event, check);
  check();
  return dispose;
}
