/** A small Debug Adapter Protocol client, used to test the recorder against real debuggers without VS Code. */
import { ChildProcess, spawn } from 'child_process';
import * as net from 'net';
import { DebugPort, StopEvent } from '../core/recorder';

type Pending = { resolve(v: any): void; reject(e: Error): void };

export class DapClient implements DebugPort {
    private seq = 1;
    private buffer = Buffer.alloc(0);
    private pending = new Map<number, Pending>();
    private stops: StopEvent[] = [];
    private stopWaiters: ((e: StopEvent | undefined) => void)[] = [];
    private eventWaiters = new Map<string, (() => void)[]>();
    terminated = false;
    output = '';
    log: string[] = [];

    private constructor(private write: (b: Buffer) => void, public proc?: ChildProcess) {}

    static stdio(command: string, args: string[], env?: NodeJS.ProcessEnv): DapClient {
        const proc = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
        const client = new DapClient(b => proc.stdin!.write(b), proc);
        proc.stdout!.on('data', d => client.onData(d));
        proc.stderr!.on('data', d => client.log.push(String(d)));
        proc.on('exit', () => client.end());
        return client;
    }

    static async tcp(command: string, args: string[], port: number, cwd?: string): Promise<DapClient> {
        const proc = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], cwd });
        const logs: string[] = [];
        proc.stdout!.on('data', d => logs.push(String(d)));
        proc.stderr!.on('data', d => logs.push(String(d)));
        let socket: net.Socket | undefined;
        for (let i = 0; i < 100 && !socket; i++) {
            await new Promise(r => setTimeout(r, 100));
            socket = await new Promise<net.Socket | undefined>(resolve => {
                const s = net.connect(port, '127.0.0.1', () => resolve(s));
                s.on('error', () => resolve(undefined));
            });
        }
        if (!socket) throw new Error(`could not connect to ${command}: ${logs.join('')}`);
        const client = new DapClient(b => socket!.write(b), proc);
        client.log = logs;
        socket.on('data', d => client.onData(d));
        socket.on('close', () => client.end());
        return client;
    }

    private end() {
        this.terminated = true;
        for (const w of this.stopWaiters.splice(0)) w(undefined);
        for (const p of this.pending.values()) p.reject(new Error('adapter ended'));
        this.pending.clear();
    }

    private onData(d: Buffer) {
        this.buffer = Buffer.concat([this.buffer, d]);
        while (true) {
            const headerEnd = this.buffer.indexOf('\r\n\r\n');
            if (headerEnd < 0) return;
            const m = /Content-Length: (\d+)/i.exec(this.buffer.subarray(0, headerEnd).toString());
            if (!m) throw new Error('bad header');
            const len = Number(m[1]);
            if (this.buffer.length < headerEnd + 4 + len) return;
            const body = this.buffer.subarray(headerEnd + 4, headerEnd + 4 + len).toString('utf8');
            this.buffer = this.buffer.subarray(headerEnd + 4 + len);
            this.onMessage(JSON.parse(body));
        }
    }

    private onMessage(msg: any) {
        if (msg.type === 'response') {
            const p = this.pending.get(msg.request_seq);
            this.pending.delete(msg.request_seq);
            if (!p) return;
            if (msg.success) p.resolve(msg.body ?? {});
            else p.reject(new Error(`${msg.command}: ${msg.message ?? ''} ${JSON.stringify(msg.body ?? {})}`));
        } else if (msg.type === 'event') {
            if (msg.event === 'stopped') {
                const e = { threadId: msg.body.threadId, reason: msg.body.reason };
                const w = this.stopWaiters.shift();
                if (w) w(e); else this.stops.push(e);
            } else if (msg.event === 'terminated' || msg.event === 'exited') {
                this.terminated = true;
                for (const w of this.stopWaiters.splice(0)) w(undefined);
            } else if (msg.event === 'output') {
                this.output += msg.body.output;
            }
            for (const w of this.eventWaiters.get(msg.event)?.splice(0) ?? []) w();
        } else if (msg.type === 'request') {
            // Reverse requests (runInTerminal, startDebugging): answer that we do not support them.
            this.send({ type: 'response', request_seq: msg.seq, success: false, command: msg.command, message: 'not supported' });
        }
    }

    private send(msg: object) {
        const json = JSON.stringify({ seq: this.seq++, ...msg });
        this.write(Buffer.from(`Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`));
    }

    request(command: string, args?: unknown): Promise<any> {
        const seq = this.seq;
        return new Promise((resolve, reject) => {
            this.pending.set(seq, { resolve, reject });
            this.send({ type: 'request', command, arguments: args ?? {} });
        });
    }

    waitEvent(event: string, timeoutMs = 30000): Promise<void> {
        return new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error(`no ${event} event`)), timeoutMs);
            const list = this.eventWaiters.get(event) ?? [];
            list.push(() => { clearTimeout(t); resolve(); });
            this.eventWaiters.set(event, list);
        });
    }

    nextStop(timeoutMs: number): Promise<StopEvent | undefined> {
        const queued = this.stops.shift();
        if (queued) return Promise.resolve(queued);
        if (this.terminated) return Promise.resolve(undefined);
        return new Promise(resolve => {
            const t = setTimeout(() => {
                const i = this.stopWaiters.indexOf(w);
                if (i >= 0) this.stopWaiters.splice(i, 1);
                resolve(undefined);
            }, timeoutMs);
            const w = (e: StopEvent | undefined) => { clearTimeout(t); resolve(e); };
            this.stopWaiters.push(w);
        });
    }

    /** initialize, launch, breakpoints, configurationDone: in the order every adapter accepts. */
    async start(adapterID: string, launchArgs: object, breakpoints: { file: string; line: number }[]) {
        await this.request('initialize', {
            clientID: 'dsa-visualizer-test', adapterID, linesStartAt1: true, columnsStartAt1: true,
            pathFormat: 'path', supportsVariableType: true, supportsRunInTerminalRequest: false,
        });
        const initialized = this.waitEvent('initialized', 120000);
        const launched = this.request('launch', launchArgs);
        launched.catch(() => undefined);
        await Promise.race([initialized, launched.then(() => initialized)]);
        const byFile = new Map<string, number[]>();
        for (const b of breakpoints) byFile.set(b.file, [...(byFile.get(b.file) ?? []), b.line]);
        for (const [file, lines] of byFile) {
            await this.request('setBreakpoints', { source: { path: file }, breakpoints: lines.map(line => ({ line })) });
        }
        await this.request('configurationDone', {});
        await launched;
    }

    async close() {
        await Promise.race([this.request('disconnect', { terminateDebuggee: true }).catch(() => undefined), new Promise(r => setTimeout(r, 3000))]);
        this.proc?.kill();
    }
}
