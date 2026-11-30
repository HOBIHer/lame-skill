# 报告数据与调用

两个脚本只依赖 Node.js 和 Git，无需安装 npm 包。命令中的脚本路径应替换为技能目录中的绝对路径，不能要求用户手工运行。

## 收集快照

```text
node scripts/collect-snapshot.mjs --repo <repository> --head <verified-head> --target <verified-target-tip> --pr <PR-URL> --verification <verification-source-and-time> --output <snapshot.json>
```

只有提交或提交范围时，使用仓库网页地址和明确的比较起点：

```text
node scripts/collect-snapshot.mjs --repo <repository> --repo-url <repository-web-URL> --head <end-commit> --base <before-commit> --verification <verification-source-and-time> --output <snapshot.json>
```

两种调用都支持 `--base` 或 `--target`，须择一。`--base` 直接比较指定提交与 HEAD 的文件树。`--target` 先求目标 tip 与 HEAD 的 merge-base，再以它作为起点。对于普通单提交，使用它的父提交作为 `--base`。合并提交需按实际要解释的范围选择比较父提交。

`--repo-url` 使用可浏览的 HTTP(S) 仓库根地址。PR 模式也可用它指定源码仓库。企业域名可通过 `--provider github|gitcode|gitlab` 明确平台。收集脚本读取本地 Git 对象，提交和文件链接的远端可访问性须另行核验。只有本地仓库时，可在讲解中给出 SHA、路径、行号和摘录。此渲染器的固定版本外链需要真实的远端仓库地址。

两种快照都包含 `headSha`、`diffBaseSha`、`targetSha?`、`capturedAt`、`repoUrl`、`provider`、`verification`、全部 `files` 和 `totals`。PR 快照保留 `prUrl`，既有文件可直接渲染。提交快照包含 `sourceKind: "commit"`，省略 `prUrl`。报告的“最终提交”链接指向仓库的 HEAD 提交详情页，比较范围以报告中的 Diff base 与 HEAD 为准。每个文件有 `path`、`oldPath?`、`status`、`isTest`、`binary`、`added`、`deleted`。重命名以新路径为清单标识，删除以原路径为标识。

测试分类是启发式；必要时对照仓库约定修正 `isTest` 和 totals 后再使用。`changed=added+deleted`，不是最终文件总行数；二进制的 added/deleted 为 null，统计单列 binaryFiles，不能描述为完整文本行数统计。`capturedAt` 是采集时间，远端是否核验由 `verification` 准确说明。

## 编写 review.json

内容必须由源码阅读生成，脚本不会自动推断设计。所有文本均为纯文本，不能填入 HTML。

```json
{
  "snapshot": "snapshot.json",
  "title": "本次改动的用户价值",
  "subtitle": "用一两句话描述整体方案",
  "opening": "可直接口述的开场介绍",
  "routeNote": "说明为什么按这个顺序开文件，以及哪些核心文件应深入",
  "agenda": [{ "title": "背景与整体方案", "detail": "用户问题、接口和运行链路", "duration": "建议 3 分钟" }],
  "slides": [{
    "title": "一页表达一个核心结论",
    "kicker": "01 / 背景与目标",
    "speakerNotes": "围绕结论讲述，不照读正文",
    "blocks": [{ "type": "lead", "text": "先说清用户问题和最终行为" }]
  }],
  "files": [{
    "path": "src/example.ts",
    "stage": "01 · 运行入口",
    "purpose": "本文件在整体设计中的职责和此次变化",
    "talk": "可直接口述的解释",
    "steps": [{
      "title": "先读入口函数",
      "note": "说明输入来自哪里、输出交给谁",
      "anchor": { "side": "new", "revision": "完整HEAD_SHA", "path": "src/example.ts", "line": 1 }
    }]
  }],
  "exclusions": [],
  "snippets": [],
  "questions": [{ "question": "为什么采用这个方案？", "answer": "基于代码和约束说明实际取舍" }],
  "validation": { "checks": ["实际完成的核验"], "limitations": ["尚未核验的事项或代码本身限制"] }
}
```

`snapshot` 可以是相对于 review.json 的路径，也可以是内嵌对象。`files` 数组顺序就是建议介绍顺序，`steps` 数组顺序就是文件内介绍顺序。全量文件必须刚好落在 `files` 或 `exclusions` 中；排除项形式为 `{ "path": "...", "reason": "用户明确要求不展开测试" }`，不允许无理由遗漏。

`anchor` 必须填写 old/new、该侧完整 SHA、真实路径、从 1 开始的行号。新增文件只能使用 new 侧；删除文件只能使用 old 侧；重命名的 old 使用旧路径，new 使用新路径。文件可用多个片段讲解，不要求 steps 按行号递增。二进制等无法定位源码的改动可用无 anchor 的 steps 说明实际作用，不能编造行号。

`snippets` 为 `{ "title": "关键片段作用", "anchor": { ... }, "endLine": 20 }`，由渲染器从 Git 提取，不填手抄代码。不要复制过长代码，通常展示能支撑结论的完整短函数或分支。

### 汇报页内容块

`slides[].blocks` 可按需要组合下列纯文本块：

| type | 字段 | 用法 |
| --- | --- | --- |
| paragraph / lead / callout | `text` | 普通段落、主导语、突出结论 |
| list | `title?`, `items: string[]` | 并列规则或评审要点 |
| columns / definitions | `items: [{title, eyebrow?, paragraphs: string[]}]` | 职责对比或语义定义 |
| flow | `items: (string \| {title, detail?})[]` | 展示按实际调用顺序排列的流程 |
| table | `headers: string[]`, `rows: (string \| number)[][]` | 清晰对照字段、状态或方案 |

每个块可附 `anchors: Anchor[]`，显示支撑结论的固定版本源码链接。叙事块及 snippets 可引用未改动的支撑文件，必须提供 `--repo` 以验证其源码；它们不计入变更文件覆盖。`files[].steps` 的 anchor 只能定位本文件对应侧的路径。

## 渲染与复核

```text
node scripts/render-report.mjs --data <review.json> --repo <repository> --output <report.html>
```

推荐始终传 `--repo`，以核验所有源码行号并精确提取片段。有 snippets 时必须提供仓库。源码链接固定到 SHA；报告没有外部 CSS、脚本或字体依赖。默认界面为中文，其他语言需要同时翻译界面文案，不能只改正文。

渲染成功只代表数据和静态约束通过，仍需检查讲解是否准确、版面是否适合汇报，以及交互是否可用。参考 `workflow.md` 的自验步骤。
