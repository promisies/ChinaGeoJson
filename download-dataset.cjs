/**
 * 支撑 down.js 一次下载并输出可直接托管的地图数据目录。
 */
// #region 配置与读取
const { lstat, mkdir, readFile, rename, unlink, writeFile } = require('node:fs/promises');
const { createHash, randomUUID } = require('node:crypto');
const { dirname, relative, resolve } = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');

const DATAV = 'https://geo.datav.aliyun.com/areas_v3/bound/';
const ROOT_CODE = '100000';
const COORDINATES = 'GCJ-02';
const WORKERS = 6;
const REQUEST_TIMEOUT = 30000;
const PUBLISH_JOURNAL = '.publish-pending.json';
const INDEX_FILES = ['metadata.json', 'coverage.json', 'catalog.json'];
const REGION_FILE = /^boundaries\/(?:(china|province|city|district)\/\d{6}|township\/\d{6}\/\d{9})\.json$/;
const REPLACE_RETRY_MS = [100, 250, 500];
const RETRYABLE_REPLACE_ERRORS = new Set(['EPERM', 'EACCES', 'EBUSY']);
const MIN_PARENT_OVERLAP = 0.95;
const DATA_LEVELS = new Set(['country', 'province', 'city', 'district']);
const STORED_LEVELS = new Set(['china', 'province', 'city', 'district']);
const NON_MAINLAND_PREFIXES = new Set(['71', '81', '82']);
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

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
function indexTownships(rows, data, parentCodeMappings = []) {
    if (!Array.isArray(rows) || !rows.length || data.type !== 'FeatureCollection' || !Array.isArray(data.features)) {
        throw new Error('缺少有效的乡镇名录或边界集合');
    }
    const expected = new Map(rows.map((row) => [row.code, applyParentMapping(row, parentCodeMappings)]));
    if (expected.size !== rows.length || !rows.every(isTownshipRow)) throw new Error('乡镇名录存在无效或重复区划');
    const index = new Map();
    for (const feature of data.features) addTownship(index, expected, feature);
    const missing = rows.filter(({ code }) => !index.has(code));
    if (!index.size) throw new Error('乡镇数据源没有可用边界');
    return { index, missing };
}

function isTownshipRow(row) {
    const sourceParentCode = row?.sourceParentCode;
    const hasCurrentParent = row?.code?.slice(0, 6) === row?.parent;
    const hasMappedParent = sourceParentCode === row?.code?.slice(0, 6) && row?.parent !== sourceParentCode;
    return typeof row?.code === 'string' && /^\d{9}$/.test(row.code) && /^\d{6}$/.test(row.parent)
        && (hasCurrentParent || hasMappedParent) && typeof row.name === 'string' && !!row.name.trim();
}

/**
 * @description 仅应用来源配置明确声明的父码映射，保留乡镇原始行政区划编码。
 * @param {object} row 独立行政区划名录记录。
 * @param {Array} mappings 来源配置中的父码映射。
 * @returns {object} 使用当前地图目录父级的名录记录。
 */
function applyParentMapping(row, mappings) {
    if (!Array.isArray(mappings)) throw new Error('父级编码映射必须为数组');
    const mapping = mappings.find(({ sourceParentCode }) => sourceParentCode === row.code.slice(0, 6));
    if (!mapping) return row;
    if (!/^\d{6}$/.test(mapping.targetParentCode) || !/^\d{6}$/.test(mapping.sourceParentCode)
        || Number(mapping.minOverlap) < MIN_PARENT_OVERLAP) throw new Error(`父级编码映射无效：${row.code}`);
    return { ...row, parent: mapping.targetParentCode, sourceParentCode: mapping.sourceParentCode };
}

/**
 * @description 只用已记录的 ODbL 父码声明重挂同编码缺口，保留乡镇原始区划码。
 * @param {Array} rows 当前缺口名录。
 * @param {Array} sources 带来源许可的已验证数据源。
 * @returns {Array} 按当前父区划目录映射的缺口名录。
 */
function remapMissingParents(rows, sources) {
    const mappings = sources.flatMap(({ license, parentCodeMappings = [] }) =>
        license === 'ODbL-1.0' ? parentCodeMappings : []);
    return rows.map((row) => applyParentMapping(row, mappings));
}

