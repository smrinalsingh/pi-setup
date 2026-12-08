// The global WebSocket buffers a whole message before delivery. Keep the daemon's pre-auth
// and steady-state limits in the incremental transport, and validate its envelope before dispatch.
import { HubWebSocket } from '../remote-control/hub-websocket.ts';
import { AUTH_LIMIT, FRAME_LIMIT, validHubEnvelope } from './wire.mjs';

export class DaemonSocket extends HubWebSocket {
	ready = false;
	get frameLimit() { return this.ready ? FRAME_LIMIT : AUTH_LIMIT; }
	get writeLimit() { return FRAME_LIMIT; }

	acceptText(text) {
		if (!validHubEnvelope(JSON.parse(text), this.ready)) throw Error('invalid hub envelope');
		this.ready = true;
	}
}
