import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';

const STUB_FILENAME = '_ide_stubs.php';

let outputChannel: vscode.OutputChannel;

interface ComposerPackage {
  name?: string;
  extra?: {
    laravel?: {
      aliases?: Record<string, string>;
    };
  };
}

interface ComposerLock {
  packages?: ComposerPackage[];
  'packages-dev'?: ComposerPackage[];
}

/**
 * 讀取單一 workspace folder 的 composer.lock，
 * 解析 extra.laravel.aliases，回傳 alias -> {target, package}
 */
function collectAliases(lockPath: string): Record<string, { target: string; pkg: string }> {
  const raw = fs.readFileSync(lockPath, 'utf-8');
  const lock: ComposerLock = JSON.parse(raw);

  const allPackages = [...(lock.packages ?? []), ...(lock['packages-dev'] ?? [])];

  const aliases: Record<string, { target: string; pkg: string }> = {};

  for (const pkg of allPackages) {
    const laravelAliases = pkg.extra?.laravel?.aliases;
    if (!laravelAliases) continue;

    for (const [alias, target] of Object.entries(laravelAliases)) {
      aliases[alias] = {
        target: target.replace(/^\\+/, ''),
        pkg: pkg.name ?? 'unknown',
      };
    }
  }

  return aliases;
}

/**
 * 移除 PHP 的單行註解（// 或 #）與區塊註解（/* *​/），避免被註解掉的
 * alias 宣告也被 regex 誤判成生效中的內容。
 *
 * 簡化版實作，不特別處理字串內剛好出現 // 或 # 的情況（例如 URL 字串），
 * 對於 config/app.php 的 aliases 陣列這種場景已經足夠；PHP 8 的
 * #[Attribute] 語法會被保留（用負向前瞻排除）。
 */
