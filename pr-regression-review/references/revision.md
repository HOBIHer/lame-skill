# 取得可复核的版本和差异

## 给了 PR/MR 链接

打开指定 PR 的元数据，记下源仓库、源提交、目标分支及对应提交。优先使用明确绑定版本的完整文件差异。注意接口分页、被折叠的大文件和被截断的补丁，必要时按文件读取对应 Git 对象。

在安装了 GitCode CLI 的环境里，例如检视 `https://gitcode.com/OWNER/REPO/pull/NUMBER`：

```sh
gitcode pr view NUMBER -R OWNER/REPO --json
```

从结果中取 `head.sha` 和 `base.sha`，并核对源、目标仓库，尤其是来自 fork 的 PR。其他平台使用其等价的 PR 元数据接口。没有专用客户端时可以使用网页的版本和文件差异。

## 本地仓库可用时

将下面的大写占位符替换为元数据里的值。使用完整提交号定位版本，避免把当前分支的未提交文件或过期的本地目标分支当成 PR 内容。

```sh
git merge-base BASE_SHA HEAD_SHA
git diff --stat MERGE_BASE_SHA HEAD_SHA
git diff --find-renames MERGE_BASE_SHA HEAD_SHA --
git show HEAD_SHA:path/to/changed_file
git show MERGE_BASE_SHA:path/to/original_file
```

第一条命令输出的共同祖先就是后面要用的 `MERGE_BASE_SHA`。直接比较目标分支尖端与源分支可能把目标独有的提交混进来。如果对象或祖先历史不全，可从已核实的远端取回对应分支和必要历史，或回到平台提供的完整 PR 差异。多重共同祖先等特殊情形以平台该版本的比较结果为准。

同一会话里明确只查“上次之后的新改动”时，可额外运行 `git diff OLD_HEAD_SHA HEAD_SHA`。若发生变基或强制更新，应对照新版完整差异，避免将基线的变化误归给作者。需要运行测试时可用绑定该提交的临时副本，避免切换用户当前分支。

长时间检视或用户指明“最新”时，交付前再核对平台源提交及比较基线。它们有变化时，先更新差异，再核对结论和行号。如果输入仅是用户提供的补丁，直接基于补丁检视，并准确说明这一范围。
