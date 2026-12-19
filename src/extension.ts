import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { functionAt, FunctionInfo, Lang, langOf, listFunctions } from './core/analysis';
import { readFrame } from './core/reader';
import { record } from './core/recorder';
import { programTarget, RunTarget, testsCalling, testTarget, isTest, userFileFilter, TestRef } from './core/targets';
import { buildViews, SourceFile } from './core/views';
import { ReplayPanel, samePath } from './panel';
import { DSA_ID_KEY, PortRegistry, requestPort } from './session';

/** The debugger extension each language needs, and the debug types it registers. */
const DEBUGGERS: Record<Lang, { ids: string[]; install: string; name: string }> = {
    python: { ids: ['ms-python.debugpy', 'ms-python.python'], install: 'ms-python.debugpy', name: 'Python Debugger' },
    go: { ids: ['golang.go'], install: 'golang.go', name: 'Go' },
    rust: { ids: ['vadimcn.vscode-lldb'], install: 'vadimcn.vscode-lldb', name: 'CodeLLDB' },
    java: { ids: ['vscjava.vscode-java-debug'], install: 'vscjava.vscode-java-debug', name: 'Debugger for Java' },
};

let panel: ReplayPanel;
let recording = false;

export function activate(context: vscode.ExtensionContext) {
    const ports = new PortRegistry();
    panel = new ReplayPanel(context.extensionUri);
    context.subscriptions.push(
        panel,
        vscode.debug.registerDebugAdapterTrackerFactory('*', ports),
        vscode.commands.registerCommand('dsaVisualizer.run', (uri?: vscode.Uri, line?: number) => runWithArrows(ports, uri, line)),
        vscode.commands.registerCommand('dsaVisualizer.showPanel', () => panel.reveal()),
        vscode.commands.registerCommand('dsaVisualizer.stepForward', () => panel.step(1)),
        vscode.commands.registerCommand('dsaVisualizer.stepBack', () => panel.step(-1)),
        vscode.commands.registerCommand('dsaVisualizer.clear', () => panel.clear()),
        vscode.languages.registerCodeLensProvider(
            ['python', 'go', 'rust', 'java'].map(language => ({ language, scheme: 'file' })), new VisualizeLens()),
        vscode.debug.onDidChangeActiveStackItem(item => showPausedFrame(item)),
    );
}

export function deactivate() {}

// ------------------------------------------------------------------ Run with Arrows

async function runWithArrows(ports: PortRegistry, uri?: vscode.Uri, line?: number) {
    if (recording) {
        vscode.window.showInformationMessage('DSA Visualizer is already recording.');
        return;
    }
    const editor = uri
        ? await vscode.window.showTextDocument(uri, { preserveFocus: true, preview: false })
        : vscode.window.activeTextEditor;
    if (!editor) {
        vscode.window.showWarningMessage('Open a Python, Go, Rust or Java file and put the cursor in a function.');
        return;
    }
    const doc = editor.document;
    const lang = langOf(doc.fileName, doc.languageId);
    if (!lang) {
        vscode.window.showWarningMessage('DSA Visualizer supports Python, Go, Rust and Java files.');
        return;
    }
    if (doc.isDirty) await doc.save();
    const file = doc.uri.fsPath;
    const text = doc.getText();
    const cursorLine = line ?? editor.selection.active.line;
    const fn = functionAt(text, lang, cursorLine);
    if (!fn) {
        vscode.window.showWarningMessage('Put the cursor inside the function you want to see, then run again.');
        return;
    }
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
    const root = folder?.uri.fsPath ?? path.dirname(file);

    const target = await chooseTarget(lang, file, text, fn, root, folder);
    if (!target) return;
    if (!(await ensureDebugger(lang, target.config.type))) return;

    const port = ports.create();
    const config = { ...target.config, [DSA_ID_KEY]: port.id };
    const bp = new vscode.SourceBreakpoint(new vscode.Location(doc.uri, new vscode.Position(fn.bodyLine, 0)), true);
    const maxSteps = vscode.workspace.getConfiguration('dsaVisualizer').get<number>('maxSteps', 3000);
    let removeBp = () => {
        vscode.debug.removeBreakpoints([bp]);
        removeBp = () => {};
    };

    recording = true;
    try {
        vscode.debug.addBreakpoints([bp]);
        const result = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `DSA Visualizer: recording ${fn.name}`,
            cancellable: true,
        }, async (progress, token) => {
            progress.report({ message: `starting ${target.label}…` });
            const started = await vscode.debug.startDebugging(folder, config, {
                suppressDebugView: true,
                suppressSaveBeforeStart: true,
            } as vscode.DebugSessionOptions);
            if (!started) return undefined;
            token.onCancellationRequested(() => port.end());
            let last = 0;
            const rec = await record(port, {
                isUserFile: userFileFilter(root),
                maxSteps,
                onFirstStop: () => removeBp(),
                onProgress: n => {
                    if (n - last >= 10) {
                        progress.report({ message: `${n} lines` });
                        last = n;
                    }
                },
                isCancelled: () => token.isCancellationRequested,
            });
            if (port.session) await vscode.debug.stopDebugging(port.session).then(undefined, () => undefined);
            return rec;
        });
        if (!result) {
            vscode.window.showErrorMessage(`DSA Visualizer could not start the debugger for ${target.label}. Check the Debug Console.`);
            return;
        }
        if (!result.steps.length) {
            const why = result.endedBy === 'timeout'
                ? `the program never reached ${fn.name}`
                : `the program ended before reaching ${fn.name}`;
            const hint = lang === 'python' && target.config.module === 'pytest'
                ? ' Is pytest installed for the selected interpreter?' : '';
            vscode.window.showWarningMessage(
                `DSA Visualizer recorded nothing: ${why}. Ran: ${target.label}. See the Debug Console for its output.${hint}`);
            return;
        }
        const steps = buildViews(result.steps, sourceOf);
        const sources: Record<string, string[]> = {};
        for (const s of steps) if (!sources[s.file]) sources[s.file] = (sourceOf(s.file)?.text ?? '').split(/\r?\n/);
        const note = result.endedBy === 'limit' ? `Stopped after ${maxSteps} lines (dsaVisualizer.maxSteps).`
            : result.endedBy === 'exception' ? 'The program stopped on an exception at the last step.'
            : result.endedBy === 'cancelled' ? 'Recording was cancelled.' : undefined;
        panel.show({ title: fn.name, steps, sources, note });
    } finally {
        recording = false;
        removeBp();
        ports.remove(port);
    }
}

