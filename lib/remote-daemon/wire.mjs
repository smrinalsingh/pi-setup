import { only, requestIdOK } from './policy.mjs';

export const AUTH_LIMIT = 64 * 1024;
export const FRAME_LIMIT = 256 * 1024;

export function validHubEnvelope(message, ready) {
	if (!ready) {
		return only(message, ['t', 'hub']) && message.t === 'ready' && only(message.hub, ['name', 'version']) &&
			[message.hub.name, message.hub.version].every(v => typeof v === 'string' && v.length <= 200);
	}
	// A command with a usable reqId gets one reply. commandOf checks all its fields before dispatch.
	return (message?.t === 'pong' && only(message, ['t'])) || (message?.t === 'cmd' && requestIdOK(message.reqId));
}
