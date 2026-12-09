# ChinaGeoJson
## DataV.GeoAtlas最新全国各省市区县地图JSON数据(附node批量下载脚本)
> 阿里云的DataV.GeoAtlas官网地图数据是无法批量下载的，只能一个一个的下载，最近在做地图下钻的功能，需要大量地区的json数据，挨个下载又觉得很麻烦，所以做了个简易node脚本用来批量下载。

### 数据来源
- 阿里云[DataV.GeoAtlas](https://datav.aliyun.com/portal/school/atlas/area_selector)

### 目录结构
- info.json: 包含所有地区的层级信息以及经纬度信息
- china.json: 全国地图json数据
- province: 省地图json数据
- city: 市地图json数据
- county: 县地图json数据

### 下载脚本
- down.js: 下载脚本

### 下载可直接使用的数据目录

```bash
node down.js ./map-data ./township-source.json
```

执行一次后复制整个 `map-data` 目录即可静态托管，不需要另跑转换或发布命令。目录中 `catalog.json` 记录区划编码、名称、层级、父编码和相对文件路径；边界按层级归在 `boundaries/`，乡镇按上级编码分组，每个区划只存一份自身边界。按父编码筛选目录并读取对应边界即可下钻，按层级筛选可获取整层边界。目录内的 `metadata.json` 记录乡镇来源与版本。更新时输出到新的目录，旧目录不会被覆盖。

乡镇配置须提供 `source`、`version`、`license`、`coordinateSystem`（与现有省市县数据一致的 `GCJ-02`）、`sha256`、`roster`，以及 `url` 或 `file`。有 HTTPS 地址时填写 `url`；没有稳定下载地址时只填 `file`，脚本读取本地面数据，不请求乡镇源。`file` 和 `roster` 相对于配置文件。独立名录包含 `{ "code": "九位区划编码", "name": "区划名称", "parent": "六位上级编码" }` 记录；面数据为 `FeatureCollection`，每个要素须有 `properties.adcode`、`properties.name`、`properties.parent.adcode` 和闭合的 `Polygon` 或 `MultiPolygon`。

需要补齐不同地区时，配置可改用顶层 `roster` 加 `sources` 数组；各来源按上述字段配置（不重复填写 `roster`）。可在同一次下载中组合 HTTPS 数据和本地补包，同一乡镇只允许由一个来源提供，输出目录会记录各源的版本和许可。

脚本按独立名录逐条核对。只要有可用乡镇边界，就可以发布已核验的部分；`coverage.json` 列出缺失乡镇和暂无线面的大陆末级区划。重复编码、父级不一致或无效几何仍会阻止发布。部分覆盖不代表全国完整覆盖。

### 旧格式兼容

> 不需要安装任何依赖，直接运行即可
```bash
node down.js --legacy
```
> 下载完成后，当前目录下会生成china.json文件以及province、city、county目录，里面包含各个级别的地图json数据，以及info.json文件，里面包含所有地区的层级信息（地区编码、父级编码）以及地理边界数据（如经纬度坐标，方便用于echarts散点图的位置显示）

### 备注
- 下载脚本会自动下载V3版本最新数据，如果需要下载V2版本数据，请修改down.js中的`baseUrl`和`infoUrl`
- 默认下载目录为当前目录，如果需要下载到其他目录，请修改down.js中的`outputDir`, 例如：`const outputDir = './data';`(已改为命令行交互的方式选择目录)
- 默认下载的json文件昵称是以adcode命名，也就是各地区的行政区划代码，如果需要下载以省市名称命名的json文件，请修改down.js中的`nameFormat`为`chinese`(已改为命令行交互的方式选择命名方式)
- 可以自行选择省级、区县级地图数据粒度，默认省级地图只包含市级边界，市级地图包含区县级边界，可以根据控制台交互的引导进行更改。
- 为方便做地图省市级下钻的逻辑处理，直辖市下区级地图默认会放在citys文件夹，可以根据控制台交互的引导进行更改。
- 支持选择下载全部省份或指定省份，选择指定省份时可输入多个序号（用英文逗号分隔），方便快速下载。


![image](./download.png)