async function chooseTarget(lang: Lang, file: string, text: string, fn: FunctionInfo, root: string,
                            folder: vscode.WorkspaceFolder | undefined): Promise<RunTarget | undefined> {
    const custom = vscode.workspace.getConfiguration('dsaVisualizer', folder?.uri).get<string>('launchConfiguration', '');
    if (custom) {
        const configs = vscode.workspace.getConfiguration('launch', folder?.uri).get<any[]>('configurations', []);
        const config = configs.find(c => c.name === custom);
        if (config) return { label: custom, config };
        vscode.window.showWarningMessage(`No launch configuration named "${custom}"; using the generated one.`);
    }
    const read = (f: string) => {
        const open = vscode.workspace.textDocuments.find(d => samePath(d.uri.fsPath, f));
        if (open) return open.getText();
        try { return fs.readFileSync(f, 'utf8'); } catch { return undefined; }
    };
    if (isTest(lang, file, text, fn)) {
        if (lang === 'java') vscode.window.showInformationMessage('Java tests are run through main(); running the file\'s main method.');
        return testTarget(lang, { file, fn }, root, read);
    }
    const tests = lang === 'java' ? [] : testsCalling(lang, file, fn.name, read);
    let test: TestRef | undefined = tests[0];
    if (tests.length > 1) {
        const pick = await vscode.window.showQuickPick(
            tests.map(t => ({ label: t.fn.name, description: path.basename(t.file), test: t })),
            { placeHolder: `Which test should run ${fn.name}?` });
        if (!pick) return undefined;
        test = pick.test;
    }
    if (test) return testTarget(lang, test, root, read);
    return programTarget(lang, file, root);
}

async function ensureDebugger(lang: Lang, type: string): Promise<boolean> {
    const info = DEBUGGERS[lang];
    if (!['debugpy', 'go', 'lldb', 'java'].includes(type)) return true; // a custom launch configuration
    if (info.ids.some(id => vscode.extensions.getExtension(id))) return true;
    const install = `Install ${info.name}`;
    const choice = await vscode.window.showWarningMessage(
        `DSA Visualizer needs the ${info.name} extension to debug ${lang} code.`, install);
    if (choice === install) await vscode.commands.executeCommand('workbench.extensions.installExtension', info.install);
    return false;
}

function sourceOf(file: string): SourceFile | undefined {
    const lang = langOf(file);
    if (!lang) return undefined;
    const open = vscode.workspace.textDocuments.find(d => samePath(d.uri.fsPath, file));
    if (open) return { text: open.getText(), lang };
    try { return { text: fs.readFileSync(file, 'utf8'), lang }; } catch { return undefined; }
}

// ------------------------------------------------------------------ live view while debugging by hand

let liveGeneration = 0;

async function showPausedFrame(item: vscode.DebugThread | vscode.DebugStackFrame | undefined) {
    if (recording || !item || !('frameId' in item)) return;
    if (!vscode.workspace.getConfiguration('dsaVisualizer').get<boolean>('showWhileDebugging', true)) return;
    if (!panel.isVisible) return;
    const generation = ++liveGeneration;
    try {
        const dap = requestPort(item.session);
        const trace = await dap.request('stackTrace', { threadId: item.threadId, startFrame: 0, levels: 40 });
        const frame = (trace?.stackFrames ?? []).find((f: any) => f.id === item.frameId);
        const file: string | undefined = frame?.source?.path;
        if (!file || !langOf(file)) return;
        const snapshot = await readFrame(dap, item.frameId);
        if (generation !== liveGeneration) return;
        const steps = buildViews([{ file, line: Math.max(0, frame.line - 1), frameName: frame.name, depth: 1, snapshot }], sourceOf);
        panel.show({ title: frame.name, steps, sources: { [file]: (sourceOf(file)?.text ?? '').split(/\r?\n/) }, live: true });
    } catch {
        // The session moved on while we were reading; the next stop will show.
    }
}

// ------------------------------------------------------------------ code lens

class VisualizeLens implements vscode.CodeLensProvider {
    private readonly changed = new vscode.EventEmitter<void>();
    readonly onDidChangeCodeLenses = this.changed.event;

    constructor() {
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('dsaVisualizer.codeLens')) this.changed.fire();
        });
    }

    provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
        if (!vscode.workspace.getConfiguration('dsaVisualizer').get<boolean>('codeLens', true)) return [];
        const lang = langOf(doc.fileName, doc.languageId);
        if (!lang || doc.lineCount > 5000) return [];
        return listFunctions(doc.getText(), lang)
            .filter(f => f.endLine > f.headerLine)
            .map(f => new vscode.CodeLens(new vscode.Range(f.headerLine, 0, f.headerLine, 0), {
                title: '$(debug-alt) Visualize',
                command: 'dsaVisualizer.run',
                arguments: [doc.uri, f.bodyLine],
                tooltip: `Run ${f.name} with arrows`,
            }));
    }
}
