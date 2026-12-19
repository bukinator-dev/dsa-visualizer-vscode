/** The replay webview, and the current-line highlight it keeps in the editor (without scrolling it). */
import * as path from 'path';
import * as vscode from 'vscode';
import { StepView } from './core/views';

export interface ReplayData {
    title: string;
    steps: StepView[];
    sources: Record<string, string[]>;
    note?: string;
    live?: boolean;
}

export class ReplayPanel implements vscode.Disposable {
    private panel?: vscode.WebviewPanel;
    private data?: ReplayData;
    private index = 0;
    private ready = false;
    private readonly lineDecoration = vscode.window.createTextEditorDecorationType({
        isWholeLine: true,
        backgroundColor: new vscode.ThemeColor('editor.stackFrameHighlightBackground'),
        overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.infoForeground'),
        overviewRulerLane: vscode.OverviewRulerLane.Full,
    });
    private readonly hintDecoration = vscode.window.createTextEditorDecorationType({});
    private readonly disposables: vscode.Disposable[] = [];

    constructor(private readonly extensionUri: vscode.Uri) {
        this.disposables.push(vscode.window.onDidChangeVisibleTextEditors(() => this.decorate()));
    }

    get isVisible() {
        return !!this.panel?.visible;
    }

    get hasData() {
        return !!this.data && !this.data.live && this.data.steps.length > 0;
    }

    show(data: ReplayData, preserveFocus = true) {
        this.data = data;
        this.index = 0;
        this.ensurePanel(preserveFocus);
        this.panel!.title = data.live ? 'DSA Visualizer' : `DSA Visualizer: ${data.title}`;
        this.post();
        this.decorate();
        vscode.commands.executeCommand('setContext', 'dsaVisualizer.hasRecording', this.hasData);
    }

    reveal() {
        this.ensurePanel(false);
        if (this.data) this.post();
    }

    step(delta: number) {
        if (!this.data) return;
        this.goto(this.index + delta);
        this.panel?.webview.postMessage({ type: 'goto', index: this.index });
    }

    clear() {
        for (const editor of vscode.window.visibleTextEditors) {
            editor.setDecorations(this.lineDecoration, []);
            editor.setDecorations(this.hintDecoration, []);
        }
    }

    private goto(index: number) {
        if (!this.data) return;
        this.index = Math.max(0, Math.min(index, this.data.steps.length - 1));
        this.decorate();
    }

    private ensurePanel(preserveFocus: boolean) {
        if (this.panel) {
            this.panel.reveal(undefined, preserveFocus);
            return;
        }
        this.ready = false;
        this.panel = vscode.window.createWebviewPanel('dsaVisualizer.replay', 'DSA Visualizer',
            { viewColumn: vscode.ViewColumn.Beside, preserveFocus },
            { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')] });
        this.panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'media', 'icon.png');
        this.panel.webview.html = this.html(this.panel.webview);
        this.panel.onDidDispose(() => {
            this.panel = undefined;
            this.clear();
        }, null, this.disposables);
        this.panel.webview.onDidReceiveMessage(msg => this.onMessage(msg), null, this.disposables);
    }

    private onMessage(msg: any) {
        switch (msg?.type) {
            case 'ready':
                this.ready = true;
                this.post();
                break;
            case 'step':
                this.goto(Number(msg.index));
                break;
            case 'openLine': {
                const file = String(msg.file);
                const line = Number(msg.line);
                vscode.window.showTextDocument(vscode.Uri.file(file), {
                    viewColumn: vscode.ViewColumn.One,
                    selection: new vscode.Range(line, 0, line, 0),
                    preserveFocus: false,
                });
                break;
            }
            case 'rerun':
                vscode.commands.executeCommand('dsaVisualizer.run');
                break;
        }
    }

    private post() {
        if (!this.panel || !this.ready || !this.data) return;
        const speed = vscode.workspace.getConfiguration('dsaVisualizer').get<number>('playSpeedMs', 400);
        this.panel.webview.postMessage({ type: 'load', data: this.data, index: this.index, speed });
    }

    /** Highlights the step's line in visible editors of its file. Never scrolls or moves the cursor. */
    private decorate() {
        const step = this.data?.steps[this.index];
        for (const editor of vscode.window.visibleTextEditors) {
            if (!step || !samePath(editor.document.uri.fsPath, step.file) || !this.panel) {
                editor.setDecorations(this.lineDecoration, []);
                editor.setDecorations(this.hintDecoration, []);
                continue;
            }
            const line = Math.min(step.line, editor.document.lineCount - 1);
            const range = editor.document.lineAt(line).range;
            editor.setDecorations(this.lineDecoration, [range]);
            const hint = step.ints
                .filter(i => i.color !== undefined || (i.prev !== undefined && i.prev !== i.value))
                .map(i => `${i.name}=${i.value}`)
                .join('  ');
            const label = this.data!.live ? '' : `step ${this.index + 1}/${this.data!.steps.length}`;
            editor.setDecorations(this.hintDecoration, [{
                range: new vscode.Range(range.end, range.end),
                renderOptions: {
                    after: {
                        contentText: `   ◀ ${[label, hint].filter(Boolean).join('   ')}`,
                        color: new vscode.ThemeColor('editorCodeLens.foreground'),
                        fontStyle: 'italic',
                    },
                },
            }]);
        }
    }

    private html(webview: vscode.Webview): string {
        const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
        const media = (f: string) => webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', f));
        return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src ${webview.cspSource}; script-src 'nonce-${nonce}' ${webview.cspSource};">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${media('replay.css')}">
<title>DSA Visualizer</title>
</head>
<body>
<div id="toolbar">
  <button id="first" title="First step (Home)">⏮</button>
  <button id="prev" title="Previous step (←)">◀</button>
  <button id="play" title="Play / pause (Space)">▶</button>
  <button id="next" title="Next step (→)">▶|</button>
  <button id="last" title="Last step (End)">⏭</button>
  <input id="slider" type="range" min="0" max="0" value="0">
  <span id="status"></span>
  <select id="speed" title="Playback speed">
    <option value="1000">0.5×</option><option value="400" selected>1×</option><option value="150">2×</option><option value="50">4×</option>
  </select>
  <button id="rerun" title="Record again">⟳</button>
</div>
<div id="note"></div>
<div id="code"></div>
<div id="vars"></div>
<div id="empty">Put the cursor in a function and run <b>DSA Visualizer: Run with Arrows</b> (Ctrl+Alt+V), or click <b>Visualize</b> above a function.</div>
<script nonce="${nonce}" src="${media('replay.js')}"></script>
</body>
</html>`;
    }

    dispose() {
        this.panel?.dispose();
        this.lineDecoration.dispose();
        this.hintDecoration.dispose();
        this.disposables.forEach(d => d.dispose());
    }
}

export function samePath(a: string, b: string): boolean {
    const norm = (p: string) => path.resolve(p).replace(/\\/g, '/');
    return process.platform === 'win32' || process.platform === 'darwin'
        ? norm(a).toLowerCase() === norm(b).toLowerCase()
        : norm(a) === norm(b);
}
