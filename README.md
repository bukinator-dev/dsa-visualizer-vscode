# DSA Visualizer for VS Code

See what your algorithm is doing. **Run with Arrows** runs a test (or your program) under the debugger,
records every line of your code, and replays it step by step: the arrays, lists and strings your function
works on are drawn as cells, with an arrow for every pointer and index variable (`left`, `right`, `i`, `j`,
`mid`, `slow`, `fast`, …).

Works with **Python, Go and Rust**, and Java `main` methods. Built for two-pointer, sliding-window,
binary-search and other LeetCode-style problems.

This is the VS Code version of [DSA Visualizer for JetBrains IDEs](https://github.com/bukinator-dev/dsa-visualizer).

![Replay of a Python two-pointer solution](docs/replay-python.png)

## How to use it

1. Open a `.py`, `.go`, `.rs` or `.java` file and put the cursor in the function you want to watch.
2. Click **Visualize** above the function, press `Ctrl+Alt+V` (`Cmd+Alt+V` on macOS), or run
   **DSA Visualizer: Run with Arrows** from the Command Palette, the editor's right-click menu or the Run menu
   in the editor title.
3. The replay opens beside your code. Scrub with the slider, or use ⏮ ◀ ▶ ▶| ⏭, the arrow keys, Space
   (play/pause), Home and End. Double-click a line in the replay to jump to it in the editor.

What gets run:

- If the cursor is in a **test** (`test_*` for pytest/unittest, `TestXxx` for Go, `#[test]` for Rust), that
  test runs.
- If the cursor is in a regular function, the extension looks for a test that calls it (same file, `test_x.py`,
  `*_test.go` in the package, Rust `tests/`) and runs that. If there are several, it asks which.
- Otherwise the file runs as a program (Python script, Go `main` package, Rust binary, Java `main`).
- To run something else, set `dsaVisualizer.launchConfiguration` to the name of a `launch.json` configuration.

## Features

- **The editor stays put.** In your editor the replayed line is highlighted, with the pointer values at the end
  of the line, but the editor never scrolls and your cursor never moves.
- **Changed cells are highlighted** between steps of the same call, so you can see writes and swaps, and the
  arrow labels say where a pointer was (`right = 4 (was 5)`).
- **The window between pointers is shaded**, which makes sliding windows and binary search easy to follow.
- **Pointer detection.** Variables used as `arr[x]`, `s.charAt(x)`, `list.get(x)`, `s.as_bytes()[x]` or
  `s.chars().nth(x)` are linked to their array, and common pointer names are recognised.
- **Recursion and helpers.** Every function in your own code is recorded, not only the one you started from.
- **Live mode.** While you debug normally with the replay panel open, it shows the arrays of the paused frame.

| Go (Delve), light theme | Rust (CodeLLDB) |
| --- | --- |
| ![Go](docs/replay-go.png) | ![Rust](docs/replay-rust.png) |

## Requirements

VS Code 1.90 or newer, and the debugger extension for your language:

| Language | Debugger extension | Notes |
| --- | --- | --- |
| Python | [Python Debugger](https://marketplace.visualstudio.com/items?itemName=ms-python.debugpy) | Tests run with pytest (or unittest when the file uses it). |
| Go | [Go](https://marketplace.visualstudio.com/items?itemName=golang.go) | Uses Delve, installed by the Go extension. |
| Rust | [CodeLLDB](https://marketplace.visualstudio.com/items?itemName=vadimcn.vscode-lldb) | Builds with `cargo test --no-run` / `cargo build`. |
| Java | [Debugger for Java](https://marketplace.visualstudio.com/items?itemName=vscjava.vscode-java-debug) | `main` methods only for now. |

The extension offers to install the debugger if it is missing.

## How it works

The extension starts a debug session through VS Code's Debug Adapter Protocol, so it works with whichever
debugger VS Code uses for the language. A temporary breakpoint at the start of your function gives the first
stop; from there it steps into every line of your own files (stepping straight back out of library code),
reads the locals at each line, and stops at the end of your code or after `dsaVisualizer.maxSteps` lines.
While it records you will see the debugger step through the file; the temporary breakpoint is removed
afterwards.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `dsaVisualizer.maxSteps` | 3000 | Stop recording after this many lines. |
| `dsaVisualizer.codeLens` | true | Show **Visualize** above functions. |
| `dsaVisualizer.showWhileDebugging` | true | Draw the paused frame's arrays while debugging by hand (panel open). |
| `dsaVisualizer.launchConfiguration` | "" | Use this `launch.json` configuration instead of the generated one. |
| `dsaVisualizer.playSpeedMs` | 400 | Delay between steps when playing. |

## Limitations

- Up to 40 cells are shown per array; nested lists are shown as text in a cell.
- Linked lists and trees are not drawn yet.
- Java tests (JUnit) are not run directly yet; use a `main` method or a launch configuration.

## Development

```sh
npm install
npm test          # unit tests, plus recordings under debugpy / Delve / CodeLLDB when they are installed
npm run package   # builds dsa-visualizer-<version>.vsix
```

Press F5 in VS Code to start an Extension Development Host. The `samples/` folder has Python, Go and Rust
programs to try it on. Integration tests look for `dlv` in `~/go/bin` and CodeLLDB at the path in `$CODELLDB`.

## License

MIT
