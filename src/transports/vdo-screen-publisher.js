import { connectVdoRoom } from './vdo-transport.js';
import { createVdoPublisherDiagnostics } from './vdo-publisher-diagnostics.js';
import { createVideoEncoderGuard } from '../video-frame-balance.js';

function randomHex(bytes) {
  const values = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(values, value => value.toString(16).padStart(2, '0')).join('');
}

function stopTracks(tracks) {
  for (const track of tracks) {
    try { track.stop(); } catch {}
  }
}

function cloneMediaStream(source) {
  if (!source?.active) throw new TypeError('Roomcast VDO Publisher 需要有效的 MediaStream。');
  const tracks = [];
  try {
    for (const track of source.getTracks()) {
      if (track.readyState === 'ended') continue;
      const clone = track.clone();
      tracks.push(clone);
      if (track.kind === 'video' && 'contentHint' in clone) clone.contentHint = track.contentHint || '';
    }
    if (!tracks.some(track => track.kind === 'video')) throw new Error('Roomcast 屏幕流没有可用的视频轨。');
    return new MediaStream(tracks);
  } catch (error) {
    stopTracks(tracks);
    throw error;
  }
}

export async function publishVdoScreen(sourceStream, quality, signal) {
  signal.throwIfAborted();
  const descriptor = Object.freeze({
    version: 1,
    room: `roomcast_${randomHex(16)}`,
    streamId: `screen_${randomHex(16)}`,
    password: randomHex(32),
  });
  const isolatedStream = cloneMediaStream(sourceStream);
  const tracks = isolatedStream.getTracks();
  const encoderGuards = new WeakMap();
  let sdk;
  const diagnostics = createVdoPublisherDiagnostics({
    getConnections: () => [...sdk.connections.values()]
      .map(connections => connections.publisher?.pc)
      .filter(pc => pc && pc.connectionState !== 'closed'),
    sourceStream,
    isolatedStream,
    onVideoStats: async (pc, outbound) => {
      const senders = pc.getSenders().filter(sender => sender.track?.kind === 'video');
      if (senders.length !== 1 || outbound.length !== 1) return { status: 'ambiguous' };
      const sender = senders[0];
      let guard = encoderGuards.get(sender);
      if (!guard) {
        guard = createVideoEncoderGuard(quality);
        encoderGuards.set(sender, guard);
      }
      return guard.apply(sender, outbound[0], () => signal.aborted);
    },
  });
  signal.addEventListener('abort', () => {
    diagnostics.stop();
    stopTracks(tracks);
  }, { once: true });
  window.roomcastVdoDiagnostics = diagnostics.snapshot;

  sdk = await connectVdoRoom(descriptor, signal);
  signal.throwIfAborted();
  const bitrate = Number(quality.bitrate);
  await sdk.publish(isolatedStream, {
    streamID: descriptor.streamId,
    room: descriptor.room,
    password: descriptor.password,
    label: 'Roomcast',
    media: {
      video: {
        codec: 'H264',
        frameRate: Math.max(1, Math.min(120, Number(quality.fps) || 30)),
        ...(Number.isFinite(bitrate) && bitrate > 0 ? { maxBitrate: bitrate * 1000 } : {}),
      },
    },
  });
  signal.throwIfAborted();
  diagnostics.start();
  return descriptor;
}
