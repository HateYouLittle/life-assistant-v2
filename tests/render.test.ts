import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderBlocks } from "../src/core/render.js";

describe("通知渲染", () => {
  const table = {
    table: {
      columns: ["项目", "内容"],
      rows: [
        ["天气", "晴 26°C"],
        ["空气质量", "优 (AQI 42)"],
      ],
    },
    notes: ["来源：QWeather"],
  };

  it("markdown：输出表格与正文行", () => {
    const r = renderBlocks(table, "markdown");
    const lines = r.body.split("\n");
    assert.equal(lines[0], "| 项目 | 内容 |");
    assert.equal(lines[1], "| --- | --- |");
    assert.equal(lines[2], "| 天气 | 晴 26°C |");
    assert.equal(lines[4], "来源：QWeather");
  });

  it("markdown：竖线被转义，不破坏表格", () => {
    const r = renderBlocks({ table: { columns: ["a"], rows: [["x|y"]] } }, "markdown");
    assert.match(r.body, /x／y/);
  });

  it("纯文本 notes 逐行输出", () => {
    const r = renderBlocks({ notes: ["第一行", "第二行"] });
    assert.equal(r.body, "第一行\n第二行");
  });

  it("空 blocks 渲染为空 body", () => {
    const r = renderBlocks({}, "markdown");
    assert.equal(r.body, "");
  });
});
