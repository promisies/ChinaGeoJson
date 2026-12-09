/**
 * 支撑 down.js 一次下载并输出可直接托管的地图数据目录。
 */
// #region 配置与读取
const { lstat, mkdir, readFile, rename, writeFile } = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { dirname, resolve } = require('node:path');

const DATAV = 'https://geo.datav.aliyun.com/areas_v3/bound/';
const ROOT_CODE = '100000';
const COORDINATES = 'GCJ-02';
const WORKERS = 6;
const REQUEST_TIMEOUT = 30000;
const DATA_LEVELS = new Set(['country', 'province', 'city', 'district']);
const NON_MAINLAND_PREFIXES = new Set(['71', '81', '82']);

/**
 * @description 从 HTTPS 下载 JSON 字节；非 HTTPS 地址不能作为远程数据源。
 * @param {string} url 下载地址。
 * @returns {Promise<Buffer>} 原始字节，用于解析或校验摘要。
 */
async function download(url) {
    if (new URL(url).protocol !== 'https:') throw new Error('数据地址必须为 HTTPS');
    const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT), redirect: 'error' });
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
}

/**
 * @description 优先下载乡镇源，无下载地址时读取本地文件，摘要不符则拒绝使用。
 * @param {object} config 乡镇源配置，含来源、许可、版本、坐标系和摘要。
 * @param {string} folder 配置文件所在目录。
 * @param {Function} get 下载函数。
 * @returns {Promise<object>} 乡镇边界集合。
 */
async function readTownships(config, folder, get) {
    const { url, file, sha256, source, version, license, coordinateSystem } = config;
    if (!source || !version || !license || coordinateSystem !== COORDINATES || !/^[a-f0-9]{64}$/.test(sha256)) {
        throw new Error('乡镇源必须标明来源、版本、复用许可、GCJ-02 坐标系与 SHA-256');
    }
    if (!url && !file) throw new Error('缺少乡镇源下载地址或本地文件');
    const bytes = url ? await get(url) : await readFile(resolve(folder, file));
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('乡镇源摘要不符');
    return JSON.parse(bytes.toString('utf8'));
}
// #endregion

// #region 区划与几何校验
function isPosition(position) {
    return Array.isArray(position) && position.length >= 2 && position.every(Number.isFinite)
        && Math.abs(position[0]) <= 180 && Math.abs(position[1]) <= 90;
}

function isRing(ring) {
    if (!Array.isArray(ring) || ring.length < 4 || !ring.every(isPosition)) return false;
    const [first, last] = [ring[0], ring.at(-1)];
    return first.length === last.length && first.every((value, index) => value === last[index]);
}

function isPolygon(rings) {
    return Array.isArray(rings) && rings.length > 0 && rings.every(isRing);
}

function hasBoundary(feature) {
    const { type, coordinates } = feature?.geometry ?? {};
    if (feature?.type !== 'Feature') return false;
    if (type === 'Polygon') return isPolygon(coordinates);
    return type === 'MultiPolygon' && Array.isArray(coordinates) && coordinates.length > 0
        && coordinates.every(isPolygon);
}

/**
 * @description 按独立区划名录逐条核验乡镇面，不以区县至少有一个乡镇代替全覆盖。
 * @param {Array} rows 独立名录中的 code/name/parent 记录。
 * @param {object} data 下载得到的 GeoJSON 集合。
 * @returns {object} 已验证的乡镇面索引和未匹配名录。
 */
function indexTownships(rows, data) {
    if (!Array.isArray(rows) || !rows.length || data.type !== 'FeatureCollection' || !Array.isArray(data.features)) {
        throw new Error('缺少有效的乡镇名录或边界集合');
    }
    const expected = new Map(rows.map((row) => [row.code, row]));
    if (expected.size !== rows.length || !rows.every(isTownshipRow)) throw new Error('乡镇名录存在无效或重复区划');
    const index = new Map();
    for (const feature of data.features) addTownship(index, expected, feature);
    const missing = rows.filter(({ code }) => !index.has(code));
    if (!index.size) throw new Error('乡镇数据源没有可用边界');
    return { index, missing };
}