function addTownship(index, expected, feature) {
    const { adcode, name, parent } = feature?.properties ?? {};
    const code = String(adcode);
    const row = expected.get(code);
    const props = feature?.properties ?? {};
    const hasValidParentMapping = !row?.sourceParentCode || (props.sourceParentCode === row.sourceParentCode
        && Number(props.sourceParentOverlap) >= MIN_PARENT_OVERLAP && Number(props.sourceRelationId) > 0);
    if (!row || index.has(code) || row.name !== name || row.parent !== String(parent?.adcode)
        || !hasValidParentMapping || !hasBoundary(feature)) {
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
        || !isValidRegionName(name) || !DATA_LEVELS.has(infos[code].level) || (code !== ROOT_CODE && !index.has(parent)))) {
        throw new Error('DataV 名录存在无效区划或缺少父级');
    }
    return rows;
}

/**
 * @description 拒绝历史解码遗留的替换字符，不猜测区划名称。
 * @param {unknown} name 区划名称。
 * @returns {boolean} 名称可以进入发布目录时返回 true。
 */
function isValidRegionName(name) {
    return typeof name === 'string' && !!name.trim() && !name.includes('\uFFFD');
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
 * @description 整理单区自身边界供静态站点直接读取。
 * @param {object} row 统一的区划记录。
 * @param {object} feature 已校验面要素。
 * @returns {object} 标准 GeoJSON 集合。
 */
function formatBoundary(row, feature) {
    const properties = { ...feature.properties, adcode: Number(row.code), name: row.name,
        level: row.level, parent: { adcode: row.parent ? Number(row.parent) : null } };
    return { type: 'FeatureCollection', features: [{ ...feature, properties }] };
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

function ignoreMissing(error) {
    if (error.code !== 'ENOENT') throw error;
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

async function readInputs(folder, configPath, get) {
    const metadata = JSON.parse(await readFile(resolve(folder, 'metadata.json'), 'utf8'));
    const raw = await get(`${DATAV}infos.json`);
    const upstream = indexDataV(JSON.parse(typeof raw === 'string' ? raw : UTF8_DECODER.decode(raw)));
    const overlay = metadata.districtOverlay;
    const rows = overlay ? mergeDistrictRows(upstream, overlay) : upstream;
    const previous = await readPreviousDataset(folder, rows);
    const districts = overlay ? await readOverlayDistricts(folder, overlay.active) : new Map();
    if (!configPath) return { ...previous, overlay, districts };
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    const configFolder = dirname(configPath);
    if (config.districtMigration) {
        return readDistrictMigration({ ...previous, overlay, districts }, config, { folder: configFolder, get });
    }
    const roster = JSON.parse(await readFile(resolve(configFolder, config.roster), 'utf8'));
    const sources = config.sources ?? [config];
    const data = await mergeTownshipSources(sources, configFolder, get);
    const parentCodeMappings = config.parentCodeMappings ?? [];
    const patch = indexTownships(roster, data, parentCodeMappings);
    const trustedSources = sources.map((source) => ({ ...source, parentCodeMappings }));
    await applyTownshipReplacements(previous.townships, patch.index, config.replaceTownships);
    return { ...mergeTownshipPatch(previous, patch, trustedSources, parentCodeMappings), overlay, districts };
}

/**
 * @description 将已核验的区县和完整乡镇名录作为同一组迁移，不接受半组数据。
 * @param {object} previous 现有地图快照。
 * @param {object} config 迁移来源、完整名录和退役区县。
 * @param {object} context 来源目录及下载方式。
 * @returns {Promise<object>} 可供差量发布的地图快照。
 */
async function readDistrictMigration(previous, config, { folder, get }) {
    const data = await readTownships(config, folder, get);
    if (data?.type !== 'FeatureCollection' || !Array.isArray(data.features)) throw new Error('区县迁移数据无效');
    const roster = JSON.parse(await readFile(resolve(folder, config.roster), 'utf8'));
    const source = { source: config.source, license: config.license, version: config.version, sha256: config.sha256 };
    return applyDistrictMigration(previous, { ...config.districtMigration, roster, data }, source);
}

/**
 * @description 以完整新区划替代指定区县，其他地区记录原样保留。
 * @param {object} previous 当前可用数据集。
 * @param {object} migration 区县、乡镇与边界集合。
 * @param {object} source 边界来源声明。
 * @returns {object} 更新后的目录、边界及覆盖记录。
 */
function applyDistrictMigration(previous, migration, source) {
    const { active, retired, roster, data } = migration;
    const affected = validateDistrictMigration(previous.rows, migration);
    const districts = new Map(previous.districts);
    const activeCodes = new Set(active.map(({ code }) => code));
    const districtFeatures = data.features.filter(({ properties }) => activeCodes.has(String(properties?.adcode)));
    for (const row of active) districts.set(row.code, validateDistrictFeature(row,
        districtFeatures.find(({ properties }) => String(properties.adcode) === row.code)));
    const patch = indexTownships(roster, { ...data, features: data.features.filter((feature) => !districtFeatures.includes(feature)) });
    if (districtFeatures.length !== active.length || patch.missing.length
        || roster.some(({ parent }) => !activeCodes.has(parent))) throw new Error('区县迁移缺少完整的乡镇边界');
    const overlay = { retired: [...new Set([...(previous.overlay?.retired ?? []), ...retired])],
        active: [...(previous.overlay?.active ?? []).filter(({ code }) => !affected.has(code)), ...active] };
    const townships = [...previous.townships.filter(({ row }) => !affected.has(row.parent)), ...patch.index.values()];
    const sources = [...previous.sources.filter(({ sha256 }) => sha256 !== source.sha256), source];
    const inputs = prepareInputs({ rows: mergeDistrictRows(previous.rows, overlay), townships, sources,
        missing: previous.coverage.missing.filter(({ parent }) => !affected.has(parent)) });
    return { ...inputs, overlay, districts, affected };
}

/**
 * @description 限定迁移只涉及同一个有效父级下的区县，并拒绝覆盖其他层级。
 * @param {Array} rows 已发布区划。
 * @param {object} migration 迁移范围及独立名录。
 * @returns {Set<string>} 本次可替换或退役的区县编码。
 */
function validateDistrictMigration(rows, { active, retired, roster }) {
    if (!Array.isArray(active) || !active.length || !Array.isArray(retired) || !Array.isArray(roster)) {
        throw new Error('区县迁移必须提供完整名录');
    }
    const parent = active[0].parent;
    const index = new Map(rows.map((row) => [row.code, row]));
    const affected = new Set([...active.map(({ code }) => code), ...retired]);
    if (affected.size !== active.length + retired.length || retirementConflicts(index, affected, parent)
        || active.some((row) => row.parent !== parent || !roster.some((town) => town.parent === row.code))) {
        throw new Error('区县迁移范围不一致');
    }
    return affected;
}

function retirementConflicts(index, affected, parent) {
    return !['province', 'city'].includes(index.get(parent)?.level) || [...affected].some((code) => {
        const row = index.get(code);
        return !/^\d{6}$/.test(code) || (row && (row.level !== 'district' || row.parent !== parent));
    });
}

/**
 * @description 用已验证的本地区县替代远程旧名录，再检查所有父级仍存在。
 * @param {Array} rows 远程区划。
 * @param {object} overlay 已发布的区县迁移。
 * @returns {Array} 合并后区划。
 */
function mergeDistrictRows(rows, { retired, active }) {
    const excluded = new Set([...retired, ...active.map(({ code }) => code)]);
    const combined = [...rows.filter(({ code }) => !excluded.has(code)), ...active];
    const codes = new Set(combined.map(({ code }) => code));
    if (combined.some(({ code, parent }) => code !== ROOT_CODE && !codes.has(parent))) {
        throw new Error('区县迁移后存在未处理的下级区划');
    }
    return combined;
}

/**
 * @description 从单一数据目录读取已经核验并发布的区县边界。
 * @param {string} folder 数据目录。
 * @param {Array} active 由迁移覆盖的区县。
 * @returns {Promise<Map>} 区县边界。
 */
async function readOverlayDistricts(folder, active) {
    return new Map(await Promise.all(active.map(async (row) => [row.code,
        validateDistrictFeature(row, JSON.parse(await readFile(resolve(folder, getBoundaryFile(row)), 'utf8')).features?.[0])])));
}

/**
 * @description 检查本地替代区县的身份和边界结构。
 * @param {object} row 区县记录。
 * @param {object} feature 区县面。
 * @returns {object} 已验证边界。
 */
function validateDistrictFeature(row, feature) {
    if (row.level !== 'district' || !/^\d{6}$/.test(row.code) || !/^\d{6}$/.test(row.parent)
        || !hasBoundary(feature) || String(feature.properties?.adcode) !== row.code
        || feature.properties.name !== row.name || String(feature.properties.parent?.adcode) !== row.parent) {
        throw new Error(`本地区县边界无效：${row.code}`);
    }
    return feature;
}

/**
 * @description 仅对显式列出的同码、同名、同父级区划应用已审核的边界更新。
 * @param {Array} townships 已发布乡镇。
 * @param {Map} index 通过名录和几何结构检查的补包。
 * @param {object} expectedHashes 按乡镇编码声明的原始文件 SHA-256。
 * @returns {Promise<void>} 校验全部原文件之后，在内存中应用更新。
 */
async function applyTownshipReplacements(townships, index, expectedHashes = {}) {
    if (!expectedHashes || typeof expectedHashes !== 'object' || Array.isArray(expectedHashes)) {
        throw new Error('replaceTownships 必须为编码到原边界 SHA-256 的映射');
    }
    const positions = new Map(townships.map(({ row }, position) => [row.code, position]));
    const updates = [];
    for (const [code, sha256] of Object.entries(expectedHashes)) {
        const position = positions.get(code);
        const entry = index.get(code);
        const previous = townships[position];
        if (!entry || !previous || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)
            || !isSameTownship(entry.row, previous.row)) {
            throw new Error(`乡镇替换必须保持原有编码、名称和父级：${code}`);
        }
        const bytes = await readFile(resolve(previous.folder, getBoundaryFile(previous.row)));
        if (isDeepStrictEqual(JSON.parse(bytes), formatBoundary(entry.row, entry.feature))) continue;
        if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error(`原乡镇边界摘要不符：${code}`);
        updates.push([position, entry]);
    }
    for (const [position, entry] of updates) townships[position] = entry;
}

/**
 * @description 比对行政身份，不把已发布记录中的可选空字段当成变更。
 * @param {object} entry 补包记录。
 * @param {object} previous 已发布记录。
 * @returns {boolean} 行政身份一致时返回 true。
 */
function isSameTownship(entry, previous) {
    return entry.code === previous.code && entry.name === previous.name && entry.parent === previous.parent
        && entry.sourceParentCode === previous.sourceParentCode;
}

/**
 * @description 用已核验的补包填补现有名录缺口，不覆盖原边界或改动覆盖统计口径。
 * @param {object} previous 已发布的数据和缺口。
 * @param {object} patch 补包中通过几何与名录检查的记录。
 * @param {Array} sources 补包来源与许可。
 * @returns {object} 可发布的增量合并结果。
 */
function mergeTownshipPatch(previous, { index }, sources, parentCodeMappings = []) {
    const { rows, townships, coverage } = previous;
    const patchSources = sources.map((source) => ({ ...source, parentCodeMappings }));
    const missingByCode = new Map(remapMissingParents(coverage.missing, patchSources)
        .map((row) => [row.code, row]));
    const parentLevels = new Map(rows.map(({ code, level }) => [code, level]));
    const existingCodes = new Set(townships.map(({ row }) => row.code));
    for (const entry of index.values()) {
        const { row } = entry;
        const expected = missingByCode.get(row.code);
        if (expected && (expected.name !== row.name || expected.parent !== row.parent)) {
            throw new Error(`补包区划不属于已知缺口：${row.code}`);
        }
        if (expected) missingByCode.delete(row.code);
        else if (!existingCodes.has(row.code) && !isVerifiedParentRemap(entry, sources, parentLevels)) {
            throw new Error(`补包区划不属于已知缺口或受信父码映射：${row.code}`);
        }
    }
    const additions = [...index.values()].filter(({ row }) => !existingCodes.has(row.code));
    const knownSources = new Set(previous.sources.map(({ source, sha256 }) => `${source}:${sha256}`));
    return prepareInputs({ rows, townships: [...townships, ...additions],
        sources: [...previous.sources, ...sources.filter(({ source, sha256 }) => !knownSources.has(`${source}:${sha256}`))],
        missing: [...missingByCode.values()] });
}

/**
 * @description 仅允许带来源关系证据、ODbL 配置和空间阈值的显式父码映射。
 * @param entry 已核验的区划记录和 GeoJSON 要素。
 * @param sources 已声明许可与映射范围的数据源。
 * @param parentLevels 当前权威目录中的父级层级。
 * @returns 映射声明和边界属性完全一致时返回 true。
 */
function isVerifiedParentRemap({ row, feature }, sources, parentLevels) {
    if (!row.sourceParentCode || row.sourceParentCode !== row.code.slice(0, 6)
        || parentLevels.get(row.parent) !== 'district') return false;
    const properties = feature.properties ?? {};
    return sources.some(({ license, parentCodeMappings = [] }) => license === 'ODbL-1.0'
        && parentCodeMappings.some((mapping) => mapping.sourceParentCode === row.sourceParentCode
            && mapping.targetParentCode === row.parent && mapping.minOverlap >= MIN_PARENT_OVERLAP))
        && properties.sourceParentCode === row.sourceParentCode
        && Number(properties.sourceParentOverlap) >= MIN_PARENT_OVERLAP
        && Number(properties.sourceRelationId) > 0;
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
    const parentCodeMappings = metadata.townshipSources?.flatMap(({ parentCodeMappings: mappings = [] }) => mappings) ?? [];
    const previous = catalog.filter(({ level }) => level === 'township').map((row) =>
        restoreParentMapping(row, parentCodeMappings));
    if (metadata.format !== 1 || metadata.coordinateSystem !== COORDINATES || !previous.length
        || previous.length !== metadata.townshipCount || !Array.isArray(metadata.townshipSources)
        || coverage.expected !== previous.length + coverage.missing.length || !previous.every(isTownshipRow)) {
        throw new Error('现有乡镇数据目录不完整，请提供乡镇源配置');
    }
    const townships = previous.map(({ code, name, parent, level, sourceParentCode }) => ({
        row: { code, name, parent, level, sourceParentCode }, folder
    }));
    const missing = remapMissingParents(coverage.missing, metadata.townshipSources);
    return prepareInputs({ rows, townships, sources: metadata.townshipSources, missing });
}

/**
 * @description 从来源元数据恢复目录中省略的源父码，确保后续增量刷新仍能校验映射关系。
 * @param {object} row 已发布目录中的乡镇记录。
 * @param {Array} mappings 已记录的受信父码映射。
 * @returns {object} 带有可验证源父码的乡镇记录。
 */
function restoreParentMapping(row, mappings) {
    const mapping = mappings.find(({ sourceParentCode, targetParentCode }) =>
        sourceParentCode === row.code.slice(0, 6) && targetParentCode === row.parent);
    return mapping ? { ...row, sourceParentCode: mapping.sourceParentCode } : row;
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

/**
 * @description 仅记录内容变化，忽略 JSON 格式及对象键顺序差异。
 * @param {Map} changes 待写文件及其内容。
 * @param {string} file 目标文件。
 * @param {object} data 校验后的数据。
 * @returns {Promise<void>} 完成比较。
 */
async function queueChange(changes, file, data) {
    const previous = await readFile(file, 'utf8').catch(ignoreMissing);
    if (previous === undefined || !isDeepStrictEqual(JSON.parse(previous), data)) {
        changes.set(file, JSON.stringify(data));
    }
}

/**
 * @description 在原文件旁写入完整文本后替换，避免客户端读取半份 JSON。
 * @param {string} file 目标文件。
 * @param {string} content 待发布文本。
 * @returns {Promise<void>} 文件发布完成。
 */
async function publishFile(file, content) {
    const pending = `${file}.${randomUUID()}.tmp`;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(pending, content, { flag: 'wx' })
        .then(() => replaceFile(pending, file))
        .finally(() => unlink(pending).catch(ignoreMissing));
}

async function replaceFile(pending, file) {
    for (const wait of REPLACE_RETRY_MS) {
        try {
            return await rename(pending, file);
        } catch (error) {
            if (!RETRYABLE_REPLACE_ERRORS.has(error.code)) throw error;
            await delay(wait);
        }
    }
    await rename(pending, file);
}

/**
 * @description 先收集所有数据差异；默认刷新跳过已存在的乡镇文件。
 * @param {string} folder 目标数据目录。
 * @param {object} inputs 区划、边界与覆盖信息。
 * @param {Function} get 下载函数。
 * @returns {Promise<Map>} 按发布顺序排列的变更文件。
 */
async function collectChanges(folder, inputs, get) {
    const changes = new Map();
    await runWorkers(inputs.rows, async (row) => queueChange(changes, resolve(folder, getBoundaryFile(row)),
        formatBoundary(row, inputs.districts.get(row.code) ?? await readDataVBoundary(row, get))));
    await runWorkers(inputs.townships.filter((item) => item.folder !== folder), async (item) =>
        queueChange(changes, resolve(folder, getBoundaryFile(item.row)),
            formatBoundary(item.row, await readTownshipBoundary(item))));
    await queueIndexes(changes, folder, inputs);
    return changes;
}

/**
 * @description 汇总来源及覆盖情况，最后排入下钻目录索引。
 * @param {Map} changes 已收集的变更。
 * @param {string} folder 目标数据目录。
 * @param {object} inputs 下载输入。
 * @returns {Promise<void>} 完成索引比较。
 */
async function queueIndexes(changes, folder, inputs) {
    const { rows, townships, sources, coverage } = inputs;
    const all = [...rows, ...townships.map(({ row }) => {
        const { sourceParentCode, ...catalogRow } = row;
        return catalogRow;
    })];
    const parents = new Set(all.map(({ parent }) => parent));
    const catalog = all.map((row) => ({ ...row, file: getBoundaryFile(row), hasChildren: parents.has(row.code) }));
    const metadata = { format: 1, coordinateSystem: COORDINATES, townshipCount: townships.length,
        ...(inputs.overlay ? { districtOverlay: inputs.overlay } : {}),
        townshipSources: sources.map(({ source, version, license, sha256, parentCodeMappings: mappings }) => ({
            source, version, license, sha256, ...(mappings?.length ? { parentCodeMappings: mappings } : {})
        })) };
    for (const [name, value] of Object.entries({ metadata, coverage, catalog })) {
        await queueChange(changes, resolve(folder, `${name}.json`), value);
    }
}

/**
 * @description 先写边界，再记录待发布索引，避免恢复时引用尚未写入的边界。
 * @param {string} folder 地图数据目录。
 * @param {Map} changes 数据文件与索引文件的差异。
 * @param {Array<string>} obsolete 待删除的旧省市区边界相对路径。
 * @returns {Promise<number>} 删除的旧边界数量。
 */
async function publishChanges(folder, changes, { obsolete, isMigration }) {
    const indexPaths = new Set(INDEX_FILES.map(name => resolve(folder, name)));
    const boundaries = {};
    for (const [file, content] of changes) {
        if (indexPaths.has(file)) continue;
        if (isMigration) boundaries[relative(folder, file).replaceAll('\\', '/')] = content;
        else await publishFile(file, content);
    }
    const indexes = Object.fromEntries(INDEX_FILES.filter(name => changes.has(resolve(folder, name)))
        .map(name => [name, changes.get(resolve(folder, name))]));
    if (!Object.keys(indexes).length && !obsolete.length) return 0;
    await publishFile(resolve(folder, PUBLISH_JOURNAL), JSON.stringify({ format: 1, indexes, obsolete, boundaries }));
    return (await recoverPendingPublish(folder)).removed;
}

/**
 * @description 继续上次未完成的索引发布；日志存在或损坏时不下载或写入新快照。
 * @param {string} folder 地图数据目录。
 * @returns {Promise<object|null>} 恢复写入统计；没有待发布索引时返回 null。
 */
async function recoverPendingPublish(folder) {
    const journal = resolve(folder, PUBLISH_JOURNAL);
    const text = await readFile(journal, 'utf8').catch(ignoreMissing);
    if (text === undefined) return null;
    const record = JSON.parse(text);
    const boundaries = Object.entries(record?.boundaries ?? {});
    if (record?.format !== 1 || !record.indexes || !Array.isArray(record.obsolete)
        || Object.entries(record.indexes).some(([name, content]) => !INDEX_FILES.includes(name) || typeof content !== 'string')
        || boundaries.some(([file, content]) => !REGION_FILE.test(file) || typeof content !== 'string')
        || record.obsolete.some(file => typeof file !== 'string' || !REGION_FILE.test(file))) {
        throw new Error('地图索引恢复日志无效，已停止更新以保护数据目录');
    }
    for (const content of [...Object.values(record.indexes), ...boundaries.map(([, value]) => value)]) JSON.parse(content);
    let updated = 0;
    for (const [file, content] of boundaries) {
        await publishFile(resolve(folder, file), content);
        updated++;
    }
    for (const name of INDEX_FILES) {
        const content = record.indexes[name];
        if (!content || content === await readFile(resolve(folder, name), 'utf8').catch(ignoreMissing)) continue;
        await publishFile(resolve(folder, name), content);
        updated++;
    }
    const removed = await removeObsolete(folder, record.obsolete);
    await unlink(journal);
    return { updated, removed };
}

/**
 * @description 索引发布后清理已退出目录的省市区边界，恢复时跳过已清理文件。
 * @param {string} folder 地图数据目录。
 * @param {Array<string>} obsolete 已校验的相对路径。
 * @returns {Promise<number>} 实际删除的文件数。
 */
async function removeObsolete(folder, obsolete) {
    let removed = 0;
    await runWorkers(obsolete, file => unlink(resolve(folder, file))
        .then(() => { removed++; }).catch(ignoreMissing));
    return removed;
}

/**
 * @description 在新索引发布后删除已退出名录的省市区边界，绝不遍历或删除乡镇目录。
 * @param {string} folder 数据目录。
 * @param {Array} rows 最新名录。
 * @returns {Promise<Array>} 待移除的规范边界路径。
 */
async function listRemovedBoundaries(folder, { rows, townships, affected }) {
    const previous = await readFile(resolve(folder, 'catalog.json'), 'utf8').catch(ignoreMissing);
    if (previous === undefined) return [];
    const active = new Set([...rows, ...townships.map(({ row }) => row)].map(getBoundaryFile));
    return JSON.parse(previous).filter(({ code, level, parent }) =>
        (/^\d{6}$/.test(code) && STORED_LEVELS.has(level)) ||
        (level === 'township' && /^\d{9}$/.test(code) && /^\d{6}$/.test(parent) && affected?.has(parent)))
        .map(getBoundaryFile).filter((file) => !active.has(file)).map((file) => resolve(folder, file));
}

/**
 * @description 校验全部下载内容后差量更新目标目录，或生成新的可托管目录。
 * @param {string} output 目标数据目录。
 * @param {string|undefined} configPath 乡镇源配置；未传则沿用仓库内现有地图目录。
 * @param {Function} get 可选下载实现，用于离线核对目录契约。
 * @returns {Promise<object>} 写入和删除文件的数量。
 */
async function downloadDataset(output, configPath, get = download) {
    const folder = resolve(output);
    const existing = await lstat(folder).catch(ignoreMissing);
    if (existing && !existing.isDirectory()) throw new Error(`目标不是数据目录：${folder}`);
    const recovery = existing && await recoverPendingPublish(folder);
    if (recovery) return recovery;
    const base = existing ? folder : resolve(__dirname, 'map-data');
    const inputs = await readInputs(base, configPath, get);
    const changes = await collectChanges(folder, inputs, get);
    const obsolete = (await listRemovedBoundaries(folder, inputs))
        .map(file => relative(folder, file).replaceAll('\\', '/'));
    const removed = await publishChanges(folder, changes, { obsolete, isMigration: !!inputs.affected });
    return { updated: changes.size, removed };
}

module.exports = { downloadDataset };
// #endregion
