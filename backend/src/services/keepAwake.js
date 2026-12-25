import { spawn } from 'node:child_process';
import { logInfo, logWarn } from '../logger.js';
import { istMinutes } from './istTime.js';

const CHECK_MS = 15_000;
const START_MIN = 9 * 60; // a little before the market opens
const END_MIN = 15 * 60 + 40;

// Windows keeps the request only as long as the program that made it runs. So a small helper holds it, says
// every 10 seconds whether the computer runs on battery, and ends itself when the backend is gone.
const HELPER = `
$ErrorActionPreference = 'Stop'
Add-Type -Name Power -Namespace App -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'
Add-Type -AssemblyName System.Windows.Forms
while (Get-Process -Id PARENT_ID -ErrorAction SilentlyContinue) {
    $held = [App.Power]::SetThreadExecutionState([uint32]"0x80000001") -ne 0
    $power = [System.Windows.Forms.SystemInformation]::PowerStatus
    $line = @{ held = $held; onBattery = ("$($power.PowerLineStatus)" -eq 'Offline'); percent = [math]::Round($power.BatteryLifePercent * 100) }
    [Console]::Out.WriteLine(($line | ConvertTo-Json -Compress))
    Start-Sleep -Seconds 10
}`;

/**
 * Asks Windows not to go to sleep while the market is open or a recording runs: a sleeping computer records
 * nothing and watches no stop loss. No setting of Windows is changed. Closing the lid still puts it to sleep.
 */
export class KeepAwake {
    constructor({ isRecording = () => false, onChange = null, platform = process.platform } = {}) {
        this.isRecording = isRecording;
        this.onChange = onChange;
        this.supported = platform === 'win32';
        this.helper = null;
        this.timer = null;
        this.state = { wanted: false, awake: false, onBattery: false, percent: null, error: null };
    }

    getState() {
        return { ...this.state, supported: this.supported };
    }

    isWanted(now = Date.now()) {
        const day = new Date(now + 19_800_000).getUTCDay();
        const minutes = istMinutes(now);
        return this.isRecording() || (day >= 1 && day <= 5 && minutes >= START_MIN && minutes < END_MIN);
    }

    start() {
        if (!this.supported || this.timer) return;
        this.timer = setInterval(() => this.check(), CHECK_MS);
        this.timer.unref?.();
        this.check();
    }

    stop() {
        clearInterval(this.timer);
        this.timer = null;
        this.letSleep();
    }

    check() {
        if (this.isWanted()) this.hold();
        else this.letSleep();
    }

    set(change) {
        const next = { ...this.state, ...change };
        if (JSON.stringify(next) === JSON.stringify(this.state)) return;
        this.state = next;
        this.onChange?.(this.getState());
    }

    hold() {
        if (this.helper) return;
        const script = Buffer.from(HELPER.replace('PARENT_ID', String(process.pid)), 'utf16le').toString('base64');
        const helper = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', script], {
            windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
        });
        this.helper = helper;
        this.set({ wanted: true, error: null });
        let rest = '';
        helper.stdout.on('data', (chunk) => {
            const lines = (rest + chunk).split(/\r?\n/);
            rest = lines.pop();
            for (const line of lines) this.read(line);
        });
        const ended = (error) => {
            if (this.helper !== helper) return;
            // Tried again at the next check.
            this.helper = null;
            this.set({ awake: false, error });
            logWarn('The computer is no longer kept awake', { error });
        };
        helper.on('error', (error) => ended(error.message));
        helper.on('exit', (code) => ended(`helper ended (${code})`));
    }

    read(line) {
        if (!line.startsWith('{')) return;
        const { held, onBattery, percent } = JSON.parse(line);
        if (held && !this.state.awake) logInfo('The computer is kept awake while the market is open or a recording runs', { onBattery });
        if (onBattery && !this.state.onBattery) logWarn('The computer runs on battery: Windows may still put it to sleep', { percent });
        this.set({ awake: held, onBattery, percent });
    }

    letSleep() {
        const helper = this.helper;
        this.helper = null;
        helper?.kill();
        this.set({ wanted: false, awake: false, error: null });
    }
}
