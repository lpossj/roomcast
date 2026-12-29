import { connectVdoRoom } from './vdo-transport.js';

const validId = /^[A-Za-z0-9_]{8,128}$/;

export async function openVdoScreen(input, { signal, onTrack, onFailure }) {
  if (input?.version !== 1) throw new TypeError('VDO descriptor version is invalid.');
  const room = String(input.room ?? '').trim();
  const streamId = String(input.streamId ?? '').trim();
  const password = String(input.password ?? '').trim();
  if (!validId.test(room) || !validId.test(streamId) || !/^[a-f0-9]{64}$/.test(password)) {
    throw new TypeError('VDO descriptor format is invalid.');
  }

  const sdk = await connectVdoRoom({ room, password, streamId }, signal, { onTrack, onFailure });
  signal.throwIfAborted();
  const pc = await sdk.view(streamId, {
    audio: true,
    video: true,
    label: 'Roomcast',
    downloads: false,
    allowresources: false,
  });
  if (signal.aborted) {
    pc?.close();
    signal.throwIfAborted();
  }
  if (typeof pc?.getStats !== 'function') throw new Error('VDO 未返回有效的媒体 PeerConnection。');
  return pc;
}
