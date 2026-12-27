const vscode = require("vscode");
const path = require("path");
const fs = require("fs");
const os = require("os");

class MdSlideEditorProvider {
  constructor(context) {
    this.context = context;
  }

  async resolveCustomTextEditor(document, webviewPanel, _token) {
    const webview = webviewPanel.webview;
    webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")]
    };

    const htmlPath = path.join(this.context.extensionUri.fsPath, "media", "preview.html");
    let html = fs.readFileSync(htmlPath, "utf8");
    const mediaUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "media"));
    html = html.replace(/\{\{MEDIA_URI\}\}/g, mediaUri.toString());
    webview.html = html;

    let isApplyingFromWebview = false;

    // 同じフォルダにある masters.json を探して読み込む
    const readSiblingMasters = () => {
      try {
        const dir = path.dirname(document.uri.fsPath);
        const masterPath = path.join(dir, "masters.json");
        if (fs.existsSync(masterPath)) {
          return fs.readFileSync(masterPath, "utf8");
        }
      } catch (e) {
        console.error("Failed to read masters.json:", e);
      }
      return null;
    };

    const pushUpdateToWebview = () => {
      if (isApplyingFromWebview) return;
      webview.postMessage({
        type: "update",
        slidesText: document.getText(),
        mastersText: readSiblingMasters()
      });
    };

    // 1. VS Code 側のテキスト変更を Webview へ送信
    const changeDocSub = vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.uri.toString() === document.uri.toString()) {
        pushUpdateToWebview();
      }
    });

    // 同フォルダ内の masters.json の変更も監視
    const masterPattern = new vscode.RelativePattern(path.dirname(document.uri.fsPath), "masters.json");
    const masterWatcher = vscode.workspace.createFileSystemWatcher(masterPattern);
    masterWatcher.onDidChange(pushUpdateToWebview);
    masterWatcher.onDidCreate(pushUpdateToWebview);
    masterWatcher.onDidDelete(pushUpdateToWebview);

    let isSyncingSelection = false;

    // 1.5 VS Code 側のカーソル位置移動を検知して、プレビュー側の選択ノードを同期
    const selChangeSub = vscode.window.onDidChangeTextEditorSelection((e) => {
      if (isSyncingSelection || isApplyingFromWebview) return;
      if (e.textEditor.document.uri.toString() !== document.uri.toString()) return;
      const offset = document.offsetAt(e.selections[0].active);
      webview.postMessage({ type: "cursorMoved", offset });
    });

    // 2. Webview 側からの操作（図形移動・文字編集・要素選択・PPTX出力）を受信
    const msgSub = webview.onDidReceiveMessage(async (msg) => {
      if (msg.type === "ready") {
        pushUpdateToWebview();
      } else if (msg.type === "selectNode") {
        // プレビューで図形がクリックされたら、左側のテキストエディタで該当 "id" 行へジャンプ＆ハイライト
        const editor = vscode.window.visibleTextEditors.find(
          (ed) => ed.document.uri.toString() === document.uri.toString()
        );
        if (editor && msg.nodeId) {
          const text = document.getText();
          const searchKey = `"id": "${msg.nodeId}"`;
          const idx = text.indexOf(searchKey);
          if (idx !== -1) {
            isSyncingSelection = true;
            try {
              const startPos = document.positionAt(idx);
              const endPos = document.positionAt(idx + searchKey.length);
              const range = new vscode.Range(startPos, endPos);
              editor.selection = new vscode.Selection(startPos, endPos);
              editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
            } finally {
              setTimeout(() => { isSyncingSelection = false; }, 100);
            }
          }
        }
      } else if (msg.type === "edit") {
        // Webview 側（GUI操作）からの変更を VS Code のテキストドキュメント（Undo履歴）へ反映
        const currentText = document.getText();
        if (currentText !== msg.text) {
          isApplyingFromWebview = true;
          isSyncingSelection = true;
          try {
            const editor = vscode.window.visibleTextEditors.find(
              (ed) => ed.document.uri.toString() === document.uri.toString()
            );
            const prevSel = editor ? editor.selection : null;

            const edit = new vscode.WorkspaceEdit();
            const fullRange = new vscode.Range(
              document.positionAt(0),
              document.positionAt(currentText.length)
            );
            edit.replace(document.uri, fullRange, msg.text);
            await vscode.workspace.applyEdit(edit);

            // 全体置換でカーソルがファイル末尾に飛ぶのを防ぎ、元の位置（現在のスライド付近）を維持
            if (editor && prevSel) {
              const maxLine = Math.max(0, document.lineCount - 1);
              const safeLine = Math.min(prevSel.active.line, maxLine);
              const safeChar = Math.min(prevSel.active.character, document.lineAt(safeLine).text.length);
              const restoredPos = new vscode.Position(safeLine, safeChar);
              editor.selection = new vscode.Selection(restoredPos, restoredPos);
            }
          } finally {
            setTimeout(() => {
              isApplyingFromWebview = false;
              isSyncingSelection = false;
            }, 150);
          }
        }
      } else if (msg.type === "undo") {
        await vscode.commands.executeCommand("undo");
      } else if (msg.type === "redo") {
        await vscode.commands.executeCommand("redo");
      } else if (msg.type === "savePptx") {
        const defaultName = (msg.title || "presentation") + ".pptx";
        const defaultUri = vscode.Uri.file(path.join(path.dirname(document.uri.fsPath), defaultName));
        const saveUri = await vscode.window.showSaveDialog({
          defaultUri,
          filters: { "PowerPoint Presentation": ["pptx"] }
        });
        if (saveUri) {
          const buffer = Buffer.from(msg.base64, "base64");
          await vscode.workspace.fs.writeFile(saveUri, buffer);
          vscode.window.showInformationMessage(`PPTXを出力しました: ${path.basename(saveUri.fsPath)}`);
        }
      } else if (msg.type === "startPresentation") {
        webviewPanel.reveal(webviewPanel.viewColumn, false);
        await vscode.commands.executeCommand("workbench.action.toggleMaximizeEditorGroup");
        await vscode.commands.executeCommand("workbench.action.toggleFullScreen");
      } else if (msg.type === "stopPresentation") {
        await vscode.commands.executeCommand("workbench.action.toggleFullScreen");
        await vscode.commands.executeCommand("workbench.action.toggleMaximizeEditorGroup");
      }
    });

    webviewPanel.onDidDispose(() => {
      changeDocSub.dispose();
      masterWatcher.dispose();
      msgSub.dispose();
    });
  }
}

function activate(context) {
  const provider = new MdSlideEditorProvider(context);
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider("mdSlide.previewEditor", provider, {
      webviewOptions: { retainContextWhenHidden: true }
    })
  );

  // 左右分割（左：テキストJSON / 右：プレビュー）で開くコマンド
  context.subscriptions.push(
    vscode.commands.registerCommand("mdSlide.openSplitEditor", async (uri) => {
      const targetUri = uri || vscode.window.activeTextEditor?.document.uri;
      if (!targetUri) return;
      const editor = await vscode.window.showTextDocument(targetUri, { viewColumn: vscode.ViewColumn.One });
      await vscode.commands.executeCommand("vscode.openWith", targetUri, "mdSlide.previewEditor", vscode.ViewColumn.Two);
      await vscode.window.showTextDocument(editor.document, { viewColumn: vscode.ViewColumn.One, preserveFocus: false });
    })
  );

  // プレビュー操作時にVS Code側のショートカット横取りを防ぐダミーコマンド
  context.subscriptions.push(
    vscode.commands.registerCommand("mdSlide.noop", () => {})
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