function isTownshipRow(row) {
    return typeof row?.code === 'string' && /^\d{9}$/.test(row.code) && row.code.slice(0, 6) === row.parent
        && typeof row.name === 'string' && !!row.name.trim();
}

function addTownship(index, expected, feature) {
    const { adcode, name, parent } = feature?.properties ?? {};
    const code = String(adcode);
    const row = expected.get(code);
    if (!row || index.has(code) || row.name !== name || row.parent !== String(parent?.adcode) || !hasBoundary(feature)) {
        throw new Error(`乡镇 ${code} 存在重复、名录不一致或无有效多边形`);
    }
    index.set(code, { row: { ...row, level: 'township' }, feature });
}

/**
 * @description 合并已校验摘要的乡镇来源，拒绝不同来源对同一行政区重复供数。
 * @param {Array} sources 按来源列出的数据包配置。
 * @param {string} folder 配置所在目录。
 * @param {Function} get 下载函数。
 * @returns {Promise<object>} 合并后的标准面集合。
 */
async function mergeTownshipSources(sources, folder, get) {
    if (!Array.isArray(sources) || !sources.length) throw new Error('缺少乡镇数据来源');
    const features = [];
    for (const source of sources) {
        const data = await readTownships(source, folder, get);
        if (data?.type !== 'FeatureCollection' || !Array.isArray(data.features)) {
            throw new Error(`${source.source} 未提供有效的 GeoJSON 面集合`);
        }
        for (const feature of data.features) features.push(feature);
    }
    return { type: 'FeatureCollection', features };
}
// #endregion

// #region 直接下载与落盘
/**
 * @description 将 DataV 名录转换为消费者所用的区划记录，并检查所有父级。
 * @param {object} infos DataV 的区划名录。
 * @returns {Array} 全国、省、市、区县记录。
 */
function indexDataV(infos) {
    const rows = Object.entries(infos).map(([code, info]) => ({
        code, name: info.name, level: info.level === 'country' ? 'china' : info.level,
        parent: code === ROOT_CODE ? '' : String(info.parent?.adcode)
    }));
    const index = new Set(rows.map(({ code }) => code));
    if (!index.has(ROOT_CODE) || rows.some(({ code, name, parent }) => !/^\d{6}$/.test(code)
        || !name || !DATA_LEVELS.has(infos[code].level) || (code !== ROOT_CODE && !index.has(parent)))) {
        throw new Error('DataV 名录存在无效区划或缺少父级');
    }
    return rows;
}

/**
 * @description 下载指定行政区自身边界，不保存重复的下级集合。
 * @param {object} row 区划记录。
 * @param {Function} get 下载函数。
 * @returns {Promise<object>} 单区有效面。
 */
async function readDataVBoundary(row, get) {
    const json = JSON.parse(await get(`${DATAV}${row.code}.json`));
    const features = json.features?.filter((feature) => String(feature.properties?.adcode) === row.code);
    if (json.type !== 'FeatureCollection' || features?.length !== 1 || !hasBoundary(features[0])) {
        throw new Error(`DataV 区划 ${row.code} 缺少有效的自身边界`);
    }
    return features[0];
}

/**
 * @description 按区划编码保存一份自身边界，目录内文件可直接被静态站点读取。
 * @param {string} folder 正在生成的数据目录。
 * @param {object} row 统一的区划记录。
 * @param {object} feature 已校验面要素。
 * @returns {Promise<void>} 文件写入完成。
 */
async function saveBoundary(folder, row, feature) {
    const properties = { ...feature.properties, adcode: Number(row.code), name: row.name,
        level: row.level, parent: { adcode: row.parent ? Number(row.parent) : null } };
    const data = { type: 'FeatureCollection', features: [{ ...feature, properties }] };
    const file = resolve(folder, getBoundaryFile(row));
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(data));
}

