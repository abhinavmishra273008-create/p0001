import os from 'node:os';
import { env } from '../config.js';

let identity = null;

function localIdentity() {
    const nets = os.networkInterfaces();
    for (const list of Object.values(nets)) {
        for (const item of list || []) {
            if (item.internal || !item.mac || item.mac === '00:00:00:00:00:00') continue;
            if (item.family === 'IPv4' || item.family === 4) {
                return { ip: item.address, mac: item.mac };
            }
        }
    }
    return { ip: '127.0.0.1', mac: '00:00:00:00:00:00' };
}

export async function angelClientIdentity() {
    if (identity?.publicIp) return identity;
    const local = localIdentity();
    let publicIp = '';
    try {
        const response = await fetch('https://api.ipify.org?format=json');
        const body = await response.json();
        publicIp = String(body.ip || '');
    } catch {
        publicIp = '';
    }
    identity = { ...local, publicIp: publicIp || local.ip };
    return identity;
}

export async function angelHeaders(jwtToken) {
    const who = await angelClientIdentity();
    return {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${jwtToken}`,
        'X-PrivateKey': env.ANGELONE_API_KEY,
        'X-UserType': 'USER',
        'X-SourceID': 'WEB',
        'X-ClientLocalIP': who.ip,
        'X-ClientPublicIP': who.publicIp,
        'X-MACAddress': who.mac
    };
}

export function jwtExpiryMs(token) {
    if (!token || typeof token !== 'string') return null;
    const part = token.split('.')[1];
    if (!part) return null;
    try {
        const json = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
        return typeof json.exp === 'number' ? json.exp * 1000 : null;
    } catch {
        return null;
    }
}
