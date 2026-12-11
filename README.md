# ChinaGeoJson

[English](./README.en-US.md)

省、市、区县边界来自 [DataV.GeoAtlas](https://datav.aliyun.com/portal/school/atlas/area_selector)。

部分乡镇边界来自 OpenStreetMap 关系数据，采用 [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/)；地图展示 OpenStreetMap 贡献者署名。其余数据按各自来源记录许可，见 `map-data/metadata.json`。

南通崇川的街镇代码仍用来源名录中的 `320613xxx`，当前可视地图父区界为 DataV `320602`。目录按经空间验证的映射将这些街镇挂到 `320602`；原街镇代码与映射关系写入要素属性及元数据，不改写街镇行政码。

## 下载与使用

仓库现有 `map-data/` 可直接复制使用。乡镇边界取自 [2018 年历史边界快照](https://gitcode.com/open-source-toolkit/ed724)，按原数据页标注采用 [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/)。发布数据做了坐标转换和区划名称匹配，不代表现行行政界线。补入的同路径别名记录保留了 `sourceName` 和 `sourceMatch`，覆盖明细以目录内 `coverage.json` 为准。

差量更新仓库内的 `map-data/`：

```bash
node down.js
```

脚本下载并核验 DataV 地区数据，再比较 JSON 内容，只写新增或变化的文件；索引更新后清理退出现行名录的旧地区面。常规更新不写乡镇边界；如果新版名录会使现有乡镇失去父级，脚本拒绝更新。想先审查再替换，可用 `node down.js ./map-data-next` 生成独立目录。

复制整个 `map-data` 目录即可静态托管。`catalog.json` 记录区划编码、名称、层级、父编码和相对文件路径；边界按层级归在 `boundaries/`，乡镇按上级编码分组。按父编码筛选可下钻，按层级筛选可获取整层边界。`metadata.json` 记录乡镇来源与版本。

若索引发布或旧边界清理中断，排除文件占用等原因后，对同一目录重跑 `node down.js`。脚本会先完成上次发布并退出，不重新下载。目录存在 `.publish-pending.json` 时不要删除该文件，也不要复制或部署该目录。

乡镇配置须提供 `source`、`version`、`license`、`coordinateSystem`（与现有省市县数据一致的 `GCJ-02`）、`sha256`、`roster`，以及 `url` 或 `file`。有 HTTPS 地址时填写 `url`；没有稳定下载地址时只填 `file`，脚本读取本地面数据，不请求乡镇源。`file` 和 `roster` 相对于配置文件。独立名录包含 `{ "code": "九位区划编码", "name": "区划名称", "parent": "六位上级编码" }` 记录；面数据为 `FeatureCollection`，每个要素须有 `properties.adcode`、`properties.name`、`properties.parent.adcode` 和闭合的 `Polygon` 或 `MultiPolygon`。

补齐缺口时，将配置路径作为第二个参数传入：`node down.js ./map-data ./township-patch.json`。配置可用顶层 `roster` 加 `sources` 数组组合 HTTPS 数据和本地补包；各来源不重复填写 `roster`。补包只接受现有 `coverage.json` 中编码、名称、上级编码均一致的缺口，不覆盖已有边界。未补齐的条目仍保留在覆盖报告中，输出会记录新旧来源的版本和许可。

行政区划拆分导致新面与历史面重叠时，先用同一版本的数据完成整组空间核验，再在补包顶层添加 `replaceTownships`（键为既有乡镇编码，值为替换前边界文件的 SHA-256）。每个替换项都必须提供同码、同名、同父级的新边界；未列出的原边界不会被更新，摘要不符会拒绝整包。此选项不用于行政编码迁移。

区县撤并须使用经过成组空间核验的 `districtMigration` 补包：`active` 声明同一上级下的新区县，`retired` 声明退役区县，`roster` 提供新下级的完整名录，GeoJSON 同时提供区县和乡镇面。发布后的 `metadata.json` 会保存区县覆盖规则；普通 `node down.js` 刷新沿用这组已核验的本地边界，不会恢复上游旧区县。只有在新的区划数据已成组核验后，才更新该规则。

脚本按独立名录逐条核对。只要有可用乡镇边界，就可以发布已核验的部分；`coverage.json` 列出缺失乡镇和暂无线面的大陆末级区划。重复编码、父级不一致或无效几何仍会阻止发布。部分覆盖不代表全国完整覆盖。
