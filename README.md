# Laravel IDE Alias Stubs

自動從 `composer.lock`（套件在 `extra.laravel.aliases` 宣告的 alias）
解析 Laravel facade alias，產生 IDE 用的 stub class。

## 這個 extension 做的事

1. 打開一個含有 `composer.lock` 的專案時自動啟動
2. 解析 `packages` + `packages-dev` 裡每個套件的 `extra.laravel.aliases`
3. 產生 `class Alias extends \Target {}` 的 stub，寫在專案內的
   `.vscode/_ide_stubs.php`
4. 自動確保專案根目錄的 `.gitignore` 有排除這個檔案，不會被 commit 進去
5. 監看 `composer.lock` 變動，套件更新後自動重新產生

因為 stub 檔案本身就在 workspace 目錄內，Intelephense 會**自動索引**到，
不需要額外設定 `intelephense.environment.includePaths`，
也就完全不會動到 `.vscode/settings.json`。

## 涵蓋範圍

只涵蓋套件在 `composer.json` 的 `extra.laravel.aliases` **標準機制**宣告的
alias。如果某個 alias 是透過 Service Provider 裡呼叫
`AliasLoader::getInstance()->alias(...)`、或直接用 `class_alias()`
動態註冊的，這種不是靜態內容，extension 掃不到，需要另外手動處理。

## 安裝方式（內部 .vsix）

拖曳 `.vsix` 檔案到 VSCode 視窗，或用 Extensions 面板的
**Install from VSIX...**。

## 手動指令

按 `Cmd/Ctrl + Shift + P` 打開命令面板：

- `Laravel IDE Stubs: 重新產生 alias stub` — 立即重新掃描並產生
- `Laravel IDE Stubs: 顯示 log` — 查看執行紀錄，包含解析到的完整 alias 清單，方便除錯

## 關於 `.gitignore`

extension 第一次執行時，會自動在專案根目錄的 `.gitignore` 加入：

```gitignore
# Laravel IDE Alias Stubs — 自動產生，不需要進版控
.vscode/_ide_stubs.php
```

這行規則建議 commit 進 repo，讓每個裝了這個 extension 的人都不會不小心把
產生出來的 stub commit 進去。已經存在就不會重複加。

## 需求

- VSCode ^1.85.0
- 已安裝 [Intelephense](https://marketplace.visualstudio.com/items?itemName=bmewburn.vscode-intelephense-client)
  擴充套件

## 開發

```bash
npm install
npm run compile   # 或 npm run watch
```

打包成 .vsix：

```bash
npx @vscode/vsce package
```
