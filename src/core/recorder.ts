/**
 * Records a run line by line: from the first stop in user code, it steps into every line of the user's own
 * files (stepping out of library code at once) and reads the frame at each line, until the program leaves
 * the user's code, ends, or the step limit is reached.
 */
import { Dap, Snapshot, readFrame } from './reader';

export interface StopEvent {
    threadId: number;
    reason: string;
}

export interface DebugPort extends Dap {
    /** The next `stopped` event, or undefined once the debuggee has terminated (or after the timeout). */
    nextStop(timeoutMs: number): Promise<StopEvent | undefined>;
}

export interface Step {
    /** Absolute path of the source file, as the debugger reports it. */
    file: string;
    /** 0-based line. */
    line: number;
    /** Function name as the debugger shows it. */
    frameName: string;
    /** How many user-code frames are on the stack (1 = the outermost user function). */
    depth: number;
    snapshot: Snapshot;
}

export type EndReason = 'finished' | 'limit' | 'cancelled' | 'terminated' | 'exception' | 'timeout';

export interface Recording {
    steps: Step[];
    endedBy: EndReason;
}

export interface RecordOptions {
    isUserFile(path: string): boolean;
    maxSteps: number;
    /** How long to wait for the first stop (the program may need to compile first). */
    firstStopTimeoutMs?: number;
    stepTimeoutMs?: number;
    onProgress?(steps: number): void;
    isCancelled?(): boolean;
    /** Called at the first stop in user code, e.g. to remove the temporary breakpoint. */
    onFirstStop?(): void;
}

export async function record(port: DebugPort, opts: RecordOptions): Promise<Recording> {
    const steps: Step[] = [];
    const firstTimeout = opts.firstStopTimeoutMs ?? 180_000;
    const stepTimeout = opts.stepTimeoutMs ?? 15_000;
    let stop = await port.nextStop(firstTimeout);
    let started = false;
    let outsideStreak = 0;

    while (true) {
        if (!stop) return { steps, endedBy: started ? 'terminated' : 'timeout' };
        if (opts.isCancelled?.()) return { steps, endedBy: 'cancelled' };
        const threadId = stop.threadId;
        const trace = await port.request('stackTrace', { threadId, startFrame: 0, levels: 40 }).catch(() => undefined);
        const frames: any[] = trace?.stackFrames ?? [];
        const isUser = (f: any) => !!f?.source?.path && opts.isUserFile(f.source.path);
        const userFrames = frames.filter(isUser);
        const top = frames[0];

        let command: string;
        if (top && isUser(top)) {
            if (!started) {
                started = true;
                opts.onFirstStop?.();
            }
            outsideStreak = 0;
            const snapshot = await readFrame(port, top.id);
            steps.push({
                file: top.source.path,
                line: Math.max(0, (top.line ?? 1) - 1),
                frameName: String(top.name ?? ''),
                depth: userFrames.length,
                snapshot,
            });
            opts.onProgress?.(steps.length);
            if (stop.reason === 'exception') return { steps, endedBy: 'exception' };
            if (steps.length >= opts.maxSteps) return { steps, endedBy: 'limit' };
            command = 'stepIn';
        } else if (userFrames.length > 0) {
            // In library code called from user code: get back out.
            command = ++outsideStreak > 20 ? 'continue' : 'stepOut';
        } else if (started) {
            return { steps, endedBy: 'finished' };
        } else {
            // Stopped somewhere that is not ours before reaching the breakpoint (e.g. an entry stop).
            command = 'continue';
        }

        const ok = await port.request(command, { threadId }).then(() => true, () => false);
        if (!ok && command !== 'continue') {
            // Some adapters refuse stepIn on certain lines; fall back to next.
            const fallback = await port.request('next', { threadId }).then(() => true, () => false);
            if (!fallback) return { steps, endedBy: started ? 'terminated' : 'timeout' };
        }
        stop = await port.nextStop(started ? stepTimeout : firstTimeout);
    }
}
