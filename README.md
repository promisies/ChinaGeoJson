# ChinaGeoJson

[English](./README.en-US.md)

省、市、区县边界来自 [DataV.GeoAtlas](https://datav.aliyun.com/portal/school/atlas/area_selector)。

## 下载与使用

仓库现有 `map-data/` 可直接复制使用。乡镇边界取自 [2018 年历史边界快照](https://gitcode.com/open-source-toolkit/ed724)，按原数据页标注采用 [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/)。发布数据做了坐标转换和区划名称匹配，不代表现行行政界线。补入的同路径别名记录保留了 `sourceName` 和 `sourceMatch`，覆盖明细以目录内 `coverage.json` 为准。

更新省市区边界时，默认沿用仓库已有的乡镇面，不必再准备临时转换包：

```bash
node down.js ./map-data-next
```

执行一次后复制整个 `map-data` 目录即可静态托管，不需要另跑转换或发布命令。目录中 `catalog.json` 记录区划编码、名称、层级、父编码和相对文件路径；边界按层级归在 `boundaries/`，乡镇按上级编码分组，每个区划只存一份自身边界。按父编码筛选目录并读取对应边界即可下钻，按层级筛选可获取整层边界。目录内的 `metadata.json` 记录乡镇来源与版本。更新时输出到新的目录，旧目录不会被覆盖。

乡镇配置须提供 `source`、`version`、`license`、`coordinateSystem`（与现有省市县数据一致的 `GCJ-02`）、`sha256`、`roster`，以及 `url` 或 `file`。有 HTTPS 地址时填写 `url`；没有稳定下载地址时只填 `file`，脚本读取本地面数据，不请求乡镇源。`file` 和 `roster` 相对于配置文件。独立名录包含 `{ "code": "九位区划编码", "name": "区划名称", "parent": "六位上级编码" }` 记录；面数据为 `FeatureCollection`，每个要素须有 `properties.adcode`、`properties.name`、`properties.parent.adcode` 和闭合的 `Polygon` 或 `MultiPolygon`。

补齐缺口时，将配置路径作为第二个参数传入：`node down.js ./map-data-next ./township-patch.json`。配置可用顶层 `roster` 加 `sources` 数组组合 HTTPS 数据和本地补包；各来源不重复填写 `roster`。补包只接受现有 `coverage.json` 中编码、名称、上级编码均一致的缺口，不覆盖已有边界。未补齐的条目仍保留在覆盖报告中，输出会记录新旧来源的版本和许可。

脚本按独立名录逐条核对。只要有可用乡镇边界，就可以发布已核验的部分；`coverage.json` 列出缺失乡镇和暂无线面的大陆末级区划。重复编码、父级不一致或无效几何仍会阻止发布。部分覆盖不代表全国完整覆盖。