function stripPhpComments(code: string): string {
  let result = code.replace(/\/\*[\s\S]*?\*\//g, ''); // 區塊註解
  result = result.replace(/(^|[^:])\/\/.*$/gm, '$1'); // // 單行註解（避開 http:// 這種寫法）
  result = result.replace(/(^|\s)#(?!\[).*$/gm, '$1'); // # 單行註解（保留 #[Attribute]）
  return result;
}

/**
 * 解析 config/app.php 裡宣告的 'aliases' => [...] 陣列。
 * 涵蓋「不是由 composer 套件宣告，而是專案自己在 config/app.php 手寫/覆蓋的 alias」，
 * 例如自訂的 Log、NewLog 這類 facade。
 *
 * 用簡單的字串掃描抓出 'aliases' 這個 key 對應的陣列區塊（用括號配對找出結尾），
 * 再用 regex 抓每一組 'Key' => Xxx::class 或 'Key' => 'Xxx' 的宣告。
 * 這不是完整的 PHP parser，只處理常見寫法；遇到太複雜的動態組合（例如迴圈產生 alias、
 * 或透過 AliasLoader/class_alias() 在程式碼裡動態註冊）會抓不到，屬於已知限制。
 */
function collectConfigAppAliases(configAppPath: string): Record<string, { target: string; pkg: string }> {
  const rawWithComments = fs.readFileSync(configAppPath, 'utf-8');
  const raw = stripPhpComments(rawWithComments); // 先清掉註解，避免被註解掉的 alias 混進來

  const keyMatch = raw.match(/['"]aliases['"]\s*=>/);
  if (!keyMatch || keyMatch.index === undefined) {
    return {};
  }

  const afterKey = raw.slice(keyMatch.index + keyMatch[0].length);
  const openBracketIdx = afterKey.indexOf('[');
  if (openBracketIdx === -1) {
    return {};
  }

  // 從第一個 [ 開始，用括號配對找到對應的 ]，取出中間內容
  let depth = 0;
  let endIdx = -1;
  for (let i = openBracketIdx; i < afterKey.length; i++) {
    if (afterKey[i] === '[') depth++;
    if (afterKey[i] === ']') {
      depth--;
      if (depth === 0) {
        endIdx = i;
        break;
      }
    }
  }

  if (endIdx === -1) {
    return {};
  }

  const block = afterKey.slice(openBracketIdx + 1, endIdx);

  // 比對兩種常見寫法：
  //   'Alias' => \Namespace\Class::class
  //   'Alias' => 'Namespace\Class'
  const entryRegex = /['"]([A-Za-z0-9_]+)['"]\s*=>\s*(?:\\?([A-Za-z0-9_\\]+)::class|['"]\\?([A-Za-z0-9_\\]+)['"])/g;

  const aliases: Record<string, { target: string; pkg: string }> = {};
  let m: RegExpExecArray | null;
  while ((m = entryRegex.exec(block)) !== null) {
    const alias = m[1];
    const target = (m[2] ?? m[3] ?? '').replace(/^\\+/, '');
    if (!target) continue;
    aliases[alias] = { target, pkg: 'config/app.php' };
  }

  return aliases;
}

/**
 * 透過 PHP CLI 實際載入 vendor/autoload.php，用 class_exists()/interface_exists()/
 * trait_exists() 驗證每個 alias 的目標是否真的存在，把指向不存在類別的 alias 過濾掉。
 *
 * 這是唯一可靠判斷「這個 class 真的存在」的方式——純靜態的字串/JSON 解析
 * 沒辦法正確重現 composer 的 PSR-4 autoload 規則。
 *
 * 失敗時（找不到 php 指令、vendor/autoload.php 不存在、執行逾時等）會直接
 * 略過驗證、回傳原始清單，不阻擋 stub 產生。
 */
function filterAliasesByClassExistence(
  folder: vscode.WorkspaceFolder,
  aliases: Record<string, { target: string; pkg: string }>
): Record<string, { target: string; pkg: string }> {
  const autoloadPath = path.join(folder.uri.fsPath, 'vendor', 'autoload.php');
  if (!fs.existsSync(autoloadPath)) {
    outputChannel.appendLine(`[warn] ${folder.name}: 找不到 vendor/autoload.php，略過類別存在性檢查`);
    return aliases;
  }

  const targets = [...new Set(Object.values(aliases).map((a) => a.target))];
  if (targets.length === 0) {
    return aliases;
  }

  const tmpScript = path.join(os.tmpdir(), `laravel-ide-stubs-check-${Date.now()}-${Math.random().toString(36).slice(2)}.php`);

  const phpCode = [
    '<?php',
    `require ${JSON.stringify(autoloadPath)};`,
    `$targets = json_decode(${JSON.stringify(JSON.stringify(targets))}, true);`,
    '$result = [];',
    'foreach ($targets as $t) {',
    "    $fq = '\\\\' . ltrim($t, '\\\\');",
    '    $result[$t] = class_exists($fq) || interface_exists($fq) || trait_exists($fq);',
    '}',
    'echo json_encode($result);',
  ].join('\n');

  fs.writeFileSync(tmpScript, phpCode, 'utf-8');

  try {
    const output = execFileSync('php', [tmpScript], {
      encoding: 'utf-8',
      timeout: 15000,
      cwd: folder.uri.fsPath,
    });
    const existsMap: Record<string, boolean> = JSON.parse(output);

    const filtered: Record<string, { target: string; pkg: string }> = {};
    for (const [alias, info] of Object.entries(aliases)) {
      if (existsMap[info.target]) {
        filtered[alias] = info;
      } else {
        outputChannel.appendLine(
          `[skip-nonexistent] ${folder.name}: ${alias} -> \\${info.target} 類別不存在（來源: ${info.pkg}），略過產生`
        );
      }
    }
    return filtered;
  } catch (err) {
    outputChannel.appendLine(
      `[warn] ${folder.name}: 執行 php 驗證類別存在性失敗 - ${err}，略過檢查，直接使用原始清單`
    );
    return aliases;
  } finally {
    try {
      fs.unlinkSync(tmpScript);
    } catch {
      // 清不掉暫存檔不影響主要流程，忽略即可
    }
  }
}

function buildStubContent(aliases: Record<string, { target: string; pkg: string }>): string {
  let content = '<?php\n';
  content += '// AUTO-GENERATED by "Laravel IDE Alias Stubs" extension\n';
  content += '// 來源: composer.lock (packages + packages-dev) — 僅供 IDE 靜態分析使用，勿手動修改，勿加入 composer autoload。\n\n';

  const sorted = Object.keys(aliases).sort();
  for (const alias of sorted) {
    const { target, pkg } = aliases[alias];
    content += `// from: ${pkg}\n`;
    content += `class ${alias} extends \\${target} {}\n\n`;
  }

  return content;
}

/**
 * 針對一個 workspace folder 執行「讀 composer.lock -> 產生 stub」
 */
async function generateForFolder(folder: vscode.WorkspaceFolder): Promise<void> {
  const lockPath = path.join(folder.uri.fsPath, 'composer.lock');
  const configAppPath = path.join(folder.uri.fsPath, 'config', 'app.php');

  if (!fs.existsSync(lockPath)) {
    outputChannel.appendLine(`[skip] ${folder.name}: 找不到 composer.lock`);
    return;
  }

  let aliases: Record<string, { target: string; pkg: string }>;
  try {
    aliases = collectAliases(lockPath);
  } catch (err) {
    outputChannel.appendLine(`[error] ${folder.name}: 解析 composer.lock 失敗 - ${err}`);
    vscode.window.showErrorMessage(`Laravel IDE Stubs: ${folder.name} 的 composer.lock 解析失敗`);
    return;
  }

  // 再讀 config/app.php 手動宣告/覆蓋的 alias，同名時以 config/app.php 為準
  // （因為那是真正決定 runtime 行為的來源，套件宣告的預設值可能被這裡覆蓋）
  if (fs.existsSync(configAppPath)) {
    try {
      const configAliases = collectConfigAppAliases(configAppPath);
      aliases = { ...aliases, ...configAliases };
      outputChannel.appendLine(
        `[info] ${folder.name}: config/app.php 額外找到 ${Object.keys(configAliases).length} 個 alias`
      );
    } catch (err) {
      outputChannel.appendLine(`[warn] ${folder.name}: 解析 config/app.php 失敗 - ${err}`);
    }
  } else {
    outputChannel.appendLine(`[info] ${folder.name}: 找不到 config/app.php，略過這個來源`);
  }

  if (Object.keys(aliases).length === 0) {
    outputChannel.appendLine(`[skip] ${folder.name}: 沒有找到任何 laravel alias`);
    return;
  }

  // 用 php cli 實際驗證每個 alias 指向的類別是否存在，濾掉指向不存在類別的項目
  // （例如套件已移除但 composer.lock 未更新、或曾經宣告過但現在拿掉的 facade）
  aliases = filterAliasesByClassExistence(folder, aliases);

  if (Object.keys(aliases).length === 0) {
    outputChannel.appendLine(`[skip] ${folder.name}: 驗證後沒有任何有效的 laravel alias`);
    return;
  }

  // B-lite 做法：stub 直接放在 workspace 內的 .vscode/_ide_stubs.php。
  // 因為檔案在 workspace 內，Intelephense 會自動索引到，
  // 完全不需要設定 intelephense.environment.includePaths，也就不用碰 .vscode/settings.json。
  const vscodeDir = path.join(folder.uri.fsPath, '.vscode');
  fs.mkdirSync(vscodeDir, { recursive: true });

  const stubPath = path.join(vscodeDir, STUB_FILENAME);
  const content = buildStubContent(aliases);
  fs.writeFileSync(stubPath, content, 'utf-8');

  outputChannel.appendLine(
    `[ok] ${folder.name}: 產生 ${Object.keys(aliases).length} 個 alias -> ${stubPath}`
  );
  outputChannel.appendLine(
    `      alias 清單: ${Object.keys(aliases).sort().join(', ')}`
  );

  ensureGitignoreEntry(folder, path.posix.join('.vscode', STUB_FILENAME));
}

/**
 * 確保專案根目錄的 .gitignore 裡有排除 stub 檔案的規則。
 * 已經有就不重複加；沒有 .gitignore 就直接新建一個。
 */
function ensureGitignoreEntry(folder: vscode.WorkspaceFolder, entry: string): void {
  const gitignorePath = path.join(folder.uri.fsPath, '.gitignore');
  const marker = '# Laravel IDE Alias Stubs — 自動產生，不需要進版控';

  let existing = '';
  if (fs.existsSync(gitignorePath)) {
    existing = fs.readFileSync(gitignorePath, 'utf-8');
    if (existing.includes(entry)) {
      return; // 已經有了，不重複加
    }
  }

  const needsLeadingNewline = existing.length > 0 && !existing.endsWith('\n');
  const addition = `${needsLeadingNewline ? '\n' : ''}${existing.length > 0 ? '\n' : ''}${marker}\n${entry}\n`;

  fs.writeFileSync(gitignorePath, existing + addition, 'utf-8');
  outputChannel.appendLine(`[info] ${folder.name}: 已在 .gitignore 加入 ${entry}`);
}

async function generateForAllFolders(): Promise<void> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    outputChannel.appendLine('[skip] 沒有開啟任何 workspace folder');
    return;
  }

  for (const folder of folders) {
    await generateForFolder(folder);
  }
}

export function activate(context: vscode.ExtensionContext) {
  outputChannel = vscode.window.createOutputChannel('Laravel IDE Stubs');
  context.subscriptions.push(outputChannel);

  outputChannel.appendLine('Laravel IDE Alias Stubs 啟動中...');

  // 開啟專案時先跑一次
  generateForAllFolders();

  // 監看每個 workspace folder 的 composer.lock 變動，自動重新產生
  const watcher = vscode.workspace.createFileSystemWatcher('**/composer.lock');
  watcher.onDidChange(() => generateForAllFolders());
  watcher.onDidCreate(() => generateForAllFolders());
  context.subscriptions.push(watcher);

  // workspace folder 增減時（多 root 專案）也重新跑一次
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => generateForAllFolders())
  );

  // 手動指令：立即重新產生
  context.subscriptions.push(
    vscode.commands.registerCommand('laravelIdeStubs.regenerate', async () => {
      outputChannel.appendLine('--- 手動觸發重新產生 ---');
      await generateForAllFolders();
      vscode.window.showInformationMessage('Laravel IDE Stubs: 已重新產生');
    })
  );

  // 手動指令：開啟 log
  context.subscriptions.push(
    vscode.commands.registerCommand('laravelIdeStubs.showOutput', () => {
      outputChannel.show();
    })
  );
}

export function deactivate() {
  // 不需要清除任何東西；下次啟動會覆蓋重寫 stub，.gitignore 規則保留即可。
}
