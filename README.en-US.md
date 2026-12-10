# ChinaGeoJson

[简体中文](./README.md)

Copy or host the entire `map-data/` directory. Look up regions in `catalog.json` by code, name, level, or parent code, and read the boundary at the relative `file` path. Check `metadata.json` for source and license details and `coverage.json` for missing township boundaries.

Run `node down.js` to refresh `map-data/` in place. The script validates all downloads before writing changed files and leaves existing township boundaries untouched. Run `node down.js ./map-data-next` to assemble a separate directory for review. For supplemental township data, see the Chinese README.

The township polygons are derived from a [2018 boundary snapshot](https://gitcode.com/open-source-toolkit/ed724) under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). They are not current official boundaries or complete nationwide coverage.

Some township boundaries come from OpenStreetMap relations under [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/). The map displays OpenStreetMap contributor attribution. Source licenses are recorded individually in `map-data/metadata.json`.

Chongchuan's source township codes retain the `320613xxx` prefix while the current DataV parent boundary is `320602`. The catalog attaches verified township polygons to `320602`; each feature and the source metadata retain the original code and explicit crosswalk.
