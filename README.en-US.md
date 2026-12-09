# ChinaGeoJson

[简体中文](./README.md)

Copy or host the entire `map-data/` directory. Look up regions in `catalog.json` by code, name, level, or parent code, and read the boundary at the relative `file` path. Check `metadata.json` for source and license details and `coverage.json` for missing township boundaries.

Run `node down.js ./map-data-next` to refresh DataV boundaries and retain the bundled township polygons. The output directory must not exist. For custom sources, see the Chinese README.

The township polygons are derived from a [2018 boundary snapshot](https://gitcode.com/open-source-toolkit/ed724) under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). They are not current official boundaries or complete nationwide coverage.