/**
 * @description 按层级分开文件，并按上级分组乡镇，路径相对数据目录。
 * @param {object} row 已校验的区划记录。
 * @returns {string} 边界文件位置。
 */
function getBoundaryFile({ code, level, parent }) {
    const directory = level === 'township' ? `${level}/${parent}` : level;
    return `boundaries/${directory}/${code}.json`;
}

async function runWorkers(rows, task) {
    let next = 0;
    let failure;
    async function run() {
        while (!failure && next < rows.length) {
            const row = rows[next++];
            await task(row).catch((error) => { failure ??= error; });
        }
    }
    await Promise.all(Array.from({ length: WORKERS }, run));
    if (failure) throw failure;
}

async function requireUnused(output) {
    const existing = await lstat(output).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
    });
    if (existing) throw new Error(`输出目录已存在，不覆盖：${output}`);
}

/**
 * @description 对照 DataV 检查大陆末级区县和直管乡镇的城市，防止名录漏掉整片地区。
 * @param {Array} rows DataV 区划记录。
 * @param {Array} townships 已验证的乡镇面记录。
 * @returns {Array} 尚无乡镇边界的大陆末级区划。
 */
function listUncoveredParents(rows, townships) {
    const parentCodes = new Set(rows.map(({ parent }) => parent));
    const coveredCodes = new Set(townships.map(({ row }) => row.parent));
    return rows.filter(({ code, level }) => ['district', 'city'].includes(level)
        && !NON_MAINLAND_PREFIXES.has(code.slice(0, 2)) && !parentCodes.has(code) && !coveredCodes.has(code));
}

async function readInputs(configPath, get) {
    const rows = indexDataV(JSON.parse(await get(`${DATAV}infos.json`)));
    const previous = await readPreviousDataset(resolve(__dirname, 'map-data'), rows);
    if (!configPath) return previous;
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    const folder = dirname(configPath);
    const roster = JSON.parse(await readFile(resolve(folder, config.roster), 'utf8'));
    const sources = config.sources ?? [config];
    const patch = indexTownships(roster, await mergeTownshipSources(sources, folder, get));
    return mergeTownshipPatch(previous, patch, sources);
}

/**
 * @description 用已核验的补包填补现有名录缺口，不覆盖原边界或改动覆盖统计口径。
 * @param {object} previous 已发布的数据和缺口。
 * @param {object} patch 补包中通过几何与名录检查的记录。
 * @param {Array} sources 补包来源与许可。
 * @returns {object} 可发布的增量合并结果。
 */
function mergeTownshipPatch(previous, { index }, sources) {
    const { rows, townships, coverage } = previous;
    const missingByCode = new Map(coverage.missing.map((row) => [row.code, row]));
    for (const { row } of index.values()) {
        const expected = missingByCode.get(row.code);
        if (expected?.name !== row.name || expected.parent !== row.parent) {
            throw new Error(`补包区划不属于已知缺口：${row.code}`);
        }
        missingByCode.delete(row.code);
    }
    return prepareInputs({ rows, townships: [...townships, ...index.values()],
        sources: [...previous.sources, ...sources], missing: [...missingByCode.values()] });
}

/**
 * @description 沿用已发布目录的乡镇索引，每次写入时读取并校验原面。
 * @param {string} folder 当前数据目录。
 * @param {Array} rows 最新 DataV 上级区划。
 * @returns {Promise<object>} 可发布输入。
 */
async function readPreviousDataset(folder, rows) {
    const [catalog, metadata, coverage] = await Promise.all(
        ['catalog', 'metadata', 'coverage'].map(async (name) => JSON.parse(await readFile(resolve(folder, `${name}.json`), 'utf8')))
    );
    const previous = catalog.filter(({ level }) => level === 'township');
    if (metadata.format !== 1 || metadata.coordinateSystem !== COORDINATES || !previous.length
        || previous.length !== metadata.townshipCount || !Array.isArray(metadata.townshipSources)
        || coverage.expected !== previous.length + coverage.missing.length || !previous.every(isTownshipRow)) {
        throw new Error('现有乡镇数据目录不完整，请提供乡镇源配置');
    }
    const townships = previous.map(({ code, name, parent, level }) => ({ row: { code, name, parent, level }, folder }));
    return prepareInputs({ rows, townships, sources: metadata.townshipSources, missing: coverage.missing });
}

