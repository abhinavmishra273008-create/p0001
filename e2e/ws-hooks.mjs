// Only the app's two broker stream clients get the redirecting WebSocket.
export async function resolve(specifier, context, next) {
    if (specifier === 'ws' && /\/src\/stream\/[^/]+$/.test(context.parentURL || '')) {
        return { url: new URL('./ws-shim.mjs', import.meta.url).href, shortCircuit: true };
    }
    return next(specifier, context);
}
