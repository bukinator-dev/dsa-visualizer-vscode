/** Connects the recorder to a VS Code debug session: requests go through customRequest, stops come from a tracker. */
import * as vscode from 'vscode';
import { DebugPort, StopEvent } from './core/recorder';

export const DSA_ID_KEY = '__dsaVisualizerId';

export class SessionPort implements DebugPort {
    session?: vscode.DebugSession;
    private stops: StopEvent[] = [];
    private waiters: ((e: StopEvent | undefined) => void)[] = [];
    private ended = false;
    private sessionWaiters: (() => void)[] = [];

    constructor(readonly id: string) {}

    attach(session: vscode.DebugSession) {
        this.session = session;
        for (const w of this.sessionWaiters.splice(0)) w();
    }

    onMessage(msg: any) {
        if (msg?.type !== 'event') return;
        if (msg.event === 'stopped') {
            const e = { threadId: msg.body?.threadId, reason: msg.body?.reason ?? '' };
            const w = this.waiters.shift();
            if (w) w(e); else this.stops.push(e);
        } else if (msg.event === 'terminated' || msg.event === 'exited') {
            this.end();
        }
    }

    end() {
        this.ended = true;
        for (const w of this.waiters.splice(0)) w(undefined);
        for (const w of this.sessionWaiters.splice(0)) w();
    }

    get isEnded() {
        return this.ended;
    }

    async request(command: string, args?: unknown): Promise<any> {
        if (!this.session) {
            await new Promise<void>(r => this.sessionWaiters.push(r));
        }
        if (!this.session) throw new Error('no debug session');
        return this.session.customRequest(command, args);
    }

    nextStop(timeoutMs: number): Promise<StopEvent | undefined> {
        const queued = this.stops.shift();
        if (queued) return Promise.resolve(queued);
        if (this.ended) return Promise.resolve(undefined);
        return new Promise(resolve => {
            const w = (e: StopEvent | undefined) => { clearTimeout(t); resolve(e); };
            const t = setTimeout(() => {
                const i = this.waiters.indexOf(w);
                if (i >= 0) this.waiters.splice(i, 1);
                resolve(undefined);
            }, timeoutMs);
            this.waiters.push(w);
        });
    }
}

/** Routes debug adapter messages of the sessions we started to their ports. */
export class PortRegistry implements vscode.DebugAdapterTrackerFactory {
    private ports = new Map<string, SessionPort>();

    create(): SessionPort {
        const port = new SessionPort(`dsa-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        this.ports.set(port.id, port);
        return port;
    }

    remove(port: SessionPort) {
        this.ports.delete(port.id);
    }

    createDebugAdapterTracker(session: vscode.DebugSession): vscode.DebugAdapterTracker | undefined {
        const id = session.configuration?.[DSA_ID_KEY] as string | undefined;
        const port = id ? this.ports.get(id) : undefined;
        if (!port) return undefined;
        port.attach(session);
        return {
            onDidSendMessage: msg => port.onMessage(msg),
            onExit: () => port.end(),
            onError: () => port.end(),
            onWillStopSession: () => port.end(),
        };
    }
}

/** A port for a session the user is debugging by hand, used only to read the paused frame. */
export function requestPort(session: vscode.DebugSession) {
    return { request: (command: string, args?: unknown) => Promise.resolve(session.customRequest(command, args)) };
}
