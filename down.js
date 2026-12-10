/**
 * 下载并输出可直接托管的地图数据目录。
 */
// #region 下载入口
const { resolve } = require('node:path');
const { downloadDataset } = require('./download-dataset.cjs');
const [output = resolve(__dirname, 'map-data'), source, ...extra] = process.argv.slice(2);

if (!output || extra.length || output.startsWith('-')) {
    console.error('用法：node down.js [数据目录] [乡镇补包配置.json]');
    process.exitCode = 1;
} else {
    const folder = resolve(output);
    downloadDataset(folder, source && resolve(source))
        .then(({ updated, removed }) => console.log(`地图目录：${folder}；写入 ${updated} 个文件，删除 ${removed} 个旧边界`))
        .catch((error) => {
            console.error(error.message);
            process.exitCode = 1;
        });
}
// #endregion
