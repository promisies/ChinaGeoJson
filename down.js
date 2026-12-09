/**
 * 下载并输出可直接托管的地图数据目录。
 */
// #region 下载入口
const { resolve } = require('node:path');
const { downloadDataset } = require('./download-dataset.cjs');
const [output, source, ...extra] = process.argv.slice(2);

if (!output || extra.length || output.startsWith('-')) {
    console.error('用法：node down.js <新数据目录> [乡镇源配置.json]');
    process.exitCode = 1;
} else {
    const folder = resolve(output);
    downloadDataset(folder, source && resolve(source))
        .then(() => console.log(`地图目录已生成：${folder}`))
        .catch((error) => {
            console.error(error.message);
            process.exitCode = 1;
        });
}
// #endregion