/**
 * @description 统一验证乡镇的编码唯一性及与新上级名录的关系。
 * @param {object} inputs 省市区名录、乡镇面记录及来源。
 * @returns {object} 附带覆盖报告的发布输入。
 */
function prepareInputs({ rows, townships, sources, missing }) {
    const parents = new Map(rows.map(({ code, level }) => [code, level]));
    const codes = new Set();
    for (const { row } of townships) {
        if (!['city', 'district'].includes(parents.get(row.parent))) throw new Error(`缺少乡镇上级：${row.parent}`);
        if (codes.has(row.code)) throw new Error(`重复乡镇编码：${row.code}`);
        codes.add(row.code);
    }
    const uncoveredParents = listUncoveredParents(rows, townships);
    return { rows, townships, sources, coverage: { expected: townships.length + missing.length, missing, uncoveredParents } };
}

/**
 * @description 按标准位置读取已有乡镇面，并核对它与索引记录一致。
 * @param {object} township 乡镇索引和原目录，或本次导入的面。
 * @returns {Promise<object>} 已核验的乡镇面。
 */
async function readTownshipBoundary({ row, feature, folder }) {
    if (feature) return feature;
    const data = JSON.parse(await readFile(resolve(folder, getBoundaryFile(row)), 'utf8'));
    if (data.type !== 'FeatureCollection' || data.features?.length !== 1) throw new Error(`乡镇边界文件无效：${row.code}`);
    const index = new Map();
    addTownship(index, new Map([[row.code, row]]), data.features[0]);
    return index.get(row.code).feature;
}

async function writeDataset(folder, inputs, get) {
    const { rows, townships, sources, coverage } = inputs;
    await runWorkers(rows, async (row) => saveBoundary(folder, row, await readDataVBoundary(row, get)));
    await runWorkers(townships, async (township) => saveBoundary(folder, township.row, await readTownshipBoundary(township)));
    const all = [...rows, ...townships.map(({ row }) => row)];
    const parents = new Set(all.map(({ parent }) => parent));
    const catalog = all.map((row) => ({ ...row, file: getBoundaryFile(row), hasChildren: parents.has(row.code) }));
    const metadata = { format: 1, coordinateSystem: COORDINATES, townshipCount: townships.length,
        townshipSources: sources.map(({ source, version, license, sha256 }) => ({ source, version, license, sha256 })) };
    await writeFile(resolve(folder, 'metadata.json'), JSON.stringify(metadata, null, 2));
    await writeFile(resolve(folder, 'coverage.json'), JSON.stringify(coverage, null, 2));
    const pendingCatalog = resolve(folder, 'catalog.pending');
    await writeFile(pendingCatalog, JSON.stringify(catalog));
    await rename(pendingCatalog, resolve(folder, 'catalog.json'));
}

/**
 * @description 下载和校验完成后一次交付独立目录，不更新正在使用的版本。
 * @param {string} output 最终目录，必须尚未存在。
 * @param {string|undefined} configPath 乡镇源配置；未传则沿用仓库内现有地图目录。
 * @param {Function} get 可选下载实现，用于离线核对目录契约。
 * @returns {Promise<void>} 数据目录完整写出。
 */
async function downloadDataset(output, configPath, get = download) {
    await requireUnused(output);
    const inputs = await readInputs(configPath, get);
    await mkdir(dirname(output), { recursive: true });
    await mkdir(output);
    await writeDataset(output, inputs, get);
}

module.exports = { downloadDataset };
// #endregion
