# Laravel IDE Alias Stubs

透過 VSCode 命令從 `composer.lock`（套件在 `extra.laravel.aliases` 宣告的 alias）
與 `config/app.php`（`aliases` 陣列裡手寫或覆蓋的 alias）
解析 Laravel facade alias，產生 IDE 用的 stub class。

## 這個 extension 做的事

1. 執行 `Laravel IDE Stubs: 產生／重新產生 alias stub` 時才開始處理
2. 合併兩個來源的 alias：
   - `composer.lock` 裡 `packages` + `packages-dev` 的 `extra.laravel.aliases`
   - `config/app.php` 裡的 `aliases` 陣列（同名時以這裡為準，因為這是真正
     決定 runtime 行為的來源，可能覆蓋掉套件宣告的預設值；解析前會先清掉
     `//`、`#`、`/* */` 註解，被註解掉的 alias 不會被誤判成生效中）
3. 透過 `php` CLI 載入 `vendor/autoload.php`，用 `class_exists()` 實際驗證
   每個 alias 指向的類別是否存在，過濾掉指向不存在類別的項目（例如套件
   已移除但 `composer.lock` 沒更新）
4. 產生 `class Alias extends \Target {}` 的 stub，寫在專案內的
   `.vscode/_ide_stubs.php`
5. 產生時確保專案根目錄的 `.gitignore` 有排除這個檔案，不會被 commit 進去

打開 IDE、更新 `composer.lock` 或切換 workspace 時，extension **不會自動產生檔案，
也不會修改 `.gitignore`**。

因為 stub 檔案本身就在 workspace 目錄內，Intelephense 會**自動索引**到，
不需要額外設定 `intelephense.environment.includePaths`，
也就完全不會動到 `.vscode/settings.json`。

## 如果你之前手動放過舊版的 stub 檔案

如果專案根目錄還留著早期版本產生的 `_ide_stubs.php`（不是在 `.vscode/` 底下
那份），請手動刪除。同時存在兩份會讓 Intelephense 索引到重複的 class
宣告，導致 Go to Definition 跳到過期、不正確的那一份。

## 涵蓋範圍與已知限制

`config/app.php` 的解析是簡單的字串掃描 + regex，不是完整的 PHP parser，
支援常見寫法（`'Alias' => \Xxx::class` 或 `'Alias' => 'Xxx'`）。
如果某個 alias 是透過 Service Provider 裡呼叫
`AliasLoader::getInstance()->alias(...)`、或直接用 `class_alias()`
在程式碼裡動態註冊的，這種不是靜態內容，extension 掃不到，需要另外手動處理。

## 安裝方式（內部 .vsix）

拖曳 `.vsix` 檔案到 VSCode 視窗，或用 Extensions 面板的
**Install from VSIX...**。

## 手動指令

按 `Cmd/Ctrl + Shift + P` 打開命令面板：

- `Laravel IDE Stubs: 產生／重新產生 alias stub` — 立即重新掃描並產生
- `Laravel IDE Stubs: 顯示 log` — 查看執行紀錄，包含解析到的完整 alias 清單，方便除錯

## 關於 `.gitignore`

第一次手動執行產生指令時，extension 會在專案根目錄的 `.gitignore` 加入：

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
- 開發機上有 `php` 指令可執行（用於類別存在性驗證；沒有的話會自動略過
  這項檢查，不影響 stub 正常產生）

## 開發

```bash
npm install
npm run compile   # 或 npm run watch
```

打包成 .vsix：

```bash
npx @vscode/vsce package
```
