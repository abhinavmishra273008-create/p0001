/**
 * Authenticates a browser WebSocket before it receives any data.
 *
 * - Rejects upgrades whose Origin is not allowed (cross-site WebSocket hijacking).
 * - Accepts a valid session from the upgrade request (Authorization header or cookie).
 * - Otherwise waits for a first message `{ type: 'auth', token }`. The token is
 *   never read from the URL, so it does not appear in proxy or access logs.
 * - Closes with 1008 on a bad token or if no auth arrives within `timeoutMs`.
 *
 * `onAuthed()` runs once when the socket is accepted. `onMessage(text)` receives
 * every message after that. `onClose()` runs only for accepted sockets.
 */
export function authenticateWebSocket(socket, req, {
    isOriginAllowed,
    hasSession,
    upgradeToken,
    onAuthed,
    onMessage,
    onClose,
    timeoutMs = 5_000
}) {
    const origin = req.headers?.origin;
    if (origin && !isOriginAllowed(origin)) {
        socket.close(1008, 'Origin not allowed');
        return;
    }

    let authed = false;
    let timer = null;

    const accept = () => {
        authed = true;
        if (timer) clearTimeout(timer);
        onAuthed();
    };

    socket.on('close', () => {
        if (timer) clearTimeout(timer);
        if (authed) onClose?.();
    });

    socket.on('message', (raw) => {
        const text = raw.toString();
        if (authed) {
            onMessage(text);
            return;
        }
        let message = null;
        try { message = JSON.parse(text); } catch { /* not JSON */ }
        const token = message?.type === 'auth' && typeof message.token === 'string' ? message.token.trim() : '';
        if (token && hasSession(token)) {
            accept();
        } else {
            socket.close(1008, 'Unauthorized');
        }
    });

    if (upgradeToken && hasSession(upgradeToken)) {
        accept();
        return;
    }
    timer = setTimeout(() => {
        if (!authed) socket.close(1008, 'Unauthorized');
    }, timeoutMs);
}
