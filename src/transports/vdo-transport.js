import VDONinjaSDK from '@vdoninja/sdk/browser';
import { DEFAULT_STUN_ICE } from '../../server/stun-servers.mjs';

export async function connectVdoRoom({ room, password, streamId }, signal, { onTrack, onFailure } = {}) {
  signal.throwIfAborted();
  const sdk = new VDONinjaSDK({
    host: 'wss://wss.vdo.ninja',
    salt: 'roomcast_vdo_v1',
    label: 'Roomcast',
    password,
    debug: false,
    stunServers: [...DEFAULT_STUN_ICE],
    turnServers: false,
    forceTURN: false,
    autoRelay: false,
    autoRecover: false,
  });

  signal.addEventListener('abort', () => {
    void sdk.disconnect().catch(error => console.warn('[Roomcast][VDO] Disconnect failed:', error));
  }, { once: true });

  if (onTrack) {
    sdk.addEventListener('track', ({ detail }) => {
      if (detail?.track && (!detail.streamID || detail.streamID === streamId)) onTrack(detail.track);
    }, { signal });
  }
  if (onFailure) {
    sdk.addEventListener('connectionFailed', ({ detail }) => {
      onFailure(new Error(detail?.reason || 'VDO 备用连接失败。'));
    }, { signal });
  }

  await sdk.connect();
  signal.throwIfAborted();
  await sdk.joinRoom({ room, password });
  signal.throwIfAborted();
  return sdk;
}
